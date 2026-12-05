//! Windows.Graphics.Capture: monitors and windows, straight off the compositor as
//! `ID3D11Texture2D`s on the shared device (Windows 10 1803+; cursor control 2004+; border
//! control and secondary windows on Windows 11).

use std::sync::Arc;
use std::time::Duration;

use windows::core::{IInspectable, Interface, Ref};
use windows::Foundation::{TimeSpan, TypedEventHandler};
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureAccess, GraphicsCaptureAccessKind,
    GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus;
use windows::Win32::Foundation::{E_ACCESSDENIED, RECT};
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;

use super::capture::{Next, Source, SourceFrame};
use crate::clock;
use super::convert::Rotation;
use super::device::{Ctx, Gpu};
use super::targets::Resolved;
use super::texture::texture_desc;
use super::thread::{Signal, WAKE_CLOSED, WAKE_FRAME};
use crate::{Result, StreamError};

/// Frame pool depth: one frame being converted while the next one lands.
const BUFFERS: i32 = 2;

/// Whether this Windows has Windows.Graphics.Capture.
pub(crate) fn supported() -> bool {
    GraphicsCaptureSession::IsSupported().unwrap_or(false)
}

pub(crate) struct WgcSource {
    device: IDirect3DDevice,
    item: GraphicsCaptureItem,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    pool_size: SizeInt32,
    signal: Arc<Signal>,
    frame_token: i64,
    closed_token: i64,
}

impl WgcSource {
    /// Starts capturing `target`. `min_interval` (Windows 11 24H2+) lets the system skip
    /// frames the stream would drop anyway. Lines describing what was and wasn't available go
    /// into `notes`.
    pub(crate) fn open(
        gpu: &Gpu,
        target: &Resolved,
        cursor: bool,
        min_interval: Option<Duration>,
        signal: Arc<Signal>,
        notes: &mut Vec<String>,
    ) -> Result<Self> {
        let dxgi: IDXGIDevice = gpu.device.cast().ctx("IDXGIDevice")?;
        // SAFETY: wraps the live DXGI device in its WinRT projection (adds a reference).
        let device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
            .ctx("CreateDirect3D11DeviceFromDXGIDevice")?
            .cast()
            .ctx("IDirect3DDevice")?;

        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .ctx("IGraphicsCaptureItemInterop")?;
        // SAFETY: the handles were resolved from live monitors/windows just before; a handle that
        // has since gone away makes the call fail, it can't be misused.
        let item: windows::core::Result<GraphicsCaptureItem> = unsafe {
            match target {
                Resolved::Monitor { monitor, .. } => interop.CreateForMonitor(*monitor),
                Resolved::Window { hwnd, .. } => interop.CreateForWindow(*hwnd),
            }
        };
        let item = item.map_err(|e| {
            if e.code() == E_ACCESSDENIED {
                StreamError::PermissionDenied
            } else {
                StreamError::Platform(format!("GraphicsCaptureItem for {}: {e}", target.info().id))
            }
        })?;

        let size = item.Size().ctx("GraphicsCaptureItem::Size")?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            BUFFERS,
            size,
        )
        .ctx("Direct3D11CaptureFramePool::CreateFreeThreaded")?;

        let wake = signal.clone();
        let frame_token = pool
            .FrameArrived(
                &TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
                    move |_: Ref<Direct3D11CaptureFramePool>, _: Ref<IInspectable>| {
                        wake.raise(WAKE_FRAME);
                        Ok(())
                    },
                ),
            )
            .ctx("FrameArrived")?;
        let wake = signal.clone();
        let closed_token = item
            .Closed(
                &TypedEventHandler::<GraphicsCaptureItem, IInspectable>::new(
                    move |_: Ref<GraphicsCaptureItem>, _: Ref<IInspectable>| {
                        wake.raise(WAKE_CLOSED);
                        Ok(())
                    },
                ),
            )
            .ctx("GraphicsCaptureItem::Closed")?;

        let session = pool
            .CreateCaptureSession(&item)
            .ctx("CreateCaptureSession")?;
        if session.SetIsCursorCaptureEnabled(cursor).is_err() && !cursor {
            notes.push("capture: the cursor can't be hidden before Windows 10 2004".into());
        }
        // No yellow border. Unpackaged apps are granted this without a prompt; the call is absent
        // before Windows 11, where the border can't be turned off.
        let borderless =
            GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless)
                .and_then(|op| op.join())
                .is_ok_and(|status| status == AppCapabilityAccessStatus::Allowed);
        if session.SetIsBorderRequired(false).is_err() || !borderless {
            notes.push(
                "capture: Windows draws a border around the captured area (Windows 10)".into(),
            );
        }
        if let Some(interval) = min_interval {
            let _ = session.SetMinUpdateInterval(TimeSpan {
                Duration: (interval.as_nanos() / 100) as i64,
            });
        }
        if matches!(target, Resolved::Window { .. }) {
            // Menus and dialogs the window opens (Windows 11 24H2+).
            let _ = session.SetIncludeSecondaryWindows(true);
        }
        session
            .StartCapture()
            .ctx("GraphicsCaptureSession::StartCapture")?;
        notes.push("capture: Windows.Graphics.Capture".into());

        Ok(Self {
            device,
            item,
            pool,
            session,
            pool_size: size,
            signal,
            frame_token,
            closed_token,
        })
    }

    pub(crate) fn native_size(&self) -> (u32, u32) {
        (
            self.pool_size.Width.max(2) as u32,
            self.pool_size.Height.max(2) as u32,
        )
    }
}

impl Source for WgcSource {
    fn next(
        &mut self,
        timeout: Duration,
        deliver: &mut dyn FnMut(SourceFrame<'_>),
    ) -> Result<Next> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if let Ok(frame) = self.pool.TryGetNextFrame() {
                let size = frame.ContentSize().ctx("ContentSize")?;
                let result = (|| -> Result<bool> {
                    if size.Width <= 0 || size.Height <= 0 {
                        return Ok(false); // minimised window
                    }
                    let surface = frame.Surface().ctx("Direct3D11CaptureFrame::Surface")?;
                    let access: IDirect3DDxgiInterfaceAccess =
                        surface.cast().ctx("IDirect3DDxgiInterfaceAccess")?;
                    // SAFETY: asks the WinRT surface for the D3D11 texture behind it (adds a
                    // reference); the frame stays open until after `deliver` returns.
                    let texture: ID3D11Texture2D =
                        unsafe { access.GetInterface() }.ctx("GetInterface")?;
                    let desc = texture_desc(&texture);
                    let content = RECT {
                        left: 0,
                        top: 0,
                        right: size.Width.min(desc.Width as i32),
                        bottom: size.Height.min(desc.Height as i32),
                    };
                    let time = frame.SystemRelativeTime().ctx("SystemRelativeTime")?;
                    deliver(SourceFrame {
                        texture: &texture,
                        content,
                        rotation: Rotation::Identity,
                        timestamp_us: clock::qpc_100ns_to_us(time.Duration),
                    });
                    Ok(true)
                })();
                // Back to the pool as soon as the GPU work using it is queued.
                let _ = frame.Close();
                if size != self.pool_size && size.Width > 0 && size.Height > 0 {
                    // The window was resized: later frames come in buffers of the new size.
                    self.pool
                        .Recreate(
                            &self.device,
                            DirectXPixelFormat::B8G8R8A8UIntNormalized,
                            BUFFERS,
                            size,
                        )
                        .ctx("Direct3D11CaptureFramePool::Recreate")?;
                    self.pool_size = size;
                }
                if result? {
                    return Ok(Next::Frame);
                }
                continue;
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return Ok(Next::Timeout);
            }
            let bits = self.signal.wait(left);
            if bits & WAKE_CLOSED != 0 {
                return Ok(Next::Closed);
            }
            if bits & !WAKE_FRAME != 0 {
                // Woken for something else (stop): let the caller look.
                return Ok(Next::Timeout);
            }
        }
    }
}

impl Drop for WgcSource {
    fn drop(&mut self) {
        let _ = self.pool.RemoveFrameArrived(self.frame_token);
        let _ = self.item.RemoveClosed(self.closed_token);
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}
