//! Global keybinds on macOS (push to talk, push to mute, toggle mute and toggle deafen), as
//! `global_keys.rs` does them on Windows.
//!
//! Webview key events only fire while Flux is focused, so the keys and mouse buttons bound to the
//! keybinds are watched with a Quartz event tap instead, a set of them at once
//! (global_bindings.rs). The tap only listens (`kCGEventTapOptionListenOnly`): it is handed a copy
//! of each event and can neither swallow nor hold it up on its way to the app it is for. Each
//! press and release of a hold mutes or unmutes the native voice engine directly (no round trip
//! through the webview, so the first syllable is not clipped), then is reported to the client over
//! the channel its page handed `start_global_key_listen` (hold_channel.rs), so its state follows.
//! A toggle's press is only reported, once a press, and the page toggles.
//!
//! macOS gives a listening tap keyboard events only with Input Monitoring, or Accessibility,
//! which covers it ([`global_key_access`]). Without it the tap is not made at all (making one
//! would ask the person, which happens only when push-to-talk is turned on), and the client keeps
//! to the keys its own window sees.
//!
//! A release can still go unseen: another app's secure input (a password field) hides keys from
//! every tap, macOS turns a tap off when it falls behind, and a Mac can sleep with the key down.
//! So while a hold's input is held the tap checks four times a second whether it still is, and
//! also when another app comes to the front, when the Mac wakes and when the tap is turned back
//! on; a hold is let go when the Mac goes to sleep and when another user's session takes the
//! screen. A toggle's press after an unseen release is told from a repeat by the event itself.

use std::ffi::c_void;
use std::ptr::{null, null_mut, NonNull};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex, Once, OnceLock, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use block2::RcBlock;
use objc2_app_kit::{
    NSWorkspace, NSWorkspaceDidActivateApplicationNotification, NSWorkspaceDidWakeNotification,
    NSWorkspaceSessionDidResignActiveNotification, NSWorkspaceWillSleepNotification,
};
use objc2_foundation::{NSNotification, NSNotificationName};
use tauri::ipc::Channel;
use tauri::AppHandle;

use crate::global_bindings::{self, Action, BindingRequest, ToggleKey, Watched, MAX_BINDINGS};
use crate::hold_channel::{self, KeyEvent, KeyStatus};

static APP: OnceLock<AppHandle> = OnceLock::new();
/// Whether each slot's input is held, for the holds among the bindings.
static HELD: [Hold; MAX_BINDINGS] = [const { Hold::new() }; MAX_BINDINGS];
/// The bindings watched now, by slot, for the checks made outside the tap's thread.
static WATCHED: Mutex<Vec<Watched<Binding>>> = Mutex::new(Vec::new());
static TAP: Mutex<Option<TapThread>> = Mutex::new(None);

/// What `start_global_key_listen` answers without Input Monitoring.
const NO_ACCESS: &str = "Flux needs Input Monitoring to hear keys while another app is in front";

/// Starts watching `bindings` (each a `KeyboardEvent.code` such as `"KeyV"`, or `"Mouse<n>"` for
/// `MouseEvent.button` n, and its keybind) and reporting them to `on_key`, the calling page's
/// channel, and to no other. Replaces any previous bindings and channel; a hold of the previous
/// ones is let go. A hold's presses also drive the native voice engine; a toggle's go to the page
/// only. Fails when none of them can be heard, and without Input Monitoring, without asking for
/// it.
#[tauri::command]
pub fn start_global_key_listen(
    app: AppHandle,
    bindings: Vec<BindingRequest>,
    on_key: Channel<KeyEvent>,
) -> Result<(), String> {
    let (watched, unheard) = global_bindings::watch_list(&bindings, Binding::parse);
    for e in &unheard {
        log::warn!("global keys: {e}");
    }
    let unheard = (!unheard.is_empty()).then(|| unheard.join("; "));
    if watched.is_empty() {
        stop_global_key_listen();
        return Err(unheard.unwrap_or_else(|| "no keybind to watch".into()));
    }
    if !has_access() {
        return Err(NO_ACCESS.into());
    }
    APP.get_or_init(|| app);
    hold_channel::listen(on_key);
    let described: Vec<String> = watched.iter().map(Watched::describe).collect();
    log::info!("global keys: watching {}", described.join(", "));
    watch_workspace();

    let mut tap = TAP.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(previous) = tap.take() {
        previous.stop();
    }
    // A hold of the previous bindings ends with them, for the keybind it drove.
    let_go();
    hold_channel::set_status(KeyStatus {
        listening: true,
        bindings: described,
        hook_installed: true,
        error: unheard,
        ..Default::default()
    });
    *WATCHED.lock().unwrap_or_else(PoisonError::into_inner) = watched.clone();
    *tap = Some(TapThread::start(watched)?);
    Ok(())
}

#[tauri::command]
pub fn stop_global_key_listen() {
    if let Some(tap) = TAP.lock().unwrap_or_else(PoisonError::into_inner).take() {
        tap.stop();
    }
    let_go();
    WATCHED.lock().unwrap_or_else(PoisonError::into_inner).clear();
    hold_channel::update_status(|s| s.listening = false);
    hold_channel::stop();
}

/// Whether Flux may hear keys and buttons while another app is in front: Input Monitoring, or
/// Accessibility, which covers it. With `request`, when the person has never been asked, macOS
/// asks now (once ever; it also lists Flux, off, in Input Monitoring); otherwise this only looks.
#[tauri::command]
pub async fn global_key_access(request: bool) -> bool {
    if has_access() {
        return true;
    }
    if request && listen_access() == ACCESS_UNKNOWN {
        // SAFETY: a plain request by constant; macOS shows its own alert.
        return unsafe { IOHIDRequestAccess(REQUEST_LISTEN_EVENT) } || has_access();
    }
    false
}

/// Opens System Settings at Privacy & Security, Input Monitoring, where Flux is allowed to hear
/// keys while another app is in front. If the person was never asked, macOS asks instead: Flux is
/// not listed there until then, and its alert opens the same place.
#[tauri::command]
pub async fn open_global_key_settings() -> Result<(), String> {
    if listen_access() == ACCESS_UNKNOWN {
        // SAFETY: as in `global_key_access`.
        unsafe { IOHIDRequestAccess(REQUEST_LISTEN_EVENT) };
        return Ok(());
    }
    std::process::Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent")
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

// ---- The binding ----

/// A key or mouse button, as the tap sees it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Binding {
    /// A key, by virtual key code. Modifiers come as flag changes, not key presses, so they also
    /// carry their device-dependent flag (set while this key, on this side, is down) and the
    /// flag of their kind (set while either side is).
    Key {
        code: u16,
        flags: Option<(u64, u64)>,
    },
    /// A mouse button, by Quartz button number: 0 left, 1 right, 2 middle, 3 back, 4 forward.
    Mouse(u32),
}

// CGEventType
const LEFT_MOUSE_DOWN: u32 = 1;
const LEFT_MOUSE_UP: u32 = 2;
const RIGHT_MOUSE_DOWN: u32 = 3;
const RIGHT_MOUSE_UP: u32 = 4;
const KEY_DOWN: u32 = 10;
const KEY_UP: u32 = 11;
const FLAGS_CHANGED: u32 = 12;
const OTHER_MOUSE_DOWN: u32 = 25;
const OTHER_MOUSE_UP: u32 = 26;
const TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

/// The device-dependent modifier flags (`NX_DEVICE*KEYMASK`), all of them.
const DEVICE_FLAGS: u64 = 0x207F;
const SHIFT: u64 = 0x2_0000;
const CONTROL: u64 = 0x4_0000;
const OPTION: u64 = 0x8_0000;
const COMMAND: u64 = 0x10_0000;

impl Binding {
    fn parse(code: &str) -> Option<Self> {
        mouse_button(code)
            .map(Self::Mouse)
            .or_else(|| {
                modifier(code).map(|(code, flags)| Self::Key {
                    code,
                    flags: Some(flags),
                })
            })
            .or_else(|| key_code(code).map(|code| Self::Key { code, flags: None }))
    }

    /// The events the tap asks for: only the bound input's.
    fn mask(self) -> u64 {
        let bit = |event: u32| 1u64 << event;
        match self {
            Self::Key { flags: None, .. } => bit(KEY_DOWN) | bit(KEY_UP),
            Self::Key { flags: Some(_), .. } => bit(FLAGS_CHANGED),
            Self::Mouse(0) => bit(LEFT_MOUSE_DOWN) | bit(LEFT_MOUSE_UP),
            Self::Mouse(1) => bit(RIGHT_MOUSE_DOWN) | bit(RIGHT_MOUSE_UP),
            Self::Mouse(_) => bit(OTHER_MOUSE_DOWN) | bit(OTHER_MOUSE_UP),
        }
    }

    /// What an event does to the bound input: `Some(true)` presses it, `Some(false)` lets it go,
    /// `None` is about something else. `keycode`, `button` and `flags` are the event's fields.
    fn edge(self, event: u32, keycode: i64, button: i64, flags: u64) -> Option<bool> {
        match self {
            Self::Key { code, flags: None } => match event {
                KEY_DOWN if keycode == i64::from(code) => Some(true),
                KEY_UP if keycode == i64::from(code) => Some(false),
                _ => None,
            },
            Self::Key {
                code,
                flags: Some((device, kind)),
            } => {
                if event != FLAGS_CHANGED || keycode != i64::from(code) {
                    return None;
                }
                // A keyboard that sets no device-dependent flags (some virtual ones) has only
                // the kind's.
                Some(if flags & DEVICE_FLAGS != 0 {
                    flags & device != 0
                } else {
                    flags & kind != 0
                })
            }
            Self::Mouse(n) => {
                let (down, up) = match n {
                    0 => (LEFT_MOUSE_DOWN, LEFT_MOUSE_UP),
                    1 => (RIGHT_MOUSE_DOWN, RIGHT_MOUSE_UP),
                    _ => (OTHER_MOUSE_DOWN, OTHER_MOUSE_UP),
                };
                if n >= 2 && button != i64::from(n) {
                    return None;
                }
                (event == down)
                    .then_some(true)
                    .or((event == up).then_some(false))
            }
        }
    }

    /// Whether the input is down now, as the keyboard and mouse report it.
    fn is_down(self) -> bool {
        // SAFETY: pure queries taking plain integers.
        unsafe {
            match self {
                Self::Key { code, .. } => CGEventSourceKeyState(HID_SYSTEM_STATE, code),
                Self::Mouse(button) => CGEventSourceButtonState(HID_SYSTEM_STATE, button),
            }
        }
    }
}

/// The events the tap asks for: every watched binding's, and no others.
fn mask(watched: &[Watched<Binding>]) -> u64 {
    watched.iter().fold(0, |mask, w| mask | w.binding.mask())
}

/// What an event does to the watched bindings: each slot it presses (`true`) or lets go of
/// (`false`). Several slots may share an input (two keybinds on one key): each hears it.
fn edges(
    watched: &[Watched<Binding>],
    event: u32,
    keycode: i64,
    button: i64,
    flags: u64,
) -> impl Iterator<Item = (usize, bool)> + '_ {
    watched.iter().enumerate().filter_map(move |(slot, w)| {
        w.binding
            .edge(event, keycode, button, flags)
            .map(|down| (slot, down))
    })
}

/// The Quartz button for `"Mouse"` + `MouseEvent.button` (0 left, 1 middle, 2 right, 3 back,
/// 4 forward).
fn mouse_button(code: &str) -> Option<u32> {
    Some(match code {
        "Mouse0" => 0,
        "Mouse1" => 2,
        "Mouse2" => 1,
        "Mouse3" => 3,
        "Mouse4" => 4,
        _ => return None,
    })
}

/// A modifier's key code, device-dependent flag and kind's flag.
fn modifier(code: &str) -> Option<(u16, (u64, u64))> {
    Some(match code {
        "ShiftLeft" => (0x38, (0x02, SHIFT)),
        "ShiftRight" => (0x3C, (0x04, SHIFT)),
        "ControlLeft" => (0x3B, (0x01, CONTROL)),
        "ControlRight" => (0x3E, (0x2000, CONTROL)),
        "AltLeft" => (0x3A, (0x20, OPTION)),
        "AltRight" => (0x3D, (0x40, OPTION)),
        "MetaLeft" => (0x37, (0x08, COMMAND)),
        "MetaRight" => (0x36, (0x10, COMMAND)),
        _ => return None,
    })
}

/// The virtual key code (`kVK_*`) for a `KeyboardEvent.code`: the keys the Windows hook takes,
/// but Caps Lock (macOS reports its toggling, not holding) and Scroll Lock and F21 to F24 (Mac
/// keyboards have none). `Insert` is the Help key's code, which a PC keyboard's Insert sends.
fn key_code(code: &str) -> Option<u16> {
    const LETTERS: [u16; 26] = [
        0x00, 0x0B, 0x08, 0x02, 0x0E, 0x03, 0x05, 0x04, 0x22, 0x26, 0x28, 0x25, 0x2E, 0x2D, 0x1F,
        0x23, 0x0C, 0x0F, 0x01, 0x11, 0x20, 0x09, 0x0D, 0x07, 0x10, 0x06,
    ];
    const DIGITS: [u16; 10] = [0x1D, 0x12, 0x13, 0x14, 0x15, 0x17, 0x16, 0x1A, 0x1C, 0x19];
    const FUNCTION: [u16; 20] = [
        0x7A, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6D, 0x67, 0x6F, 0x69, 0x6B, 0x71,
        0x6A, 0x40, 0x4F, 0x50, 0x5A,
    ];
    const NUMPAD: [u16; 10] = [0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5B, 0x5C];
    let single = |rest: &str, from: u8, to: u8| match rest.as_bytes() {
        [c] if (from..=to).contains(c) => Some(usize::from(c - from)),
        _ => None,
    };
    if let Some(letter) = code.strip_prefix("Key") {
        return single(letter, b'A', b'Z').map(|i| LETTERS[i]);
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return single(digit, b'0', b'9').map(|i| DIGITS[i]);
    }
    if let Some(n) = code.strip_prefix('F').and_then(|n| n.parse::<usize>().ok()) {
        return (1..=20).contains(&n).then(|| FUNCTION[n - 1]);
    }
    if let Some(digit) = code.strip_prefix("Numpad") {
        if let Some(i) = single(digit, b'0', b'9') {
            return Some(NUMPAD[i]);
        }
    }
    Some(match code {
        "Space" => 0x31,
        "Enter" => 0x24,
        "Tab" => 0x30,
        "Backquote" => 0x32,
        "Minus" => 0x1B,
        "Equal" => 0x18,
        "BracketLeft" => 0x21,
        "BracketRight" => 0x1E,
        "Backslash" => 0x2A,
        "Semicolon" => 0x29,
        "Quote" => 0x27,
        "Comma" => 0x2B,
        "Period" => 0x2F,
        "Slash" => 0x2C,
        "Insert" => 0x72,
        "Delete" => 0x75,
        "Home" => 0x73,
        "End" => 0x77,
        "PageUp" => 0x74,
        "PageDown" => 0x79,
        "ArrowUp" => 0x7E,
        "ArrowDown" => 0x7D,
        "ArrowLeft" => 0x7B,
        "ArrowRight" => 0x7C,
        "NumpadMultiply" => 0x43,
        "NumpadAdd" => 0x45,
        "NumpadSubtract" => 0x4E,
        "NumpadDecimal" => 0x41,
        "NumpadDivide" => 0x4B,
        "NumLock" => 0x47,
        _ => return None,
    })
}

// ---- Holding ----

/// Whether a hold's input is held: a repeat, or a second report of one press or release, changes
/// nothing.
struct Hold(AtomicBool);

impl Hold {
    const fn new() -> Self {
        Self(AtomicBool::new(false))
    }

    /// A press; true when it starts a hold.
    fn press(&self) -> bool {
        !self.0.swap(true, Ordering::Relaxed)
    }

    /// A release; true when it ends a hold.
    fn release(&self) -> bool {
        self.0.swap(false, Ordering::Relaxed)
    }

    /// The input's real state, after events may have gone unseen: true when the input is up and
    /// that ends a hold.
    fn sync(&self, down: bool) -> bool {
        !down && self.release()
    }

    fn is_held(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// A hold started or ended: the engine first, then the page.
fn report_hold(action: Action, down: bool) {
    if let (Some(key), Some(app)) = (action.hold_key(), APP.get()) {
        crate::voice::hold(app, key, down);
    }
    let held = HELD.iter().any(Hold::is_held);
    hold_channel::update_status(|s| {
        s.held = held;
        if down {
            s.hook_presses += 1;
        } else {
            s.hook_releases += 1;
        }
    });
    hold_channel::report(action, down);
}

/// A toggle's input went down (`repeat`: the key's auto-repeat) or up: true when that toggles,
/// once a press. A press that is no repeat while the input counts as down follows a release that
/// went unseen (secure input hid it): it is a press of its own.
fn toggled(toggle: &mut ToggleKey, down: bool, repeat: bool) -> bool {
    if !down || !repeat {
        toggle.release();
    }
    down && toggle.press(Instant::now())
}

/// A toggle's press: the page toggles.
fn report_toggle(action: Action) {
    hold_channel::update_status(|s| {
        s.hook_presses += 1;
        s.toggles += 1;
    });
    hold_channel::report(action, true);
}

/// What the tap did since its bindings were last set, for "Copy logs".
#[tauri::command]
pub fn global_key_status() -> KeyStatus {
    hold_channel::status()
}

/// The keybind of each slot watched now.
fn watched_actions() -> Vec<(Action, Binding)> {
    WATCHED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .map(|w| (w.action, w.binding))
        .collect()
}

/// Lets go of every hold (the bindings change, the Mac goes to sleep, or another session takes
/// the screen).
fn let_go() {
    let watched = watched_actions();
    for (slot, held) in HELD.iter().enumerate() {
        if held.release() {
            if let Some(&(action, _)) = watched.get(slot) {
                report_hold(action, false);
            }
        }
    }
}

/// Lets go of each hold whose input is up, its release unseen (another app came to the front,
/// the Mac woke).
fn let_go_unless_down() {
    for (slot, (action, binding)) in watched_actions().into_iter().enumerate() {
        let held = &HELD[slot];
        if held.is_held() && held.sync(binding.is_down()) {
            report_hold(action, false);
        }
    }
}

/// Watches, for as long as the app runs, the moments a release can go unseen: another app
/// coming to the front, sleep and wake, and the session being switched away from. AppKit posts
/// them on the main thread, where the blocks run.
fn watch_workspace() {
    static WATCHING: Once = Once::new();
    WATCHING.call_once(|| {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        let observe = |name: &NSNotificationName, then: fn()| {
            let block = RcBlock::new(move |_: NonNull<NSNotification>| then());
            // SAFETY: the block does not touch the notification; the center keeps the observer.
            let observer = unsafe {
                center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
            };
            std::mem::forget(observer);
        };
        // SAFETY: AppKit's notification names, constants for the life of the process.
        unsafe {
            observe(
                NSWorkspaceDidActivateApplicationNotification,
                let_go_unless_down,
            );
            observe(NSWorkspaceDidWakeNotification, let_go_unless_down);
            observe(NSWorkspaceWillSleepNotification, let_go);
            observe(NSWorkspaceSessionDidResignActiveNotification, let_go);
        }
    });
}

// ---- The tap ----

/// How often a held input is checked against the hardware: four times a second.
const CHECK_SECONDS: f64 = 0.25;

/// What the tap's thread keeps: shared with its callbacks, which run on that thread only.
struct Tap {
    watched: Vec<Watched<Binding>>,
    /// The toggles' presses, by slot.
    toggles: [ToggleKey; MAX_BINDINGS],
    port: CFMachPortRef,
    timer: CFRunLoopTimerRef,
    run_loop: CFRunLoopRef,
    /// Taken by the first check, which runs once the loop does: from then on a stop reaches it.
    ready: Option<mpsc::Sender<Result<usize, String>>>,
}

impl Tap {
    /// Lets go of each hold whose input is up now (the tap may have missed its release); true
    /// while any is still held.
    fn check_holds(&self) -> bool {
        for (slot, w) in self.watched.iter().enumerate() {
            let held = &HELD[slot];
            if held.is_held() && held.sync(w.binding.is_down()) {
                report_hold(w.action, false);
            }
        }
        HELD.iter().any(Hold::is_held)
    }
}

/// A thread running one tap on its own run loop until [`TapThread::stop`].
struct TapThread {
    run_loop: usize,
    handle: JoinHandle<()>,
}

impl TapThread {
    fn start(watched: Vec<Watched<Binding>>) -> Result<Self, String> {
        // A new tap starts with nothing held.
        for held in &HELD {
            held.release();
        }
        let (ready_tx, ready_rx) = mpsc::channel();
        let handle = thread::Builder::new()
            .name("global-key-tap".into())
            .spawn(move || run_tap(watched, ready_tx))
            .map_err(|e| format!("cannot start the key tap thread: {e}"))?;
        match ready_rx.recv() {
            Ok(Ok(run_loop)) => Ok(Self { run_loop, handle }),
            Ok(Err(e)) => {
                let _ = handle.join();
                Err(e)
            }
            Err(_) => {
                let _ = handle.join();
                Err("the key tap thread exited during startup".into())
            }
        }
    }

    fn stop(self) {
        // SAFETY: the loop runs (`start` returned once it had), and CFRunLoopStop may be called
        // from any thread.
        unsafe { CFRunLoopStop(self.run_loop as CFRunLoopRef) };
        let _ = self.handle.join();
    }
}

fn run_tap(watched: Vec<Watched<Binding>>, ready: mpsc::Sender<Result<usize, String>>) {
    let events = mask(&watched);
    let tap = Box::into_raw(Box::new(Tap {
        watched,
        toggles: Default::default(),
        port: null_mut(),
        timer: null_mut(),
        run_loop: null_mut(),
        ready: Some(ready),
    }));
    // SAFETY: `tap` is only used through this pointer, by this thread and its run loop's
    // callbacks (which run on it), until it is freed at the end; every CF object made here is
    // released here.
    unsafe {
        let port = CGEventTapCreate(
            SESSION_EVENT_TAP,
            HEAD_INSERT_EVENT_TAP,
            LISTEN_ONLY,
            events,
            on_event,
            tap.cast(),
        );
        if port.is_null() {
            if let Some(ready) = (*tap).ready.take() {
                let _ = ready.send(Err(NO_ACCESS.into()));
            }
            drop(Box::from_raw(tap));
            return;
        }
        (*tap).port = port;
        let source = CFMachPortCreateRunLoopSource(null(), port, 0);
        let run_loop = CFRunLoopGetCurrent();
        (*tap).run_loop = run_loop;
        CFRunLoopAddSource(run_loop, source, kCFRunLoopCommonModes);
        let mut context = CFRunLoopTimerContext {
            version: 0,
            info: tap.cast(),
            retain: None,
            release: None,
            copy_description: None,
        };
        // The first check fires as soon as the loop runs, the later ones while a hold lasts.
        let timer = CFRunLoopTimerCreate(
            null(),
            CFAbsoluteTimeGetCurrent(),
            CHECK_SECONDS,
            0,
            0,
            on_check,
            &mut context,
        );
        (*tap).timer = timer;
        CFRunLoopAddTimer(run_loop, timer, kCFRunLoopCommonModes);
        CGEventTapEnable(port, true);
        CFRunLoopRun();
        CFRunLoopTimerInvalidate(timer);
        CFRelease(timer.cast_const());
        CGEventTapEnable(port, false);
        CFMachPortInvalidate(port);
        CFRelease(source.cast_const());
        CFRelease(port.cast_const());
        drop(Box::from_raw(tap));
    }
}

/// Checks a hold against the hardware from now on, until it ends.
fn check_while_held(timer: CFRunLoopTimerRef) {
    // SAFETY: the tap thread's own timer, set from that thread.
    unsafe { CFRunLoopTimerSetNextFireDate(timer, CFAbsoluteTimeGetCurrent() + CHECK_SECONDS) };
}

extern "C" fn on_event(
    _proxy: CGEventTapProxy,
    event_type: u32,
    event: CGEventRef,
    info: *mut c_void,
) -> CGEventRef {
    // SAFETY: `info` is the thread's `Tap`, alive while its loop runs, used by nothing else
    // during this callback.
    let tap = unsafe { &mut *info.cast::<Tap>() };
    match event_type {
        TAP_DISABLED_BY_TIMEOUT | TAP_DISABLED_BY_USER_INPUT => {
            // macOS turned the tap off; a release may have gone by meanwhile.
            // SAFETY: the tap's own port.
            unsafe { CGEventTapEnable(tap.port, true) };
            tap.check_holds();
        }
        _ => {
            // SAFETY: a valid event for the length of the callback.
            let (keycode, button, flags, repeat) = unsafe {
                (
                    CGEventGetIntegerValueField(event, KEYBOARD_EVENT_KEYCODE),
                    CGEventGetIntegerValueField(event, MOUSE_EVENT_BUTTON_NUMBER),
                    CGEventGetFlags(event),
                    event_type == KEY_DOWN
                        && CGEventGetIntegerValueField(event, KEYBOARD_EVENT_AUTOREPEAT) != 0,
                )
            };
            let Tap {
                watched,
                toggles,
                timer,
                ..
            } = tap;
            let mut started = false;
            for (slot, down) in edges(watched, event_type, keycode, button, flags) {
                let action = watched[slot].action;
                if action.is_toggle() {
                    if toggled(&mut toggles[slot], down, repeat) {
                        report_toggle(action);
                    }
                } else if down {
                    if HELD[slot].press() {
                        report_hold(action, true);
                        started = true;
                    }
                } else if HELD[slot].release() {
                    report_hold(action, false);
                }
            }
            if started {
                check_while_held(*timer);
            }
        }
    }
    event
}

extern "C" fn on_check(timer: CFRunLoopTimerRef, info: *mut c_void) {
    // SAFETY: as in `on_event`.
    let tap = unsafe { &mut *info.cast::<Tap>() };
    if let Some(ready) = tap.ready.take() {
        let _ = ready.send(Ok(tap.run_loop as usize));
    }
    if !tap.check_holds() {
        // Nothing to check until the next press.
        // SAFETY: this timer, on its own thread.
        unsafe { CFRunLoopTimerSetNextFireDate(timer, CFAbsoluteTimeGetCurrent() + 1.0e9) };
    }
}

// ---- Permission ----

/// `kIOHIDRequestTypeListenEvent`: Input Monitoring.
const REQUEST_LISTEN_EVENT: u32 = 1;
const ACCESS_GRANTED: u32 = 0;
const ACCESS_UNKNOWN: u32 = 2;

fn listen_access() -> u32 {
    // SAFETY: a query by constant.
    unsafe { IOHIDCheckAccess(REQUEST_LISTEN_EVENT) }
}

fn has_access() -> bool {
    // SAFETY: as above.
    listen_access() == ACCESS_GRANTED || unsafe { AXIsProcessTrusted() } != 0
}

// ---- Quartz, Core Foundation, IOKit ----

type CFMachPortRef = *mut c_void;
type CFRunLoopRef = *mut c_void;
type CFRunLoopSourceRef = *mut c_void;
type CFRunLoopTimerRef = *mut c_void;
type CFStringRef = *const c_void;
type CGEventRef = *mut c_void;
type CGEventTapProxy = *mut c_void;

/// `kCGSessionEventTap`, `kCGHeadInsertEventTap`, `kCGEventTapOptionListenOnly`.
const SESSION_EVENT_TAP: u32 = 1;
const HEAD_INSERT_EVENT_TAP: u32 = 0;
const LISTEN_ONLY: u32 = 1;
/// `kCGEventSourceStateHIDSystemState`: the hardware's own state.
const HID_SYSTEM_STATE: i32 = 1;
/// `kCGMouseEventButtonNumber`, `kCGKeyboardEventAutorepeat`, `kCGKeyboardEventKeycode`.
const MOUSE_EVENT_BUTTON_NUMBER: u32 = 3;
const KEYBOARD_EVENT_AUTOREPEAT: u32 = 8;
const KEYBOARD_EVENT_KEYCODE: u32 = 9;

#[repr(C)]
struct CFRunLoopTimerContext {
    version: isize,
    info: *mut c_void,
    retain: Option<extern "C" fn(*const c_void) -> *const c_void>,
    release: Option<extern "C" fn(*const c_void)>,
    copy_description: Option<extern "C" fn(*const c_void) -> CFStringRef>,
}

type CGEventTapCallBack =
    extern "C" fn(CGEventTapProxy, u32, CGEventRef, *mut c_void) -> CGEventRef;
type CFRunLoopTimerCallBack = extern "C" fn(CFRunLoopTimerRef, *mut c_void);

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventTapCreate(
        tap: u32,
        place: u32,
        options: u32,
        events_of_interest: u64,
        callback: CGEventTapCallBack,
        user_info: *mut c_void,
    ) -> CFMachPortRef;
    fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
    fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    fn CGEventGetFlags(event: CGEventRef) -> u64;
    fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
    fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFRunLoopCommonModes: CFStringRef;
    fn CFAbsoluteTimeGetCurrent() -> f64;
    fn CFMachPortCreateRunLoopSource(
        allocator: *const c_void,
        port: CFMachPortRef,
        order: isize,
    ) -> CFRunLoopSourceRef;
    fn CFMachPortInvalidate(port: CFMachPortRef);
    fn CFRunLoopGetCurrent() -> CFRunLoopRef;
    fn CFRunLoopAddSource(run_loop: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFStringRef);
    fn CFRunLoopAddTimer(run_loop: CFRunLoopRef, timer: CFRunLoopTimerRef, mode: CFStringRef);
    fn CFRunLoopRun();
    fn CFRunLoopStop(run_loop: CFRunLoopRef);
    fn CFRunLoopTimerCreate(
        allocator: *const c_void,
        fire_date: f64,
        interval: f64,
        flags: usize,
        order: isize,
        callout: CFRunLoopTimerCallBack,
        context: *mut CFRunLoopTimerContext,
    ) -> CFRunLoopTimerRef;
    fn CFRunLoopTimerSetNextFireDate(timer: CFRunLoopTimerRef, fire_date: f64);
    fn CFRunLoopTimerInvalidate(timer: CFRunLoopTimerRef);
    fn CFRelease(object: *const c_void);
}

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOHIDCheckAccess(request: u32) -> u32;
    fn IOHIDRequestAccess(request: u32) -> bool;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> u8;
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY_V: Binding = Binding::Key {
        code: 0x09,
        flags: None,
    };
    const SHIFT_LEFT: Binding = Binding::Key {
        code: 0x38,
        flags: Some((0x02, SHIFT)),
    };

    #[test]
    fn parses_keyboard_codes() {
        let key = |code: &str| match Binding::parse(code) {
            Some(Binding::Key { code, flags: None }) => Some(code),
            _ => None,
        };
        assert_eq!(key("KeyA"), Some(0x00));
        assert_eq!(key("KeyV"), Some(0x09));
        assert_eq!(key("KeyZ"), Some(0x06));
        assert_eq!(key("KeyQ"), Some(0x0C));
        assert_eq!(key("Digit0"), Some(0x1D));
        assert_eq!(key("Digit7"), Some(0x1A));
        assert_eq!(key("F1"), Some(0x7A));
        assert_eq!(key("F13"), Some(0x69));
        assert_eq!(key("F20"), Some(0x5A));
        assert_eq!(key("Numpad4"), Some(0x56));
        assert_eq!(key("NumpadAdd"), Some(0x45));
        assert_eq!(key("Backquote"), Some(0x32));
        assert_eq!(key("Space"), Some(0x31));
        assert_eq!(key("Insert"), Some(0x72));
        assert_eq!(key("ArrowUp"), Some(0x7E));
    }

    #[test]
    fn modifiers_are_flag_changes_with_their_side() {
        assert_eq!(Binding::parse("ShiftLeft"), Some(SHIFT_LEFT));
        assert_eq!(
            Binding::parse("ControlRight"),
            Some(Binding::Key {
                code: 0x3E,
                flags: Some((0x2000, CONTROL))
            })
        );
        assert_eq!(
            Binding::parse("MetaLeft"),
            Some(Binding::Key {
                code: 0x37,
                flags: Some((0x08, COMMAND))
            })
        );
        assert_eq!(
            Binding::parse("AltRight"),
            Some(Binding::Key {
                code: 0x3D,
                flags: Some((0x40, OPTION))
            })
        );
    }

    #[test]
    fn parses_mouse_codes_as_quartz_buttons() {
        // MouseEvent.button: 0 left, 1 middle, 2 right, 3 back, 4 forward.
        let mouse = ["Mouse0", "Mouse1", "Mouse2", "Mouse3", "Mouse4"].map(Binding::parse);
        assert_eq!(mouse, [0, 2, 1, 3, 4].map(|n| Some(Binding::Mouse(n))));
    }

    #[test]
    fn rejects_codes_it_cannot_hold() {
        for code in [
            "",
            "Key",
            "Keyab",
            "Digit10",
            "F0",
            "F21",
            "F25",
            "Mouse5",
            "Escape",
            "CapsLock",
            "ScrollLock",
        ] {
            assert_eq!(Binding::parse(code), None, "{code}");
        }
    }

    #[test]
    fn asks_only_for_the_bound_inputs_events() {
        let bits = |events: &[u32]| events.iter().fold(0u64, |m, e| m | 1 << e);
        assert_eq!(KEY_V.mask(), bits(&[KEY_DOWN, KEY_UP]));
        assert_eq!(SHIFT_LEFT.mask(), bits(&[FLAGS_CHANGED]));
        assert_eq!(
            Binding::Mouse(0).mask(),
            bits(&[LEFT_MOUSE_DOWN, LEFT_MOUSE_UP])
        );
        assert_eq!(
            Binding::Mouse(1).mask(),
            bits(&[RIGHT_MOUSE_DOWN, RIGHT_MOUSE_UP])
        );
        assert_eq!(
            Binding::Mouse(3).mask(),
            bits(&[OTHER_MOUSE_DOWN, OTHER_MOUSE_UP])
        );
    }

    #[test]
    fn a_key_goes_down_and_up() {
        assert_eq!(KEY_V.edge(KEY_DOWN, 0x09, 0, 0), Some(true));
        assert_eq!(KEY_V.edge(KEY_UP, 0x09, 0, 0), Some(false));
        assert_eq!(KEY_V.edge(KEY_DOWN, 0x0B, 0, 0), None, "another key");
        assert_eq!(KEY_V.edge(FLAGS_CHANGED, 0x09, 0, 0), None);
    }

    #[test]
    fn a_modifier_follows_its_own_side() {
        // Left shift down, then right shift down too, then left up while right stays down.
        assert_eq!(
            SHIFT_LEFT.edge(FLAGS_CHANGED, 0x38, 0, SHIFT | 0x02),
            Some(true)
        );
        assert_eq!(SHIFT_LEFT.edge(FLAGS_CHANGED, 0x3C, 0, SHIFT | 0x06), None);
        assert_eq!(
            SHIFT_LEFT.edge(FLAGS_CHANGED, 0x38, 0, SHIFT | 0x04),
            Some(false)
        );
        assert_eq!(SHIFT_LEFT.edge(FLAGS_CHANGED, 0x38, 0, 0), Some(false));
        // A keyboard with only the kind's flag.
        assert_eq!(SHIFT_LEFT.edge(FLAGS_CHANGED, 0x38, 0, SHIFT), Some(true));
        assert_eq!(SHIFT_LEFT.edge(KEY_DOWN, 0x38, 0, SHIFT | 0x02), None);
    }

    #[test]
    fn a_mouse_button_goes_down_and_up() {
        let back = Binding::Mouse(3);
        assert_eq!(back.edge(OTHER_MOUSE_DOWN, 0, 3, 0), Some(true));
        assert_eq!(back.edge(OTHER_MOUSE_UP, 0, 3, 0), Some(false));
        assert_eq!(back.edge(OTHER_MOUSE_DOWN, 0, 4, 0), None, "forward");
        assert_eq!(back.edge(LEFT_MOUSE_DOWN, 0, 0, 0), None);
        let left = Binding::Mouse(0);
        assert_eq!(left.edge(LEFT_MOUSE_DOWN, 0, 0, 0), Some(true));
        assert_eq!(left.edge(LEFT_MOUSE_UP, 0, 0, 0), Some(false));
        assert_eq!(left.edge(RIGHT_MOUSE_DOWN, 0, 1, 0), None);
        let right = Binding::Mouse(1);
        assert_eq!(right.edge(RIGHT_MOUSE_DOWN, 0, 1, 0), Some(true));
        assert_eq!(right.edge(RIGHT_MOUSE_UP, 0, 1, 0), Some(false));
    }

    #[test]
    fn a_hold_starts_and_ends_once() {
        let hold = Hold::new();
        assert!(hold.press());
        assert!(!hold.press(), "a repeat");
        assert!(hold.is_held());
        assert!(hold.release());
        assert!(!hold.release(), "a second release");
        assert!(!hold.is_held());
    }

    /// Focus moving to another app, waking, the tap coming back and the checks while held let
    /// go of a hold only when the input is really up.
    #[test]
    fn a_missed_release_is_caught_when_the_input_is_up() {
        let hold = Hold::new();
        assert!(!hold.sync(false), "nothing held");
        hold.press();
        assert!(!hold.sync(true), "still down");
        assert!(hold.is_held());
        assert!(hold.sync(false), "up: the release went unseen");
        assert!(!hold.is_held());
    }

    fn watched(bindings: &[(&str, Action)]) -> Vec<Watched<Binding>> {
        let asked: Vec<BindingRequest> = bindings
            .iter()
            .map(|&(code, action)| BindingRequest {
                key_code: code.into(),
                action,
            })
            .collect();
        let (watched, unheard) = global_bindings::watch_list(&asked, Binding::parse);
        assert!(unheard.is_empty(), "{unheard:?}");
        watched
    }

    /// Several keybinds at once: the tap asks for every one's events, each event is for the
    /// slots bound to its input and no other, and two keybinds on one key both hear it.
    #[test]
    fn several_bindings_each_hear_their_own_input() {
        let set = watched(&[
            ("KeyV", Action::PushToTalk),
            ("Mouse3", Action::PushToMute),
            ("KeyM", Action::ToggleMute),
            ("KeyM", Action::ToggleDeafen),
        ]);
        assert_eq!(set.len(), MAX_BINDINGS);
        let bits = |events: &[u32]| events.iter().fold(0u64, |m, e| m | 1 << e);
        assert_eq!(
            mask(&set),
            bits(&[KEY_DOWN, KEY_UP, OTHER_MOUSE_DOWN, OTHER_MOUSE_UP])
        );
        // A modifier among them adds its flag changes.
        let with_shift = watched(&[("ShiftLeft", Action::PushToTalk), ("KeyM", Action::ToggleMute)]);
        assert_eq!(mask(&with_shift), bits(&[FLAGS_CHANGED, KEY_DOWN, KEY_UP]));
        let shift: Vec<(usize, bool)> =
            edges(&with_shift, FLAGS_CHANGED, 0x38, 0, SHIFT | 0x02).collect();
        assert_eq!(shift, [(0, true)]);
        let hit = |event: u32, keycode: i64, button: i64| -> Vec<(usize, bool)> {
            edges(&set, event, keycode, button, 0).collect()
        };
        assert_eq!(hit(KEY_DOWN, 0x09, 0), [(0, true)], "V");
        assert_eq!(hit(KEY_UP, 0x09, 0), [(0, false)]);
        assert_eq!(hit(OTHER_MOUSE_DOWN, 0, 3), [(1, true)], "back button");
        assert_eq!(hit(KEY_DOWN, 0x2E, 0), [(2, true), (3, true)], "M, twice");
        assert_eq!(hit(KEY_UP, 0x2E, 0), [(2, false), (3, false)]);
        assert!(hit(KEY_DOWN, 0x00, 0).is_empty(), "A");
        assert!(hit(OTHER_MOUSE_DOWN, 0, 4).is_empty(), "forward button");
        assert!(edges(&[], KEY_DOWN, 0x09, 0, 0).next().is_none());
        assert_eq!(mask(&[]), 0);
    }

    /// A toggle's key held down sends key-downs marked as repeats: one toggle. A key-down that is
    /// no repeat while the key counts as down means its release went unseen: a toggle of its own.
    #[test]
    fn a_toggle_key_toggles_once_a_press() {
        let mut key = ToggleKey::default();
        assert!(toggled(&mut key, true, false));
        for _ in 0..20 {
            assert!(!toggled(&mut key, true, true), "held, repeating");
        }
        assert!(!toggled(&mut key, false, false), "let go");
        std::thread::sleep(global_bindings::TOGGLE_GAP);
        assert!(toggled(&mut key, true, false), "pressed again");
        std::thread::sleep(global_bindings::TOGGLE_GAP);
        // Its release went unseen (secure input): the next real press still toggles.
        assert!(toggled(&mut key, true, false), "after an unseen release");
        // A second press at once is the key chattering, not a second toggle.
        assert!(!toggled(&mut key, true, false), "chatter");
    }
}
