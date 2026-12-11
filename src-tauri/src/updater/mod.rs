//! Flux updates itself the way Discord does (docs/ARCHITECTURE.md, "Updates").
//!
//! The main window starts hidden. A launch takes the lock (gate.rs) and shows the splash while
//! it checks, and downloads, installs and starts Flux again when there is an update; up to date,
//! offline or slow, the main window shows once its page has loaded and the splash closes
//! (flow.rs). While Flux runs, a check every hour downloads and keeps what it finds, and the
//! titlebar offers "Restart to update"; nothing installs mid-call.
//!
//! The stable channel is the endpoint in `tauri.conf.json`; the beta channel is the rolling
//! `latest-beta` release's `latest.json`. The page says which (`update_set_channel`), and the
//! choice is kept for the next launch's check, which runs before the page does. Every package's
//! signature is checked against the key in `tauri.conf.json` (the plugin's check when it
//! downloads, disk.rs's again before a kept one installs), and only a newer version installs.
//!
//! Debug builds open at once and check only when asked (Settings, Updates), and never install:
//! on macOS the plugin would replace the build's folder instead of an app. `FLUX_LAUNCH_UPDATE`
//! set runs a debug build as a release build does.

mod disk;
mod flow;
mod gate;
#[cfg(debug_assertions)]
mod preview;
mod splash;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use log::Level;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindowBuilder};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Notify;

use disk::Disk;
use flow::{Host, Launched, Progress, Source, Splash, Status, Updater};
use gate::{Lock, Start};

/// The beta channel: the rolling `latest-beta` release's `latest.json`.
const BETA_ENDPOINT: &str =
    "https://github.com/NoahSmiley/fluxchat/releases/download/latest-beta/latest.json";
/// The event the main window's page hears the status on (src/stores/updates.ts).
const STATUS_EVENT: &str = "update-status";
/// The longest a package's download may take.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// The longest the main window waits for its page before showing.
const PAGE_WAIT: Duration = Duration::from_secs(3);

/// When the process started, for the launch's timings in the log.
static STARTED: OnceLock<Instant> = OnceLock::new();

/// Notes the process's start; call first thing.
pub fn started() {
    STARTED.get_or_init(Instant::now);
}

fn since_start() -> u128 {
    STARTED.get().map_or(0, |t| t.elapsed().as_millis())
}

/// Debug builds: `FLUX_WINDOWS_AT=x,y` puts the splash and the main window at (x, y) on the
/// desktop, takes no focus and shows no Dock icon, so a launch can be watched and captured from
/// off every screen without anything appearing in front of the person at the Mac. Release builds:
/// never.
pub(crate) fn windows_at() -> Option<(f64, f64)> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let at = std::env::var("FLUX_WINDOWS_AT").ok()?;
    let (x, y) = at.split_once(',')?;
    Some((x.trim().parse().ok()?, y.trim().parse().ok()?))
}

/// Whether the launch checks (and the shell installs): release builds, or a debug build run
/// with `FLUX_LAUNCH_UPDATE`.
fn launch_checks() -> bool {
    !cfg!(debug_assertions) || std::env::var_os("FLUX_LAUNCH_UPDATE").is_some()
}

/// Whether this copy of Flux may install over itself: never a debug build (but one opted in for a
/// test), and on macOS only an app bundle, as the plugin replaces the folder that holds the
/// executable.
fn installs_allowed() -> bool {
    if !launch_checks() {
        return false;
    }
    if cfg!(target_os = "macos") {
        return std::env::current_exe()
            .is_ok_and(|exe| exe.to_string_lossy().contains(".app/Contents/MacOS/"));
    }
    true
}

/// tauri-plugin-updater, on the channel chosen.
struct Plugin {
    app: AppHandle,
    beta: Arc<AtomicBool>,
    pubkey: String,
}

impl Source for Plugin {
    type Update = Update;

    fn version(update: &Update) -> String {
        update.version.clone()
    }

    async fn check(&self) -> Result<Option<Update>, String> {
        let mut builder = self
            .app
            .updater_builder()
            .timeout(flow::BACKGROUND_CHECK_TIMEOUT);
        if self.beta.load(Ordering::SeqCst) {
            let beta = BETA_ENDPOINT.parse().map_err(|e| format!("{e}"))?;
            builder = builder.endpoints(vec![beta]).map_err(|e| e.to_string())?;
        }
        let updater = builder.build().map_err(|e| e.to_string())?;
        updater.check().await.map_err(|e| e.to_string())
    }

    async fn download(&self, mut update: Update, progress: Progress) -> Result<Vec<u8>, String> {
        update.timeout = Some(DOWNLOAD_TIMEOUT);
        let mut downloaded = 0u64;
        update
            .download(
                move |chunk, total| {
                    downloaded += chunk as u64;
                    progress(downloaded, total);
                },
                || {},
            )
            .await
            .map_err(|e| e.to_string())
    }

    fn verify(&self, update: &Update, package: &[u8]) -> Result<(), String> {
        disk::verify(package, &update.signature, &self.pubkey)
    }

    async fn install(&self, update: Update, package: Vec<u8>) -> Result<(), String> {
        if !installs_allowed() {
            return Err("this build of Flux doesn't install updates".into());
        }
        // Unpacking and moving the app takes a moment; the splash keeps drawing meanwhile.
        tauri::async_runtime::spawn_blocking(move || update.install(package))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }
}

/// The main window's page: whether it has loaded, so the window never shows empty.
#[derive(Default)]
struct MainPage {
    loaded: AtomicBool,
    load: Notify,
}

/// The windows, the lock and the voice engine, for the flow.
struct Shell {
    app: AppHandle,
    lock: Arc<Lock>,
    page: Arc<MainPage>,
}

impl Host for Shell {
    fn splash(&self, step: Splash) {
        splash::show(&self.app, step);
    }

    fn open_main(&self) {
        let (app, lock, page) = (self.app.clone(), self.lock.clone(), self.page.clone());
        tauri::async_runtime::spawn(async move {
            if !page.loaded.load(Ordering::SeqCst) {
                let _ = tokio::time::timeout(PAGE_WAIT, page.load.notified()).await;
            }
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.show();
                if windows_at().is_none() {
                    let _ = main.set_focus();
                }
            }
            splash::close(&app);
            log::info!(
                "updates: the main window shows {} ms after start{}",
                since_start(),
                if page.loaded.load(Ordering::SeqCst) {
                    ""
                } else {
                    ", before its page loaded"
                }
            );
            // Open now: another launch beside this one opens without checking.
            let _ = tauri::async_runtime::spawn_blocking(move || lock.share()).await;
        });
    }

    fn hide_main(&self) {
        if let Some(main) = self.app.get_webview_window("main") {
            let _ = main.hide();
        }
    }

    fn relaunch(&self) {
        self.lock.release();
        self.app.request_restart();
    }

    fn in_call(&self) -> bool {
        crate::voice::busy(&self.app)
    }

    fn alone(&self) -> bool {
        self.lock.take_alone()
    }

    fn publish(&self, status: &Status) {
        let _ = self.app.emit_to("main", STATUS_EVENT, status);
    }

    fn note(&self, level: Level, message: &str) {
        log::log!(level, "updates: {message}");
    }
}

pub struct Updates {
    updater: Arc<Updater<Plugin, Shell>>,
    beta: Arc<AtomicBool>,
}

/// The main window, hidden until the launch opens it (it is `create: false` in tauri.conf.json,
/// so nothing shows before the lock is taken).
fn create_main(app: &tauri::App, page: Arc<MainPage>) -> tauri::Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .unwrap_or_default();
    let mut builder = WebviewWindowBuilder::from_config(app.handle(), &config)?.visible(false);
    if let Some((x, y)) = windows_at() {
        builder = builder.position(x, y).focused(false);
    }
    builder
        .on_page_load(move |_, payload| {
            if payload.event() == PageLoadEvent::Finished {
                page.loaded.store(true, Ordering::SeqCst);
                page.load.notify_one();
            }
        })
        .build()
        .map(drop)
}

/// Takes the lock, makes the windows and starts the launch (the module's comment). Quits
/// instead, before showing anything, when another launch is installing.
pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(target_os = "macos")]
    if windows_at().is_some() {
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
    #[cfg(debug_assertions)]
    if preview::run(app) {
        return Ok(());
    }
    let handle = app.handle().clone();
    let disk = Disk::new(handle.path().app_local_data_dir()?.join("updates"));
    let current = handle.package_info().version.to_string();
    let checks = launch_checks();
    let (lock, start) = if checks {
        let (lock, others) = Lock::take(disk.dir());
        let start = gate::decide(
            others,
            disk.mark().as_ref(),
            &current,
            flow::now_ms(),
            cfg!(windows),
        );
        (lock, start)
    } else {
        (Lock::none(), Start::OthersOpen)
    };
    if start == Start::Quit {
        // Nothing is on screen yet: the other launch opens Flux.
        std::process::exit(0);
    }

    let page = Arc::new(MainPage::default());
    create_main(app, page.clone())?;
    app.manage(splash::Step::default());
    if start == Start::Check {
        splash::show(&handle, Splash::Checking);
    }

    let beta = Arc::new(AtomicBool::new(disk.saved().beta));
    let pubkey = handle
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .unwrap_or_default()
        .to_string();
    let source = Plugin {
        app: handle.clone(),
        beta: beta.clone(),
        pubkey,
    };
    let shell = Shell {
        app: handle.clone(),
        lock: Arc::new(lock),
        page,
    };
    let updater = Updater::new(source, shell, disk, current);
    app.manage(Updates {
        updater: updater.clone(),
        beta,
    });

    tauri::async_runtime::spawn(async move {
        if !checks {
            updater.open_main_now();
            return updater.run(None).await;
        }
        match updater.launch(start).await {
            Launched::Opened { checked } => {
                let first = if checked {
                    flow::CHECK_EVERY
                } else {
                    flow::CHECK_SOON
                };
                updater.run(Some(first)).await;
            }
            Launched::Relaunching => {}
        }
    });
    Ok(())
}

/// Where updates stand: the version, the last check and its error (Settings, the titlebar).
#[tauri::command]
pub fn update_status(updates: State<'_, Updates>) -> Status {
    updates.updater.status()
}

/// Checks now (Settings, Updates).
#[tauri::command]
pub fn update_check_now(updates: State<'_, Updates>) {
    updates.updater.check_now();
}

/// Installs the update that is ready and starts Flux again on it ("Restart to update"). Refused
/// during a call.
#[tauri::command]
pub async fn update_restart(updates: State<'_, Updates>) -> Result<(), String> {
    updates.updater.restart_to_update().await
}

/// The stable or the beta channel, kept for the next launch; a change checks at once.
#[tauri::command]
pub fn update_set_channel(updates: State<'_, Updates>, beta: bool) {
    updates.beta.store(beta, Ordering::SeqCst);
    if updates.updater.set_beta(beta) {
        updates.updater.check_now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The stable channel: the latest release's `latest.json`.
    const STABLE_ENDPOINT: &str =
        "https://github.com/NoahSmiley/fluxchat/releases/latest/download/latest.json";

    fn config() -> serde_json::Value {
        serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap()
    }

    #[test]
    fn the_stable_channel_is_the_latest_release_signed_with_flux_key() {
        let config = config();
        let updater = &config["plugins"]["updater"];
        assert_eq!(updater["endpoints"], serde_json::json!([STABLE_ENDPOINT]));
        // Flux's minisign key since 0.8.0 (key id 642DD0E4D5917DC4); never another.
        let key = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            updater["pubkey"].as_str().unwrap(),
        )
        .unwrap();
        assert!(String::from_utf8(key)
            .unwrap()
            .contains("minisign public key: 642DD0E4D5917DC4"));
        assert!(updater.get("dangerousInsecureTransportProtocol").is_none());
        assert!(BETA_ENDPOINT.starts_with("https://github.com/NoahSmiley/fluxchat/releases/"));
    }

    /// Passive: the installer's own "Updating Flux" page, no buttons, closing itself; a
    /// currentUser install asks for no administrator either way (docs/ARCHITECTURE.md, "Updates").
    #[test]
    fn windows_installs_passively_into_the_users_own_folder() {
        let config = config();
        assert_eq!(
            config["plugins"]["updater"]["windows"]["installMode"],
            "passive"
        );
        assert_eq!(
            config["bundle"]["windows"]["nsis"]["installMode"],
            "currentUser"
        );
        // A Windows checkout may have it with CRLF line ends.
        let template = include_str!("../../windows/installer.nsi").replace("\r\n", "\n");
        assert!(template
            .contains("!if \"${INSTALLMODE}\" == \"currentUser\"\n  RequestExecutionLevel user"));
    }

    #[test]
    fn the_main_window_waits_for_the_launch() {
        let config = config();
        let windows = config["app"]["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 1);
        assert_eq!(
            windows[0]["create"], false,
            "made by updater::setup once the lock is taken"
        );
        assert_eq!(
            windows[0]["visible"], false,
            "shown once the launch opens it"
        );
        let vite = include_str!("../../../vite.config.ts");
        assert!(
            vite.contains("splash: resolve(__dirname, \"splash.html\")"),
            "the splash's page is built"
        );
    }
}
