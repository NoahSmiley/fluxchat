//! Voice runs natively (crates/flux-voice); the web client drives it through these commands and
//! hears back through `voice-event` events (participants, speaking, connection state, stats,
//! devices, model switches, frame encryption per participant).
//!
//! The native stream (screen share captured and encoded in hardware, docs/STREAMING.md) is
//! driven by the `stream_*` commands and reports on the same channel (`streamState`,
//! `streamStats` once a second, `streamEncryption`). The webview still watches screen shares.

use flux_voice::client::ReceiveStats;
use flux_voice::models::ModelEntry;
use flux_voice::{
    ClientConfig, CpalBackend, DeviceList, EncryptionState, JoinInfo, JoinRequest, PlayoutConfig,
    SettingsPatch, StreamCaps, StreamClient, StreamCodec, StreamInfo, StreamRequest, StreamStats,
    StreamTarget, VoiceClient, VoiceEvent, VoiceSettings, VoiceStats,
};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

/// The event every native voice notification arrives on, tagged by `type`.
pub const EVENT: &str = "voice-event";

pub struct Voice(VoiceClient);

pub struct Stream(StreamClient);

/// Where the DPDFNet-2 weights are looked up: the copy bundled as a resource, then a copy in
/// the app data directory. Without either, FLUX_AUDIO_MODELS_DIR is consulted, and failing
/// that the engine runs DeepFilterNet3 and says why. Nothing is downloaded at runtime.
fn models_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    let paths = app.path();
    [paths.resource_dir(), paths.app_data_dir()]
        .into_iter()
        .flatten()
        .map(|d| d.join("models"))
        .find(|d| d.join("dpdfnet/dpdfnet2_48khz_hr.onnx").is_file())
}

/// Creates the voice client. The audio devices open only when a call or the mic test starts.
pub fn init(app: &AppHandle) -> Result<(), String> {
    let handle = app.clone();
    let events = Arc::new(move |event: VoiceEvent| {
        match &event {
            VoiceEvent::Model {
                fallback: Some(reason),
                ..
            } => eprintln!("voice: {reason}"),
            VoiceEvent::Model {
                model,
                error: Some(e),
                ..
            } => eprintln!("voice: switching to {model} failed: {e}"),
            VoiceEvent::Encryption {
                identity,
                state:
                    state @ (EncryptionState::DecryptionFailed
                    | EncryptionState::EncryptionFailed
                    | EncryptionState::InternalError
                    | EncryptionState::Unencrypted),
                ..
            } => eprintln!("voice: frame encryption for {identity}: {state:?}"),
            VoiceEvent::StreamState {
                state,
                error: Some(e),
            } => eprintln!("stream: {state:?}: {e}"),
            _ => {}
        }
        let _ = handle.emit(EVENT, &event);
    });
    let stream = StreamClient::new(events.clone()).map_err(|e| e.to_string())?;
    app.manage(Stream(stream));
    let models_dir = models_dir(app);
    let client = VoiceClient::new(ClientConfig {
        backend: Arc::new(CpalBackend::new()),
        settings: VoiceSettings::default(),
        ns_options: flux_audio::ns::NsOptions { models_dir },
        playout: PlayoutConfig::default(),
        events,
    })
    .map_err(|e| e.to_string())?;
    app.manage(Voice(client));
    Ok(())
}

/// Push-to-talk and push-to-mute from the global input hook, applied without a round trip
/// through the webview. While deafened, holding the key changes nothing (as in the client).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn hold(app: &AppHandle, push_to_talk: bool, down: bool) {
    let Some(voice) = app.try_state::<Voice>() else {
        return;
    };
    if !voice.0.in_call() || voice.0.is_deafened() {
        return;
    }
    voice.0.set_muted(if push_to_talk { !down } else { down });
}

/// Lists the devices on the blocking pool: synchronous commands run on the UI thread, and the
/// system's device enumeration takes a millisecond or two there (about 30 ms the first time on
/// a Mac).
#[tauri::command]
pub async fn voice_devices(app: AppHandle) -> Result<DeviceList, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Voice>().0.devices())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn voice_models(voice: State<'_, Voice>) -> Vec<ModelEntry> {
    voice.0.models()
}

/// Applies settings (all, or just the changed ones). Switching the noise model resolves once
/// the new model is built and handed to the engine.
///
/// The web client sends all its saved settings as it starts, so from its first `voice_configure`
/// the voice client knows the user's noise model: it builds it in the background (or the new
/// one, should the setting change before a call) and keeps it, so the first join does not wait
/// for it. Nothing is built before the webview has loaded, and this command does not wait for
/// the build.
#[tauri::command]
pub async fn voice_configure(
    voice: State<'_, Voice>,
    settings: SettingsPatch,
) -> Result<VoiceSettings, String> {
    let settings = voice.0.configure(settings).await.map_err(|e| e.to_string())?;
    voice.0.prepare_noise_model();
    Ok(settings)
}

#[tauri::command]
pub async fn voice_join(voice: State<'_, Voice>, request: JoinRequest) -> Result<JoinInfo, String> {
    voice.0.join(request).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn voice_leave(voice: State<'_, Voice>) -> Result<(), String> {
    voice.0.leave().await;
    Ok(())
}

#[tauri::command]
pub fn voice_set_muted(voice: State<'_, Voice>, muted: bool) {
    voice.0.set_muted(muted);
}

#[tauri::command]
pub fn voice_set_deafened(voice: State<'_, Voice>, deafened: bool) {
    voice.0.set_deafened(deafened);
}

#[tauri::command]
pub fn voice_set_participant_volume(voice: State<'_, Voice>, identity: String, volume: f32) {
    voice.0.set_participant_volume(&identity, volume);
}

/// Installs a participant's frame key (32 bytes, ourselves included) at ring index `index`
/// (epoch mod 16), for the current call or the next one. Our own key is used for sending only
/// once `voice_set_send_key_index` picks its index.
#[tauri::command]
pub async fn voice_set_e2ee_key(
    voice: State<'_, Voice>,
    identity: String,
    index: u32,
    key: Vec<u8>,
) -> Result<(), String> {
    voice
        .0
        .set_e2ee_key(identity, index, key)
        .await
        .map_err(|e| e.to_string())
}

/// Our sender switches to the key at `index` (on `e2ee_execute`). Until it is set, nothing is
/// sent.
#[tauri::command]
pub fn voice_set_send_key_index(voice: State<'_, Voice>, index: u32) -> Result<(), String> {
    voice.0.set_send_key_index(index).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn voice_set_bitrate(voice: State<'_, Voice>, bitrate: u32) -> Result<(), String> {
    voice
        .0
        .set_bitrate(bitrate)
        .await
        .map_err(|e| e.to_string())
}

/// The mic test: plays the processed microphone back, in or out of a call.
#[tauri::command]
pub async fn voice_mic_test(voice: State<'_, Voice>, enabled: bool) -> Result<(), String> {
    voice
        .0
        .set_mic_test(enabled)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn voice_stats(voice: State<'_, Voice>) -> VoiceStats {
    voice.0.stats()
}

#[tauri::command]
pub async fn voice_receive_stats(voice: State<'_, Voice>) -> Result<ReceiveStats, String> {
    Ok(voice.0.receive_stats().await)
}

/// Displays, windows and applications the native stream can capture (asks for Screen Recording
/// permission the first time on macOS).
#[tauri::command]
pub async fn stream_list_targets(stream: State<'_, Stream>) -> Result<Vec<StreamTarget>, String> {
    stream.0.targets().await.map_err(|e| e.to_string())
}

/// A still picture of a stream target for the Go Live picker.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamThumbnail {
    id: String,
    width: u32,
    height: u32,
    /// `data:image/jpeg;base64,...`
    data_url: String,
}

/// Pictures of the targets `ids` (from `stream_list_targets`), each fitted inside `max_size`
/// pixels square. macOS 14 and later (ScreenCaptureKit's screenshots) and Windows (GDI and
/// WIC); elsewhere, and for targets that can't be captured, none: the picker shows the target's
/// icon and name instead.
/// Fails only when screen capture isn't allowed at all.
#[tauri::command]
pub async fn stream_thumbnails(
    ids: Vec<String>,
    max_size: u32,
) -> Result<Vec<StreamThumbnail>, String> {
    #[cfg(any(target_os = "macos", windows))]
    {
        use base64::Engine;
        let shots = tauri::async_runtime::spawn_blocking(move || {
            #[cfg(target_os = "macos")]
            use flux_stream::mac::thumbnails::thumbnails;
            #[cfg(windows)]
            use flux_stream::windows::thumbnails::thumbnails;
            thumbnails(&ids, max_size)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        Ok(shots
            .into_iter()
            .map(|t| StreamThumbnail {
                data_url: format!(
                    "data:image/jpeg;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(&t.jpeg)
                ),
                id: t.id,
                width: t.width,
                height: t.height,
            })
            .collect())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (ids, max_size);
        Ok(Vec::new())
    }
}

/// Opens the system's Screen Recording privacy settings, where Flux is allowed to capture the
/// screen (macOS). Elsewhere there is no such setting and nothing happens.
#[tauri::command]
pub fn stream_open_permission_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    Ok(())
}

/// Stops the native stream as the app quits, so viewers see it end at once instead of when the
/// server notices the connection gone. Waits up to two seconds.
pub fn stop_stream_on_exit(app: &AppHandle) {
    let Some(stream) = app.try_state::<Stream>() else {
        return;
    };
    if !stream.0.is_streaming() {
        return;
    }
    let app = app.clone();
    let (done, wait) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        if let Some(stream) = app.try_state::<Stream>() {
            tauri::async_runtime::block_on(stream.0.stop());
        }
        let _ = done.send(());
    });
    let _ = wait.recv_timeout(std::time::Duration::from_secs(2));
}

/// The hardware encoders this machine has (measured once per run: about a second the first
/// time).
#[tauri::command]
pub async fn stream_caps(stream: State<'_, Stream>) -> Result<Vec<StreamCaps>, String> {
    Ok(stream.0.caps().await)
}

/// Starts the native stream with the `streamToken` from `POST /api/voice/token` (`stream:
/// true`): `{ url, token, targetId, preset, mode, codec, audio }`. Its frame key and send index
/// should be set first (`stream_set_key`, `stream_set_send_key_index`); until they are, nothing
/// it sends can be decrypted.
#[tauri::command]
pub async fn stream_start(
    stream: State<'_, Stream>,
    request: StreamRequest,
) -> Result<StreamInfo, String> {
    stream.0.start(request).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn stream_stop(stream: State<'_, Stream>) -> Result<(), String> {
    stream.0.stop().await;
    Ok(())
}

/// Installs a screen frame key (32 bytes) for `identity` in the screen room (for our own
/// sender, `<userId>-stream`) at ring index `index` (epoch mod 16).
#[tauri::command]
pub async fn stream_set_key(
    stream: State<'_, Stream>,
    identity: String,
    index: u32,
    key: Vec<u8>,
) -> Result<(), String> {
    stream
        .0
        .set_stream_key(identity, index, key)
        .await
        .map_err(|e| e.to_string())
}

/// The stream's sender switches to the key at `index` (on `e2ee_execute`).
#[tauri::command]
pub fn stream_set_send_key_index(stream: State<'_, Stream>, index: u32) -> Result<(), String> {
    stream
        .0
        .set_stream_send_key_index(index)
        .map_err(|e| e.to_string())
}

/// The stream pipeline's stats now (they also arrive once a second as `streamStats`).
#[tauri::command]
pub async fn stream_stats(stream: State<'_, Stream>) -> Result<StreamStats, String> {
    Ok(stream.0.stats().await)
}

/// Moves the running stream to another codec (a viewer who can't decode the current one
/// joined, or the last one left); resolves to the codec now streamed.
#[tauri::command]
pub async fn stream_set_codec(
    stream: State<'_, Stream>,
    codec: StreamCodec,
) -> Result<StreamCodec, String> {
    stream.0.set_codec(codec).await.map_err(|e| e.to_string())
}
