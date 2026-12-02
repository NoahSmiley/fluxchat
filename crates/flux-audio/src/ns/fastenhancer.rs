//! FastEnhancer-M (48 kHz, MIT) through the vendored faster-enhancer.c
//! int8 runtime (MIT), with the quantized weights embedded in the binary.
//!
//! The C engine keeps per-call scratch in file-static buffers, so all calls
//! go through one process-wide lock (uncontended in normal use: there is
//! one capture pipeline). `csrc/flux_fe_shim.c` gives each instance its own
//! recurrent/STFT state on top of the shared read-only weights.

use std::ffi::{c_char, c_int, c_void, CStr};
use std::ptr::NonNull;
use std::sync::{Mutex, MutexGuard, OnceLock};

use super::{NativeModel, NsError, NsModel};

extern "C" {
    fn flux_fe_load(blob: *const c_void, size: c_int) -> c_int;
    fn flux_fe_tier_name() -> *const c_char;
    fn flux_fe_state_new() -> *mut c_void;
    fn flux_fe_state_free(state: *mut c_void);
    fn flux_fe_state_reset(state: *mut c_void);
    fn flux_fe_process(state: *mut c_void, input: *const f32, output: *mut f32);
    fn flux_fe_frame_size() -> c_int;
    fn flux_fe_cache_len() -> c_int;
}

const BLOB_LEN: usize = include_bytes!("../../vendor/faster-enhancer/weights/fe.q8").len();

/// The engine references fp32 tensors inside the blob zero-copy, so keep it
/// 64-byte aligned like a heap allocation from the C side would be.
#[repr(C, align(64))]
struct Aligned([u8; BLOB_LEN]);

static WEIGHTS: Aligned = Aligned(*include_bytes!(
    "../../vendor/faster-enhancer/weights/fe.q8"
));
static LOCK: Mutex<()> = Mutex::new(());
static LOADED: OnceLock<c_int> = OnceLock::new();

fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Name of the int8 GEMM tier picked for this CPU (e.g. "i8mm", "dotprod").
pub fn tier_name() -> String {
    let _g = lock();
    unsafe { CStr::from_ptr(flux_fe_tier_name()) }
        .to_string_lossy()
        .into_owned()
}

pub struct FastEnhancer {
    state: NonNull<c_void>,
    hop: usize,
    latency: usize,
}

// SAFETY: the C state is plain heap memory owned by this value; every call
// that touches it (or the engine's static scratch) holds `LOCK`.
unsafe impl Send for FastEnhancer {}

impl FastEnhancer {
    pub fn new() -> Result<Self, NsError> {
        let rc = *LOADED.get_or_init(|| {
            let _g = lock();
            unsafe { flux_fe_load(WEIGHTS.0.as_ptr().cast(), BLOB_LEN as c_int) }
        });
        if rc != 0 {
            return Err(NsError::Load {
                model: "FastEnhancer",
                message: format!("engine init failed ({rc}); this CPU lacks a supported SIMD tier"),
            });
        }
        let _g = lock();
        let state = NonNull::new(unsafe { flux_fe_state_new() }).ok_or(NsError::Load {
            model: "FastEnhancer",
            message: "state allocation failed".into(),
        })?;
        let (hop, latency) =
            unsafe { (flux_fe_frame_size() as usize, flux_fe_cache_len() as usize) };
        Ok(Self {
            state,
            hop,
            latency,
        })
    }
}

impl Drop for FastEnhancer {
    fn drop(&mut self) {
        let _g = lock();
        unsafe { flux_fe_state_free(self.state.as_ptr()) }
    }
}

impl NativeModel for FastEnhancer {
    fn model(&self) -> NsModel {
        NsModel::FastEnhancer
    }

    fn sample_rate(&self) -> u32 {
        48_000
    }

    fn hop_size(&self) -> usize {
        self.hop
    }

    /// The streaming STFT's fixed alignment delay (n_fft - hop = 704).
    fn latency(&self) -> usize {
        self.latency
    }

    fn process_hop(&mut self, input: &[f32], output: &mut [f32]) {
        debug_assert_eq!(input.len(), self.hop);
        debug_assert_eq!(output.len(), self.hop);
        let _g = lock();
        unsafe { flux_fe_process(self.state.as_ptr(), input.as_ptr(), output.as_mut_ptr()) }
    }

    fn reset(&mut self) {
        let _g = lock();
        unsafe { flux_fe_state_reset(self.state.as_ptr()) }
    }
}
