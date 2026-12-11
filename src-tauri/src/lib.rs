//! Flux desktop shell: hosts the web client in a Tauri webview and adds the native pieces a
//! browser cannot provide.

#[cfg(test)]
mod acl_tests;
mod activity;
#[cfg(windows)]
mod app_user_model_id;
#[cfg(test)]
mod commands;
mod dm_keys;
#[cfg(any(windows, target_os = "macos", test))]
mod global_bindings;
#[cfg(windows)]
mod global_keys;
#[cfg(target_os = "macos")]
mod global_keys_mac;
#[cfg(any(windows, target_os = "macos", test))]
mod hold_channel;
#[cfg(any(windows, test))]
mod scan_codes;
mod idle;
mod ipc_origin;
mod logs;
mod output_devices;
mod popout;
mod reach;
mod updater;
mod voice;

pub fn run() -> tauri::Result<()> {
    updater::started();
    logs::install();
    let context = tauri::generate_context!();

    #[cfg(windows)]
    app_user_model_id::register(
        &context.config().identifier,
        context.config().product_name.as_deref().unwrap_or("Flux"),
    );

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        // Each command needs its permission (build.rs, capabilities/main.json), and runs only for
        // the app's own pages (ipc_origin.rs). A command added here goes in src/commands.rs too.
        .invoke_handler(ipc_origin::guard(tauri::generate_handler![
            activity::detect_activity,
            dm_keys::device_name,
            idle::get_system_idle_ms,
            logs::native_logs,
            popout::open_popout_window,
            updater::update_check_now,
            updater::update_restart,
            updater::update_set_channel,
            updater::update_status,
            voice::voice_configure,
            voice::voice_devices,
            voice::voice_join,
            voice::voice_leave,
            voice::voice_mic_test,
            voice::voice_set_bitrate,
            voice::voice_set_deafened,
            voice::voice_set_e2ee_key,
            voice::voice_set_hold,
            voice::voice_set_muted,
            voice::voice_set_participant_volume,
            voice::voice_set_send_key_index,
            voice::voice_set_e2ee_group,
            voice::voice_clear_send_key,
            voice::stream_caps,
            voice::stream_list_targets,
            voice::stream_open_permission_settings,
            voice::stream_set_codec,
            voice::stream_set_upload_cap,
            voice::stream_set_key,
            voice::stream_set_send_key_index,
            voice::stream_clear_send_key,
            voice::stream_start,
            voice::stream_stop,
            voice::stream_thumbnails,
            #[cfg(windows)]
            global_keys::start_global_key_listen,
            #[cfg(windows)]
            global_keys::stop_global_key_listen,
            #[cfg(windows)]
            global_keys::global_key_status,
            #[cfg(target_os = "macos")]
            global_keys_mac::start_global_key_listen,
            #[cfg(target_os = "macos")]
            global_keys_mac::stop_global_key_listen,
            #[cfg(target_os = "macos")]
            global_keys_mac::global_key_access,
            #[cfg(target_os = "macos")]
            global_keys_mac::open_global_key_settings,
            #[cfg(target_os = "macos")]
            global_keys_mac::global_key_status,
        ]));

    let builder = builder.setup(|app| {
        // First: it makes the main window, or quits when another launch is installing.
        updater::setup(app)?;
        voice::init(app.handle())?;
        // The webview's sound follows the output device chosen for voice (output_devices.rs).
        #[cfg(windows)]
        {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                output_devices::let_pages_list_outputs(&window);
            }
        }
        // Development builds open the inspector on launch, but for a launch watched off the
        // screen (updater::windows_at), which shows nothing. Release builds have none, unless
        // built with the `devtools` feature (Cargo.toml) to diagnose one.
        #[cfg(debug_assertions)]
        {
            use tauri::Manager;
            let watched_off_screen = updater::windows_at().is_some();
            if let Some(window) = app.get_webview_window("main").filter(|_| !watched_off_screen) {
                window.open_devtools();
            }
        }
        Ok(())
    });

    builder.build(context)?.run(|app, event| {
        // Quitting ends a native stream cleanly (the webview may not get to say so).
        if let tauri::RunEvent::Exit = event {
            voice::stop_stream_on_exit(app);
        }
    });
    Ok(())
}
