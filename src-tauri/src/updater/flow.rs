//! What Flux does about updates, apart from the plugin and the windows (mod.rs wires those in).
//!
//! * **At launch**, behind the splash: a check with a short timeout. Up to date, offline or slow,
//!   Flux opens as it is. An update found is downloaded (or taken from what a check while Flux ran
//!   kept), installed, and Flux starts again on it, with nobody clicking anything. A download,
//!   signature or install that fails is noted, Flux opens as it is, and the next launch tries
//!   again. A download still going after two minutes (or stalled) finishes in the background
//!   instead, and is installed at the next launch.
//! * **While it runs**: a check every hour (two minutes after a launch that couldn't check), which
//!   downloads what it finds and keeps it. Nothing installs while Flux runs, so nothing ever ends
//!   a call: the update goes in at the next launch, or when the person picks "Restart to update",
//!   which is refused during a call.
//!
//! Generic over the plugin ([`Source`]) and the windows ([`Host`]), so tests drive it with fakes.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use log::Level;
use serde::Serialize;
use tokio::sync::Notify;
use tokio::time::Instant;

use super::disk::{Disk, Mark};
use super::gate::Start;

/// How long the launch waits for a check's answer before opening Flux without one.
pub const CHECK_TIMEOUT: Duration = Duration::from_secs(3);
/// A check while Flux runs.
pub const BACKGROUND_CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// The longest the splash shows a download; after that it finishes in the background.
pub const DOWNLOAD_BUDGET: Duration = Duration::from_secs(120);
/// A download with no bytes for this long is given up on at launch (and finishes, or fails, in
/// the background).
pub const STALL_TIMEOUT: Duration = Duration::from_secs(20);
/// Between checks while Flux runs.
pub const CHECK_EVERY: Duration = Duration::from_secs(60 * 60);
/// The first check while Flux runs, after a launch that couldn't check.
pub const CHECK_SOON: Duration = Duration::from_secs(2 * 60);

/// Bytes downloaded so far, and the package's size when the server says it.
pub type Progress = Arc<dyn Fn(u64, Option<u64>) + Send + Sync>;

/// The updater plugin, as the flow uses it.
pub trait Source: Send + Sync + 'static {
    type Update: Clone + Send + Sync + 'static;

    fn version(update: &Self::Update) -> String;

    /// A newer version on the channel, if there is one (never an older one).
    fn check(&self) -> impl Future<Output = Result<Option<Self::Update>, String>> + Send;

    /// The update's package, its signature checked.
    fn download(
        &self,
        update: Self::Update,
        progress: Progress,
    ) -> impl Future<Output = Result<Vec<u8>, String>> + Send;

    /// Checks a kept package against the update's signature again.
    fn verify(&self, update: &Self::Update, package: &[u8]) -> Result<(), String>;

    /// Installs the package. On Windows the plugin hands over to the installer and quits Flux,
    /// so this returns only on failure; on macOS it replaces the app and returns.
    fn install(
        &self,
        update: Self::Update,
        package: Vec<u8>,
    ) -> impl Future<Output = Result<(), String>> + Send;
}

/// The windows and the rest of the app, as the flow uses them.
pub trait Host: Send + Sync + 'static {
    /// Shows the splash (making it if need be) at this step.
    fn splash(&self, splash: Splash);
    /// Shows the main window and closes the splash.
    fn open_main(&self);
    /// Hides the main window, before an install from it.
    fn hide_main(&self);
    /// Starts Flux again, on the version just installed.
    fn relaunch(&self);
    /// Whether a call or a stream is on.
    fn in_call(&self) -> bool;
    /// Whether this is the only Flux open (installing closes every other), taking the lock to
    /// install if it is.
    fn alone(&self) -> bool;
    /// The status changed: tell the page.
    fn publish(&self, status: &Status);
    /// A line for the log (Settings, Debug, "Copy logs").
    fn note(&self, level: Level, message: &str);
}

/// The splash's step (src/splash).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum Splash {
    Checking,
    Downloading {
        version: String,
        percent: Option<u8>,
    },
    Installing {
        version: String,
    },
    Restarting {
        version: String,
    },
    /// Checked; the main window is on its way.
    Opening,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    /// Not checked since Flux started.
    #[default]
    Idle,
    Checking,
    UpToDate,
    Downloading,
    /// Downloaded and kept: it installs at the next launch, or on "Restart to update".
    Ready,
    Failed,
}

/// What Settings and the titlebar show (src/stores/updates.ts).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The version running.
    pub version: String,
    pub state: State,
    /// The update's version, while it downloads and once it is ready.
    pub available: Option<String>,
    /// The download's progress in percent, when its size is known.
    pub progress: Option<u8>,
    /// When a check last got an answer, in milliseconds since the Unix epoch.
    pub last_check: Option<u64>,
    /// What went wrong the last time, until a check gets an answer.
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Launched {
    /// Flux opened as it is; `checked` when the check got an answer.
    Opened { checked: bool },
    /// An update is installed and Flux is starting again on it.
    Relaunching,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

pub struct Updater<S: Source, H: Host> {
    source: S,
    host: H,
    disk: Disk,
    /// The version running.
    current: String,
    status: Mutex<Status>,
    /// The update downloaded and kept, to install.
    ready: Mutex<Option<S::Update>>,
    /// One check, download or install at a time.
    work: Arc<tokio::sync::Mutex<()>>,
    /// "Check now", or the channel changed.
    poke: Notify,
    /// While the launch waits on a download, its progress shows on the splash.
    splash_follows: AtomicBool,
    /// When the last bytes of a download came.
    last_bytes: Mutex<Instant>,
    /// state.json is read and written whole; one writer at a time.
    saving: Mutex<()>,
}

impl<S: Source, H: Host> Updater<S, H> {
    pub fn new(source: S, host: H, disk: Disk, current: String) -> Arc<Self> {
        let saved = disk.saved();
        let status = Status {
            version: current.clone(),
            last_check: saved.last_check,
            error: saved.error,
            ..Status::default()
        };
        Arc::new(Self {
            source,
            host,
            disk,
            current,
            status: Mutex::new(status),
            ready: Mutex::new(None),
            work: Arc::new(tokio::sync::Mutex::new(())),
            poke: Notify::new(),
            splash_follows: AtomicBool::new(false),
            last_bytes: Mutex::new(Instant::now()),
            saving: Mutex::new(()),
        })
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    /// Opens Flux with no launch check (a debug build).
    pub fn open_main_now(&self) {
        self.host.open_main();
    }

    /// Keeps the channel; whether it changed.
    pub fn set_beta(&self, beta: bool) -> bool {
        let _saving = self.saving.lock().unwrap();
        let mut saved = self.disk.saved();
        if saved.beta == beta {
            return false;
        }
        saved.beta = beta;
        self.disk.save(&saved);
        true
    }

    /// Changes the status; tells the page and keeps the check's result when anything changed.
    fn update_status(&self, change: impl FnOnce(&mut Status)) -> bool {
        let (status, keep) = {
            let mut status = self.status.lock().unwrap();
            let before = status.clone();
            change(&mut status);
            if *status == before {
                return false;
            }
            let keep = status.last_check != before.last_check || status.error != before.error;
            (status.clone(), keep)
        };
        if keep {
            let _saving = self.saving.lock().unwrap();
            let mut saved = self.disk.saved();
            saved.last_check = status.last_check;
            saved.error = status.error.clone();
            self.disk.save(&saved);
        }
        self.host.publish(&status);
        true
    }

    fn note(&self, level: Level, message: &str) {
        self.host.note(level, message);
    }

    fn failed(&self, error: String) {
        self.note(Level::Warn, &error);
        let ready = self.ready.lock().unwrap().is_some();
        self.update_status(|s| {
            s.state = if ready { State::Ready } else { State::Failed };
            if !ready {
                s.available = None;
            }
            s.progress = None;
            s.error = Some(error);
        });
    }

    fn up_to_date(&self) {
        self.update_status(|s| {
            s.state = State::UpToDate;
            s.available = None;
            s.progress = None;
            s.last_check = Some(now_ms());
            s.error = None;
        });
    }

    fn set_ready(&self, update: S::Update) {
        let version = S::version(&update);
        let was = self
            .ready
            .lock()
            .unwrap()
            .replace(update)
            .map(|u| S::version(&u));
        if was.as_deref() != Some(version.as_str()) {
            self.note(
                Level::Info,
                &format!("Flux {version} is ready; it installs at the next launch, or on Restart to update"),
            );
        }
        self.update_status(|s| {
            s.state = State::Ready;
            s.available = Some(version);
            s.progress = None;
            s.last_check = Some(now_ms());
            s.error = None;
        });
    }

    /// The package kept for `update`, if it is there and still verifies.
    fn kept(&self, update: &S::Update) -> Option<Vec<u8>> {
        let version = S::version(update);
        let package = self.disk.package(&version)?;
        match self.source.verify(update, &package) {
            Ok(()) => Some(package),
            Err(e) => {
                self.note(
                    Level::Warn,
                    &format!("the kept package of Flux {version} doesn't verify ({e}); downloading it again"),
                );
                self.disk.drop_packages();
                None
            }
        }
    }

    fn bytes_came(&self) {
        *self.last_bytes.lock().unwrap() = Instant::now();
    }

    fn downloaded(&self, version: &str, downloaded: u64, total: Option<u64>) {
        self.bytes_came();
        let percent = total
            .filter(|&t| t > 0)
            .map(|t| (downloaded.min(t) * 100 / t) as u8);
        let changed = self.update_status(|s| {
            s.state = State::Downloading;
            s.available = Some(version.to_string());
            s.progress = percent;
        });
        if changed && self.splash_follows.load(Ordering::SeqCst) {
            self.host.splash(Splash::Downloading {
                version: version.to_string(),
                percent,
            });
        }
    }

    /// Downloads `update`'s package (its signature checked by the plugin) and keeps it.
    async fn fetch(self: &Arc<Self>, update: S::Update) -> Result<Vec<u8>, String> {
        let version = S::version(&update);
        let me = self.clone();
        let progress: Progress = {
            let version = version.clone();
            Arc::new(move |downloaded, total| me.downloaded(&version, downloaded, total))
        };
        let package = self.source.download(update, progress).await?;
        if let Err(e) = self.disk.keep_package(&version, &package) {
            self.note(
                Level::Warn,
                &format!("couldn't keep the package of Flux {version}: {e}"),
            );
        }
        Ok(package)
    }

    /// Installs `package`, leaving the mark the next launch reads, and starts Flux again on it.
    async fn install(self: &Arc<Self>, update: S::Update, package: Vec<u8>) -> Result<(), String> {
        let version = S::version(&update);
        self.host.splash(Splash::Installing {
            version: version.clone(),
        });
        let mark = Mark {
            version: version.clone(),
            from: self.current.clone(),
            at: now_ms(),
        };
        if let Err(e) = self.disk.set_mark(&mark) {
            self.note(
                Level::Warn,
                &format!("couldn't leave the install's mark: {e}"),
            );
        }
        self.note(
            Level::Info,
            &format!("installing Flux {version} over {}", self.current),
        );
        match self.source.install(update, package).await {
            Ok(()) => {
                self.host.splash(Splash::Restarting { version });
                self.host.relaunch();
                Ok(())
            }
            Err(e) => {
                self.disk.clear_mark();
                self.disk.drop_packages();
                *self.ready.lock().unwrap() = None;
                self.failed(format!(
                    "Flux {version} didn't install: {e}. Flux tries again the next time it starts."
                ));
                Err(e)
            }
        }
    }

    fn open(&self, began: Instant, why: &str, checked: bool) -> Launched {
        self.note(
            Level::Info,
            &format!(
                "launch: {why}; opening after {} ms",
                began.elapsed().as_millis()
            ),
        );
        self.host.open_main();
        Launched::Opened { checked }
    }

    /// The launch, from what the lock and the last install's mark said (gate.rs). `Start::Quit`
    /// is the caller's: it quits before showing anything.
    pub async fn launch(self: &Arc<Self>, start: Start) -> Launched {
        let began = Instant::now();
        match start {
            // Were `Quit` to come here, opening without a check is the safe way through.
            Start::Quit | Start::OthersOpen => {
                return self.open(began, "another Flux is open, so no check", false);
            }
            Start::JustUpdated { from } => {
                self.disk.clear_mark();
                self.disk.drop_packages();
                self.note(
                    Level::Info,
                    &format!("updated from Flux {from} to {}", self.current),
                );
                self.up_to_date();
                return self.open(began, "just updated", true);
            }
            Start::DidNotFinish { version } => {
                self.disk.clear_mark();
                self.failed(format!(
                    "The update to Flux {version} didn't finish. Flux tries again the next time it starts."
                ));
                return self.open(began, "the last update didn't finish", false);
            }
            Start::Check => self.disk.clear_mark(),
        }

        self.host.splash(Splash::Checking);
        self.update_status(|s| s.state = State::Checking);
        let update = match tokio::time::timeout(CHECK_TIMEOUT, self.source.check()).await {
            Err(_) => {
                self.failed(format!(
                    "No answer from the update server in {} seconds.",
                    CHECK_TIMEOUT.as_secs()
                ));
                return self.open(began, "no answer in time", false);
            }
            Ok(Err(e)) => {
                self.failed(format!("The update check failed: {e}"));
                return self.open(began, "the check failed", false);
            }
            Ok(Ok(None)) => {
                self.up_to_date();
                self.host.splash(Splash::Opening);
                return self.open(began, "up to date", true);
            }
            Ok(Ok(Some(update))) => update,
        };

        let version = S::version(&update);
        self.note(Level::Info, &format!("launch: Flux {version} is out"));
        let package = match self.kept(&update) {
            Some(package) => package,
            None => match self.download_at_launch(update.clone()).await {
                Some(package) => package,
                None => return self.open(began, "no update installed", true),
            },
        };
        match self.install(update, package).await {
            Ok(()) => {
                self.note(
                    Level::Info,
                    &format!(
                        "launch: installed Flux {version} in {} ms",
                        began.elapsed().as_millis()
                    ),
                );
                Launched::Relaunching
            }
            Err(_) => self.open(began, "the install failed", true),
        }
    }

    /// Downloads at launch, its progress on the splash, while it moves and for up to
    /// [`DOWNLOAD_BUDGET`]. A slower one goes on in the background (ready at the end); `None`
    /// then, and when it fails.
    async fn download_at_launch(self: &Arc<Self>, update: S::Update) -> Option<Vec<u8>> {
        let version = S::version(&update);
        let work = self.work.clone().lock_owned().await;
        self.bytes_came();
        self.splash_follows.store(true, Ordering::SeqCst);
        self.host.splash(Splash::Downloading {
            version: version.clone(),
            percent: None,
        });
        self.update_status(|s| {
            s.state = State::Downloading;
            s.available = Some(version.clone());
            s.progress = None;
        });
        let mut task = {
            let me = self.clone();
            let update = update.clone();
            tokio::spawn(async move {
                let package = me.fetch(update).await;
                drop(work);
                package
            })
        };
        let started = Instant::now();
        let finished = loop {
            tokio::select! {
                joined = &mut task => break Some(joined),
                () = tokio::time::sleep(Duration::from_millis(250)) => {
                    let stalled = self.last_bytes.lock().unwrap().elapsed() >= STALL_TIMEOUT;
                    if stalled || started.elapsed() >= DOWNLOAD_BUDGET {
                        break None;
                    }
                }
            }
        };
        self.splash_follows.store(false, Ordering::SeqCst);
        match finished {
            Some(Ok(Ok(package))) => Some(package),
            Some(Ok(Err(e))) => {
                self.disk.drop_packages();
                self.failed(format!("Flux {version} didn't download: {e}"));
                None
            }
            Some(Err(e)) => {
                self.failed(format!("Flux {version} didn't download: {e}"));
                None
            }
            None => {
                self.note(
                    Level::Info,
                    &format!("launch: Flux {version} is downloading slowly; it finishes in the background"),
                );
                let me = self.clone();
                tokio::spawn(async move {
                    match task.await {
                        Ok(Ok(_)) => me.set_ready(update),
                        Ok(Err(e)) => {
                            me.disk.drop_packages();
                            me.failed(format!("Flux {version} didn't download: {e}"));
                        }
                        Err(e) => me.failed(format!("Flux {version} didn't download: {e}")),
                    }
                });
                None
            }
        }
    }

    /// Checks while Flux runs: hourly (`first` the first time; `None` waits for "Check now").
    pub async fn run(self: Arc<Self>, first: Option<Duration>) {
        match first {
            Some(first) => self.wait(first).await,
            None => self.poke.notified().await,
        }
        loop {
            self.check_in_background().await;
            self.wait(CHECK_EVERY).await;
        }
    }

    async fn wait(&self, time: Duration) {
        tokio::select! {
            () = tokio::time::sleep(time) => {}
            () = self.poke.notified() => {}
        }
    }

    /// Checks now (Settings, "Check now"; the channel changed), on the loop's turn.
    pub fn check_now(&self) {
        self.poke.notify_one();
    }

    /// One check while Flux runs: an update found is downloaded and kept, never installed.
    pub async fn check_in_background(self: &Arc<Self>) {
        let _work = self.work.clone().lock_owned().await;
        let ready = self.ready.lock().unwrap().clone();
        if ready.is_none() {
            self.update_status(|s| s.state = State::Checking);
        }
        let update = match tokio::time::timeout(BACKGROUND_CHECK_TIMEOUT, self.source.check()).await
        {
            Err(_) => return self.failed("No answer from the update server.".into()),
            Ok(Err(e)) => return self.failed(format!("The update check failed: {e}")),
            Ok(Ok(update)) => update,
        };
        let Some(update) = update else {
            // The channel changed, or the release was taken back: nothing to install after all.
            if ready.is_some() {
                *self.ready.lock().unwrap() = None;
                self.disk.drop_packages();
            }
            return self.up_to_date();
        };
        let version = S::version(&update);
        let have = ready.as_ref().is_some_and(|r| S::version(r) == version);
        if have || self.kept(&update).is_some() {
            return self.set_ready(update);
        }
        self.update_status(|s| {
            s.state = State::Downloading;
            s.available = Some(version.clone());
            s.progress = None;
        });
        match self.fetch(update.clone()).await {
            Ok(_) => self.set_ready(update),
            Err(e) => {
                self.disk.drop_packages();
                self.failed(format!("Flux {version} didn't download: {e}"));
            }
        }
    }

    /// "Restart to update": installs the ready update now and starts Flux again on it. Refused
    /// during a call, and while another Flux window is open (installing would close it).
    pub async fn restart_to_update(self: &Arc<Self>) -> Result<(), String> {
        const IN_CALL: &str = "Flux restarts to update once the call is over.";
        if self.host.in_call() {
            return Err(IN_CALL.into());
        }
        let update = self
            .ready
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "No update is ready yet.".to_string())?;
        let _work = self.work.clone().lock_owned().await;
        if self.host.in_call() {
            return Err(IN_CALL.into());
        }
        let Some(package) = self.kept(&update) else {
            *self.ready.lock().unwrap() = None;
            self.update_status(|s| {
                s.state = State::Idle;
                s.available = None;
            });
            self.check_now();
            return Err("The downloaded update is gone; Flux is downloading it again.".into());
        };
        if !self.host.alone() {
            return Err("Another Flux window is open. Close it, then restart to update.".into());
        }
        self.host.hide_main();
        self.install(update, package)
            .await
            .inspect_err(|_| self.host.open_main())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::AtomicUsize;

    const CURRENT: &str = "0.8.4";
    const PACKAGE: &[u8] = b"signed package";

    #[derive(Clone, Copy)]
    enum Check {
        UpToDate,
        Found(&'static str),
        Fail(&'static str),
        /// No answer, ever.
        Hang,
    }

    #[derive(Clone, Copy)]
    enum Download {
        /// `chunks` equal parts, `step` apart.
        Ok {
            step: Duration,
            chunks: u64,
        },
        Fail(&'static str),
        /// A first quarter, then nothing.
        Stall,
    }

    struct Script {
        checks: Mutex<VecDeque<Check>>,
        download: Mutex<Download>,
        install: Mutex<Result<(), String>>,
        downloads: AtomicUsize,
        installs: AtomicUsize,
    }

    #[derive(Clone)]
    struct FakeSource(Arc<Script>);

    #[derive(Clone, Debug, PartialEq)]
    struct FakeUpdate(String);

    impl Source for FakeSource {
        type Update = FakeUpdate;

        fn version(update: &FakeUpdate) -> String {
            update.0.clone()
        }

        /// The checks in order, the last one again from then on.
        async fn check(&self) -> Result<Option<FakeUpdate>, String> {
            let next = {
                let mut checks = self.0.checks.lock().unwrap();
                if checks.len() > 1 {
                    checks.pop_front()
                } else {
                    checks.front().copied()
                }
            }
            .unwrap_or(Check::UpToDate);
            match next {
                Check::UpToDate => Ok(None),
                Check::Found(version) => Ok(Some(FakeUpdate(version.into()))),
                Check::Fail(e) => Err(e.into()),
                Check::Hang => std::future::pending().await,
            }
        }

        async fn download(
            &self,
            _update: FakeUpdate,
            progress: Progress,
        ) -> Result<Vec<u8>, String> {
            self.0.downloads.fetch_add(1, Ordering::SeqCst);
            let download = *self.0.download.lock().unwrap();
            match download {
                Download::Ok { step, chunks } => {
                    for chunk in 1..=chunks {
                        tokio::time::sleep(step).await;
                        progress(chunk * 100 / chunks, Some(100));
                    }
                    Ok(PACKAGE.to_vec())
                }
                Download::Fail(e) => Err(e.into()),
                Download::Stall => {
                    progress(25, Some(100));
                    std::future::pending().await
                }
            }
        }

        fn verify(&self, _update: &FakeUpdate, package: &[u8]) -> Result<(), String> {
            if package == PACKAGE {
                Ok(())
            } else {
                Err("signature mismatch".into())
            }
        }

        async fn install(&self, _update: FakeUpdate, package: Vec<u8>) -> Result<(), String> {
            assert_eq!(package, PACKAGE);
            self.0.installs.fetch_add(1, Ordering::SeqCst);
            self.0.install.lock().unwrap().clone()
        }
    }

    #[derive(Clone, Debug, PartialEq)]
    enum Event {
        Splash(Splash),
        OpenMain,
        HideMain,
        Relaunch,
    }

    #[derive(Default)]
    struct Shell {
        events: Mutex<Vec<Event>>,
        notes: Mutex<Vec<(Level, String)>>,
        published: Mutex<Vec<Status>>,
        in_call: AtomicBool,
        others_open: AtomicBool,
    }

    #[derive(Clone)]
    struct FakeHost(Arc<Shell>);

    impl Host for FakeHost {
        fn splash(&self, splash: Splash) {
            self.0.events.lock().unwrap().push(Event::Splash(splash));
        }
        fn open_main(&self) {
            self.0.events.lock().unwrap().push(Event::OpenMain);
        }
        fn hide_main(&self) {
            self.0.events.lock().unwrap().push(Event::HideMain);
        }
        fn relaunch(&self) {
            self.0.events.lock().unwrap().push(Event::Relaunch);
        }
        fn in_call(&self) -> bool {
            self.0.in_call.load(Ordering::SeqCst)
        }
        fn alone(&self) -> bool {
            !self.0.others_open.load(Ordering::SeqCst)
        }
        fn publish(&self, status: &Status) {
            self.0.published.lock().unwrap().push(status.clone());
        }
        fn note(&self, level: Level, message: &str) {
            self.0
                .notes
                .lock()
                .unwrap()
                .push((level, message.to_string()));
        }
    }

    struct Fixture {
        updater: Arc<Updater<FakeSource, FakeHost>>,
        script: Arc<Script>,
        shell: Arc<Shell>,
        dir: tempfile::TempDir,
    }

    impl Fixture {
        fn new(checks: &[Check], download: Download) -> Self {
            let script = Arc::new(Script {
                checks: Mutex::new(checks.iter().copied().collect()),
                download: Mutex::new(download),
                install: Mutex::new(Ok(())),
                downloads: AtomicUsize::new(0),
                installs: AtomicUsize::new(0),
            });
            let shell = Arc::new(Shell::default());
            let dir = tempfile::tempdir().unwrap();
            let updater = Updater::new(
                FakeSource(script.clone()),
                FakeHost(shell.clone()),
                Disk::new(dir.path().to_path_buf()),
                CURRENT.into(),
            );
            Self {
                updater,
                script,
                shell,
                dir,
            }
        }

        fn disk(&self) -> Disk {
            Disk::new(self.dir.path().to_path_buf())
        }

        fn events(&self) -> Vec<Event> {
            self.shell.events.lock().unwrap().clone()
        }

        fn warnings(&self) -> Vec<String> {
            let notes = self.shell.notes.lock().unwrap();
            notes
                .iter()
                .filter(|(l, _)| *l == Level::Warn)
                .map(|(_, m)| m.clone())
                .collect()
        }

        fn installs(&self) -> usize {
            self.script.installs.load(Ordering::SeqCst)
        }

        fn downloads(&self) -> usize {
            self.script.downloads.load(Ordering::SeqCst)
        }
    }

    const QUICK: Download = Download::Ok {
        step: Duration::from_millis(100),
        chunks: 4,
    };

    fn downloading(percent: Option<u8>) -> Event {
        Event::Splash(Splash::Downloading {
            version: "0.9.0".into(),
            percent,
        })
    }

    #[tokio::test(start_paused = true)]
    async fn up_to_date_opens_at_once() {
        let f = Fixture::new(&[Check::UpToDate], QUICK);
        let began = Instant::now();
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: true }
        );
        assert_eq!(
            began.elapsed(),
            Duration::ZERO,
            "no wait beyond the check itself"
        );
        assert_eq!(
            f.events(),
            [
                Event::Splash(Splash::Checking),
                Event::Splash(Splash::Opening),
                Event::OpenMain
            ]
        );
        let status = f.updater.status();
        assert_eq!(status.state, State::UpToDate);
        assert!(status.last_check.is_some());
        assert_eq!(
            f.disk().saved().last_check,
            status.last_check,
            "kept for the next launch"
        );
        assert_eq!((f.downloads(), f.installs()), (0, 0));
    }

    #[tokio::test(start_paused = true)]
    async fn a_check_without_an_answer_opens_flux_after_three_seconds() {
        let f = Fixture::new(&[Check::Hang], QUICK);
        let began = Instant::now();
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: false }
        );
        assert_eq!(began.elapsed(), CHECK_TIMEOUT);
        assert_eq!(
            f.events(),
            [Event::Splash(Splash::Checking), Event::OpenMain]
        );
        let status = f.updater.status();
        assert_eq!(status.state, State::Failed);
        assert_eq!(
            status.error.as_deref(),
            Some("No answer from the update server in 3 seconds.")
        );
        assert_eq!(f.warnings(), [status.error.unwrap()]);
    }

    #[tokio::test(start_paused = true)]
    async fn offline_opens_flux_at_once() {
        let f = Fixture::new(&[Check::Fail("error sending request")], QUICK);
        let began = Instant::now();
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: false }
        );
        assert_eq!(began.elapsed(), Duration::ZERO);
        assert_eq!(
            f.events(),
            [Event::Splash(Splash::Checking), Event::OpenMain]
        );
        assert_eq!(
            f.updater.status().error.as_deref(),
            Some("The update check failed: error sending request")
        );
    }

    #[tokio::test(start_paused = true)]
    async fn an_update_found_downloads_installs_and_starts_flux_again_on_it() {
        let f = Fixture::new(&[Check::Found("0.9.0")], QUICK);
        assert_eq!(f.updater.launch(Start::Check).await, Launched::Relaunching);
        assert_eq!(
            f.events(),
            [
                Event::Splash(Splash::Checking),
                downloading(None),
                downloading(Some(25)),
                downloading(Some(50)),
                downloading(Some(75)),
                downloading(Some(100)),
                Event::Splash(Splash::Installing {
                    version: "0.9.0".into()
                }),
                Event::Splash(Splash::Restarting {
                    version: "0.9.0".into()
                }),
                Event::Relaunch,
            ],
            "nobody clicks anything, and the main window never opens on the old version"
        );
        assert_eq!((f.downloads(), f.installs()), (1, 1));
        let mark = f.disk().mark().expect("the next launch reads how it went");
        assert_eq!(
            (mark.version.as_str(), mark.from.as_str()),
            ("0.9.0", CURRENT)
        );
        assert!(f.warnings().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_package_kept_from_a_background_check_installs_without_downloading() {
        let f = Fixture::new(&[Check::Found("0.9.0")], QUICK);
        f.disk().keep_package("0.9.0", PACKAGE).unwrap();
        assert_eq!(f.updater.launch(Start::Check).await, Launched::Relaunching);
        assert_eq!((f.downloads(), f.installs()), (0, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_kept_package_that_no_longer_verifies_is_downloaded_again() {
        let f = Fixture::new(&[Check::Found("0.9.0")], QUICK);
        f.disk().keep_package("0.9.0", b"altered on disk").unwrap();
        assert_eq!(f.updater.launch(Start::Check).await, Launched::Relaunching);
        assert_eq!((f.downloads(), f.installs()), (1, 1));
        assert_eq!(f.warnings().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_download_or_signature_opens_this_version_and_is_noted() {
        let f = Fixture::new(
            &[Check::Found("0.9.0"), Check::Found("0.9.0")],
            Download::Fail("signature verification failed"),
        );
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: true }
        );
        assert_eq!(f.events().last(), Some(&Event::OpenMain));
        assert!(!f.events().contains(&Event::Relaunch));
        assert_eq!(f.installs(), 0);
        let error = "Flux 0.9.0 didn't download: signature verification failed";
        assert_eq!(f.updater.status().error.as_deref(), Some(error));
        assert_eq!(f.updater.status().state, State::Failed);
        assert_eq!(f.warnings(), [error]);
        assert_eq!(
            f.disk().saved().error.as_deref(),
            Some(error),
            "Settings shows it after a restart too"
        );
        assert_eq!(f.disk().package("0.9.0"), None);

        // The next launch tries again, and gets it.
        *f.script.download.lock().unwrap() = QUICK;
        assert_eq!(f.updater.launch(Start::Check).await, Launched::Relaunching);
        assert_eq!(f.installs(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_install_opens_this_version_and_is_noted() {
        let f = Fixture::new(&[Check::Found("0.9.0")], QUICK);
        *f.script.install.lock().unwrap() = Err("Permission denied".into());
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: true }
        );
        assert_eq!(f.installs(), 1);
        let events = f.events();
        assert_eq!(events.last(), Some(&Event::OpenMain));
        assert!(!events.contains(&Event::Relaunch));
        assert_eq!(
            f.disk().mark(),
            None,
            "no mark of an install that didn't happen"
        );
        assert_eq!(f.disk().package("0.9.0"), None);
        assert_eq!(
            f.warnings(),
            ["Flux 0.9.0 didn't install: Permission denied. Flux tries again the next time it starts."]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_download_opens_flux_and_finishes_in_the_background() {
        // 16 x 10 s: moving, but past the two minutes the splash waits.
        let slow = Download::Ok {
            step: Duration::from_secs(10),
            chunks: 16,
        };
        let f = Fixture::new(&[Check::Found("0.9.0")], slow);
        let began = Instant::now();
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: true }
        );
        let waited = began.elapsed();
        assert!(
            waited >= DOWNLOAD_BUDGET && waited < DOWNLOAD_BUDGET + Duration::from_secs(1),
            "{waited:?}"
        );
        assert_eq!(f.events().last(), Some(&Event::OpenMain));
        tokio::time::sleep(Duration::from_secs(60)).await;
        let status = f.updater.status();
        assert_eq!(
            (status.state, status.available.as_deref()),
            (State::Ready, Some("0.9.0"))
        );
        assert_eq!(f.installs(), 0, "it waits for the next launch");
        assert_eq!(f.disk().package("0.9.0").as_deref(), Some(PACKAGE));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_download_opens_flux() {
        let f = Fixture::new(&[Check::Found("0.9.0")], Download::Stall);
        let began = Instant::now();
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: true }
        );
        let waited = began.elapsed();
        assert!(
            waited >= STALL_TIMEOUT && waited < STALL_TIMEOUT + Duration::from_secs(1),
            "{waited:?}"
        );
        assert_eq!(f.installs(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_background_update_during_a_call_never_installs_mid_call() {
        let f = Fixture::new(&[Check::UpToDate, Check::Found("0.9.0")], QUICK);
        assert_eq!(
            f.updater.launch(Start::Check).await,
            Launched::Opened { checked: true }
        );
        f.shell.in_call.store(true, Ordering::SeqCst);

        // The hourly check, mid-call: it downloads and keeps the update, and that's all.
        let run = tokio::spawn(f.updater.clone().run(Some(CHECK_EVERY)));
        tokio::time::sleep(CHECK_EVERY + Duration::from_secs(5)).await;
        let status = f.updater.status();
        assert_eq!(
            (status.state, status.available.as_deref()),
            (State::Ready, Some("0.9.0"))
        );
        assert_eq!((f.downloads(), f.installs()), (1, 0));

        // Restart to update is refused during the call.
        assert_eq!(
            f.updater.restart_to_update().await,
            Err("Flux restarts to update once the call is over.".into())
        );
        assert_eq!(f.installs(), 0);
        let after_launch = [
            Event::Splash(Splash::Checking),
            Event::Splash(Splash::Opening),
            Event::OpenMain,
        ];
        assert_eq!(
            f.events(),
            after_launch,
            "no splash, no window hidden, no relaunch mid-call"
        );

        // Hours of calls later, still nothing installed and nothing downloaded again.
        tokio::time::sleep(CHECK_EVERY * 3).await;
        assert_eq!((f.downloads(), f.installs()), (1, 0));

        // Once the call is over, the person's restart installs it.
        f.shell.in_call.store(false, Ordering::SeqCst);
        assert_eq!(f.updater.restart_to_update().await, Ok(()));
        assert_eq!(f.installs(), 1);
        assert_eq!(
            f.events()[after_launch.len()..],
            [
                Event::HideMain,
                Event::Splash(Splash::Installing {
                    version: "0.9.0".into()
                }),
                Event::Splash(Splash::Restarting {
                    version: "0.9.0".into()
                }),
                Event::Relaunch,
            ]
        );
        run.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn restart_to_update_waits_while_another_flux_window_is_open() {
        let f = Fixture::new(&[Check::Found("0.9.0")], QUICK);
        f.updater.check_in_background().await;
        f.shell.others_open.store(true, Ordering::SeqCst);
        assert!(f.updater.restart_to_update().await.is_err());
        assert_eq!(f.installs(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_background_check_downloads_once_and_drops_what_the_channel_no_longer_offers() {
        let f = Fixture::new(
            &[
                Check::Found("0.9.0"),
                Check::Found("0.9.0"),
                Check::UpToDate,
            ],
            QUICK,
        );
        f.updater.check_in_background().await;
        f.updater.check_in_background().await;
        assert_eq!(f.downloads(), 1);
        assert_eq!(f.updater.status().state, State::Ready);
        // Off the beta channel: the stable one has nothing newer.
        f.updater.check_in_background().await;
        assert_eq!(f.updater.status().state, State::UpToDate);
        assert_eq!(f.disk().package("0.9.0"), None);
        assert!(f.updater.restart_to_update().await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_check_keeps_a_ready_update_ready() {
        let f = Fixture::new(&[Check::Found("0.9.0"), Check::Fail("offline")], QUICK);
        f.updater.check_in_background().await;
        f.updater.check_in_background().await;
        let status = f.updater.status();
        assert_eq!(
            (status.state, status.error.as_deref()),
            (State::Ready, Some("The update check failed: offline"))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_launch_after_an_update_opens_at_once_and_cleans_up() {
        let f = Fixture::new(&[], QUICK);
        f.disk().keep_package("0.8.4", PACKAGE).unwrap();
        f.disk()
            .set_mark(&Mark {
                version: CURRENT.into(),
                from: "0.8.3".into(),
                at: 1,
            })
            .unwrap();
        let launched = f
            .updater
            .launch(Start::JustUpdated {
                from: "0.8.3".into(),
            })
            .await;
        assert_eq!(launched, Launched::Opened { checked: true });
        assert_eq!(f.events(), [Event::OpenMain]);
        assert_eq!(f.disk().mark(), None);
        assert_eq!(f.disk().package("0.8.4"), None);
        assert_eq!(f.updater.status().state, State::UpToDate);
    }

    #[tokio::test(start_paused = true)]
    async fn an_install_that_didnt_finish_opens_this_version_and_says_so() {
        let f = Fixture::new(&[], QUICK);
        f.disk()
            .set_mark(&Mark {
                version: "0.9.0".into(),
                from: CURRENT.into(),
                at: 1,
            })
            .unwrap();
        let launched = f
            .updater
            .launch(Start::DidNotFinish {
                version: "0.9.0".into(),
            })
            .await;
        assert_eq!(launched, Launched::Opened { checked: false });
        assert_eq!(f.events(), [Event::OpenMain]);
        assert_eq!(f.disk().mark(), None, "the next launch tries again");
        assert_eq!(
            f.warnings(),
            ["The update to Flux 0.9.0 didn't finish. Flux tries again the next time it starts."]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn beside_an_open_flux_it_opens_without_checking() {
        let f = Fixture::new(&[Check::Found("0.9.0")], QUICK);
        assert_eq!(
            f.updater.launch(Start::OthersOpen).await,
            Launched::Opened { checked: false }
        );
        assert_eq!(f.events(), [Event::OpenMain]);
        assert_eq!((f.downloads(), f.installs()), (0, 0));
    }

    #[test]
    fn the_page_reads_the_status_and_the_splash_as_it_expects() {
        let status = Status {
            version: "0.8.4".into(),
            state: State::UpToDate,
            available: None,
            progress: None,
            last_check: Some(5),
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({
                "version": "0.8.4", "state": "up-to-date", "available": null, "progress": null,
                "lastCheck": 5, "error": null,
            })
        );
        assert_eq!(
            serde_json::to_value(Splash::Downloading {
                version: "0.9.0".into(),
                percent: Some(42)
            })
            .unwrap(),
            serde_json::json!({ "phase": "downloading", "version": "0.9.0", "percent": 42 })
        );
        assert_eq!(
            serde_json::to_value(Splash::Checking).unwrap(),
            serde_json::json!({ "phase": "checking" })
        );
    }
}
