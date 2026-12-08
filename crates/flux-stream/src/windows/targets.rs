//! What can be captured: monitors and visible top-level windows, with names, owning app names,
//! native sizes in physical pixels and the refresh rate of the display each is on.
//!
//! Ids: `display:\\.\DISPLAY1` (the GDI device name, stable while the display is attached) and
//! `window:<hwnd in hex>` (stable for the window's life).

use std::collections::HashMap;
use std::mem::size_of;

use windows::core::{BOOL, PCWSTR, PWSTR};
use windows::Win32::Devices::Display::{
    DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig,
    DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
    DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO,
    DISPLAYCONFIG_SOURCE_DEVICE_NAME, DISPLAYCONFIG_TARGET_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, EnumDisplaySettingsW, GetMonitorInfoW, MonitorFromWindow, DEVMODEW,
    ENUM_CURRENT_SETTINGS, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GetAncestor, GetClassNameW, GetDesktopWindow, GetShellWindow,
    GetWindowLongW, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindow,
    IsWindowVisible, GA_ROOT, GWL_EXSTYLE, GWL_STYLE, WS_DISABLED, WS_EX_TOOLWINDOW,
};

use crate::{CaptureTarget, Result, StreamError, TargetKind};

const DISPLAY_PREFIX: &str = "display:";
const WINDOW_PREFIX: &str = "window:";

/// A target id resolved to live handles.
pub(crate) enum Resolved {
    Monitor {
        monitor: HMONITOR,
        device: String,
        info: CaptureTarget,
    },
    Window {
        hwnd: HWND,
        pid: u32,
        info: CaptureTarget,
    },
}

impl Resolved {
    pub(crate) fn info(&self) -> &CaptureTarget {
        match self {
            Resolved::Monitor { info, .. } | Resolved::Window { info, .. } => info,
        }
    }
}

// SAFETY: HMONITOR and HWND are plain handle values valid from any thread in the process.
unsafe impl Send for Resolved {}

struct Monitor {
    handle: HMONITOR,
    device: String,
    target: CaptureTarget,
}

/// Monitors, then visible top-level windows (not Flux's own).
pub fn list_targets() -> Result<Vec<CaptureTarget>> {
    let monitors = monitors();
    let mut out: Vec<CaptureTarget> = monitors.iter().map(|m| m.target.clone()).collect();
    out.extend(windows(&monitors));
    Ok(out)
}

pub(crate) fn resolve(id: &str) -> Result<Resolved> {
    let monitors = monitors();
    if let Some(device) = id.strip_prefix(DISPLAY_PREFIX) {
        return monitors
            .into_iter()
            .find(|m| m.device == device)
            .map(|m| Resolved::Monitor {
                monitor: m.handle,
                device: m.device,
                info: m.target,
            })
            .ok_or_else(|| StreamError::TargetNotFound(id.to_owned()));
    }
    if let Some(hex) = id.strip_prefix(WINDOW_PREFIX) {
        let raw = usize::from_str_radix(hex, 16)
            .map_err(|_| StreamError::TargetNotFound(id.to_owned()))?;
        let hwnd = HWND(raw as *mut _);
        // SAFETY: IsWindow accepts any value and only reports whether it names a live window.
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err(StreamError::TargetNotFound(id.to_owned()));
        }
        let mut names = AppNames::default();
        let info = window_target(hwnd, &monitors, &mut names)
            .ok_or_else(|| StreamError::TargetNotFound(id.to_owned()))?;
        return Ok(Resolved::Window {
            hwnd,
            pid: names.last_pid,
            info,
        });
    }
    Err(StreamError::TargetNotFound(id.to_owned()))
}

/// Every attached monitor's size in physical pixels, for the encoder probe (needs no
/// permission).
pub(crate) fn display_sizes() -> Vec<(u32, u32)> {
    monitors()
        .into_iter()
        .map(|m| (m.target.width, m.target.height))
        .collect()
}

fn monitors() -> Vec<Monitor> {
    let mut handles: Vec<HMONITOR> = Vec::new();
    unsafe extern "system" fn collect(m: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        // SAFETY: `data` is the `&mut Vec<HMONITOR>` passed below, alive for the whole call.
        unsafe { (*(data.0 as *mut Vec<HMONITOR>)).push(m) };
        true.into()
    }
    // SAFETY: the callback only runs during this call, while `handles` is borrowed.
    let _ = unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM(&mut handles as *mut _ as isize),
        )
    };

    let config = display_config();
    let mut out = Vec::new();
    for (index, handle) in handles.into_iter().enumerate() {
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        // SAFETY: MONITORINFOEXW starts with MONITORINFO and cbSize says which one it is.
        if !unsafe { GetMonitorInfoW(handle, &mut info as *mut _ as *mut MONITORINFO) }.as_bool() {
            continue;
        }
        let device = from_wide(&info.szDevice);
        let mut mode = DEVMODEW {
            dmSize: size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        // SAFETY: valid device name and a DEVMODEW whose dmSize is set.
        let have_mode = unsafe {
            EnumDisplaySettingsW(
                &windows::core::HSTRING::from(&device),
                ENUM_CURRENT_SETTINGS,
                &mut mode,
            )
        }
        .as_bool();
        let rect = info.monitorInfo.rcMonitor;
        // The mode is in physical pixels whatever this process's DPI awareness is; the monitor
        // rectangle is the fallback (and is physical in a per-monitor-aware app like Flux).
        let (width, height) = if have_mode {
            (mode.dmPelsWidth, mode.dmPelsHeight)
        } else {
            (
                (rect.right - rect.left) as u32,
                (rect.bottom - rect.top) as u32,
            )
        };
        let (friendly, refresh) = config.get(&device).cloned().unwrap_or_default();
        let refresh_hz = if refresh > 0.0 {
            refresh.round() as u32
        } else if have_mode && mode.dmDisplayFrequency > 1 {
            mode.dmDisplayFrequency
        } else {
            60
        };
        let name = if friendly.is_empty() {
            format!("Display {}", index + 1)
        } else {
            friendly
        };
        out.push(Monitor {
            handle,
            device: device.clone(),
            target: CaptureTarget {
                id: format!("{DISPLAY_PREFIX}{device}"),
                kind: TargetKind::Display,
                name,
                app_name: None,
                width,
                height,
                refresh_hz,
            },
        });
    }
    out
}

/// GDI device name -> (monitor's friendly name, exact refresh rate), from the display config.
fn display_config() -> HashMap<String, (String, f64)> {
    let mut map = HashMap::new();
    let (mut paths_len, mut modes_len) = (0u32, 0u32);
    // SAFETY: out-pointers are valid locals.
    if unsafe { GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut paths_len, &mut modes_len) }
        .is_err()
    {
        return map;
    }
    let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); paths_len as usize];
    let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); modes_len as usize];
    // SAFETY: the arrays hold the element counts passed alongside them.
    let ok = unsafe {
        QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut paths_len,
            paths.as_mut_ptr(),
            &mut modes_len,
            modes.as_mut_ptr(),
            None,
        )
    };
    if ok.is_err() {
        return map;
    }
    for path in &paths[..paths_len as usize] {
        let mut source = DISPLAYCONFIG_SOURCE_DEVICE_NAME {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
                size: size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
                adapterId: path.sourceInfo.adapterId,
                id: path.sourceInfo.id,
            },
            ..Default::default()
        };
        let mut target = DISPLAYCONFIG_TARGET_DEVICE_NAME {
            header: DISPLAYCONFIG_DEVICE_INFO_HEADER {
                r#type: DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
                size: size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32,
                adapterId: path.targetInfo.adapterId,
                id: path.targetInfo.id,
            },
            ..Default::default()
        };
        // SAFETY: each packet starts with its header, whose size matches the struct passed.
        let (s, t) = unsafe {
            (
                DisplayConfigGetDeviceInfo(&mut source.header),
                DisplayConfigGetDeviceInfo(&mut target.header),
            )
        };
        if s != 0 {
            continue;
        }
        let friendly = if t == 0 {
            from_wide(&target.monitorFriendlyDeviceName)
        } else {
            String::new()
        };
        let r = path.targetInfo.refreshRate;
        let hz = if r.Denominator != 0 {
            f64::from(r.Numerator) / f64::from(r.Denominator)
        } else {
            0.0
        };
        map.insert(from_wide(&source.viewGdiDeviceName), (friendly, hz));
    }
    map
}

/// Visible, capturable top-level windows.
fn windows(monitors: &[Monitor]) -> Vec<CaptureTarget> {
    let mut hwnds: Vec<HWND> = Vec::new();
    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
        // SAFETY: `data` is the `&mut Vec<HWND>` passed below, alive for the whole call.
        unsafe { (*(data.0 as *mut Vec<HWND>)).push(hwnd) };
        true.into()
    }
    // SAFETY: the callback only runs during this call, while `hwnds` is borrowed.
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&mut hwnds as *mut _ as isize)) };

    let mut names = AppNames::default();
    hwnds
        .into_iter()
        .filter_map(|hwnd| window_target(hwnd, monitors, &mut names))
        .collect()
}

/// The target for a window, or `None` if it isn't something a person would pick to share
/// (hidden, cloaked, a tool window, the shell, Flux itself, untitled, zero-sized).
fn window_target(hwnd: HWND, monitors: &[Monitor], names: &mut AppNames) -> Option<CaptureTarget> {
    // SAFETY: every call below takes the window handle by value and tolerates a window that
    // has just closed (it returns failure / empty values).
    unsafe {
        if hwnd == GetShellWindow() || hwnd == GetDesktopWindow() {
            return None;
        }
        if !IsWindowVisible(hwnd).as_bool() || GetAncestor(hwnd, GA_ROOT) != hwnd {
            return None;
        }
        let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if style & WS_DISABLED.0 != 0 || ex_style & WS_EX_TOOLWINDOW.0 != 0 {
            return None;
        }
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut _ as *mut _,
            size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
        {
            return None;
        }
        let class = {
            let mut buf = [0u16; 256];
            let n = GetClassNameW(hwnd, &mut buf);
            String::from_utf16_lossy(&buf[..n.max(0) as usize])
        };
        if class == "Progman" || class == "WorkerW" || class == "Shell_TrayWnd" {
            return None;
        }
        let title = {
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return None;
            }
            let mut buf = vec![0u16; len as usize + 1];
            let n = GetWindowTextW(hwnd, &mut buf);
            String::from_utf16_lossy(&buf[..n.max(0) as usize])
        };
        if title.trim().is_empty() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == GetCurrentProcessId() {
            return None;
        }
        let mut bounds = RECT::default();
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut bounds as *mut _ as *mut _,
            size_of::<RECT>() as u32,
        )
        .ok()?;
        let (width, height) = (
            (bounds.right - bounds.left).max(0) as u32,
            (bounds.bottom - bounds.top).max(0) as u32,
        );
        if width < 2 || height < 2 {
            return None;
        }
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let refresh_hz = monitors
            .iter()
            .find(|m| m.handle == monitor)
            .map_or(60, |m| m.target.refresh_hz);
        let (app_pid, app_name) = names.for_window(hwnd, pid);
        names.last_pid = app_pid;
        Some(CaptureTarget {
            id: format!("{WINDOW_PREFIX}{:x}", hwnd.0 as usize),
            kind: TargetKind::Window,
            name: title,
            app_name,
            width,
            height,
            refresh_hz,
        })
    }
}

/// Application names by process, looked up once per listing.
#[derive(Default)]
struct AppNames {
    by_pid: HashMap<u32, Option<String>>,
    /// The process that owns the last window looked up (the app's own process for UWP apps).
    last_pid: u32,
}

impl AppNames {
    /// (pid of the app, its display name). UWP windows are hosted by ApplicationFrameHost.exe;
    /// the app itself owns a child window, so its process is the one named.
    fn for_window(&mut self, hwnd: HWND, pid: u32) -> (u32, Option<String>) {
        let exe = exe_path(pid);
        let is_frame_host = exe
            .as_deref()
            .and_then(|p| p.rsplit(['\\', '/']).next())
            .is_some_and(|f| f.eq_ignore_ascii_case("ApplicationFrameHost.exe"));
        let pid = if is_frame_host {
            uwp_child_pid(hwnd, pid).unwrap_or(pid)
        } else {
            pid
        };
        let name = self
            .by_pid
            .entry(pid)
            .or_insert_with(|| app_name(pid))
            .clone();
        (pid, name)
    }
}

fn uwp_child_pid(hwnd: HWND, host_pid: u32) -> Option<u32> {
    struct Search {
        host: u32,
        found: Option<u32>,
    }
    unsafe extern "system" fn visit(child: HWND, data: LPARAM) -> BOOL {
        // SAFETY: `data` is the `&mut Search` passed below, alive for the whole call.
        let search = unsafe { &mut *(data.0 as *mut Search) };
        let mut pid = 0u32;
        // SAFETY: plain query on a window handle supplied by the enumeration.
        unsafe { GetWindowThreadProcessId(child, Some(&mut pid)) };
        if pid != 0 && pid != search.host {
            search.found = Some(pid);
            return false.into();
        }
        true.into()
    }
    let mut search = Search {
        host: host_pid,
        found: None,
    };
    // SAFETY: the callback only runs during this call, while `search` is borrowed.
    let _ = unsafe {
        EnumChildWindows(
            Some(hwnd),
            Some(visit),
            LPARAM(&mut search as *mut _ as isize),
        )
    };
    search.found
}

fn exe_path(pid: u32) -> Option<String> {
    // SAFETY: OpenProcess with query-only rights; the handle is closed before returning.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(process);
        ok.ok()?;
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }
}

/// The executable's FileDescription ("Google Chrome"), else its file name without ".exe".
fn app_name(pid: u32) -> Option<String> {
    let path = exe_path(pid)?;
    if let Some(desc) = file_description(&path).filter(|d| !d.trim().is_empty()) {
        return Some(desc.trim().to_owned());
    }
    let file = path.rsplit(['\\', '/']).next().unwrap_or(&path);
    Some(
        file.strip_suffix(".exe")
            .or_else(|| file.strip_suffix(".EXE"))
            .unwrap_or(file)
            .to_owned(),
    )
}

fn file_description(path: &str) -> Option<String> {
    let wide = windows::core::HSTRING::from(path);
    // SAFETY: the version block is read into a buffer we own; VerQueryValueW returns pointers
    // into that buffer, which are read before it is dropped.
    unsafe {
        let size = GetFileVersionInfoSizeW(PCWSTR(wide.as_ptr()), None);
        if size == 0 {
            return None;
        }
        let mut block = vec![0u8; size as usize];
        GetFileVersionInfoW(PCWSTR(wide.as_ptr()), None, size, block.as_mut_ptr().cast()).ok()?;

        let mut ptr = std::ptr::null_mut();
        let mut len = 0u32;
        let translation = windows::core::w!("\\VarFileInfo\\Translation");
        let (lang, codepage) =
            if VerQueryValueW(block.as_ptr().cast(), translation, &mut ptr, &mut len).as_bool()
                && len >= 4
            {
                let pair = ptr as *const u16;
                (*pair, *pair.add(1))
            } else {
                (0x0409, 0x04b0) // US English, Unicode
            };
        let key = windows::core::HSTRING::from(format!(
            "\\StringFileInfo\\{lang:04x}{codepage:04x}\\FileDescription"
        ));
        if !VerQueryValueW(
            block.as_ptr().cast(),
            PCWSTR(key.as_ptr()),
            &mut ptr,
            &mut len,
        )
        .as_bool()
            || len == 0
        {
            return None;
        }
        let chars = std::slice::from_raw_parts(ptr as *const u16, len as usize);
        Some(from_wide(chars))
    }
}

fn from_wide(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}
