//! GPU frames: [`Surface`] (the contract's `platform_surface::Surface` on Windows) and the
//! texture pools that keep capture and conversion from allocating per frame.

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

use super::device::{gpu, Ctx, Gpu};
use crate::{Result, StreamError};

/// Pixel layout of a [`Surface`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SurfaceFormat {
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

    fn from_dxgi(format: DXGI_FORMAT) -> Option<Self> {
        match format {
            DXGI_FORMAT_NV12 => Some(SurfaceFormat::Nv12),
            DXGI_FORMAT_B8G8R8A8_UNORM => Some(SurfaceFormat::Bgra),
            _ => None,
        }
    }
}

/// A frame on the GPU: an `ID3D11Texture2D` on the backend's shared D3D11 device
/// ([`super::d3d11_device`]). Cloning is cheap and shares the texture; a pooled texture goes back
/// to its pool when the last clone drops, and is never written while any clone is alive.
#[derive(Clone)]
pub struct Surface(Arc<Inner>);

struct Inner {
    texture: ID3D11Texture2D,
    format: SurfaceFormat,
    width: u32,
    height: u32,
    home: Option<Arc<TexturePool>>,
}

// SAFETY: D3D11 resources are free-threaded COM objects (thread-safe reference counting); the
// texture is only used through the multithread-protected shared device.
unsafe impl Send for Inner {}
// SAFETY: as above; `Inner` has no interior mutability of its own.
unsafe impl Sync for Inner {}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(pool) = self.home.take() {
            pool.give_back(self.texture.clone());
        }
    }
}

impl Surface {
    /// The texture. Read it, don't write it: other clones of this surface may be in flight.
    pub fn texture(&self) -> &ID3D11Texture2D {
        &self.0.texture
    }

    pub fn format(&self) -> SurfaceFormat {
        self.0.format
    }

    pub fn size(&self) -> (u32, u32) {
        (self.0.width, self.0.height)
    }

    /// Wraps a texture made by someone else (a test source, an effect) on the shared device.
    /// It must be NV12 or B8G8R8A8_UNORM, single-sampled, one mip level and array slice.
    pub fn from_texture(texture: ID3D11Texture2D) -> Result<Self> {
        let desc = texture_desc(&texture);
        let format = SurfaceFormat::from_dxgi(desc.Format).ok_or_else(|| {
            StreamError::Platform(format!("unsupported surface format {:?}", desc.Format))
        })?;
        Ok(Self(Arc::new(Inner {
            texture,
            format,
            width: desc.Width,
            height: desc.Height,
            home: None,
        })))
    }
}

pub(crate) fn texture_desc(texture: &ID3D11Texture2D) -> D3D11_TEXTURE2D_DESC {
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    // SAFETY: fills a caller-owned struct from a live texture.
    unsafe { texture.GetDesc(&mut desc) };
    desc
}

/// Same-size textures handed out as [`Surface`]s and taken back when they drop.
pub(crate) struct TexturePool {
    gpu: Arc<Gpu>,
    desc: D3D11_TEXTURE2D_DESC,
    format: SurfaceFormat,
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
    /// Render-target textures (the video processor's output) of one size and format, at most
    /// `max` alive at once.
    pub(crate) fn new(
        gpu: &Arc<Gpu>,
        size: (u32, u32),
        format: SurfaceFormat,
        max: usize,
    ) -> Result<Arc<Self>> {
        let mut bind = D3D11_BIND_RENDER_TARGET.0 as u32;
        // NVENC and some MFTs read NV12 through shader views; add the flag where it's legal.
        // SAFETY: plain capability query on the live device.
        let support = unsafe { gpu.device.CheckFormatSupport(format.dxgi()) }.unwrap_or(0);
        if support & D3D11_FORMAT_SUPPORT_SHADER_SAMPLE.0 as u32 != 0
            || format == SurfaceFormat::Bgra
        {
            bind |= D3D11_BIND_SHADER_RESOURCE.0 as u32;
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: size.0,
            Height: size.1,
            MipLevels: 1,
            ArraySize: 1,
            Format: format.dxgi(),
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
            format,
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
            format: self.format,
            width: self.desc.Width,
            height: self.desc.Height,
            home: Some(self.clone()),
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

/// The shared device, for callers that make their own textures to wrap with
/// [`Surface::from_texture`].
pub(crate) fn shared_device() -> Result<windows::Win32::Graphics::Direct3D11::ID3D11Device> {
    Ok(gpu()?.device.clone())
}
