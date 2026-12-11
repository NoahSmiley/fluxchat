//! The splash: a small window in Flux's own look (splash.html, src/splash) that shows while a
//! launch checks for an update, and while one downloads and installs. It gets no IPC: no
//! capability names its window, and the shell hands it each step by calling the function its page
//! defines (`window.__fluxSplash`), and the latest one again once the page has loaded.

use std::sync::Mutex;

use tauri::webview::PageLoadEvent;
use tauri::window::Color;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use super::flow::Splash;

pub const LABEL: &str = "splash";
const WIDTH: f64 = 300.0;
const HEIGHT: f64 = 320.0;
/// `--bg-primary` (src/styles/base.css), so nothing lighter shows before the page paints.
const BACKGROUND: Color = Color(9, 10, 11, 255);

/// The step the splash shows, for a page that loads after it was set.
#[derive(Default)]
pub struct Step(Mutex<Option<Splash>>);

fn push(window: &WebviewWindow, step: &Splash) {
    if let Ok(json) = serde_json::to_string(step) {
        let _ = window.eval(format!("window.__fluxSplash && window.__fluxSplash({json})"));
    }
}

/// Shows `step` on the splash, making the window first if it isn't there.
pub fn show(app: &AppHandle, step: Splash) {
    let Some(kept) = app.try_state::<Step>() else {
        return;
    };
    *kept.0.lock().unwrap() = Some(step.clone());
    if let Some(window) = app.get_webview_window(LABEL) {
        push(&window, &step);
        return;
    }
    let built = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("splash.html".into()))
        .title("Flux")
        .inner_size(WIDTH, HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .center()
        .focused(true)
        .background_color(BACKGROUND)
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let step = window.state::<Step>().0.lock().unwrap().clone();
                if let Some(step) = step {
                    push(&window, &step);
                }
            }
        })
        .build();
    match built {
        // Closing it would leave nothing on screen while the launch goes on; it closes itself.
        Ok(window) => window.on_window_event(|event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
            }
        }),
        Err(e) => log::warn!("updates: no splash: {e}"),
    }
}

/// Closes the splash, if it is open.
pub fn close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.destroy();
    }
}
