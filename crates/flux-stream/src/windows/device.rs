//! The one D3D11 device that capture, colour conversion and every encoder share, so a frame
//! never leaves the GPU or crosses devices between capture and encode.
//!
//! Created on first use with video support (the video processor and hardware MFTs need it) and
//! multithread protection on (capture, conversion and the encoder threads all use it; Media
//! Foundation requires the protection when it is handed a device). If the device is lost (driver
//! update, TDR), the next caller gets a fresh one; sessions on the old one fail and are rebuilt.

use std::sync::{Arc, Mutex, PoisonError};

use windows::core::Interface;
use windows::Win32::Foundation::{HMODULE, LUID};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_10_0,
    D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D10::ID3D10Multithread;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11VideoContext, ID3D11VideoDevice,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter, IDXGIAdapter1, IDXGIDevice, IDXGIFactory1,
};

use crate::{Result, StreamError};

/// Turns a Windows error into the crate's, naming the call that failed.
pub(crate) trait Ctx<T> {
    fn ctx(self, what: &str) -> Result<T>;
}

impl<T> Ctx<T> for windows::core::Result<T> {
    fn ctx(self, what: &str) -> Result<T> {
        self.map_err(|e| StreamError::Platform(format!("{what}: {e}")))
    }
}

/// The shared device and what hangs off it.
pub(crate) struct Gpu {
    pub device: ID3D11Device,
    /// The immediate context. Calls on it are serialised by the device's multithread
    /// protection; take [`Gpu::lock`] around a sequence that must not interleave.
    pub context: ID3D11DeviceContext,
    pub video_device: ID3D11VideoDevice,
    pub video_context: ID3D11VideoContext,
    pub adapter: IDXGIAdapter,
    pub luid: LUID,
    /// PCI vendor: 0x10DE NVIDIA, 0x1002 AMD, 0x8086 Intel.
    pub vendor_id: u32,
    pub adapter_name: String,
    multithread: ID3D10Multithread,
}

// SAFETY: D3D11 devices are free-threaded. The immediate and video contexts are not, but
// multithread protection is switched on (in `Gpu::create`, before the value is shared), which
// makes the runtime take the device's lock around every context call; multi-call sequences
// additionally take `Gpu::lock`. The DXGI adapter is free-threaded.
unsafe impl Send for Gpu {}
// SAFETY: as above; every method used through `&Gpu` is safe to call concurrently.
unsafe impl Sync for Gpu {}

pub(crate) const VENDOR_NVIDIA: u32 = 0x10DE;

/// Holds the device's multithread lock (re-entrant, the same one the runtime takes per call).
pub(crate) struct DeviceLock<'a>(&'a ID3D10Multithread);

impl Drop for DeviceLock<'_> {
    fn drop(&mut self) {
        // SAFETY: paired with the `Enter` in `Gpu::lock`.
        unsafe { self.0.Leave() };
    }
}

impl Gpu {
    pub(crate) fn lock(&self) -> DeviceLock<'_> {
        // SAFETY: `Enter` takes the device's critical section; `DeviceLock` leaves it on drop.
        unsafe { self.multithread.Enter() };
        DeviceLock(&self.multithread)
    }

    /// False once the driver has removed the device.
    pub(crate) fn alive(&self) -> bool {
        // SAFETY: a plain query on a live device.
        unsafe { self.device.GetDeviceRemovedReason() }.is_ok()
    }

    fn create() -> Result<Self> {
        let adapter = chosen_adapter()?;
        let levels = [
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        ];
        let driver = if adapter.is_some() {
            D3D_DRIVER_TYPE_UNKNOWN
        } else {
            D3D_DRIVER_TYPE_HARDWARE
        };
        let mut device = None;
        let mut context = None;
        let mut level = D3D_FEATURE_LEVEL::default();
        // SAFETY: out-pointers are valid locals; the adapter (if any) outlives the call.
        unsafe {
            D3D11CreateDevice(
                adapter.as_ref(),
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                Some(&mut level),
                Some(&mut context),
            )
        }
        .ctx("D3D11CreateDevice (hardware, video support)")?;
        let device: ID3D11Device =
            device.ok_or_else(|| platform("D3D11CreateDevice returned no device"))?;
        let context = context.ok_or_else(|| platform("D3D11CreateDevice returned no context"))?;

        let multithread: ID3D10Multithread = device.cast().ctx("ID3D10Multithread")?;
        // SAFETY: plain setter on a live device; done before the device is shared.
        unsafe {
            let _ = multithread.SetMultithreadProtected(true);
        }
        let video_device: ID3D11VideoDevice = device.cast().ctx("ID3D11VideoDevice")?;
        let video_context: ID3D11VideoContext = context.cast().ctx("ID3D11VideoContext")?;

        let dxgi: IDXGIDevice = device.cast().ctx("IDXGIDevice")?;
        // SAFETY: plain getters on live objects.
        let (adapter, desc) = unsafe {
            let adapter = dxgi.GetAdapter().ctx("IDXGIDevice::GetAdapter")?;
            let desc = adapter.GetDesc().ctx("IDXGIAdapter::GetDesc")?;
            (adapter, desc)
        };
        let name_len = desc
            .Description
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(desc.Description.len());
        Ok(Self {
            device,
            context,
            video_device,
            video_context,
            adapter,
            luid: desc.AdapterLuid,
            vendor_id: desc.VendorId,
            adapter_name: String::from_utf16_lossy(&desc.Description[..name_len]),
            multithread,
        })
    }
}

/// `FLUX_STREAM_ADAPTER=<index>` picks a DXGI adapter by index (for testing on machines with
/// more than one GPU); otherwise the system default (the one driving the primary display).
fn chosen_adapter() -> Result<Option<IDXGIAdapter>> {
    let Some(index) = std::env::var("FLUX_STREAM_ADAPTER")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
    else {
        return Ok(None);
    };
    // SAFETY: factory creation and enumeration with valid arguments.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ctx("CreateDXGIFactory1")?;
        let adapter: IDXGIAdapter1 = factory.EnumAdapters1(index).ctx("FLUX_STREAM_ADAPTER")?;
        Ok(Some(adapter.cast().ctx("IDXGIAdapter")?))
    }
}

fn platform(msg: &str) -> StreamError {
    StreamError::Platform(msg.to_owned())
}

static GPU: Mutex<Option<Arc<Gpu>>> = Mutex::new(None);

/// The shared device, created on first use and replaced if it has been lost.
pub(crate) fn gpu() -> Result<Arc<Gpu>> {
    let mut slot = GPU.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(gpu) = slot.as_ref() {
        if gpu.alive() {
            return Ok(gpu.clone());
        }
    }
    let gpu = Arc::new(Gpu::create()?);
    *slot = Some(gpu.clone());
    Ok(gpu)
}
