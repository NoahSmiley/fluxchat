//! Global push-to-talk on Windows.
//!
//! Webview key events only fire while Flux is focused, so the key or mouse button bound to
//! push-to-talk/push-to-mute is watched with a low-level input hook instead. Each press and
//! release mutes or unmutes the native voice engine directly (no round trip through the
//! webview, so the first syllable is not clipped), then is reported to the client over the
//! channel its page handed `start_global_key_listen` (hold_channel.rs), so its state follows.
//! Not as an app event: any page or frame allowed to emit events could fake one.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Mutex, OnceLock, PoisonError};
use std::thread::{self, JoinHandle};

use tauri::ipc::Channel;
use tauri::AppHandle;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, PeekMessageW, PostThreadMessageW, SetWindowsHookExW,
    UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE, WH_KEYBOARD_LL,
    WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP,
    WM_QUIT, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_USER, WM_XBUTTONDOWN,
    WM_XBUTTONUP, XBUTTON1, XBUTTON2,
};

static APP: OnceLock<AppHandle> = OnceLock::new();
/// Virtual-key code the keyboard hook reports; 0 while a mouse button is bound.
static BOUND_KEY: AtomicU32 = AtomicU32::new(0);
/// `MouseButton` the mouse hook reports; 0 while a key is bound.
static BOUND_BUTTON: AtomicU32 = AtomicU32::new(0);
/// Whether the bound input is held, so keyboard auto-repeat sends a single key-down.
static HELD: AtomicBool = AtomicBool::new(false);
/// The binding is push-to-talk (held = unmuted) rather than push-to-mute.
static PUSH_TO_TALK: AtomicBool = AtomicBool::new(true);
/// Whether presses drive the native engine (the client named the action).
static NATIVE_HOLD: AtomicBool = AtomicBool::new(false);
static HOOK: Mutex<Option<HookThread>> = Mutex::new(None);

/// Starts reporting presses of `key_code` (a `KeyboardEvent.code` such as `"KeyV"`, or
/// `"Mouse<n>"` for `MouseEvent.button` n) to `on_key`, the calling page's channel, and to no
/// other. Replaces any previous binding and channel. With `action` (`"push-to-talk"` or
/// `"push-to-mute"`) presses also drive the native voice engine.
#[tauri::command]
pub fn start_global_key_listen(
    app: AppHandle,
    key_code: String,
    action: Option<String>,
    on_key: Channel<crate::hold_channel::HoldKey>,
) -> Result<(), String> {
    let binding =
        Binding::parse(&key_code).ok_or_else(|| format!("unsupported key code: {key_code}"))?;
    APP.get_or_init(|| app);
    crate::hold_channel::listen(on_key);
    match action.as_deref() {
        Some("push-to-talk") => {
            PUSH_TO_TALK.store(true, Ordering::Relaxed);
            NATIVE_HOLD.store(true, Ordering::Relaxed);
        }
        Some("push-to-mute") => {
            PUSH_TO_TALK.store(false, Ordering::Relaxed);
            NATIVE_HOLD.store(true, Ordering::Relaxed);
        }
        _ => NATIVE_HOLD.store(false, Ordering::Relaxed),
    }

    let mut hook = HOOK.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(previous) = hook.take() {
        previous.stop();
    }
    *hook = Some(HookThread::start(binding)?);
    Ok(())
}

#[tauri::command]
pub fn stop_global_key_listen() {
    if let Some(hook) = HOOK.lock().unwrap_or_else(PoisonError::into_inner).take() {
        hook.stop();
    }
    crate::hold_channel::stop();
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Binding {
    Key(VIRTUAL_KEY),
    Mouse(MouseButton),
}

impl Binding {
    fn parse(code: &str) -> Option<Self> {
        MouseButton::from_code(code)
            .map(Self::Mouse)
            .or_else(|| virtual_key(code).map(Self::Key))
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
    /// The client stores mouse bindings as `"Mouse"` + `MouseEvent.button`.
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

/// The virtual-key code a low-level keyboard hook reports for a `KeyboardEvent.code`. Modifiers
/// map to their left/right-specific codes, because that is what the hook sees.
fn virtual_key(code: &str) -> Option<VIRTUAL_KEY> {
    let offset_from = |base: VIRTUAL_KEY, offset: u8| VIRTUAL_KEY(base.0 + u16::from(offset));
    if let Some(letter) = code.strip_prefix("Key") {
        return match letter.as_bytes() {
            [c @ b'A'..=b'Z'] => Some(VIRTUAL_KEY(u16::from(*c))),
            _ => None,
        };
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return match digit.as_bytes() {
            [c @ b'0'..=b'9'] => Some(VIRTUAL_KEY(u16::from(*c))),
            _ => None,
        };
    }
    if let Some(number) = code.strip_prefix('F').and_then(|n| n.parse::<u8>().ok()) {
        return (1..=24)
            .contains(&number)
            .then(|| offset_from(VK_F1, number - 1));
    }
    if let [c @ b'0'..=b'9'] = code.strip_prefix("Numpad").unwrap_or_default().as_bytes() {
        return Some(offset_from(VK_NUMPAD0, c - b'0'));
    }
    Some(match code {
        "Space" => VK_SPACE,
        "Enter" => VK_RETURN,
        "Tab" => VK_TAB,
        "CapsLock" => VK_CAPITAL,
        "ShiftLeft" => VK_LSHIFT,
        "ShiftRight" => VK_RSHIFT,
        "ControlLeft" => VK_LCONTROL,
        "ControlRight" => VK_RCONTROL,
        "AltLeft" => VK_LMENU,
        "AltRight" => VK_RMENU,
        "Backquote" => VK_OEM_3,
        "Minus" => VK_OEM_MINUS,
        "Equal" => VK_OEM_PLUS,
        "BracketLeft" => VK_OEM_4,
        "BracketRight" => VK_OEM_6,
        "Backslash" => VK_OEM_5,
        "Semicolon" => VK_OEM_1,
        "Quote" => VK_OEM_7,
        "Comma" => VK_OEM_COMMA,
        "Period" => VK_OEM_PERIOD,
        "Slash" => VK_OEM_2,
        "Insert" => VK_INSERT,
        "Delete" => VK_DELETE,
        "Home" => VK_HOME,
        "End" => VK_END,
        "PageUp" => VK_PRIOR,
        "PageDown" => VK_NEXT,
        "ArrowUp" => VK_UP,
        "ArrowDown" => VK_DOWN,
        "ArrowLeft" => VK_LEFT,
        "ArrowRight" => VK_RIGHT,
        "NumpadMultiply" => VK_MULTIPLY,
        "NumpadAdd" => VK_ADD,
        "NumpadSubtract" => VK_SUBTRACT,
        "NumpadDecimal" => VK_DECIMAL,
        "NumpadDivide" => VK_DIVIDE,
        "NumLock" => VK_NUMLOCK,
        "ScrollLock" => VK_SCROLL,
        _ => return None,
    })
}

/// A thread owning one low-level hook. Low-level hooks are called on the installing thread, so
/// it runs a message loop until [`HookThread::stop`] posts `WM_QUIT`.
struct HookThread {
    thread_id: u32,
    handle: JoinHandle<()>,
}

impl HookThread {
    fn start(binding: Binding) -> Result<Self, String> {
        let (key, button) = match binding {
            Binding::Key(key) => (u32::from(key.0), 0),
            Binding::Mouse(button) => (0, button as u32),
        };
        BOUND_KEY.store(key, Ordering::Relaxed);
        BOUND_BUTTON.store(button, Ordering::Relaxed);
        HELD.store(false, Ordering::Relaxed);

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
            Binding::Key(_) => SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), module, 0),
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

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: for non-negative codes, `lparam` points to a KBDLLHOOKSTRUCT.
        let event = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        if event.vkCode == BOUND_KEY.load(Ordering::Relaxed) {
            match wparam.0 as u32 {
                WM_KEYDOWN | WM_SYSKEYDOWN => press(),
                WM_KEYUP | WM_SYSKEYUP => release(),
                _ => {}
            }
        }
    }
    unsafe { CallNextHookEx(HHOOK::default(), code, wparam, lparam) }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: for non-negative codes, `lparam` points to an MSLLHOOKSTRUCT.
        let event = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        if let Some((button, down)) = MouseButton::from_message(wparam.0 as u32, event.mouseData) {
            if button as u32 == BOUND_BUTTON.load(Ordering::Relaxed) {
                if down {
                    press();
                } else {
                    release();
                }
            }
        }
    }
    unsafe { CallNextHookEx(HHOOK::default(), code, wparam, lparam) }
}

fn press() {
    if !HELD.swap(true, Ordering::Relaxed) {
        hold_native(true);
        crate::hold_channel::report(true);
    }
}

fn release() {
    if HELD.swap(false, Ordering::Relaxed) {
        hold_native(false);
        crate::hold_channel::report(false);
    }
}

fn hold_native(down: bool) {
    if !NATIVE_HOLD.load(Ordering::Relaxed) {
        return;
    }
    if let Some(app) = APP.get() {
        crate::voice::hold(app, PUSH_TO_TALK.load(Ordering::Relaxed), down);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_keyboard_codes() {
        assert_eq!(Binding::parse("KeyV"), Some(Binding::Key(VK_V)));
        assert_eq!(Binding::parse("Digit7"), Some(Binding::Key(VK_7)));
        assert_eq!(Binding::parse("F13"), Some(Binding::Key(VK_F13)));
        assert_eq!(Binding::parse("Numpad4"), Some(Binding::Key(VK_NUMPAD4)));
        assert_eq!(Binding::parse("NumpadAdd"), Some(Binding::Key(VK_ADD)));
        assert_eq!(Binding::parse("ShiftLeft"), Some(Binding::Key(VK_LSHIFT)));
        assert_eq!(Binding::parse("Backquote"), Some(Binding::Key(VK_OEM_3)));
    }

    #[test]
    fn parses_mouse_codes() {
        assert_eq!(
            Binding::parse("Mouse0"),
            Some(Binding::Mouse(MouseButton::Left))
        );
        assert_eq!(
            Binding::parse("Mouse4"),
            Some(Binding::Mouse(MouseButton::Forward))
        );
    }

    #[test]
    fn rejects_unknown_codes() {
        for code in [
            "", "Key", "Keyab", "Digit10", "F0", "F25", "Mouse5", "Escape",
        ] {
            assert_eq!(Binding::parse(code), None, "{code}");
        }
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
}
