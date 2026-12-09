//! Global push-to-talk on Windows.
//!
//! Webview key events only fire while Flux is focused, so the key or mouse button bound to
//! push-to-talk/push-to-mute is watched with a low-level input hook too. Three rules keep it
//! working on any PC:
//!
//! * **The hook callback only records.** Windows calls it for every key and button anywhere, and
//!   silently removes a low-level hook whose callback takes longer than `LowLevelHooksTimeout`
//!   (a few hundred milliseconds): from then on no key reaches it, with no error anywhere. So the
//!   callback compares the event with the binding, hands a match to the worker thread over a
//!   channel and returns; it never touches the voice engine, a lock the engine holds, or the
//!   webview. The worker drives the engine (`crate::voice::hold`, which only flips its gate) and
//!   reports to the page.
//! * **Keys are matched by where they are.** The page records `KeyboardEvent.code`, the key's
//!   position; the hook matches the scan code for it (scan_codes.rs), not a virtual-key code,
//!   which follows the keyboard layout. A key sent by mouse or macro software as a virtual key
//!   only (no scan code) is matched by the virtual key this layout gives that position.
//! * **The physical state backs the hook up.** While a binding is watched, the worker reads the
//!   key's state (`GetAsyncKeyState`) every 10 ms. A press the hook never reported (it was
//!   removed, another program's hook took the key, an elevated window is in front) still opens
//!   push to talk, and a release it missed still closes it; a hook that keeps missing presses is
//!   installed again. A key the state never shows down (another program swallowed it before
//!   Windows recorded it) is let go only by the hook's own key-up, as before.
//!
//! Each change is reported to the client over the channel its page handed
//! `start_global_key_listen` (hold_channel.rs), so its state follows. Not as an app event: any page
//! or frame allowed to emit events could fake one. What the hook and the worker do goes to the
//! native log (the first presses after each start, every fallback and reinstall) and to
//! `global_key_status`, both in Settings, Debug, "Copy logs".

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use flux_voice::HoldKey;
use tauri::ipc::Channel;
use tauri::AppHandle;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId, PeekMessageW,
    PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT,
    LLKHF_EXTENDED, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN,
    WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_QUIT, WM_RBUTTONDOWN,
    WM_RBUTTONUP, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_USER, WM_XBUTTONDOWN, WM_XBUTTONUP, XBUTTON1,
    XBUTTON2,
};

use crate::hold_channel::{self, KeyStatus};

static APP: OnceLock<AppHandle> = OnceLock::new();

/// The binding the hook callback matches, packed so it reads one atomic: [`KEY`] with the scan
/// code and [`EXTENDED`], or [`BUTTON`] with a [`MouseButton`]; 0 matches nothing.
static BOUND: AtomicU32 = AtomicU32::new(0);
const KEY: u32 = 1 << 16;
const BUTTON: u32 = 2 << 16;
const EXTENDED: u32 = 1 << 12;
/// The virtual key this layout gives the bound key's position, for events that carry no scan
/// code (sent by software as a virtual key only).
static BOUND_VK: AtomicU32 = AtomicU32::new(0);
/// Whether the hook last reported the bound input down, so auto-repeat sends one press.
static HOOK_DOWN: AtomicBool = AtomicBool::new(false);
/// The longest a callback that matched took, microseconds (`global_key_status`).
static HOOK_MAX_US: AtomicU32 = AtomicU32::new(0);
static HOOK: Mutex<Option<HookThread>> = Mutex::new(None);

/// How often the worker reads the bound input's state while it watches one.
const POLL: Duration = Duration::from_millis(10);
/// Readings in a row that make a press or release the hook didn't report: a moment for the
/// hook's own report, which comes first when it works, and for the state Windows updates after
/// the hooks have run.
const POLL_CONFIRM: u32 = 2;
/// Presses missed by the hook before it is installed again, and the least time between two.
const MISSES_BEFORE_REINSTALL: u32 = 2;
const REINSTALL_EVERY: Duration = Duration::from_secs(10);
/// Presses and releases logged after each start: enough to see where the first ones went.
const LOGGED_EVENTS: u32 = 8;

/// Starts reporting presses of `key_code` (a `KeyboardEvent.code` such as `"Backquote"`, or
/// `"Mouse<n>"` for `MouseEvent.button` n) to `on_key`, the calling page's channel, and to no
/// other. Replaces any previous binding and channel; a hold of the previous binding is let go.
/// With `action` (`"push-to-talk"` or `"push-to-mute"`) presses also drive the native voice
/// engine.
#[tauri::command]
pub fn start_global_key_listen(
    app: AppHandle,
    key_code: String,
    action: Option<String>,
    on_key: Channel<hold_channel::HoldKey>,
) -> Result<(), String> {
    APP.get_or_init(|| app);
    let binding = match Binding::parse(&key_code) {
        Some(binding) => binding,
        None => {
            let e = format!("{key_code} can't be heard while another app is in front");
            log::warn!("global keys: {e}");
            hold_channel::set_status(KeyStatus {
                key_code: Some(key_code),
                error: Some(e.clone()),
                ..KeyStatus::default()
            });
            return Err(e);
        }
    };
    let action = match action.as_deref() {
        Some("push-to-talk") => Some(HoldKey::Talk),
        Some("push-to-mute") => Some(HoldKey::Mute),
        _ => None,
    };
    hold_channel::listen(on_key);
    listen(binding, &key_code, action)
}

#[tauri::command]
pub fn stop_global_key_listen() {
    stop_hook();
    send(Event::Bind(None));
    hold_channel::stop();
}

/// Watches `binding` (named `code` in the log): the worker adopts it (letting go of any hold of
/// the previous one) and the hook is installed for it.
fn listen(binding: Binding, code: &str, action: Option<HoldKey>) -> Result<(), String> {
    send(Event::Bind(Some(Watch {
        binding,
        code: code.to_string(),
        action,
    })));
    let mut hook = HOOK.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(previous) = hook.take() {
        previous.stop();
    }
    match HookThread::start(binding) {
        Ok(thread) => {
            *hook = Some(thread);
            log::info!("global keys: hook installed for {code} ({})", binding.describe());
            hold_channel::update_status(|s| s.hook_installed = true);
            Ok(())
        }
        Err(e) => {
            // The worker still reads the input's state, so push to talk works without the hook.
            log::warn!("global keys: {e}; reading the key's state instead");
            hold_channel::update_status(|s| s.error = Some(e.clone()));
            Err(e)
        }
    }
}

fn stop_hook() {
    if let Some(hook) = HOOK.lock().unwrap_or_else(PoisonError::into_inner).take() {
        hook.stop();
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Binding {
    /// A scan code and whether it carries the E0 prefix.
    Key { scan: u32, extended: bool },
    Mouse(MouseButton),
}

impl Binding {
    fn parse(code: &str) -> Option<Self> {
        MouseButton::from_code(code).map(Self::Mouse).or_else(|| {
            crate::scan_codes::scan_code(code).map(|(scan, extended)| Self::Key { scan, extended })
        })
    }

    fn packed(self) -> u32 {
        match self {
            Self::Key { scan, extended } => KEY | scan | if extended { EXTENDED } else { 0 },
            Self::Mouse(button) => BUTTON | button as u32,
        }
    }

    fn describe(self) -> String {
        match self {
            Self::Key { scan, extended } => {
                format!("scan code {}{scan:#04x}", if extended { "E0 " } else { "" })
            }
            Self::Mouse(button) => format!("{button:?} mouse button"),
        }
    }

    /// The virtual key the layout in front gives this position now (a key), or the button's.
    fn virtual_key(self) -> u16 {
        match self {
            Self::Key { scan, extended } => {
                let scan = scan | if extended { 0xE000 } else { 0 };
                // SAFETY: plain calls by value; a window that is gone yields thread 0, whose
                // layout is the system's.
                unsafe {
                    let thread = GetWindowThreadProcessId(GetForegroundWindow(), None);
                    let layout = GetKeyboardLayout(thread);
                    MapVirtualKeyExW(scan, MAPVK_VSC_TO_VK_EX, layout) as u16
                }
            }
            Self::Mouse(button) => button.virtual_key().0,
        }
    }

    /// Whether the input is down now, as Windows records it, or `None` when that can't be told
    /// (the left and right buttons, which the user may have swapped).
    fn is_down(self, learned_vk: Option<u16>) -> Option<bool> {
        let down = |vk: u16| {
            // SAFETY: a plain call by value.
            (unsafe { GetAsyncKeyState(i32::from(vk)) } as u16) & 0x8000 != 0
        };
        match self {
            Self::Mouse(MouseButton::Left | MouseButton::Right) => None,
            Self::Mouse(button) => Some(down(button.virtual_key().0)),
            Self::Key { .. } => {
                let vk = learned_vk.unwrap_or_else(|| self.virtual_key());
                (vk != 0).then(|| down(vk))
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MouseButton {
    Left = 1,
    Middle,
    Right,
    Back,
    Forward,
}

impl MouseButton {
    /// The client stores mouse bindings as `"Mouse"` + `MouseEvent.button`. Windows has these
    /// five; a mouse's other buttons reach apps only as whatever its software sends.
    fn from_code(code: &str) -> Option<Self> {
        Some(match code {
            "Mouse0" => Self::Left,
            "Mouse1" => Self::Middle,
            "Mouse2" => Self::Right,
            "Mouse3" => Self::Back,
            "Mouse4" => Self::Forward,
            _ => return None,
        })
    }

    fn virtual_key(self) -> VIRTUAL_KEY {
        match self {
            Self::Left => VK_LBUTTON,
            Self::Middle => VK_MBUTTON,
            Self::Right => VK_RBUTTON,
            Self::Back => VK_XBUTTON1,
            Self::Forward => VK_XBUTTON2,
        }
    }

    /// The button and whether it went down, for a low-level mouse hook message.
    fn from_message(message: u32, mouse_data: u32) -> Option<(Self, bool)> {
        let x_button = || match (mouse_data >> 16) as u16 {
            XBUTTON1 => Some(Self::Back),
            XBUTTON2 => Some(Self::Forward),
            _ => None,
        };
        match message {
            WM_LBUTTONDOWN => Some((Self::Left, true)),
            WM_LBUTTONUP => Some((Self::Left, false)),
            WM_MBUTTONDOWN => Some((Self::Middle, true)),
            WM_MBUTTONUP => Some((Self::Middle, false)),
            WM_RBUTTONDOWN => Some((Self::Right, true)),
            WM_RBUTTONUP => Some((Self::Right, false)),
            WM_XBUTTONDOWN => x_button().map(|button| (button, true)),
            WM_XBUTTONUP => x_button().map(|button| (button, false)),
            _ => None,
        }
    }
}

// ---- The hook ----

/// A thread owning one low-level hook. Low-level hooks are called on the installing thread, so
/// it runs a message loop until [`HookThread::stop`] posts `WM_QUIT`.
struct HookThread {
    thread_id: u32,
    handle: JoinHandle<()>,
}

impl HookThread {
    fn start(binding: Binding) -> Result<Self, String> {
        BOUND.store(binding.packed(), Ordering::Relaxed);
        BOUND_VK.store(u32::from(binding.virtual_key()), Ordering::Relaxed);
        HOOK_DOWN.store(false, Ordering::Relaxed);

        let (ready_tx, ready_rx) = mpsc::channel();
        let handle = thread::Builder::new()
            .name("global-key-hook".into())
            .spawn(move || run_hook(binding, &ready_tx))
            .map_err(|e| format!("cannot start the input hook thread: {e}"))?;

        match ready_rx.recv() {
            Ok(Ok(thread_id)) => Ok(Self { thread_id, handle }),
            Ok(Err(e)) => {
                let _ = handle.join();
                Err(e)
            }
            Err(_) => {
                let _ = handle.join();
                Err("the input hook thread exited during startup".into())
            }
        }
    }

    fn stop(self) {
        // SAFETY: posting a message by thread id involves no pointers.
        let posted = unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        // Without WM_QUIT the thread never exits, so only wait for it when the post succeeded.
        // The callback never blocks, so the thread is always back in its loop to see it.
        if posted.is_ok() {
            let _ = self.handle.join();
        }
    }
}

fn run_hook(binding: Binding, ready: &mpsc::Sender<Result<u32, String>>) {
    let mut msg = MSG::default();
    // SAFETY: `msg` outlives every call that writes to it, the hook procedures match the
    // signatures their hook types require, and the hook is removed on this same thread.
    unsafe {
        // Create the message queue before publishing the thread id, so WM_QUIT cannot be lost.
        let _ = PeekMessageW(&mut msg, HWND::default(), WM_USER, WM_USER, PM_NOREMOVE);

        let module = GetModuleHandleW(None).unwrap_or_default();
        let hook = match binding {
            Binding::Key { .. } => SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), module, 0),
            Binding::Mouse(_) => SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), module, 0),
        };
        let hook = match hook {
            Ok(hook) => hook,
            Err(e) => {
                let _ = ready.send(Err(format!("cannot install the input hook: {e}")));
                return;
            }
        };
        let _ = ready.send(Ok(GetCurrentThreadId()));

        // GetMessageW returns 0 for WM_QUIT and -1 on failure; both end the loop.
        while GetMessageW(&mut msg, HWND::default(), 0, 0).0 > 0 {}
        let _ = UnhookWindowsHookEx(hook);
    }
}

/// Whether a keyboard event is the bound key: by scan code and E0 flag, or, for an event sent by
/// software with no scan code, by the virtual key this layout gives that position.
fn key_matches(bound: u32, scan: u32, extended: bool, vk: u32) -> bool {
    if bound & KEY == 0 {
        return false;
    }
    if scan == 0 {
        return vk != 0 && vk == BOUND_VK.load(Ordering::Relaxed);
    }
    let want_extended = bound & EXTENDED != 0;
    scan == bound & 0xFFF && extended == want_extended
}

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let started = Instant::now();
        // SAFETY: for non-negative codes, `lparam` points to a KBDLLHOOKSTRUCT.
        let event = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let down = match wparam.0 as u32 {
            WM_KEYDOWN | WM_SYSKEYDOWN => Some(true),
            WM_KEYUP | WM_SYSKEYUP => Some(false),
            _ => None,
        };
        let extended = event.flags.0 & LLKHF_EXTENDED.0 != 0;
        if let Some(down) = down {
            if key_matches(BOUND.load(Ordering::Relaxed), event.scanCode, extended, event.vkCode) {
                hooked(down, event.vkCode, event.scanCode, event.flags.0, started);
            }
        }
    }
    unsafe { CallNextHookEx(HHOOK::default(), code, wparam, lparam) }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let started = Instant::now();
        // SAFETY: for non-negative codes, `lparam` points to an MSLLHOOKSTRUCT.
        let event = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        if let Some((button, down)) = MouseButton::from_message(wparam.0 as u32, event.mouseData) {
            if BUTTON | button as u32 == BOUND.load(Ordering::Relaxed) {
                hooked(down, u32::from(button.virtual_key().0), 0, event.flags, started);
            }
        }
    }
    unsafe { CallNextHookEx(HHOOK::default(), code, wparam, lparam) }
}

/// The bound input went down or up, in the hook callback: hand it to the worker and return.
/// Keyboard auto-repeat sends one press.
fn hooked(down: bool, vk: u32, scan: u32, flags: u32, started: Instant) {
    if HOOK_DOWN.swap(down, Ordering::Relaxed) != down {
        send(Event::Hook {
            down,
            vk,
            scan,
            flags,
        });
    }
    let us = u32::try_from(started.elapsed().as_micros()).unwrap_or(u32::MAX);
    HOOK_MAX_US.fetch_max(us, Ordering::Relaxed);
}

// ---- The worker ----

/// What the worker hears.
enum Event {
    /// The hook saw the bound input go down or up.
    Hook {
        down: bool,
        vk: u32,
        scan: u32,
        flags: u32,
    },
    /// A binding to watch, or none.
    Bind(Option<Watch>),
}

struct Watch {
    binding: Binding,
    code: String,
    action: Option<HoldKey>,
}

/// Hands an event to the worker, starting it the first time. Never blocks.
fn send(event: Event) {
    static WORKER: OnceLock<Mutex<Sender<Event>>> = OnceLock::new();
    let worker = WORKER.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        let spawned = thread::Builder::new()
            .name("global-key-worker".into())
            .spawn(move || Worker::default().run(&rx));
        if let Err(e) = spawned {
            log::error!("global keys: cannot start the worker: {e}");
        }
        Mutex::new(tx)
    });
    // Uncontended but for the moment a binding changes; `Sender` is cloned out so the send
    // itself never waits on the lock's other users.
    let tx = worker.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let _ = tx.send(event);
}

/// Who started the hold now in place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Holder {
    Hook,
    Poll,
}

#[derive(Default)]
struct Worker {
    watch: Option<Watch>,
    /// The current hold, and who started it.
    held: Option<Holder>,
    /// The hook reported this hold's press (one the poll started included).
    hook_saw_press: bool,
    /// The input's state was read down during this hold: its reading can end it.
    state_saw_down: bool,
    /// The virtual key the hook reported for the bound key, which is what Windows records the
    /// key's state under.
    learned_vk: Option<u16>,
    /// Readings in a row that disagree with `held`.
    disagree: u32,
    /// Presses the hook missed since it was last installed, and when that was.
    misses: u32,
    installed_at: Option<Instant>,
    logged: u32,
}

impl Worker {
    fn run(&mut self, rx: &Receiver<Event>) {
        let mut next_poll = Instant::now();
        loop {
            let event = if self.watch.is_some() {
                match rx.recv_timeout(next_poll.saturating_duration_since(Instant::now())) {
                    Ok(event) => Some(event),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            } else {
                match rx.recv() {
                    Ok(event) => Some(event),
                    Err(_) => return,
                }
            };
            match event {
                Some(Event::Hook {
                    down,
                    vk,
                    scan,
                    flags,
                }) => self.hooked(down, vk, scan, flags),
                Some(Event::Bind(watch)) => self.bind(watch),
                None => {
                    self.poll();
                    next_poll = Instant::now() + POLL;
                }
            }
        }
    }

    fn bind(&mut self, watch: Option<Watch>) {
        self.let_go("the binding changed");
        match &watch {
            Some(w) => {
                log::info!(
                    "global keys: watching {} ({}) for {}",
                    w.code,
                    w.binding.describe(),
                    match w.action {
                        Some(HoldKey::Talk) => "push to talk",
                        Some(HoldKey::Mute) => "push to mute",
                        None => "the page only",
                    }
                );
                hold_channel::set_status(KeyStatus {
                    listening: true,
                    key_code: Some(w.code.clone()),
                    action: w.action.map(|a| format!("{a:?}").to_lowercase()),
                    ..KeyStatus::default()
                });
            }
            None => {
                log::info!("global keys: stopped watching");
                hold_channel::update_status(|s| {
                    s.listening = false;
                    s.held = false;
                });
            }
        }
        *self = Self {
            watch,
            installed_at: Some(Instant::now()),
            ..Self::default()
        };
    }

    fn hooked(&mut self, down: bool, vk: u32, scan: u32, flags: u32) {
        let detail = format!("vk {vk:#04x}, scan {scan:#04x}, flags {flags:#04x}");
        hold_channel::update_status(|s| {
            if down {
                s.hook_presses += 1;
            } else {
                s.hook_releases += 1;
            }
            s.last_event = Some(detail.clone());
        });
        if self.logged < LOGGED_EVENTS {
            self.logged += 1;
            log::info!(
                "global keys: the hook saw the key {} ({detail})",
                if down { "down" } else { "up" }
            );
        }
        if down {
            if vk != 0 {
                self.learned_vk = u16::try_from(vk).ok();
            }
            self.hook_saw_press = true;
            if self.held.is_none() {
                self.hold(Holder::Hook);
            }
        } else if self.held.is_some() {
            self.release("the hook saw the key-up");
        }
    }

    /// Reads the input's state and acts on what the hook didn't report.
    fn poll(&mut self) {
        let Some(watch) = &self.watch else {
            return;
        };
        let Some(down) = watch.binding.is_down(self.learned_vk) else {
            return;
        };
        if down && self.held.is_some() {
            self.state_saw_down = true;
        }
        let disagrees = down != self.held.is_some();
        self.disagree = if disagrees { self.disagree + 1 } else { 0 };
        if self.disagree < POLL_CONFIRM {
            return;
        }
        self.disagree = 0;
        if down {
            hold_channel::update_status(|s| s.polled_presses += 1);
            self.log_once("pressed, but the hook didn't report it: holding from the key's state");
            self.hold(Holder::Poll);
            self.state_saw_down = true;
        } else if self.state_saw_down {
            hold_channel::update_status(|s| s.polled_releases += 1);
            self.release("the key is up but the hook didn't report it");
        }
    }

    fn hold(&mut self, holder: Holder) {
        self.held = Some(holder);
        hold_channel::update_status(|s| s.held = true);
        self.deliver(true);
    }

    fn release(&mut self, why: &str) {
        let Some(holder) = self.held.take() else {
            return;
        };
        if holder == Holder::Poll && !self.hook_saw_press {
            self.missed_by_hook();
        }
        if why != "the hook saw the key-up" {
            self.log_once(&format!("released: {why}"));
        }
        self.hook_saw_press = false;
        self.state_saw_down = false;
        hold_channel::update_status(|s| s.held = false);
        self.deliver(false);
    }

    fn let_go(&mut self, why: &str) {
        if self.held.is_some() {
            self.release(why);
        }
    }

    /// The hook never reported a whole press: after a few, it is installed again (at most every
    /// ten seconds; an elevated window in front hides keys from it however often it is).
    fn missed_by_hook(&mut self) {
        self.misses += 1;
        let due = self
            .installed_at
            .is_none_or(|at| at.elapsed() >= REINSTALL_EVERY);
        if self.misses < MISSES_BEFORE_REINSTALL || !due {
            return;
        }
        let Some(binding) = self.watch.as_ref().map(|w| w.binding) else {
            return;
        };
        self.misses = 0;
        self.installed_at = Some(Instant::now());
        let mut hook = HOOK.lock().unwrap_or_else(PoisonError::into_inner);
        if hook.is_none() {
            return;
        }
        if let Some(previous) = hook.take() {
            previous.stop();
        }
        match HookThread::start(binding) {
            Ok(thread) => {
                *hook = Some(thread);
                hold_channel::update_status(|s| s.reinstalls += 1);
                log::warn!("global keys: the hook missed presses; installed it again");
            }
            Err(e) => log::warn!("global keys: installing the hook again failed: {e}"),
        }
    }

    fn log_once(&mut self, what: &str) {
        if self.logged < LOGGED_EVENTS {
            self.logged += 1;
            log::info!("global keys: {what}");
        }
    }

    /// A hold started or ended: the engine first, then the page.
    fn deliver(&self, down: bool) {
        let action = self.watch.as_ref().and_then(|w| w.action);
        if let (Some(key), Some(app)) = (action, APP.get()) {
            crate::voice::hold(app, key, down);
        }
        hold_channel::report(down);
        #[cfg(test)]
        tests::delivered(down);
    }
}

/// What the hook and the worker did since the binding was last set, for "Copy logs".
#[tauri::command]
pub fn global_key_status() -> KeyStatus {
    let mut status = hold_channel::status();
    status.hook_max_us = HOOK_MAX_US.load(Ordering::Relaxed);
    status
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MOUSEEVENTF_XDOWN,
        MOUSEEVENTF_XUP, MOUSEINPUT,
    };

    /// What the worker delivered, for the tests that run a real hook.
    static DELIVERED: Mutex<Option<Sender<bool>>> = Mutex::new(None);
    /// A delivery that takes this long: an engine that is slow or stuck.
    static DELIVERY_DELAY_MS: AtomicU64 = AtomicU64::new(0);

    pub(super) fn delivered(down: bool) {
        let delay = DELIVERY_DELAY_MS.swap(0, Ordering::Relaxed);
        if delay > 0 {
            thread::sleep(Duration::from_millis(delay));
        }
        if let Some(tx) = DELIVERED.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
            let _ = tx.send(down);
        }
    }

    #[test]
    fn parses_keys_by_position() {
        assert_eq!(
            Binding::parse("Backquote"),
            Some(Binding::Key {
                scan: 0x29,
                extended: false
            })
        );
        assert_eq!(
            Binding::parse("ArrowUp"),
            Some(Binding::Key {
                scan: 0x48,
                extended: true
            })
        );
        assert_eq!(
            Binding::parse("ShiftLeft"),
            Some(Binding::Key {
                scan: 0x2A,
                extended: false
            })
        );
    }

    #[test]
    fn parses_mouse_codes() {
        assert_eq!(
            Binding::parse("Mouse0"),
            Some(Binding::Mouse(MouseButton::Left))
        );
        assert_eq!(
            Binding::parse("Mouse3"),
            Some(Binding::Mouse(MouseButton::Back))
        );
        assert_eq!(
            Binding::parse("Mouse4"),
            Some(Binding::Mouse(MouseButton::Forward))
        );
    }

    /// Windows has five mouse buttons; a sixth or tenth is whatever the mouse's software sends,
    /// which the page records as that key instead.
    #[test]
    fn rejects_unknown_codes() {
        for code in [
            "", "Key", "Keyab", "Digit10", "F0", "F25", "Mouse5", "Mouse9", "Escape",
        ] {
            assert_eq!(Binding::parse(code), None, "{code}");
        }
    }

    /// The callback matches the bound position whatever virtual key the layout gives it, tells
    /// keys sharing a scan code apart by the E0 flag, and takes an event with no scan code by the
    /// layout's virtual key for the position.
    #[test]
    fn matches_the_key_by_position() {
        let backquote = Binding::parse("Backquote").unwrap().packed();
        // US English (VK_OEM_3), UK English (VK_OEM_8), German (VK_OEM_5): the same key.
        for vk in [0xC0, 0xDF, 0xDC] {
            assert!(key_matches(backquote, 0x29, false, vk));
        }
        assert!(!key_matches(backquote, 0x2A, false, 0xC0), "another key with the old vk");
        assert!(!key_matches(backquote, 0x29, true, 0xC0), "the extended twin");
        // AltGr's fake Ctrl (scan 0x21D) isn't left Ctrl.
        let ctrl = Binding::parse("ControlLeft").unwrap().packed();
        assert!(key_matches(ctrl, 0x1D, false, 0xA2));
        assert!(!key_matches(ctrl, 0x21D, false, 0xA2));
        let up = Binding::parse("ArrowUp").unwrap().packed();
        assert!(key_matches(up, 0x48, true, 0x26));
        assert!(!key_matches(up, 0x48, false, 0x68), "keypad 8");
        // A mouse binding matches no key.
        let x1 = Binding::parse("Mouse3").unwrap().packed();
        assert!(!key_matches(x1, 0x29, false, 0xC0));

        BOUND_VK.store(0xC0, Ordering::Relaxed);
        assert!(key_matches(backquote, 0, false, 0xC0), "sent as a virtual key only");
        assert!(!key_matches(backquote, 0, false, 0x41));
        BOUND_VK.store(0, Ordering::Relaxed);
        assert!(!key_matches(backquote, 0, false, 0), "nothing at all");
    }

    #[test]
    fn decodes_x_buttons() {
        let x2 = u32::from(XBUTTON2) << 16;
        assert_eq!(
            MouseButton::from_message(WM_XBUTTONUP, x2),
            Some((MouseButton::Forward, false))
        );
        assert_eq!(MouseButton::from_message(WM_XBUTTONDOWN, 0), None);
    }

    // ---- A real hook, fed with SendInput ----

    fn key(scan: u16, vk: u16, extended: bool, up: bool) -> INPUT {
        let mut flags = KEYBD_EVENT_FLAGS(0);
        if vk == 0 {
            flags |= KEYEVENTF_SCANCODE;
        }
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if up {
            flags |= KEYEVENTF_KEYUP;
        }
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    fn x_button(button: u16, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: u32::from(button),
                    dwFlags: if up { MOUSEEVENTF_XUP } else { MOUSEEVENTF_XDOWN },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    /// Sends input as a keyboard or mouse would, one event at a time with a moment between.
    fn send_input(inputs: &[INPUT]) {
        for input in inputs {
            // SAFETY: one well-formed INPUT, its size as SendInput expects.
            let sent = unsafe { SendInput(std::slice::from_ref(input), size_of::<INPUT>() as i32) };
            assert_eq!(
                sent,
                1,
                "SendInput refused the input: {:?}. This needs an interactive desktop (a signed-in \
                 session, not a service); run without FLUX_INPUT_INJECTION_TEST to skip it",
                windows::core::Error::from_win32()
            );
            thread::sleep(Duration::from_millis(30));
        }
    }

    fn expect(rx: &Receiver<bool>, want: &[bool], what: &str) {
        let mut got = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while got.len() < want.len() {
            match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(down) => got.push(down),
                Err(_) => break,
            }
        }
        // Nothing more arrives.
        while let Ok(down) = rx.recv_timeout(Duration::from_millis(200)) {
            got.push(down);
        }
        assert_eq!(got, want, "{what}");
    }

    fn hook_presses() -> u32 {
        hold_channel::status().hook_presses
    }

    /// The real hook on this Windows desktop, fed with SendInput: the bound key by scan code (as a
    /// keyboard sends it) and by virtual key only (as mouse and macro software can), with Shift
    /// held (typing ~), never another key; a side button; and a press while the engine is stuck
    /// for a second and a half, after which the hook still answers at once and the next press
    /// still arrives. It types into whatever has the focus, so it runs only when asked
    /// (FLUX_INPUT_INJECTION_TEST=1, as the Windows build job does).
    #[test]
    fn the_hook_hears_keys_and_buttons_sent_with_sendinput() {
        if std::env::var("FLUX_INPUT_INJECTION_TEST").as_deref() != Ok("1") {
            eprintln!("skipped: set FLUX_INPUT_INJECTION_TEST=1 to send real input to this desktop");
            return;
        }
        let (tx, rx) = mpsc::channel();
        *DELIVERED.lock().unwrap() = Some(tx);
        const BACKQUOTE: u16 = 0x29;
        const SHIFT: u16 = 0x2A;
        const KEY_A: u16 = 0x1E;

        listen(Binding::parse("Backquote").unwrap(), "Backquote", None).unwrap();
        let before = hook_presses();
        send_input(&[key(BACKQUOTE, 0, false, false), key(BACKQUOTE, 0, false, true)]);
        expect(&rx, &[true, false], "Backquote by scan code");
        assert_eq!(hook_presses(), before + 1, "the hook itself heard it");

        send_input(&[
            key(0, VK_OEM_3.0, false, false),
            key(0, VK_OEM_3.0, false, true),
        ]);
        expect(&rx, &[true, false], "Backquote as a virtual key only");
        assert_eq!(hook_presses(), before + 2, "the hook itself heard it");

        send_input(&[
            key(SHIFT, 0, false, false),
            key(BACKQUOTE, 0, false, false),
            key(BACKQUOTE, 0, false, true),
            key(SHIFT, 0, false, true),
        ]);
        expect(&rx, &[true, false], "Backquote with Shift held");

        send_input(&[key(KEY_A, 0, false, false), key(KEY_A, 0, false, true)]);
        expect(&rx, &[], "another key");

        // The engine stuck on the next press: the callback still returns at once, Windows keeps
        // the hook, and the presses after it arrive.
        DELIVERY_DELAY_MS.store(1_500, Ordering::Relaxed);
        send_input(&[key(BACKQUOTE, 0, false, false), key(BACKQUOTE, 0, false, true)]);
        send_input(&[key(BACKQUOTE, 0, false, false), key(BACKQUOTE, 0, false, true)]);
        expect(&rx, &[true, false, true, false], "presses during and after a stuck engine");
        let slowest = HOOK_MAX_US.load(Ordering::Relaxed);
        assert!(slowest < 20_000, "the callback took {slowest} us");

        // Left Shift on its own, the way someone binds a modifier.
        listen(Binding::parse("ShiftLeft").unwrap(), "ShiftLeft", None).unwrap();
        send_input(&[key(SHIFT, 0, false, false), key(SHIFT, 0, false, true)]);
        expect(&rx, &[true, false], "left Shift");

        // The back side button (Mouse 4).
        listen(Binding::parse("Mouse3").unwrap(), "Mouse3", None).unwrap();
        send_input(&[x_button(XBUTTON1, false), x_button(XBUTTON1, true)]);
        expect(&rx, &[true, false], "the back side button");

        stop_hook();
        send(Event::Bind(None));
        *DELIVERED.lock().unwrap() = None;
    }
}
