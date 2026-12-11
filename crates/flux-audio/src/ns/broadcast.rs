//! tract's broadcasting element-wise Add, Sub, Mul and Max on f32 (a tensor
//! with a per-row, per-column or single value: DPDFNet's layer norms and
//! ReLUs, 71 nodes), run as plain loops over contiguous rows. tract runs them
//! through ndarray's generic broadcast iteration, a closure call per element:
//! on x86-64 they were a third of the model's time once its GRUs ran
//! natively. Each loop applies the same scalar operation to the same
//! operands, so the output is the same; it is still checked on the computer
//! it runs on, zero signs, infinities and subnormals included, before a node
//! is swapped.

use std::borrow::Cow;

use tract_onnx::prelude::*;
use tract_onnx::tract_core::internal::{EvalOp, Op, TypedOp};
use tract_onnx::tract_core::ops::binary::TypedBinOp;
use tract_onnx::tract_core::ops::math;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Add,
    Sub,
    Mul,
    Max,
}

/// `c = a op b`, `b` (or `a`) broadcast, all shapes known.
#[derive(Clone, Debug)]
pub(crate) struct Broadcast {
    kind: Kind,
    a: TVec<usize>,
    b: TVec<usize>,
    c: TVec<usize>,
    out_fact: TypedFact,
}

#[inline(always)]
fn apply<F: Fn(f32, f32) -> f32>(f: F, p: &Broadcast, a: &[f32], b: &[f32], c: &mut [f32]) {
    let rank = p.c.len();
    let inner = p.c[rank - 1];
    let sa = usize::from(p.a[rank - 1] != 1);
    let sb = usize::from(p.b[rank - 1] != 1);
    // Strides of a and b over c's outer axes (0 where broadcast).
    let mut stride_a: TVec<usize> = tvec![0; rank];
    let mut stride_b: TVec<usize> = tvec![0; rank];
    let (mut ra, mut rb) = (1, 1);
    for ax in (0..rank).rev() {
        stride_a[ax] = if p.a[ax] == 1 { 0 } else { ra };
        stride_b[ax] = if p.b[ax] == 1 { 0 } else { rb };
        ra *= p.a[ax];
        rb *= p.b[ax];
    }
    let mut index: TVec<usize> = tvec![0; rank.saturating_sub(1)];
    let (mut oa, mut ob) = (0usize, 0usize);
    for row in c.chunks_exact_mut(inner) {
        match (sa, sb) {
            (1, 1) => {
                for ((c, &x), &y) in row
                    .iter_mut()
                    .zip(&a[oa..oa + inner])
                    .zip(&b[ob..ob + inner])
                {
                    *c = f(x, y);
                }
            }
            (1, 0) => {
                let y = b[ob];
                for (c, &x) in row.iter_mut().zip(&a[oa..oa + inner]) {
                    *c = f(x, y);
                }
            }
            (0, 1) => {
                let x = a[oa];
                for (c, &y) in row.iter_mut().zip(&b[ob..ob + inner]) {
                    *c = f(x, y);
                }
            }
            _ => row.fill(f(a[oa], b[ob])),
        }
        // Next row: an odometer over the outer axes.
        for ax in (0..rank - 1).rev() {
            index[ax] += 1;
            oa += stride_a[ax];
            ob += stride_b[ax];
            if index[ax] < p.c[ax] {
                break;
            }
            oa -= stride_a[ax] * p.c[ax];
            ob -= stride_b[ax] * p.c[ax];
            index[ax] = 0;
        }
    }
}

impl Broadcast {
    fn from_node(model: &TypedModel, node: &TypedNode) -> Option<Self> {
        let op = node.op_as::<TypedBinOp>()?;
        if op.1.is_some() || node.inputs.len() != 2 {
            return None;
        }
        let mini = &op.0;
        let kind = if mini.is::<math::Add>() {
            Kind::Add
        } else if mini.is::<math::Sub>() {
            Kind::Sub
        } else if mini.is::<math::Mul>() {
            Kind::Mul
        } else if mini.is::<math::Max>() {
            Kind::Max
        } else {
            return None;
        };
        let fa = model.outlet_fact(node.inputs[0]).ok()?;
        let fb = model.outlet_fact(node.inputs[1]).ok()?;
        let out = &node.outputs[0].fact;
        if fa.datum_type != f32::datum_type()
            || fb.datum_type != f32::datum_type()
            || out.datum_type != f32::datum_type()
        {
            return None;
        }
        let a: TVec<usize> = fa.shape.as_concrete()?.into();
        let b: TVec<usize> = fb.shape.as_concrete()?.into();
        let c: TVec<usize> = out.shape.as_concrete()?.into();
        if a.len() != b.len() || a.len() != c.len() || c.is_empty() || a == b {
            return None;
        }
        let fits = |s: &[usize]| s.iter().zip(&c).all(|(&d, &e)| d == e || d == 1);
        if !fits(&a) || !fits(&b) || c.iter().product::<usize>() == 0 {
            return None;
        }
        Some(Self {
            kind,
            a,
            b,
            c,
            out_fact: out.clone(),
        })
    }

    fn run(&self, a: &[f32], b: &[f32]) -> TractResult<Tensor> {
        let mut out = Tensor::zero::<f32>(&self.c)?;
        let c = out.as_slice_mut::<f32>()?;
        match self.kind {
            Kind::Add => apply(|x, y| x + y, self, a, b, c),
            Kind::Sub => apply(|x, y| x - y, self, a, b, c),
            Kind::Mul => apply(|x, y| x * y, self, a, b, c),
            Kind::Max => apply(|x: f32, y| x.max(y), self, a, b, c),
        }
        Ok(out)
    }

    /// Replaces the broadcasting f32 Add, Sub, Mul and Max nodes of `model`
    /// whose loop gives the same results as tract's on this computer (zero
    /// signs included) for test values and the node's own constants.
    pub(crate) fn replace(model: &mut TypedModel) -> usize {
        let mut replaced = 0;
        let mut differed = 0;
        for id in 0..model.nodes().len() {
            let node = &model.nodes()[id];
            let Some(fast) = Self::from_node(model, node) else {
                continue;
            };
            let consts: [Option<Arc<Tensor>>; 2] = [0, 1].map(|i| {
                model
                    .outlet_fact(node.inputs[i])
                    .ok()
                    .and_then(|f| f.konst.clone())
            });
            let op = node.op_as::<TypedBinOp>().expect("a binary op");
            if same_as_tract(op, &fast, &consts) {
                model.nodes_mut()[id].op = Box::new(fast);
                replaced += 1;
            } else {
                differed += 1;
            }
        }
        if differed > 0 {
            log::warn!(
                "DPDFNet: {differed} broadcasting ops gave other bits as loops here; they stay"
            );
        }
        replaced
    }
}

/// Test values: ordinary ones of both signs and magnitudes, and the edge
/// cases (zeros of both signs, infinities, NaN, subnormals).
fn values(n: usize, seed: &mut u64) -> Vec<f32> {
    const SPECIAL: [f32; 8] = [
        0.0,
        -0.0,
        1.0,
        -1.0,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::NAN,
        1e-40,
    ];
    (0..n)
        .map(|i| {
            *seed ^= *seed << 13;
            *seed ^= *seed >> 7;
            *seed ^= *seed << 17;
            if i % 5 == 0 {
                SPECIAL[(*seed as usize >> 3) % SPECIAL.len()]
            } else {
                ((*seed >> 40) as f32 / (1u64 << 24) as f32 * 2.0 - 1.0)
                    * 10f32.powi((*seed % 7) as i32 - 3)
            }
        })
        .collect()
}

fn same_as_tract(op: &TypedBinOp, fast: &Broadcast, consts: &[Option<Arc<Tensor>>; 2]) -> bool {
    let mut seed = 0x853c_49e6_748f_ea9bu64;
    for _ in 0..2 {
        let input = |i: usize, shape: &[usize], seed: &mut u64| -> Option<Tensor> {
            match &consts[i] {
                Some(k) => Some((**k).clone()),
                None => Tensor::from_shape(shape, &values(shape.iter().product(), seed)).ok(),
            }
        };
        let (Some(a), Some(b)) = (input(0, &fast.a, &mut seed), input(1, &fast.b, &mut seed))
        else {
            return false;
        };
        let Ok(expected) = op.eval(tvec!(a.clone().into_tvalue(), b.clone().into_tvalue())) else {
            return false;
        };
        let (Ok(av), Ok(bv)) = (a.as_slice::<f32>(), b.as_slice::<f32>()) else {
            return false;
        };
        let Ok(got) = fast.run(av, bv) else {
            return false;
        };
        let (Ok(e), Ok(g)) = (expected[0].as_slice::<f32>(), got.as_slice::<f32>()) else {
            return false;
        };
        // Any NaN is as broken as another; every other value, bit for bit.
        if e.len() != g.len()
            || e.iter()
                .zip(g)
                .any(|(x, y)| x.to_bits() != y.to_bits() && !(x.is_nan() && y.is_nan()))
        {
            return false;
        }
    }
    true
}

impl Op for Broadcast {
    fn name(&self) -> Cow<'_, str> {
        format!("Broadcast{:?}", self.kind).into()
    }

    fn as_typed(&self) -> Option<&dyn TypedOp> {
        Some(self)
    }
}

impl EvalOp for Broadcast {
    fn is_stateless(&self) -> bool {
        true
    }

    fn eval(&self, inputs: TVec<TValue>) -> TractResult<TVec<TValue>> {
        let a = inputs[0].as_slice::<f32>()?;
        let b = inputs[1].as_slice::<f32>()?;
        Ok(tvec!(self.run(a, b)?.into_tvalue()))
    }
}

impl TypedOp for Broadcast {
    fn output_facts(&self, _inputs: &[&TypedFact]) -> TractResult<TVec<TypedFact>> {
        Ok(tvec!(self.out_fact.clone()))
    }

    fn as_op(&self) -> &dyn Op {
        self
    }

    fn as_op_mut(&mut self) -> &mut dyn Op {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tract_onnx::tract_core::internal::SpecialOps;

    /// A model with each kind of broadcast DPDFNet has (per row, per column
    /// and a single value) and each operation, and a same-shape add, which
    /// stays as it is.
    fn model() -> TypedModel {
        let mut m = TypedModel::default();
        let a = m.add_source("a", f32::fact([2, 48, 64])).unwrap();
        let row = m.add_source("row", f32::fact([2, 48, 1])).unwrap();
        let col = Tensor::from_shape(&[1, 1, 64], &[0.5f32; 64]).unwrap();
        let col = m.add_const("col", col).unwrap();
        let zero = m.add_const("zero", tensor3(&[[[0f32]]])).unwrap();
        let x = m.wire_node("sub", math::sub(), &[a, row]).unwrap()[0];
        let x = m.wire_node("mul", math::mul(), &[x, col]).unwrap()[0];
        let x = m.wire_node("add", math::add(), &[x, col]).unwrap()[0];
        let x = m.wire_node("relu", math::max(), &[x, zero]).unwrap()[0];
        let x = m.wire_node("rowmul", math::mul(), &[row, x]).unwrap()[0];
        let x = m.wire_node("same", math::add(), &[x, a]).unwrap()[0];
        m.set_output_outlets(&[x]).unwrap();
        m
    }

    fn run(m: TypedModel, a: &Tensor, row: &Tensor) -> Vec<f32> {
        let plan = m.into_runnable().unwrap();
        let inputs = tvec!(a.clone().into_tvalue(), row.clone().into_tvalue());
        let out = plan.run(inputs).unwrap();
        out[0].as_slice::<f32>().unwrap().to_vec()
    }

    #[test]
    fn broadcasting_ops_become_loops_with_the_same_bits() {
        let mut seed = 7;
        let a = Tensor::from_shape(&[2, 48, 64], &values(2 * 48 * 64, &mut seed)).unwrap();
        let row = Tensor::from_shape(&[2, 48, 1], &values(2 * 48, &mut seed)).unwrap();
        let mut fast = model();
        assert_eq!(
            Broadcast::replace(&mut fast),
            5,
            "all but the same-shape add"
        );
        let (e, g) = (run(model(), &a, &row), run(fast, &a, &row));
        assert_eq!(e.len(), g.len());
        for (x, y) in e.iter().zip(&g) {
            assert!(
                x.to_bits() == y.to_bits() || (x.is_nan() && y.is_nan()),
                "{x} != {y}"
            );
        }
    }
}
