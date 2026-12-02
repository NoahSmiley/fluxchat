//! Flush-to-zero for the audio thread.
//!
//! Recurrent models and IIR filters decay into subnormal floats during
//! silence, which costs 10-100x per operation on x86. Real-time audio code
//! sets FTZ/DAZ for the duration of the callback; this guard does that and
//! restores the previous mode on drop so it never leaks into other code.

pub struct FlushDenormals {
    #[allow(dead_code)]
    saved: u64,
}

impl FlushDenormals {
    #[inline]
    pub fn new() -> Self {
        Self {
            saved: unsafe { enable() },
        }
    }
}

impl Default for FlushDenormals {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for FlushDenormals {
    #[inline]
    fn drop(&mut self) {
        unsafe { restore(self.saved) }
    }
}

#[cfg(target_arch = "aarch64")]
unsafe fn enable() -> u64 {
    let fpcr: u64;
    std::arch::asm!("mrs {}, fpcr", out(reg) fpcr, options(nomem, nostack, preserves_flags));
    let new = fpcr | (1 << 24); // FZ
    std::arch::asm!("msr fpcr, {}", in(reg) new, options(nomem, nostack, preserves_flags));
    fpcr
}

#[cfg(target_arch = "aarch64")]
unsafe fn restore(saved: u64) {
    std::arch::asm!("msr fpcr, {}", in(reg) saved, options(nomem, nostack, preserves_flags));
}

#[cfg(target_arch = "x86_64")]
unsafe fn enable() -> u64 {
    let mut csr: u32 = 0;
    std::arch::asm!("stmxcsr [{}]", in(reg) &mut csr, options(nostack, preserves_flags));
    let new = csr | 0x8040; // FTZ | DAZ
    std::arch::asm!("ldmxcsr [{}]", in(reg) &new, options(nostack, preserves_flags));
    csr as u64
}

#[cfg(target_arch = "x86_64")]
unsafe fn restore(saved: u64) {
    let csr = saved as u32;
    std::arch::asm!("ldmxcsr [{}]", in(reg) &csr, options(nostack, preserves_flags));
}

#[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
unsafe fn enable() -> u64 {
    0
}

#[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
unsafe fn restore(_saved: u64) {}
