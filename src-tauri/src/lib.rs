//! Flux desktop shell: hosts the web client in a Tauri webview and adds the native pieces a
//! browser cannot provide.

mod activity;
#[cfg(windows)]
mod app_user_model_id;
#[cfg(windows)]
mod global_keys;
mod idle;
mod oauth;
mod popout;
mod updater;

pub fn run() -> tauri::Result<()> {
    let context = tauri::generate_context!();

    #[cfg(windows)]
    app_user_model_id::register(
        &context.config().identifier,
        context.config().product_name.as_deref().unwrap_or("Flux"),
    );

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            activity::detect_activity,
            idle::get_system_idle_ms,
            oauth::start_oauth_listener,
            popout::open_popout_window,
            updater::check_for_update,
            updater::download_and_install_update,
            #[cfg(windows)]
            global_keys::start_global_key_listen,
            #[cfg(windows)]
            global_keys::stop_global_key_listen,
        ]);

    // Release builds keep the inspector one shortcut away through the `devtools` feature;
    // only development builds open it on launch.
    #[cfg(debug_assertions)]
    let builder = builder.setup(|app| {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            window.open_devtools();
        }
        Ok(())
    });

    builder.run(context)
}
