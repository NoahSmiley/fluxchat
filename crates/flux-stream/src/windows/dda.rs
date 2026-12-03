//! DXGI Desktop Duplication: the monitor fallback where Windows.Graphics.Capture isn't
//! available (Windows 10 before 1803, or WGC failing on a given system).
//!
//! The duplicated image doesn't include the cursor, so it is drawn in with GDI on a
//! GDI-compatible copy of the frame (GPU texture, no CPU copy of the frame). Rotated monitors
//! arrive in scan-out orientation and are turned upright by the video processor.

use std::sync::Arc;
use std::time::Duration;

use windows::core::Interface;
use windows::Win32::Foundation::{E_ACCESSDENIED, RECT};
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Texture2D, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
    D3D11_RESOURCE_MISC_FLAG, D3D11_RESOURCE_MISC_GDI_COMPATIBLE,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION, DXGI_MODE_ROTATION_ROTATE180,
    DXGI_MODE_ROTATION_ROTATE270, DXGI_MODE_ROTATION_ROTATE90,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIOutput, IDXGIOutput1, IDXGIOutput5, IDXGIOutputDuplication, IDXGIResource, IDXGISurface1,
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DrawIconEx, GetCursorInfo, GetSystemMetrics, CURSORINFO, CURSOR_SHOWING, DI_NORMAL, HICON,
    SM_CXCURSOR, SM_CYCURSOR,
};

use super::capture::{Next, Source, SourceFrame};
use super::clock;
use super::convert::Rotation;
use super::device::{Ctx, Gpu};
use super::texture::{create_texture, texture_desc};
use crate::{Result, StreamError};

/// How often a new desktop image is looked for while none is ready.
const POLL: Duration = Duration::from_millis(1);

pub(crate) struct DdaSource {
    gpu: Arc<Gpu>,
    output: IDXGIOutput1,
    dup: Option<IDXGIOutputDuplication>,
    rotation: DXGI_MODE_ROTATION,
    /// The last desktop image, clean (no cursor).
    clean: Option<ID3D11Texture2D>,
    /// What is handed on: `clean` plus the cursor.
    composed: Option<ID3D11Texture2D>,
    cursor: bool,
    pointer_visible: bool,
    /// Top-left of the pointer shape, in the output's desktop coordinates.
    pointer: (i32, i32),
}

impl DdaSource {
    /// Duplicates the output named `device` (`\\.\DISPLAY1`). It must be driven by the shared
    /// device's adapter: Desktop Duplication can't cross GPUs.
    pub(crate) fn open(
        gpu: &Arc<Gpu>,
        device: &str,
        cursor: bool,
        notes: &mut Vec<String>,
    ) -> Result<Self> {
        let mut index = 0;
        let output = loop {
            // SAFETY: enumeration on the live adapter; ends with DXGI_ERROR_NOT_FOUND.
            let Ok(output) = (unsafe { gpu.adapter.EnumOutputs(index) }) else {
                return Err(StreamError::Platform(format!(
                    "{device} isn't connected to {} (Desktop Duplication can't capture a monitor on another GPU)",
                    gpu.adapter_name
                )));
            };
            // SAFETY: plain getter on a live output.
            let desc = unsafe { output.GetDesc() }.ctx("IDXGIOutput::GetDesc")?;
            let len = desc.DeviceName.iter().position(|&c| c == 0).unwrap_or(32);
            if String::from_utf16_lossy(&desc.DeviceName[..len]) == device {
                break output;
            }
            index += 1;
        };
        let output: IDXGIOutput1 = output.cast().ctx("IDXGIOutput1")?;
        let mut source = Self {
            gpu: gpu.clone(),
            output,
            dup: None,
            rotation: DXGI_MODE_ROTATION::default(),
            clean: None,
            composed: None,
            cursor,
            pointer_visible: false,
            pointer: (0, 0),
        };
        source.duplicate()?;
        notes.push(
            "capture: DXGI Desktop Duplication (Windows.Graphics.Capture unavailable)".into(),
        );
        Ok(source)
    }

    pub(crate) fn native_size(&self) -> (u32, u32) {
        let Some(dup) = &self.dup else { return (2, 2) };
        // SAFETY: plain getter on a live duplication.
        let desc = unsafe { dup.GetDesc() };
        let (w, h) = (desc.ModeDesc.Width, desc.ModeDesc.Height);
        // ModeDesc is the scan-out mode; the desktop is turned for 90/270.
        if self.rotation == DXGI_MODE_ROTATION_ROTATE90
            || self.rotation == DXGI_MODE_ROTATION_ROTATE270
        {
            (h.max(2), w.max(2))
        } else {
            (w.max(2), h.max(2))
        }
    }

    fn duplicate(&mut self) -> Result<()> {
        let output: IDXGIOutput = self.output.cast().ctx("IDXGIOutput")?;
        // SAFETY: duplication of a live output on the shared device. DuplicateOutput1 (Windows
        // 10 1703+) is the one a per-monitor-DPI-aware process like Flux is allowed to call; the
        // original is the fallback when it's missing or fails for another reason than access
        // (the secure desktop, which the original would hit too).
        let dup = unsafe {
            let first = match output.cast::<IDXGIOutput5>() {
                Ok(o5) => o5.DuplicateOutput1(&self.gpu.device, 0, &[DXGI_FORMAT_B8G8R8A8_UNORM]),
                Err(e) => Err(e),
            };
            match first {
                Err(e) if e.code() != E_ACCESSDENIED => {
                    self.output.DuplicateOutput(&self.gpu.device)
                }
                other => other,
            }
        }
        .map_err(|e| {
            if e.code() == E_ACCESSDENIED {
                StreamError::PermissionDenied
            } else {
                StreamError::Platform(format!("DuplicateOutput: {e}"))
            }
        })?;
        // SAFETY: plain getter on the duplication just made.
        self.rotation = unsafe { dup.GetDesc() }.Rotation;
        self.dup = Some(dup);
        Ok(())
    }

    fn rotation(&self) -> Rotation {
        match self.rotation {
            DXGI_MODE_ROTATION_ROTATE90 => Rotation::Cw90,
            DXGI_MODE_ROTATION_ROTATE180 => Rotation::Cw180,
            DXGI_MODE_ROTATION_ROTATE270 => Rotation::Cw270,
            _ => Rotation::Identity,
        }
    }

    /// Copies the new desktop image into `clean` (GPU to GPU), making textures on first use.
    fn take_image(&mut self, resource: &IDXGIResource) -> Result<()> {
        let texture: ID3D11Texture2D = resource.cast().ctx("desktop image texture")?;
        let desc = texture_desc(&texture);
        let size_ok = self.clean.as_ref().is_some_and(|t| {
            let d = texture_desc(t);
            d.Width == desc.Width && d.Height == desc.Height
        });
        if !size_ok {
            let size = (desc.Width, desc.Height);
            self.clean = Some(create_texture(
                &self.gpu,
                size,
                desc.Format,
                D3D11_BIND_SHADER_RESOURCE,
                D3D11_RESOURCE_MISC_FLAG(0),
            )?);
            self.composed = Some(create_texture(
                &self.gpu,
                size,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE,
                D3D11_RESOURCE_MISC_GDI_COMPATIBLE,
            )?);
        }
        // SAFETY: same size and format on the shared device; the desktop image stays valid until
        // ReleaseFrame, which the caller does after this returns.
        unsafe {
            self.gpu
                .context
                .CopyResource(self.clean.as_ref().expect("made above"), &texture)
        };
        Ok(())
    }

    /// `composed` = `clean` + the cursor, drawn by GDI into the GDI-compatible texture.
    fn compose(&self) -> Result<()> {
        let (Some(clean), Some(composed)) = (&self.clean, &self.composed) else {
            return Ok(());
        };
        let _lock = self.gpu.lock();
        // SAFETY: same size, both on the shared device.
        unsafe { self.gpu.context.CopyResource(composed, clean) };
        if !(self.cursor && self.pointer_visible) {
            return Ok(());
        }
        let mut info = CURSORINFO {
            cbSize: std::mem::size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: cbSize is set; the struct is a valid out-pointer.
        if unsafe { GetCursorInfo(&mut info) }.is_err() || info.flags.0 & CURSOR_SHOWING.0 == 0 {
            return Ok(());
        }
        let desc = texture_desc(composed);
        let (x, y) = self.pointer_in_image(desc.Width as i32, desc.Height as i32);
        let surface: IDXGISurface1 = composed.cast().ctx("IDXGISurface1")?;
        // SAFETY: the texture is GDI-compatible BGRA and not bound anywhere; the DC is released
        // before anything else touches the texture. DrawIconEx only reads the cursor.
        unsafe {
            let hdc = surface.GetDC(false).ctx("IDXGISurface1::GetDC")?;
            let _ = DrawIconEx(hdc, x, y, HICON(info.hCursor.0), 0, 0, 0, None, DI_NORMAL);
            surface.ReleaseDC(None).ctx("IDXGISurface1::ReleaseDC")?;
        }
        Ok(())
    }

    /// The pointer's top-left in image (scan-out) coordinates. For rotated monitors the cursor
    /// box lands where it should; the glyph itself is drawn unrotated.
    fn pointer_in_image(&self, img_w: i32, img_h: i32) -> (i32, i32) {
        let (x, y) = self.pointer;
        // SAFETY: plain metric queries.
        let (cw, ch) = unsafe { (GetSystemMetrics(SM_CXCURSOR), GetSystemMetrics(SM_CYCURSOR)) };
        match self.rotation {
            // Desktop is the image turned 90 clockwise: desktop width = image height.
            DXGI_MODE_ROTATION_ROTATE90 => (y, img_h - x - cw),
            DXGI_MODE_ROTATION_ROTATE180 => (img_w - x - cw, img_h - y - ch),
            DXGI_MODE_ROTATION_ROTATE270 => (img_w - y - ch, x),
            _ => (x, y),
        }
    }
}

impl Source for DdaSource {
    fn next(
        &mut self,
        timeout: Duration,
        deliver: &mut dyn FnMut(SourceFrame<'_>),
    ) -> Result<Next> {
        let Some(dup) = self.dup.clone() else {
            // Lost (mode change, secure desktop): try again, without spinning.
            std::thread::sleep(timeout.min(Duration::from_millis(100)));
            let _ = self.duplicate();
            return Ok(Next::Timeout);
        };
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        // Polled, never a blocking wait: AcquireNextFrame holds the shared device's multithread
        // lock while it waits, which stalls every encoder session on the device (NVENC encodes
        // went from 6 ms to 25 ms at 5120x1440, dropping half the frames). The poll costs at
        // most POLL of extra latency.
        let deadline = std::time::Instant::now() + timeout;
        let acquired = loop {
            // SAFETY: valid out-pointers; a successful acquire is always paired with
            // ReleaseFrame.
            match unsafe { dup.AcquireNextFrame(0, &mut info, &mut resource) } {
                Err(e)
                    if e.code() == DXGI_ERROR_WAIT_TIMEOUT
                        && std::time::Instant::now() < deadline =>
                {
                    std::thread::sleep(POLL);
                }
                other => break other,
            }
        };
        match acquired {
            Ok(()) => {}
            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(Next::Timeout),
            Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                self.dup = None;
                return Ok(Next::Timeout);
            }
            Err(e) => return Err(StreamError::Platform(format!("AcquireNextFrame: {e}"))),
        }
        let new_image = info.LastPresentTime != 0;
        let pointer_moved = info.LastMouseUpdateTime != 0;
        let taken = match (&resource, new_image) {
            (Some(r), true) => self.take_image(r),
            _ => Ok(()),
        };
        if pointer_moved {
            self.pointer_visible = info.PointerPosition.Visible.as_bool();
            self.pointer = (
                info.PointerPosition.Position.x,
                info.PointerPosition.Position.y,
            );
        }
        drop(resource);
        // SAFETY: pairs with the successful AcquireNextFrame above.
        let _ = unsafe { dup.ReleaseFrame() };
        taken?;

        if self.clean.is_none() || !(new_image || (pointer_moved && self.cursor)) {
            return Ok(Next::Timeout);
        }
        self.compose()?;
        let composed = self.composed.clone().expect("made with clean");
        let desc = texture_desc(&composed);
        let when = if new_image {
            info.LastPresentTime
        } else {
            info.LastMouseUpdateTime
        };
        deliver(SourceFrame {
            texture: &composed,
            content: RECT {
                left: 0,
                top: 0,
                right: desc.Width as i32,
                bottom: desc.Height as i32,
            },
            rotation: self.rotation(),
            timestamp_us: clock::qpc_ticks_to_us(when),
        });
        Ok(Next::Frame)
    }
}
