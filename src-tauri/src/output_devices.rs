//! The app's sounds play on the output device chosen for voice (docs/ARCHITECTURE.md, "Sound on
//! the chosen device"): the webview picks the device itself (`setSinkId`, src/lib/audioOutput.ts)
//! by the id `enumerateDevices` gives it. WebView2 lists output devices, with their names, only to
//! a page that holds the microphone permission. So on Windows the main window's own pages are
//! granted it as a stored permission state, which starts no capture: the webview never captures
//! (voice is the native engine's), and frames of other sites (players in chat) are other origins
//! and get nothing.

#[cfg(any(windows, test))]
use url::Url;

/// The main window's own origins on Windows (Tauri serves the app as `http(s)://tauri.localhost`
/// there), and in development builds the dev server's.
#[cfg(any(windows, test))]
pub fn origins(dev: Option<&Url>) -> Vec<String> {
    let mut out = vec![
        "http://tauri.localhost".to_string(),
        "https://tauri.localhost".to_string(),
    ];
    if let Some(url) = dev {
        let origin = url.origin().ascii_serialization();
        if origin != "null" && !out.contains(&origin) {
            out.push(origin);
        }
    }
    out
}

/// Lets the main window's pages list the output devices (see the module's docs).
#[cfg(windows)]
pub fn let_pages_list_outputs<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use tauri::Manager;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Profile4, ICoreWebView2_13, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::SetPermissionStateCompletedHandler;
    use windows_core::{Interface, HSTRING};

    let dev = if cfg!(dev) {
        window.config().build.dev_url.clone()
    } else {
        None
    };
    let origins = origins(dev.as_ref());
    let result = window.with_webview(move |webview| {
        // SAFETY: COM calls on the webview's own controller, on the thread Tauri runs this on.
        let granted = unsafe {
            (|| -> windows_core::Result<()> {
                let core = webview.controller().CoreWebView2()?;
                let profile = core.cast::<ICoreWebView2_13>()?.Profile()?;
                let profile = profile.cast::<ICoreWebView2Profile4>()?;
                for origin in &origins {
                    let done = SetPermissionStateCompletedHandler::create(Box::new(|_| Ok(())));
                    profile.SetPermissionState(
                        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                        &HSTRING::from(origin.as_str()),
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                        &done,
                    )?;
                }
                Ok(())
            })()
        };
        if let Err(e) = granted {
            // An older WebView2 (before 112): sounds stay on the system default.
            log::warn!("the webview can't list output devices: {e}");
        }
    });
    if let Err(e) = result {
        log::warn!("the webview can't list output devices: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_s_own_origins_and_the_dev_server_s() {
        assert_eq!(
            origins(None),
            ["http://tauri.localhost", "https://tauri.localhost"]
        );
        let dev = Url::parse("http://localhost:1420/").unwrap();
        assert_eq!(
            origins(Some(&dev)),
            [
                "http://tauri.localhost",
                "https://tauri.localhost",
                "http://localhost:1420"
            ]
        );
    }
}
