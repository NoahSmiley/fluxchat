//! Frames on the GPU: retained, IOSurface-backed `CVPixelBuffer`s.

use super::cf::Dict;
use super::ffi::*;
use crate::{Result, StreamError};

/// A retained, IOSurface-backed `CVPixelBufferRef`. Cloning retains it again; the pixels are
/// never copied.
pub struct Surface {
    pb: CVPixelBufferRef,
}

// SAFETY: a CVPixelBuffer is reference counted with thread-safe retain/release, and the
// backend never writes to one after handing it out: capture and encoding only read it.
unsafe impl Send for Surface {}
unsafe impl Sync for Surface {}

impl Surface {
    /// Retains a pixel buffer the caller does not own.
    ///
    /// # Safety
    /// `pb` must be a valid CVPixelBuffer.
    pub unsafe fn retain(pb: CVPixelBufferRef) -> Surface {
        CFRetain(pb as CFTypeRef);
        Surface { pb }
    }

    /// The `CVPixelBufferRef`, valid while this surface lives.
    pub fn as_ptr(&self) -> CVPixelBufferRef {
        self.pb
    }

    pub fn width(&self) -> u32 {
        // SAFETY: pb is a valid pixel buffer for our lifetime.
        unsafe { CVPixelBufferGetWidth(self.pb) as u32 }
    }

    pub fn height(&self) -> u32 {
        // SAFETY: as above.
        unsafe { CVPixelBufferGetHeight(self.pb) as u32 }
    }

    /// The CoreVideo pixel format (`'420v'`, `'BGRA'`, ...).
    pub fn pixel_format(&self) -> u32 {
        // SAFETY: as above.
        unsafe { CVPixelBufferGetPixelFormatType(self.pb) }
    }

    pub fn is_iosurface(&self) -> bool {
        // SAFETY: as above.
        unsafe { !CVPixelBufferGetIOSurface(self.pb).is_null() }
    }

    /// Maps the pixels for writing. Only for a buffer nobody else holds yet (the encoder probe,
    /// filling a buffer fresh from its pool).
    pub fn write(&mut self) -> Mapped<'_> {
        // SAFETY: a read-write lock on our buffer; unlocked by Mapped's drop.
        unsafe { CVPixelBufferLockBaseAddress(self.pb, 0) };
        Mapped { surface: self }
    }
}

impl Clone for Surface {
    fn clone(&self) -> Self {
        // SAFETY: pb is valid; the clone owns its own reference.
        unsafe { Surface::retain(self.pb) }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        // SAFETY: we own one reference.
        unsafe { CFRelease(self.pb as CFTypeRef) }
    }
}

/// A locked NV12 pixel buffer's planes.
pub struct Mapped<'a> {
    surface: &'a Surface,
}

impl Mapped<'_> {
    /// Plane `i` (0 luma, 1 chroma) and its stride.
    pub fn plane_mut(&mut self, i: usize) -> (&mut [u8], usize) {
        // SAFETY: the buffer is locked for writing, so its base address is stable; the slice
        // covers exactly the plane's rows and is the only one (`&mut self`).
        unsafe {
            let pb = self.surface.pb;
            let stride = CVPixelBufferGetBytesPerRowOfPlane(pb, i);
            let rows = CVPixelBufferGetHeightOfPlane(pb, i);
            let base = CVPixelBufferGetBaseAddressOfPlane(pb, i) as *mut u8;
            (std::slice::from_raw_parts_mut(base, stride * rows), stride)
        }
    }
}

impl Drop for Mapped<'_> {
    fn drop(&mut self) {
        // SAFETY: balances the lock taken when this was created.
        unsafe { CVPixelBufferUnlockBaseAddress(self.surface.pb, 0) };
    }
}

/// A pool of IOSurface-backed NV12 (video range) buffers, BT.709.
pub struct Pool(CVPixelBufferPoolRef);

// SAFETY: CVPixelBufferPool is thread-safe.
unsafe impl Send for Pool {}
unsafe impl Sync for Pool {}

impl Pool {
    pub fn nv12(width: u32, height: u32, min_buffers: u32) -> Result<Pool> {
        let mut attrs = Dict::new();
        let iosurface = Dict::new();
        // SAFETY: the keys are CoreVideo's constants.
        unsafe {
            attrs
                .set_i64(
                    kCVPixelBufferPixelFormatTypeKey,
                    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange as i64,
                )
                .set_i64(kCVPixelBufferWidthKey, width as i64)
                .set_i64(kCVPixelBufferHeightKey, height as i64)
                .set(kCVPixelBufferIOSurfacePropertiesKey, iosurface.as_ptr())
                .set_bool(kCVPixelBufferMetalCompatibilityKey, true);
        }
        let mut pool_attrs = Dict::new();
        // SAFETY: as above.
        unsafe {
            pool_attrs.set_i64(kCVPixelBufferPoolMinimumBufferCountKey, min_buffers as i64);
        }
        let mut pool = std::ptr::null_mut();
        // SAFETY: valid dictionaries; the pool comes back +1.
        let r = unsafe {
            CVPixelBufferPoolCreate(
                kCFAllocatorDefault,
                pool_attrs.as_ptr(),
                attrs.as_ptr(),
                &mut pool,
            )
        };
        if r != 0 || pool.is_null() {
            return Err(StreamError::Platform(format!(
                "CVPixelBufferPoolCreate failed ({r})"
            )));
        }
        Ok(Pool(pool))
    }

    /// A buffer from the pool, tagged BT.709 video range.
    pub fn get(&self) -> Result<Surface> {
        let mut pb = std::ptr::null_mut();
        // SAFETY: the pool is valid; the buffer comes back +1.
        let r = unsafe { CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, self.0, &mut pb) };
        if r != 0 || pb.is_null() {
            return Err(StreamError::Platform(format!(
                "CVPixelBufferPoolCreatePixelBuffer failed ({r})"
            )));
        }
        // Tagged BT.709 so the encoder writes matching colour information.
        // SAFETY: CoreVideo constants on the buffer we now own (+1).
        unsafe {
            for (key, value) in [
                (
                    kCVImageBufferYCbCrMatrixKey,
                    kCVImageBufferYCbCrMatrix_ITU_R_709_2,
                ),
                (
                    kCVImageBufferColorPrimariesKey,
                    kCVImageBufferColorPrimaries_ITU_R_709_2,
                ),
                (
                    kCVImageBufferTransferFunctionKey,
                    kCVImageBufferTransferFunction_ITU_R_709_2,
                ),
            ] {
                CVBufferSetAttachment(pb, key, value, kCVAttachmentMode_ShouldPropagate);
            }
        }
        Ok(Surface { pb })
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        // SAFETY: we own the pool.
        unsafe { CFRelease(self.0 as CFTypeRef) }
    }
}
