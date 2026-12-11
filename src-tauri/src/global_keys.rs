//! Global keybinds on Windows: push to talk, push to mute, toggle mute and toggle deafen.
//!
//! Webview key events only fire while Flux is focused, so the keys and mouse buttons bound to the
//! keybinds are watched with a low-level input hook too, a set of them at once
//! (global_bindings.rs). Three rules keep it working on any PC:
//!
//! * **The hook callback only records.** Windows calls it for every key and button anywhere, and
//!   silently removes a low-level hook whose callback takes longer than `LowLevelHooksTimeout`
//!   (a few hundred milliseconds): from then on no key reaches it, with no error anywhere. So the
//!   callback compares the event with the bindings, hands each match to the worker thread over a
//!   channel and returns; it never touches the voice engine, a lock the engine holds, or the
//!   webview. The worker drives the engine for a hold (`crate::voice::hold`, which only flips its
//!   gate) and reports to the page; a toggle it only reports, once a press, and the page toggles.
//! * **Keys are matched by where they are.** The page records `KeyboardEvent.code`, the key's
//!   position; the hook matches the scan code for it (scan_codes.rs), not a virtual-key code,
//!   which follows the keyboard layout. A key sent by mouse or macro software as a virtual key
//!   only (no scan code) is matched by the virtual key this layout gives that position.
//! * **The physical state backs the hook up.** While bindings are watched, the worker reads each
//!   input's state (`GetAsyncKeyState`) every 10 ms. A press the hook never reported (it was
//!   removed, another program's hook took the key, an elevated window is in front) still opens
//!   push to talk or toggles, and a release it missed still closes it; a hook that keeps missing
//!   presses is installed again. A key the state never shows down (another program swallowed it
//!   before Windows recorded it) is let go only by the hook's own key-up, as before.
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

use crate::global_bindings::{self, Action, BindingRequest, ToggleKey, Watched, MAX_BINDINGS};
use crate::hold_channel::{self, KeyEvent, KeyStatus};

static APP: OnceLock<AppHandle> = OnceLock::new();

/// The bindings the hook callback matches, one slot each, packed so a slot reads one atomic:
/// [`KEY`] with the scan code and [`EXTENDED`], or [`BUTTON`] with a [`MouseButton`]; 0 matches
/// nothing.
static BOUND: [AtomicU32; MAX_BINDINGS] = [const { AtomicU32::new(0) }; MAX_BINDINGS];
const KEY: u32 = 1 << 16;
const BUTTON: u32 = 2 << 16;
const EXTENDED: u32 = 1 << 12;
/// The virtual key this layout gives each bound key's position, for events that carry no scan
/// code (sent by software as a virtual key only).
static BOUND_VK: [AtomicU32; MAX_BINDINGS] = [const { AtomicU32::new(0) }; MAX_BINDINGS];
/// Whether the hook last reported each slot's input down, so auto-repeat sends one press.
static HOOK_DOWN: [AtomicBool; MAX_BINDINGS] = [const { AtomicBool::new(false) }; MAX_BINDINGS];
/// The longest a callback that matched took, microseconds (`global_key_status`).
static HOOK_MAX_US: AtomicU32 = AtomicU32::new(0);
static HOOK: Mutex<Option<HookThread>> = Mutex::new(None);

/// How often the worker reads the bound inputs' state while it watches some.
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

/// Starts watching `bindings` (each a `KeyboardEvent.code` such as `"Backquote"`, or `"Mouse<n>"`
/// for `MouseEvent.button` n, and its keybind) and reporting them to `on_key`, the calling page's
/// channel, and to no other. Replaces any previous bindings and channel; a hold of the previous
/// ones is let go. A hold's presses also drive the native voice engine; a toggle's go to the
/// page only. Fails when none of them can be heard, or the hook can't be installed (the worker
/// then reads the inputs' state instead).
#[tauri::command]
pub fn start_global_key_listen(
    app: AppHandle,
    bindings: Vec<BindingRequest>,
    on_key: Channel<KeyEvent>,
) -> Result<(), String> {
    APP.get_or_init(|| app);
    let (watched, unheard) = global_bindings::watch_list(&bindings, Binding::parse);
    for e in &unheard {
        log::warn!("global keys: {e}");
    }
    let unheard = (!unheard.is_empty()).then(|| unheard.join("; "));
    if watched.is_empty() {
        stop_global_key_listen();
        let e = unheard.unwrap_or_else(|| "no keybind to watch".into());
        hold_channel::set_status(KeyStatus {
            error: Some(e.clone()),
            ..KeyStatus::default()
        });
        return Err(e);
    }
    hold_channel::listen(on_key);
    listen(watched, unheard)
}

#[tauri::command]
pub fn stop_global_key_listen() {
    stop_hook();
    send(Event::Bind(Vec::new()));
    hold_channel::stop();
}

/// Watches `watched`: the previous hook stops, the worker adopts the bindings (letting go of any
/// hold of the previous ones) and the hook is installed for them. `unheard` says why any asked
/// for are left out.
fn listen(watched: Vec<Watched<Binding>>, unheard: Option<String>) -> Result<(), String> {
    let inputs: Vec<Binding> = watched.iter().map(|w| w.binding).collect();
    let described: Vec<String> = watched.iter().map(Watched::describe).collect();
    hold_channel::set_status(KeyStatus {
        listening: true,
        bindings: described.clone(),
        error: unheard,
        ..KeyStatus::default()
    });
    // The previous hook stops before the worker hears of the new bindings, so nothing it heard is
    // taken for the new binding in its slot.
    let mut hook = HOOK.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(previous) = hook.take() {
        previous.stop();
    }
    send(Event::Bind(watched));
    match HookThread::start(&inputs) {
        Ok(thread) => {
            *hook = Some(thread);
            let inputs: Vec<String> = inputs.iter().map(|b| b.describe()).collect();
            log::info!(
                "global keys: hook installed for {} ({})",
                described.join(", "),
                inputs.join(", ")
            );
            hold_channel::update_status(|s| s.hook_installed = true);
            Ok(())
        }
        Err(e) => {
            // The worker still reads the inputs' state, so the keybinds work without the hook.
            log::warn!("global keys: {e}; reading the keys' state instead");
            hold_channel::update_status(|s| {
                s.error = Some(match s.error.take() {
                    Some(unheard) => format!("{e}; {unheard}"),
                    None => e.clone(),
                });
            });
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

/// A thread owning the low-level hooks: the keyboard's when a key is bound, the mouse's when a
/// button is. Low-level hooks are called on the installing thread, so it runs a message loop
/// until [`HookThread::stop`] posts `WM_QUIT`.
struct HookThread {
    thread_id: u32,
    handle: JoinHandle<()>,
}

impl HookThread {
    /// Installs the hooks for `inputs`, each in the slot of its index.
    fn start(inputs: &[Binding]) -> Result<Self, String> {
        for (slot, bound) in BOUND.iter().enumerate() {
            let input = inputs.get(slot);
            bound.store(input.map_or(0, |b| b.packed()), Ordering::Relaxed);
            BOUND_VK[slot].store(
                input.map_or(0, |b| u32::from(b.virtual_key())),
                Ordering::Relaxed,
            );
            HOOK_DOWN[slot].store(false, Ordering::Relaxed);
        }
        let keys = inputs.iter().any(|b| matches!(b, Binding::Key { .. }));
        let mouse = inputs.iter().any(|b| matches!(b, Binding::Mouse(_)));

        let (ready_tx, ready_rx) = mpsc::channel();
        let handle = thread::Builder::new()
            .name("global-key-hook".into())
            .spawn(move || run_hook(keys, mouse, &ready_tx))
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

fn run_hook(keys: bool, mouse: bool, ready: &mpsc::Sender<Result<u32, String>>) {
    let mut msg = MSG::default();
    // SAFETY: `msg` outlives every call that writes to it, the hook procedures match the
    // signatures their hook types require, and the hooks are removed on this same thread.
    unsafe {
        // Create the message queue before publishing the thread id, so WM_QUIT cannot be lost.
        let _ = PeekMessageW(&mut msg, HWND::default(), WM_USER, WM_USER, PM_NOREMOVE);

        let module = GetModuleHandleW(None).unwrap_or_default();
        let mut hooks: Vec<HHOOK> = Vec::with_capacity(2);
        let wanted = [
            (keys, WH_KEYBOARD_LL, keyboard_proc as HookProc),
            (mouse, WH_MOUSE_LL, mouse_proc as HookProc),
        ];
        for (want, kind, proc) in wanted {
            if !want {
                continue;
            }
            match SetWindowsHookExW(kind, Some(proc), module, 0) {
                Ok(hook) => hooks.push(hook),
                Err(e) => {
                    for hook in hooks {
                        let _ = UnhookWindowsHookEx(hook);
                    }
                    let _ = ready.send(Err(format!("cannot install the input hook: {e}")));
                    return;
                }
            }
        }
        let _ = ready.send(Ok(GetCurrentThreadId()));

        // GetMessageW returns 0 for WM_QUIT and -1 on failure; both end the loop.
        while GetMessageW(&mut msg, HWND::default(), 0, 0).0 > 0 {}
        for hook in hooks {
            let _ = UnhookWindowsHookEx(hook);
        }
    }
}

type HookProc = unsafe extern "system" fn(i32, WPARAM, LPARAM) -> LRESULT;

/// Every slot's packed binding, or every slot's virtual key, now.
fn load(slots: &[AtomicU32; MAX_BINDINGS]) -> [u32; MAX_BINDINGS] {
    slots.each_ref().map(|slot| slot.load(Ordering::Relaxed))
}

/// The slots a keyboard event is for, one bit each: by scan code and E0 flag or, for an event
/// sent by software with no scan code, by the virtual key this layout gives the bound position
/// (`bound_vk`, by slot). Several slots may be bound to one key: each hears it.
fn key_hits(
    bound: &[u32; MAX_BINDINGS],
    bound_vk: &[u32; MAX_BINDINGS],
    scan: u32,
    extended: bool,
    vk: u32,
) -> u32 {
    let mut hits = 0;
    for (slot, (&packed, &slot_vk)) in bound.iter().zip(bound_vk).enumerate() {
        if key_matches(packed, slot_vk, scan, extended, vk) {
            hits |= 1 << slot;
        }
    }
    hits
}

/// Whether a keyboard event is the key packed in `bound`.
fn key_matches(bound: u32, bound_vk: u32, scan: u32, extended: bool, vk: u32) -> bool {
    if bound & KEY == 0 {
        return false;
    }
    if scan == 0 {
        return vk != 0 && vk == bound_vk;
    }
    let want_extended = bound & EXTENDED != 0;
    scan == bound & 0xFFF && extended == want_extended
}

/// The slots a mouse button is bound in, one bit each.
fn button_hits(bound: &[u32; MAX_BINDINGS], button: MouseButton) -> u32 {
    let mut hits = 0;
    for (slot, &packed) in bound.iter().enumerate() {
        if packed == BUTTON | button as u32 {
            hits |= 1 << slot;
        }
    }
    hits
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
            let hits = key_hits(
                &load(&BOUND),
                &load(&BOUND_VK),
                event.scanCode,
                extended,
                event.vkCode,
            );
            if hits != 0 {
                hooked(hits, down, event.vkCode, event.scanCode, event.flags.0, started);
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
            let hits = button_hits(&load(&BOUND), button);
            if hits != 0 {
                let vk = u32::from(button.virtual_key().0);
                hooked(hits, down, vk, 0, event.flags, started);
            }
        }
    }
    unsafe { CallNextHookEx(HHOOK::default(), code, wparam, lparam) }
}

/// The inputs of the slots in `hits` went down or up, in the hook callback: hand each to the
/// worker and return. Keyboard auto-repeat sends one press.
fn hooked(hits: u32, down: bool, vk: u32, scan: u32, flags: u32, started: Instant) {
    for (slot, was_down) in HOOK_DOWN.iter().enumerate() {
        if hits & (1 << slot) != 0 && was_down.swap(down, Ordering::Relaxed) != down {
            send(Event::Hook {
                slot,
                down,
                vk,
                scan,
                flags,
            });
        }
    }
    let us = u32::try_from(started.elapsed().as_micros()).unwrap_or(u32::MAX);
    HOOK_MAX_US.fetch_max(us, Ordering::Relaxed);
}

// ---- The worker ----

/// What the worker hears.
enum Event {
    /// The hook saw the input in `slot` go down or up.
    Hook {
        slot: usize,
        down: bool,
        vk: u32,
        scan: u32,
        flags: u32,
    },
    /// The bindings to watch, in their slots' order (none: stop).
    Bind(Vec<Watched<Binding>>),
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

/// Who saw the press now in place first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Holder {
    Hook,
    Poll,
}

/// One binding the worker watches, and its input's press now.
struct Watch {
    binding: Binding,
    code: String,
    action: Action,
    /// The input's current press, and who saw it first.
    held: Option<Holder>,
    /// The hook reported this press (one the poll started included).
    hook_saw_press: bool,
    /// The input's state was read down during this press: its reading can end it.
    state_saw_down: bool,
    /// The virtual key the hook reported for the bound key, which is what Windows records the
    /// key's state under.
    learned_vk: Option<u16>,
    /// Readings in a row that disagree with `held`.
    disagree: u32,
    /// A toggle's presses, told from repeats and chatter.
    toggle: ToggleKey,
}

impl Watch {
    fn new(watched: Watched<Binding>) -> Self {
        Self {
            binding: watched.binding,
            code: watched.code,
            action: watched.action,
            held: None,
            hook_saw_press: false,
            state_saw_down: false,
            learned_vk: None,
            disagree: 0,
            toggle: ToggleKey::default(),
        }
    }
}

#[derive(Default)]
struct Worker {
    /// The bindings watched, by slot.
    watches: Vec<Watch>,
    /// Presses the hook missed since it was last installed, and when that was.
    misses: u32,
    installed_at: Option<Instant>,
    logged: u32,
}

impl Worker {
    fn run(&mut self, rx: &Receiver<Event>) {
        let mut next_poll = Instant::now();
        loop {
            let event = if self.watches.is_empty() {
                match rx.recv() {
                    Ok(event) => Some(event),
                    Err(_) => return,
                }
            } else {
                match rx.recv_timeout(next_poll.saturating_duration_since(Instant::now())) {
                    Ok(event) => Some(event),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            };
            match event {
                Some(Event::Hook {
                    slot,
                    down,
                    vk,
                    scan,
                    flags,
                }) => self.hooked(slot, down, vk, scan, flags),
                Some(Event::Bind(watched)) => self.bind(watched),
                None => {
                    self.poll();
                    next_poll = Instant::now() + POLL;
                }
            }
        }
    }

    fn bind(&mut self, watched: Vec<Watched<Binding>>) {
        for slot in 0..self.watches.len() {
            self.let_go(slot, "the bindings changed");
        }
        if watched.is_empty() {
            log::info!("global keys: stopped watching");
            hold_channel::update_status(|s| {
                s.listening = false;
                s.held = false;
            });
        }
        for w in &watched {
            log::info!(
                "global keys: watching {} ({}) for {}",
                w.code,
                w.binding.describe(),
                w.action.name()
            );
        }
        *self = Self {
            watches: watched.into_iter().map(Watch::new).collect(),
            installed_at: Some(Instant::now()),
            ..Self::default()
        };
    }

    fn hooked(&mut self, slot: usize, down: bool, vk: u32, scan: u32, flags: u32) {
        let Some(watch) = self.watches.get_mut(slot) else {
            return;
        };
        let detail = format!("{}: vk {vk:#04x}, scan {scan:#04x}, flags {flags:#04x}", watch.code);
        if down {
            if vk != 0 {
                watch.learned_vk = u16::try_from(vk).ok();
            }
            watch.hook_saw_press = true;
        }
        let pressed = down && watch.held.is_none();
        let released = !down && watch.held.is_some();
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
        if pressed {
            self.press(slot, Holder::Hook);
        } else if released {
            self.release(slot, "the hook saw the key-up");
        }
    }

    /// Reads each input's state and acts on what the hook didn't report.
    fn poll(&mut self) {
        for slot in 0..self.watches.len() {
            self.poll_slot(slot);
        }
    }

    fn poll_slot(&mut self, slot: usize) {
        let watch = &mut self.watches[slot];
        let Some(down) = watch.binding.is_down(watch.learned_vk) else {
            return;
        };
        if down && watch.held.is_some() {
            watch.state_saw_down = true;
        }
        let disagrees = down != watch.held.is_some();
        watch.disagree = if disagrees { watch.disagree + 1 } else { 0 };
        if watch.disagree < POLL_CONFIRM {
            return;
        }
        watch.disagree = 0;
        if down {
            hold_channel::update_status(|s| s.polled_presses += 1);
            self.log_once(
                "pressed, but the hook didn't report it: acting on the key's state",
            );
            self.press(slot, Holder::Poll);
            self.watches[slot].state_saw_down = true;
        } else if watch.state_saw_down {
            hold_channel::update_status(|s| s.polled_releases += 1);
            self.release(slot, "the key is up but the hook didn't report it");
        }
    }

    fn press(&mut self, slot: usize, holder: Holder) {
        self.watches[slot].held = Some(holder);
        self.deliver(slot, true);
    }

    fn release(&mut self, slot: usize, why: &str) {
        let watch = &mut self.watches[slot];
        let Some(holder) = watch.held.take() else {
            return;
        };
        let missed = holder == Holder::Poll && !watch.hook_saw_press;
        watch.hook_saw_press = false;
        watch.state_saw_down = false;
        if missed {
            self.missed_by_hook();
        }
        if why != "the hook saw the key-up" {
            self.log_once(&format!("released: {why}"));
        }
        self.deliver(slot, false);
    }

    fn let_go(&mut self, slot: usize, why: &str) {
        if self.watches[slot].held.is_some() {
            self.release(slot, why);
        }
    }

    /// The hook never reported a whole press: after a few, it is installed again (at most every
    /// ten seconds; an elevated window in front hides keys from it however often it is).
    fn missed_by_hook(&mut self) {
        self.misses += 1;
        let due = self
            .installed_at
            .is_none_or(|at| at.elapsed() >= REINSTALL_EVERY);
        if self.misses < MISSES_BEFORE_REINSTALL || !due || self.watches.is_empty() {
            return;
        }
        let inputs: Vec<Binding> = self.watches.iter().map(|w| w.binding).collect();
        self.misses = 0;
        self.installed_at = Some(Instant::now());
        let mut hook = HOOK.lock().unwrap_or_else(PoisonError::into_inner);
        if hook.is_none() {
            return;
        }
        if let Some(previous) = hook.take() {
            previous.stop();
        }
        match HookThread::start(&inputs) {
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

    /// The input in `slot` went down or up. A hold: the engine first, then the page. A toggle:
    /// the page, once a press.
    fn deliver(&mut self, slot: usize, down: bool) {
        let watch = &mut self.watches[slot];
        let action = watch.action;
        match action.hold_key() {
            Some(key) => {
                if let Some(app) = APP.get() {
                    crate::voice::hold(app, key, down);
                }
                let held = self
                    .watches
                    .iter()
                    .any(|w| w.held.is_some() && !w.action.is_toggle());
                hold_channel::update_status(|s| s.held = held);
                hold_channel::report(action, down);
            }
            None if down => {
                if watch.toggle.press(Instant::now()) {
                    hold_channel::update_status(|s| s.toggles += 1);
                    hold_channel::report(action, true);
                }
            }
            None => watch.toggle.release(),
        }
        #[cfg(test)]
        tests::delivered(down);
    }
}

/// What the hook and the worker did since the bindings were last set, for "Copy logs".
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
            assert!(key_matches(backquote, 0, 0x29, false, vk));
        }
        assert!(!key_matches(backquote, 0, 0x2A, false, 0xC0), "another key with the old vk");
        assert!(!key_matches(backquote, 0, 0x29, true, 0xC0), "the extended twin");
        // AltGr's fake Ctrl (scan 0x21D) isn't left Ctrl.
        let ctrl = Binding::parse("ControlLeft").unwrap().packed();
        assert!(key_matches(ctrl, 0, 0x1D, false, 0xA2));
        assert!(!key_matches(ctrl, 0, 0x21D, false, 0xA2));
        let up = Binding::parse("ArrowUp").unwrap().packed();
        assert!(key_matches(up, 0, 0x48, true, 0x26));
        assert!(!key_matches(up, 0, 0x48, false, 0x68), "keypad 8");
        // A mouse binding matches no key.
        let x1 = Binding::parse("Mouse3").unwrap().packed();
        assert!(!key_matches(x1, 0, 0x29, false, 0xC0));

        assert!(key_matches(backquote, 0xC0, 0, false, 0xC0), "sent as a virtual key only");
        assert!(!key_matches(backquote, 0xC0, 0, false, 0x41));
        assert!(!key_matches(backquote, 0, 0, false, 0), "nothing at all");
    }

    /// Several keybinds at once: each event is for the slots bound to its input and no other,
    /// two keybinds on one key both hear it, and an empty slot hears nothing.
    #[test]
    fn several_bindings_each_hear_their_own_input() {
        let packed = |code: &str| Binding::parse(code).unwrap().packed();
        // Push to talk on `, toggle mute and toggle deafen both on M, push to mute on Mouse 4.
        let bound = [
            packed("Backquote"),
            packed("KeyM"),
            packed("KeyM"),
            packed("Mouse3"),
        ];
        let vks = [0xC0, 0x4D, 0x4D, 0];
        assert_eq!(key_hits(&bound, &vks, 0x29, false, 0xC0), 0b0001, "`");
        assert_eq!(key_hits(&bound, &vks, 0x32, false, 0x4D), 0b0110, "M, twice");
        assert_eq!(key_hits(&bound, &vks, 0, false, 0x4D), 0b0110, "M as a virtual key");
        assert_eq!(key_hits(&bound, &vks, 0x1E, false, 0x41), 0, "A");
        assert_eq!(button_hits(&bound, MouseButton::Back), 0b1000);
        assert_eq!(button_hits(&bound, MouseButton::Forward), 0);

        let empty = [0; MAX_BINDINGS];
        assert_eq!(key_hits(&empty, &empty, 0x29, false, 0xC0), 0);
        assert_eq!(key_hits(&empty, &empty, 0, false, 0), 0);
        assert_eq!(button_hits(&empty, MouseButton::Left), 0);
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

    /// Watches the bindings `(code, keybind)`, as the page asks.
    fn watch(bindings: &[(&str, Action)]) {
        let asked: Vec<BindingRequest> = bindings
            .iter()
            .map(|&(code, action)| BindingRequest {
                key_code: code.into(),
                action,
            })
            .collect();
        let (watched, unheard) = global_bindings::watch_list(&asked, Binding::parse);
        assert!(unheard.is_empty(), "{unheard:?}");
        listen(watched, None).unwrap();
    }

    /// The real hook on this Windows desktop, fed with SendInput: the bound key by scan code (as a
    /// keyboard sends it) and by virtual key only (as mouse and macro software can), with Shift
    /// held (typing ~), never another key; a side button; a press while the engine is stuck for
    /// a second and a half, after which the hook still answers at once and the next press still
    /// arrives; and a toggle's key beside a hold's, each heard as its own. It types into whatever
    /// has the focus, so it runs only when asked (FLUX_INPUT_INJECTION_TEST=1, as the Windows
    /// build job does).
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
        const F13: u16 = 0x64;

        watch(&[("Backquote", Action::PushToTalk)]);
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
        watch(&[("ShiftLeft", Action::PushToTalk)]);
        send_input(&[key(SHIFT, 0, false, false), key(SHIFT, 0, false, true)]);
        expect(&rx, &[true, false], "left Shift");

        // The back side button (Mouse 4).
        watch(&[("Mouse3", Action::PushToMute)]);
        send_input(&[x_button(XBUTTON1, false), x_button(XBUTTON1, true)]);
        expect(&rx, &[true, false], "the back side button");

        // Push to talk and toggle mute at once, a key each: each press is heard once, by its own
        // binding, and the toggle counts one toggle a press.
        watch(&[("Backquote", Action::PushToTalk), ("F13", Action::ToggleMute)]);
        let toggles = hold_channel::status().toggles;
        send_input(&[key(F13, 0, false, false), key(F13, 0, false, true)]);
        expect(&rx, &[true, false], "the toggle's key");
        send_input(&[key(BACKQUOTE, 0, false, false), key(BACKQUOTE, 0, false, true)]);
        expect(&rx, &[true, false], "the hold's key beside it");
        assert_eq!(hold_channel::status().toggles, toggles + 1, "one toggle");

        stop_hook();
        send(Event::Bind(Vec::new()));
        *DELIVERED.lock().unwrap() = None;
    }
}
