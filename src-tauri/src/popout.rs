use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// Opens the web client in a separate window rendering only the given view (`?popout=<kind>`),
/// or focuses that window if it is already open.
#[tauri::command]
pub async fn open_popout_window(app: AppHandle, window_type: String) -> Result<(), String> {
    let label = format!("popout-{window_type}");
    if let Some(window) = app.get_webview_window(&label) {
        return window.set_focus().map_err(|e| e.to_string());
    }

    let url = WebviewUrl::App(format!("/?popout={window_type}").into());
    WebviewWindowBuilder::new(&app, &label, url)
        .title(format!("Flux - {window_type}"))
        .inner_size(800.0, 600.0)
        .min_inner_size(400.0, 300.0)
        .build()
        .map(drop)
        .map_err(|e| e.to_string())
}
