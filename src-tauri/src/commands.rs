// The commands the shell registers (`generate_handler!` in lib.rs), by name. build.rs includes
// this file and gives each one a permission, `allow-<name>` with `-` for `_`, so no frame can call
// a command unless a capability grants it: capabilities/main.json grants them all to the main
// window's own pages, capabilities/popout.json none to pop-outs (docs/ARCHITECTURE.md, "Commands and
// permissions"). acl_tests.rs keeps this list, the handler, the capabilities and the client in step.
// No `//!` comments here: build.rs includes the file in the middle of its own.

/// Every command, Windows-only and macOS-only ones included: their permissions exist on every
/// platform.
pub const COMMANDS: &[&str] = &[
    "detect_activity",
    "device_name",
    "get_system_idle_ms",
    "native_logs",
    "open_popout_window",
    "update_check_now",
    "update_restart",
    "update_set_channel",
    "update_status",
    "voice_clear_send_key",
    "voice_configure",
    "voice_devices",
    "voice_join",
    "voice_leave",
    "voice_mic_test",
    "voice_set_bitrate",
    "voice_set_deafened",
    "voice_set_e2ee_group",
    "voice_set_e2ee_key",
    "voice_set_hold",
    "voice_set_muted",
    "voice_set_participant_volume",
    "voice_set_send_key_index",
    "stream_caps",
    "stream_clear_send_key",
    "stream_list_targets",
    "stream_open_permission_settings",
    "stream_set_codec",
    "stream_set_key",
    "stream_set_send_key_index",
    "stream_set_upload_cap",
    "stream_start",
    "stream_stop",
    "stream_thumbnails",
    "start_global_key_listen",
    "stop_global_key_listen",
    "global_key_access",
    "open_global_key_settings",
    "global_key_status",
];
