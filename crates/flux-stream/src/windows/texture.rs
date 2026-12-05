//! GPU frames: [`Surface`] (the contract's `platform_surface::Surface` on Windows), NV12 in a
//! pool that keeps capture and conversion from allocating per frame.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use windows::Win32::Graphics::Direct3D11::{
    ID3D11Texture2D, D3D11_BIND_FLAG, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
    D3D11_FORMAT_SUPPORT_SHADER_SAMPLE, D3D11_RESOURCE_MISC_FLAG, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC,
};

use super::device::{Ctx, Gpu};
use crate::{Result, StreamError};

/// Pixel layout of a texture the video processor reads or writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SurfaceFormat {
    /// 4:2:0 YCbCr, BT.709 limited range: what every hardware encoder takes natively.
    Nv12,
    /// 8-bit BGRA, sRGB: the desktop's own format.
    Bgra,
}

impl SurfaceFormat {
    pub(crate) fn dxgi(self) -> DXGI_FORMAT {
        match self {
            SurfaceFormat::Nv12 => DXGI_FORMAT_NV12,
            SurfaceFormat::Bgra => DXGI_FORMAT_B8G8R8A8_UNORM,
        }
    }
}

/// A frame on the GPU: an NV12 `ID3D11Texture2D` on the backend's shared D3D11 device. Cloning
/// is cheap and shares the texture, which goes back to its pool when the last clone drops and is
/// never written while any clone is alive.
#[derive(Clone)]
pub struct Surface(Arc<Inner>);

struct Inner {
    texture: ID3D11Texture2D,
    home: Arc<TexturePool>,
}

// SAFETY: D3D11 resources are free-threaded COM objects (thread-safe reference counting); the
// texture is only used through the multithread-protected shared device.
unsafe impl Send for Inner {}
// SAFETY: as above; `Inner` has no interior mutability of its own.
unsafe impl Sync for Inner {}

impl Drop for Inner {
    fn drop(&mut self) {
        self.home.give_back(self.texture.clone());
    }
}

impl Surface {
    /// The texture. Read it, don't write it: other clones of this surface may be in flight.
    pub fn texture(&self) -> &ID3D11Texture2D {
        &self.0.texture
    }

    pub fn size(&self) -> (u32, u32) {
        let desc = &self.0.home.desc;
        (desc.Width, desc.Height)
    }
}

pub(crate) fn texture_desc(texture: &ID3D11Texture2D) -> D3D11_TEXTURE2D_DESC {
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    // SAFETY: fills a caller-owned struct from a live texture.
    unsafe { texture.GetDesc(&mut desc) };
    desc
}

/// Same-size NV12 textures handed out as [`Surface`]s and taken back when they drop.
pub(crate) struct TexturePool {
    gpu: Arc<Gpu>,
    desc: D3D11_TEXTURE2D_DESC,
    free: Mutex<Vec<ID3D11Texture2D>>,
    created: AtomicUsize,
    max: usize,
}

// SAFETY: the textures are free-threaded D3D11 resources and the free list is behind a Mutex;
// `Gpu` is Send + Sync.
unsafe impl Send for TexturePool {}
// SAFETY: as above.
unsafe impl Sync for TexturePool {}

impl TexturePool {
    /// Render-target textures (the video processor's output) of one size, at most `max` alive
    /// at once.
    pub(crate) fn new(gpu: &Arc<Gpu>, size: (u32, u32), max: usize) -> Result<Arc<Self>> {
        let mut bind = D3D11_BIND_RENDER_TARGET.0 as u32;
        // NVENC and some MFTs read NV12 through shader views; add the flag where it's legal.
        // SAFETY: plain capability query on the live device.
        let support = unsafe { gpu.device.CheckFormatSupport(DXGI_FORMAT_NV12) }.unwrap_or(0);
        if support & D3D11_FORMAT_SUPPORT_SHADER_SAMPLE.0 as u32 != 0 {
            bind |= D3D11_BIND_SHADER_RESOURCE.0 as u32;
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: size.0,
            Height: size.1,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: bind,
            CPUAccessFlags: 0,
            MiscFlags: D3D11_RESOURCE_MISC_FLAG(0).0 as u32,
        };
        let mut pool = Self {
            gpu: gpu.clone(),
            desc,
            free: Mutex::new(Vec::new()),
            created: AtomicUsize::new(0),
            max,
        };
        // Allocate one up front so a bad size or format fails here, not on the first frame. A
        // driver that reports shader sampling of NV12 but refuses the bind gets the plain
        // render-target texture the video processor needs.
        let first = match pool.allocate() {
            Ok(t) => t,
            Err(_) if bind & D3D11_BIND_SHADER_RESOURCE.0 as u32 != 0 => {
                pool.desc.BindFlags = D3D11_BIND_RENDER_TARGET.0 as u32;
                pool.allocate()?
            }
            Err(e) => return Err(e),
        };
        pool.give_back(first);
        Ok(Arc::new(pool))
    }

    /// A texture no clone of any surface is using, or `None` when all `max` are still held
    /// downstream (the caller counts that frame as dropped rather than overwrite one).
    pub(crate) fn take(self: &Arc<Self>) -> Result<Option<Surface>> {
        let reused = self
            .free
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pop();
        let texture = match reused {
            Some(t) => t,
            None if self.created.load(Ordering::Relaxed) < self.max => self.allocate()?,
            None => return Ok(None),
        };
        Ok(Some(Surface(Arc::new(Inner {
            texture,
            home: self.clone(),
        }))))
    }

    fn allocate(&self) -> Result<ID3D11Texture2D> {
        let mut texture = None;
        // SAFETY: valid descriptor and out-pointer; no initial data.
        unsafe {
            self.gpu
                .device
                .CreateTexture2D(&self.desc, None, Some(&mut texture))
        }
        .ctx("CreateTexture2D (frame pool)")?;
        self.created.fetch_add(1, Ordering::Relaxed);
        texture.ok_or_else(|| StreamError::Platform("CreateTexture2D returned nothing".into()))
    }

    fn give_back(&self, texture: ID3D11Texture2D) {
        self.free
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(texture);
    }
}

/// A plain GPU texture (not pooled) for scratch copies.
pub(crate) fn create_texture(
    gpu: &Gpu,
    size: (u32, u32),
    format: DXGI_FORMAT,
    bind: D3D11_BIND_FLAG,
    misc: D3D11_RESOURCE_MISC_FLAG,
) -> Result<ID3D11Texture2D> {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: size.0,
        Height: size.1,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: bind.0 as u32,
        CPUAccessFlags: 0,
        MiscFlags: misc.0 as u32,
    };
    let mut texture = None;
    // SAFETY: valid descriptor and out-pointer; no initial data.
    unsafe { gpu.device.CreateTexture2D(&desc, None, Some(&mut texture)) }
        .ctx("CreateTexture2D")?;
    texture.ok_or_else(|| StreamError::Platform("CreateTexture2D returned nothing".into()))
}
