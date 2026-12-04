//! Still pictures of capture targets, for the desktop app's Go Live picker and the preview of our
//! own stream: the Windows counterpart of `mac/thumbnails.rs`. GDI copies a display from the
//! screen, or `PrintWindow` renders a window as DWM composes it; either is scaled down with
//! HALFTONE and compressed to JPEG by WIC. One target at a time; a target that can't be captured
//! (gone, minimized, not responding) is left out, and the picker shows its icon and name.
//!
//! Nothing here starts a stream or touches the capture pipeline.

use std::ffi::c_void;
use std::mem::size_of;

use windows::Win32::Foundation::{HGLOBAL, HWND, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    GetMonitorInfoW, ReleaseDC, SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt,
    BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HALFTONE, HBITMAP, HDC, HGDIOBJ,
    HMONITOR, MONITORINFO, SRCCOPY,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR,
    IWICImagingFactory, WICBitmapEncoderNoCache,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{
    CoCreateInstance, IStream, CLSCTX_INPROC_SERVER, STREAM_SEEK_END, STREAM_SEEK_SET,
};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsHungAppWindow, IsIconic};

use super::targets::{resolve, Resolved};
use super::thread::Com;
use crate::Result;

/// One target's picture.
#[derive(Debug, Clone)]
pub struct Thumbnail {
    pub id: String,
    pub width: u32,
    pub height: u32,
    /// Baseline JPEG.
    pub jpeg: Vec<u8>,
}

/// `PrintWindow`'s PW_RENDERFULLCONTENT (Windows 8.1 and later, not in the bindings): the
/// window as DWM composes it, so browsers and other GPU-drawn windows come out instead of black.
const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);

/// Pictures of the targets `ids` (from `list_targets`), each fitted inside `max_size` pixels
/// square. Targets that can't be captured are left out; nothing fails as a whole.
pub fn thumbnails(ids: &[String], max_size: u32) -> Result<Vec<Thumbnail>> {
    let _com = Com::init();
    // SAFETY: COM is initialised on this thread for as long as `_com` lives, which covers every
    // use of the factory below.
    let factory: Option<IWICImagingFactory> =
        unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }.ok();
    let Some(factory) = factory else {
        return Ok(Vec::new());
    };
    let max_size = max_size.max(16);
    Ok(ids
        .iter()
        .filter_map(|id| {
            let pixels = match resolve(id).ok()? {
                Resolved::Monitor { monitor, .. } => monitor_pixels(monitor, max_size),
                Resolved::Window { hwnd, .. } => window_pixels(hwnd, max_size),
            }?;
            let jpeg = encode_jpeg(&factory, &pixels)?;
            Some(Thumbnail {
                id: id.clone(),
                width: pixels.width,
                height: pixels.height,
                jpeg,
            })
        })
        .collect())
}

/// Top-down 32-bit BGRA rows, `width * 4` bytes each.
struct Pixels {
    width: u32,
    height: u32,
    bgra: Vec<u8>,
}

/// The size `width` x `height` takes inside a `max` pixel square, never enlarged.
fn fit(width: i32, height: i32, max: u32) -> (i32, i32) {
    let longest = width.max(height) as f64;
    let scale = (f64::from(max) / longest).min(1.0);
    let side = |v: i32| ((f64::from(v) * scale).round() as i32).max(1);
    (side(width), side(height))
}

fn monitor_pixels(monitor: HMONITOR, max: u32) -> Option<Pixels> {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: `info` is a MONITORINFO with its size set, as the call requires.
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return None;
    }
    let r = info.rcMonitor;
    let screen = ScreenDc::get()?;
    scaled_copy(screen.0, (r.left, r.top, r.right - r.left, r.bottom - r.top), max)
}

fn window_pixels(hwnd: HWND, max: u32) -> Option<Pixels> {
    // SAFETY: both accept any window handle and only report on it. A hung window would stall
    // PrintWindow, and a minimized one renders as its title bar.
    if unsafe { IsIconic(hwnd) }.as_bool() || unsafe { IsHungAppWindow(hwnd) }.as_bool() {
        return None;
    }
    let mut rect = RECT::default();
    // SAFETY: valid out-pointer.
    unsafe { GetWindowRect(hwnd, &mut rect) }.ok()?;
    let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
    if w <= 0 || h <= 0 {
        return None;
    }
    // The visible frame, without the invisible resize borders Windows 10 and 11 draw around it.
    let mut frame = RECT::default();
    // SAFETY: `frame` is a RECT and the size passed is its size.
    let framed = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut frame as *mut RECT as *mut c_void,
            size_of::<RECT>() as u32,
        )
    }
    .is_ok()
        && frame.left >= rect.left
        && frame.top >= rect.top
        && frame.right <= rect.right
        && frame.bottom <= rect.bottom
        && frame.right > frame.left
        && frame.bottom > frame.top;
    let crop = if framed {
        (
            frame.left - rect.left,
            frame.top - rect.top,
            frame.right - frame.left,
            frame.bottom - frame.top,
        )
    } else {
        (0, 0, w, h)
    };

    let screen = ScreenDc::get()?;
    let full = MemoryBitmap::new(screen.0, w, h)?;
    // SAFETY: `full.dc` is a memory DC with a `w` x `h` bitmap selected, as PrintWindow needs.
    if !unsafe { PrintWindow(hwnd, full.dc, PW_RENDERFULLCONTENT) }.as_bool() {
        return None;
    }
    scaled_copy(full.dc, crop, max)
}

/// The rectangle `(x, y, width, height)` of `source`, scaled to fit `max` and read back.
fn scaled_copy(source: HDC, (x, y, w, h): (i32, i32, i32, i32), max: u32) -> Option<Pixels> {
    if w <= 0 || h <= 0 {
        return None;
    }
    let (tw, th) = fit(w, h, max);
    let screen = ScreenDc::get()?;
    let mut small = MemoryBitmap::new(screen.0, tw, th)?;
    // SAFETY: both DCs are live for the call; HALFTONE averages the source pixels each
    // destination pixel covers (SetBrushOrgEx is required after choosing it).
    let copied = unsafe {
        SetStretchBltMode(small.dc, HALFTONE);
        let _ = SetBrushOrgEx(small.dc, 0, 0, None);
        StretchBlt(small.dc, 0, 0, tw, th, Some(source), x, y, w, h, SRCCOPY)
    };
    if !copied.as_bool() {
        return None;
    }
    small.read()
}

/// The screen's device context, released on drop.
struct ScreenDc(HDC);

impl ScreenDc {
    fn get() -> Option<Self> {
        // SAFETY: GetDC(None) returns the DC of the whole screen, released in Drop.
        let dc = unsafe { GetDC(None) };
        (!dc.is_invalid()).then_some(Self(dc))
    }
}

impl Drop for ScreenDc {
    fn drop(&mut self) {
        // SAFETY: the DC came from GetDC(None) in `get`.
        unsafe { ReleaseDC(None, self.0) };
    }
}

/// A memory DC with a bitmap of its own selected into it, freed on drop.
struct MemoryBitmap {
    dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
    selected: bool,
    width: i32,
    height: i32,
}

impl MemoryBitmap {
    fn new(compatible: HDC, width: i32, height: i32) -> Option<Self> {
        // SAFETY: `compatible` is a live DC; every object made here is freed in Drop.
        unsafe {
            let dc = CreateCompatibleDC(Some(compatible));
            if dc.is_invalid() {
                return None;
            }
            let bitmap = CreateCompatibleBitmap(compatible, width, height);
            if bitmap.is_invalid() {
                let _ = DeleteDC(dc);
                return None;
            }
            let old = SelectObject(dc, bitmap.into());
            Some(Self {
                dc,
                bitmap,
                old,
                selected: true,
                width,
                height,
            })
        }
    }

    /// The bitmap's pixels. GetDIBits needs the bitmap out of the DC, so it is deselected first.
    fn read(&mut self) -> Option<Pixels> {
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: self.width,
                // Negative: rows top-down.
                biHeight: -self.height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bgra = vec![0u8; self.width as usize * self.height as usize * 4];
        // SAFETY: `bgra` holds `height` rows of `width` 32-bit pixels, which is what `info`
        // asks GetDIBits to write.
        let lines = unsafe {
            SelectObject(self.dc, self.old);
            self.selected = false;
            GetDIBits(
                self.dc,
                self.bitmap,
                0,
                self.height as u32,
                Some(bgra.as_mut_ptr() as *mut c_void),
                &mut info,
                DIB_RGB_COLORS,
            )
        };
        (lines == self.height).then_some(Pixels {
            width: self.width as u32,
            height: self.height as u32,
            bgra,
        })
    }
}

impl Drop for MemoryBitmap {
    fn drop(&mut self) {
        // SAFETY: the bitmap and DC were made in `new` and are freed once, here.
        unsafe {
            if self.selected {
                SelectObject(self.dc, self.old);
            }
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

/// Baseline JPEG of `pixels` at WIC's default quality.
fn encode_jpeg(factory: &IWICImagingFactory, pixels: &Pixels) -> Option<Vec<u8>> {
    let (w, h) = (pixels.width, pixels.height);
    let stride = w * 3;
    let mut bgr = Vec::with_capacity(stride as usize * h as usize);
    for px in pixels.bgra.chunks_exact(4) {
        bgr.extend_from_slice(&px[..3]);
    }
    // SAFETY: COM is initialised on this thread (see `thumbnails`); the stream, encoder and
    // frame are used in the order WIC documents, and `bgr` holds `h` rows of `stride` bytes.
    unsafe {
        let stream: IStream = CreateStreamOnHGlobal(HGLOBAL::default(), true).ok()?;
        let encoder = factory
            .CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())
            .ok()?;
        encoder.Initialize(&stream, WICBitmapEncoderNoCache).ok()?;
        let (mut frame, mut options) = (None, None);
        encoder.CreateNewFrame(&mut frame, &mut options).ok()?;
        let frame = frame?;
        frame.Initialize(options.as_ref()).ok()?;
        frame.SetSize(w, h).ok()?;
        let mut format = GUID_WICPixelFormat24bppBGR;
        frame.SetPixelFormat(&mut format).ok()?;
        if format != GUID_WICPixelFormat24bppBGR {
            return None;
        }
        frame.WritePixels(h, stride, &bgr).ok()?;
        frame.Commit().ok()?;
        encoder.Commit().ok()?;

        let mut size = 0u64;
        stream.Seek(0, STREAM_SEEK_END, Some(&mut size)).ok()?;
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut jpeg = vec![0u8; usize::try_from(size).ok()?];
        let mut read = 0u32;
        stream
            .Read(jpeg.as_mut_ptr() as *mut c_void, jpeg.len() as u32, Some(&mut read))
            .ok()
            .ok()?;
        jpeg.truncate(read as usize);
        (!jpeg.is_empty()).then_some(jpeg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fits_inside_the_square_without_enlarging() {
        assert_eq!(fit(5120, 1440, 480), (480, 135));
        assert_eq!(fit(1080, 1920, 480), (270, 480));
        assert_eq!(fit(300, 200, 480), (300, 200));
    }

    #[test]
    fn thumbnails_of_real_targets() {
        // Every display and window this session can see; each picture is a JPEG inside the box.
        let targets = super::super::list_targets().expect("targets");
        let ids: Vec<String> = targets.iter().map(|t| t.id.clone()).collect();
        let shots = thumbnails(&ids, 480).expect("thumbnails");
        assert!(!shots.is_empty(), "no thumbnails at all");
        for shot in &shots {
            assert!(shot.width <= 480 && shot.height <= 480, "{}: {}x{}", shot.id, shot.width, shot.height);
            assert_eq!(&shot.jpeg[..2], &[0xFF, 0xD8], "{}: not a JPEG", shot.id);
        }
    }
}
