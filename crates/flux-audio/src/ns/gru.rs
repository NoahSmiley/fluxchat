//! DPDFNet's intra-frame GRUs, run natively in place of tract's Scan.
//!
//! Each DPRNN block runs a bidirectional GRU (64 units) across the 40 ERB
//! bands or the 48 deep-filter bins of every frame: 352 GRU steps per 10 ms.
//! tract runs each step as a 29-node sub-model (`LirScan`), and that
//! machinery (slicing the inputs, a tensor per node, a plan run per step) cost
//! nearly half of DPDFNet-2's time on a frame while the arithmetic itself is
//! three 64x64 matrix-vector products. [`NativeGru`] does the same arithmetic
//! in a loop: each product as tract's 64x1 kernels compute it (one fused
//! multiply-add per input, in order, from zero, then the fused additions in
//! their order), its sigmoid and tanh through tract-linalg's own kernels, the
//! rest as the sub-model's element-wise ops. Its output is the same, bit for
//! bit, and that is checked on the computer it runs on: each Scan is replaced
//! only after both gave the same bits on test inputs there.

use std::borrow::Cow;
use std::sync::Arc;

use tract_onnx::prelude::*;
use tract_onnx::tract_core::internal::{DimLike, EvalOp, Op, SessionState, TypedOp};
use tract_onnx::tract_core::ops::konst::Const;
use tract_onnx::tract_core::ops::matmul::lir_unary::{LirMatMulUnary, ProtoFusedSpec};
use tract_onnx::tract_core::ops::matmul::pack::MatMatMulPack;
use tract_onnx::tract_core::ops::scan::{InputMapping, LirScan};
use tract_onnx::tract_core::ops::source::TypedSource;
use tract_onnx::tract_core::tract_linalg;
use tract_onnx::tract_core::tract_linalg::frame::element_wise::ElementWise;

/// The hidden size run natively (DPDFNet-2's). A GRU of another size stays a
/// Scan.
const H: usize = 64;

/// One gate: a matrix-vector product with the previous hidden state, and
/// what is added to it, in order.
#[derive(Clone, Debug)]
struct Gate {
    /// The recurrent weights, k-major: `w[k * H + row]`.
    w: Vec<f32>,
    addends: Vec<Addend>,
}

#[derive(Clone, Debug)]
enum Addend {
    /// The scanned input at this input slot of the op.
    Input(usize),
    Const(Vec<f32>),
}

#[derive(Debug)]
struct Params {
    /// Runs over the scan axis from its end (the backward direction).
    backward: bool,
    /// `z = sigmoid(R_z h + ...)`, `r = sigmoid(R_r h + ...)`.
    z: Gate,
    r: Gate,
    /// `R_h h + R_bh`, multiplied by `r`.
    h: Gate,
    /// The input slot of `X W_h`, added to `r * (R_h h + R_bh)`, and then
    /// `W_bh`, before the tanh.
    xh_slot: usize,
    wbh: Vec<f32>,
    out_fact: TypedFact,
    sigmoid: Box<dyn ElementWise<f32>>,
    tanh: Box<dyn ElementWise<f32>>,
}

/// A GRU layer over the scan axis, in place of the [`LirScan`] tract-onnx
/// builds for an ONNX GRU. Stateless: every run starts from its initial
/// hidden state input.
#[derive(Clone, Debug)]
pub(crate) struct NativeGru(Arc<Params>);

fn const_of(body: &TypedModel, outlet: OutletId) -> Option<Arc<Tensor>> {
    body.node(outlet.node).op_as::<Const>().map(|c| c.0.clone())
}

/// The body input `outlet` reads, directly or through axis removals.
fn source_slot(body: &TypedModel, mut outlet: OutletId) -> Option<usize> {
    loop {
        let node = body.node(outlet.node);
        if node.op_is::<TypedSource>() {
            return body.input_outlets().ok()?.iter().position(|o| *o == outlet);
        }
        if node.op().name() != "RmAxis" || node.inputs.len() != 1 {
            return None;
        }
        outlet = node.inputs[0];
    }
}

/// Reads one gate from its fused matrix product in the Scan body: the
/// product of packed weights with the packed hidden state (body input 0),
/// then element-wise additions.
fn gate(body: &TypedModel, node: &TypedNode) -> Option<Gate> {
    let op = node.op_as::<LirMatMulUnary>()?;
    let mr = op.mmm.mr();
    let mut specs = op.micro_ops.iter();
    let (a, b) = match specs.next()? {
        ProtoFusedSpec::AddMatMul(geo, a, b) if geo.k.to_usize().ok()? == H => (*a, *b),
        _ => return None,
    };
    let pack = body.node(node.inputs.get(b)?.node);
    if !pack.op_is::<MatMatMulPack>() || source_slot(body, *pack.inputs.first()?)? != 0 {
        return None;
    }
    // One panel of `mr` rows per k (`mr` is 64 or more for a 64x1 kernel).
    let packed = const_of(body, *node.inputs.get(a)?)?;
    let packed = packed.as_slice::<f32>().ok()?;
    if mr < H || packed.len() < H * mr {
        return None;
    }
    let mut w = vec![0f32; H * H];
    for k in 0..H {
        w[k * H..(k + 1) * H].copy_from_slice(&packed[k * mr..k * mr + H]);
    }
    let mut addends = Vec::new();
    for spec in specs {
        match spec {
            ProtoFusedSpec::AddUnicast(_, ix, _) => {
                let outlet = *node.inputs.get(*ix)?;
                addends.push(match const_of(body, outlet) {
                    Some(t) => {
                        let v = t.as_slice::<f32>().ok()?;
                        (v.len() == H).then(|| Addend::Const(v.to_vec()))?
                    }
                    None => Addend::Input(source_slot(body, outlet)?),
                });
            }
            ProtoFusedSpec::Store(_) => return Some(Gate { w, addends }),
            _ => return None,
        }
    }
    None
}

impl NativeGru {
    /// The native GRU doing what `scan` does, if `scan` is the GRU layer
    /// tract-onnx builds (a 64-unit cell, linear before reset).
    fn from_scan(scan: &LirScan, out_fact: &TypedFact) -> Option<Self> {
        if scan.skip != 0 || scan.input_mapping.len() != 4 || scan.output_mapping.len() != 1 {
            return None;
        }
        let InputMapping::Scan(info) = &scan.input_mapping[1] else {
            return None;
        };
        let chunk = info.chunk;
        let scanned = |m: &InputMapping| matches!(m, InputMapping::Scan(i) if i.axis == 0 && i.chunk == chunk);
        if chunk.unsigned_abs() != 1
            || !matches!(scan.input_mapping[0], InputMapping::State)
            || !scan.input_mapping[1..].iter().all(scanned)
        {
            return None;
        }
        let out = &scan.output_mapping[0];
        if !out.state
            || out.last_value_slot.is_some()
            || !matches!(out.scan, Some((0, i)) if i.axis == 0 && i.chunk == chunk)
            || out_fact.shape.as_concrete()?.last() != Some(&H)
        {
            return None;
        }
        let body = scan.plan.model();
        let find = |suffix: &str| body.nodes().iter().find(|n| n.name.ends_with(suffix));
        let z = gate(body, find(".zt0_biased")?)?;
        let r = gate(body, find(".rt0_biased")?)?;
        let h = gate(body, find(".Ht_1_RhT_Rbh")?)?;
        if h.addends.iter().any(|a| matches!(a, Addend::Input(_))) {
            return None;
        }
        let xh_slot = find(".ht0")?
            .inputs
            .iter()
            .find_map(|o| source_slot(body, *o))?;
        let wbh = const_of(body, OutletId::new(find(".Wbh")?.id, 0))?;
        let wbh = wbh.as_slice::<f32>().ok()?.to_vec();
        if wbh.len() != H {
            return None;
        }
        Some(Self(Arc::new(Params {
            backward: chunk < 0,
            z,
            r,
            h,
            xh_slot,
            wbh,
            out_fact: out_fact.clone(),
            sigmoid: (tract_linalg::ops().sigmoid_f32)(),
            tanh: (tract_linalg::ops().tanh_f32)(),
        })))
    }

    fn run(&self, inputs: &[TValue]) -> TractResult<Tensor> {
        let p = &*self.0;
        let xs: TVec<&[f32]> = inputs
            .iter()
            .map(|t| t.as_slice::<f32>())
            .collect::<TractResult<_>>()?;
        let shape = p.out_fact.shape.as_concrete();
        let len = shape.map_or(0, |s| s[0]);
        let (Some(shape), 4) = (shape, xs.len()) else {
            tract_onnx::tract_core::anyhow::bail!("unexpected GRU shapes");
        };
        if xs[0].len() != H || xs[1..].iter().any(|x| x.len() != len * H) {
            tract_onnx::tract_core::anyhow::bail!("unexpected GRU input shapes");
        }
        let row = |slot: usize, t: usize| -> &[f32; H] {
            xs[slot][t * H..(t + 1) * H].try_into().expect("H values")
        };
        let mut out = Tensor::zero::<f32>(shape)?;
        let o = out.as_slice_mut::<f32>()?;
        let mut h: [f32; H] = xs[0].try_into().expect("H values");
        let (mut z, mut r, mut hh) = ([0f32; H], [0f32; H], [0f32; H]);
        for i in 0..len {
            let t = if p.backward { len - 1 - i } else { i };
            gate_into(&p.z, &h, &mut z, |s| row(s, t));
            p.sigmoid.run(&mut z)?;
            gate_into(&p.r, &h, &mut r, |s| row(s, t));
            p.sigmoid.run(&mut r)?;
            gate_into(&p.h, &h, &mut hh, |s| row(s, t));
            let xh = row(p.xh_slot, t);
            for j in 0..H {
                hh[j] = (xh[j] + r[j] * hh[j]) + p.wbh[j];
            }
            p.tanh.run(&mut hh)?;
            for j in 0..H {
                h[j] = (1.0 - z[j]) * hh[j] + z[j] * h[j];
            }
            o[t * H..(t + 1) * H].copy_from_slice(&h);
        }
        Ok(out)
    }

    /// Replaces each Scan of `model` that is such a GRU layer with a native
    /// one that gave the same bits as it on this computer. Returns how many
    /// Scans `model` has, and how many were replaced.
    pub(crate) fn replace_scans(model: &mut TypedModel) -> (usize, usize) {
        let mut scans = 0;
        let mut replaced = 0;
        for id in 0..model.nodes().len() {
            let node = &model.nodes()[id];
            let Some(scan) = node.op_as::<LirScan>() else {
                continue;
            };
            scans += 1;
            if !supported() {
                continue;
            }
            let Some(native) = Self::from_scan(scan, &node.outputs[0].fact) else {
                continue;
            };
            let facts: Option<Vec<TypedFact>> = node
                .inputs
                .iter()
                .map(|o| model.outlet_fact(*o).ok().cloned())
                .collect();
            if facts.is_some_and(|f| same_as_scan(scan, &native, &f)) {
                model.nodes_mut()[id].op = Box::new(native);
                replaced += 1;
            } else {
                log::warn!(
                    "DPDFNet: {} gave other bits natively than as a Scan here; it stays a Scan",
                    node.name
                );
            }
        }
        (scans, replaced)
    }
}

/// One gate into `out`: the product with `h` as tract's 64x1 kernels compute
/// it, then the additions in order.
#[inline(always)]
fn gate_into<'a>(g: &Gate, h: &[f32; H], out: &mut [f32; H], x: impl Fn(usize) -> &'a [f32; H]) {
    *out = matvec(g.w.as_slice().try_into().expect("H x H weights"), h);
    for a in &g.addends {
        let v: &[f32; H] = match a {
            Addend::Input(slot) => x(*slot),
            Addend::Const(c) => c.as_slice().try_into().expect("H values"),
        };
        for (o, v) in out.iter_mut().zip(v) {
            *o += v;
        }
    }
}

/// Whether tract multiplies with fused multiply-adds here: on x86-64 its FMA
/// kernels need AVX2 and FMA (without them its products round twice, and the
/// Scans stay); on aarch64 its NEON kernels always do.
#[cfg(target_arch = "x86_64")]
pub(crate) fn supported() -> bool {
    is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma")
}

#[cfg(target_arch = "aarch64")]
pub(crate) fn supported() -> bool {
    true
}

#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
pub(crate) fn supported() -> bool {
    false
}

#[inline(always)]
fn matvec(w: &[f32; H * H], h: &[f32; H]) -> [f32; H] {
    #[cfg(target_arch = "x86_64")]
    // SAFETY: only reached once `supported` found AVX2 and FMA.
    unsafe {
        matvec_fma(w, h)
    }
    #[cfg(not(target_arch = "x86_64"))]
    matvec_k_major(w, h)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn matvec_fma(w: &[f32; H * H], h: &[f32; H]) -> [f32; H] {
    matvec_k_major(w, h)
}

/// `w h` with one accumulator per row, kept in registers across k, and one
/// fused multiply-add per k in order from zero: what tract's 64x1 kernels do
/// (arm64simd 64x1, x86-64 FMA 64x1, AVX-512 128x1).
#[inline(always)]
fn matvec_k_major(w: &[f32; H * H], h: &[f32; H]) -> [f32; H] {
    let mut acc = [0f32; H];
    for (k, &hk) in h.iter().enumerate() {
        let col: &[f32; H] = w[k * H..(k + 1) * H].try_into().expect("H values");
        for (a, &c) in acc.iter_mut().zip(col) {
            *a = c.mul_add(hk, *a);
        }
    }
    acc
}

/// Runs the Scan and the native GRU on the same pseudo-random inputs (the
/// hidden state within ±1, the gate inputs wider): true when every output
/// has the same bits.
fn same_as_scan(scan: &LirScan, native: &NativeGru, facts: &[TypedFact]) -> bool {
    let mut seed = 0x2545_f491_4f6c_dd1du64;
    let mut uniform = |scale: f32| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        ((seed >> 40) as f32 / (1u64 << 24) as f32 * 2.0 - 1.0) * scale
    };
    for round in 0..3 {
        let mut inputs: TVec<TValue> = tvec!();
        for (slot, fact) in facts.iter().enumerate() {
            let Some(shape) = fact.shape.as_concrete() else {
                return false;
            };
            let scale = if slot == 0 { 1.0 } else { 2.0 + round as f32 };
            let values: Vec<f32> = (0..shape.iter().product::<usize>())
                .map(|_| uniform(scale))
                .collect();
            match Tensor::from_shape(shape, &values) {
                Ok(t) => inputs.push(t.into_tvalue()),
                Err(_) => return false,
            }
        }
        let mut session = SessionState::default();
        let expected = scan
            .state(&mut session, 0)
            .ok()
            .flatten()
            .and_then(|mut s| s.eval(&mut session, scan, inputs.clone()).ok());
        let (Some(expected), Ok(got)) = (expected, native.run(&inputs)) else {
            return false;
        };
        let (Ok(e), Ok(g)) = (expected[0].as_slice::<f32>(), got.as_slice::<f32>()) else {
            return false;
        };
        if e.len() != g.len() || e.iter().zip(g).any(|(a, b)| a.to_bits() != b.to_bits()) {
            return false;
        }
    }
    true
}

impl Op for NativeGru {
    fn name(&self) -> Cow<'_, str> {
        "NativeGru".into()
    }

    fn as_typed(&self) -> Option<&dyn TypedOp> {
        Some(self)
    }
}

impl EvalOp for NativeGru {
    fn is_stateless(&self) -> bool {
        true
    }

    fn eval(&self, inputs: TVec<TValue>) -> TractResult<TVec<TValue>> {
        Ok(tvec!(self.run(&inputs)?.into_tvalue()))
    }
}

impl TypedOp for NativeGru {
    fn output_facts(&self, _inputs: &[&TypedFact]) -> TractResult<TVec<TypedFact>> {
        Ok(tvec!(self.0.out_fact.clone()))
    }

    fn as_op(&self) -> &dyn Op {
        self
    }

    fn as_op_mut(&mut self) -> &mut dyn Op {
        self
    }
}
