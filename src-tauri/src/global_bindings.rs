//! The keybinds the global key hook watches while another app is in front (global_keys.rs on
//! Windows, global_keys_mac.rs on macOS): which ones, what each does with a press, and how a
//! toggle's press is told from a repeat. The hooks match their own platform's events; everything
//! here is the same on both and tested on both.
//!
//! Push to talk and push to mute are holds: the hook moves the engine's gate itself on each press
//! and release, then tells the page. Toggle mute and toggle deafen are toggles: the hook tells the
//! page once per press, and the page runs the same toggle its buttons do (its sound, the engine,
//! what the others see).

use std::time::{Duration, Instant};

use flux_voice::HoldKey;
use serde::{Deserialize, Serialize};

/// The most bindings watched at once: one for each keybind.
pub const MAX_BINDINGS: usize = 4;

/// A keybind, named as the page names it (`KeybindAction`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    PushToTalk,
    PushToMute,
    ToggleMute,
    ToggleDeafen,
}

impl Action {
    /// The engine's key for a hold; `None` for a toggle.
    pub fn hold_key(self) -> Option<HoldKey> {
        match self {
            Self::PushToTalk => Some(HoldKey::Talk),
            Self::PushToMute => Some(HoldKey::Mute),
            Self::ToggleMute | Self::ToggleDeafen => None,
        }
    }

    pub fn is_toggle(self) -> bool {
        self.hold_key().is_none()
    }

    /// As the log and `global_key_status` say it.
    pub fn name(self) -> &'static str {
        match self {
            Self::PushToTalk => "push-to-talk",
            Self::PushToMute => "push-to-mute",
            Self::ToggleMute => "toggle-mute",
            Self::ToggleDeafen => "toggle-deafen",
        }
    }
}

/// A binding as the page asks for it: a `KeyboardEvent.code` (or `"Mouse<n>"` for
/// `MouseEvent.button` n) and its keybind.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingRequest {
    pub key_code: String,
    pub action: Action,
}

/// One binding watched: the platform's input, the code it was asked for by, and its keybind.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Watched<B> {
    pub binding: B,
    pub code: String,
    pub action: Action,
}

impl<B> Watched<B> {
    /// `"Backquote push-to-talk"`, for `global_key_status`.
    pub fn describe(&self) -> String {
        format!("{} {}", self.code, self.action.name())
    }
}

/// The bindings to watch, parsed with the platform's `parse`, in the page's order (the slot each
/// is matched in): each keybind once, the first asked for winning, and at most [`MAX_BINDINGS`].
/// Also why each one left out can't be heard.
pub fn watch_list<B>(
    requests: &[BindingRequest],
    parse: impl Fn(&str) -> Option<B>,
) -> (Vec<Watched<B>>, Vec<String>) {
    let mut watched: Vec<Watched<B>> = Vec::new();
    let mut unheard = Vec::new();
    for request in requests {
        if watched.iter().any(|w| w.action == request.action) {
            unheard.push(format!("{} is bound twice", request.action.name()));
            continue;
        }
        if watched.len() == MAX_BINDINGS {
            unheard.push(format!("more than {MAX_BINDINGS} bindings"));
            break;
        }
        match parse(&request.key_code) {
            Some(binding) => watched.push(Watched {
                binding,
                code: request.key_code.clone(),
                action: request.action,
            }),
            None => unheard.push(format!(
                "{} can't be heard while another app is in front",
                request.key_code
            )),
        }
    }
    (watched, unheard)
}

/// Least time between two toggles of one keybind. A key or button that chatters as it goes down
/// sends a second press within a few tens of milliseconds, which no one means as a second toggle.
pub const TOGGLE_GAP: Duration = Duration::from_millis(150);

/// A toggle keybind's input: one toggle a press, never one on a repeat (a held key sends its
/// key-down again and again) nor on a press that chatters.
#[derive(Debug, Default)]
pub struct ToggleKey {
    down: bool,
    fired: Option<Instant>,
}

impl ToggleKey {
    /// The input went down at `now`: true when that toggles.
    pub fn press(&mut self, now: Instant) -> bool {
        if std::mem::replace(&mut self.down, true) {
            return false;
        }
        if self
            .fired
            .is_some_and(|at| now.saturating_duration_since(at) < TOGGLE_GAP)
        {
            return false;
        }
        self.fired = Some(now);
        true
    }

    /// The input went up.
    pub fn release(&mut self) {
        self.down = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(key_code: &str, action: Action) -> BindingRequest {
        BindingRequest {
            key_code: key_code.into(),
            action,
        }
    }

    /// A stand-in platform: keys `A` to `Z` are heard, anything else isn't.
    fn letter(code: &str) -> Option<char> {
        code.strip_prefix("Key")
            .and_then(|c| c.chars().next())
            .filter(char::is_ascii_uppercase)
    }

    #[test]
    fn the_page_names_its_keybinds() {
        let asked: Vec<BindingRequest> = serde_json::from_str(
            r#"[{"keyCode":"Backquote","action":"push-to-talk"},
                {"keyCode":"Mouse3","action":"push-to-mute"},
                {"keyCode":"KeyM","action":"toggle-mute"},
                {"keyCode":"KeyD","action":"toggle-deafen"}]"#,
        )
        .unwrap();
        let actions: Vec<Action> = asked.iter().map(|a| a.action).collect();
        assert_eq!(
            actions,
            [
                Action::PushToTalk,
                Action::PushToMute,
                Action::ToggleMute,
                Action::ToggleDeafen
            ]
        );
        assert!(
            serde_json::from_str::<BindingRequest>(r#"{"keyCode":"KeyM","action":"mute"}"#)
                .is_err()
        );
        assert_eq!(
            serde_json::to_value(Action::ToggleDeafen).unwrap(),
            "toggle-deafen"
        );
    }

    #[test]
    fn holds_drive_the_engine_and_toggles_go_to_the_page() {
        assert_eq!(Action::PushToTalk.hold_key(), Some(HoldKey::Talk));
        assert_eq!(Action::PushToMute.hold_key(), Some(HoldKey::Mute));
        assert!(Action::ToggleMute.is_toggle());
        assert!(Action::ToggleDeafen.is_toggle());
        assert!(!Action::PushToTalk.is_toggle());
    }

    /// Every keybind gets its own slot, in the page's order; two keybinds may share a key.
    #[test]
    fn watches_each_keybind_in_its_own_slot() {
        let (watched, unheard) = watch_list(
            &[
                ask("KeyV", Action::PushToTalk),
                ask("KeyM", Action::ToggleMute),
                ask("KeyM", Action::ToggleDeafen),
            ],
            letter,
        );
        assert!(unheard.is_empty(), "{unheard:?}");
        let slots: Vec<(char, Action)> = watched.iter().map(|w| (w.binding, w.action)).collect();
        assert_eq!(
            slots,
            [
                ('V', Action::PushToTalk),
                ('M', Action::ToggleMute),
                ('M', Action::ToggleDeafen)
            ]
        );
        assert_eq!(watched[1].describe(), "KeyM toggle-mute");
    }

    /// A key the platform can't hear is left out, and said why; the others are watched anyway.
    #[test]
    fn leaves_out_what_cant_be_heard_and_says_why() {
        let (watched, unheard) = watch_list(
            &[
                ask("Escape", Action::ToggleMute),
                ask("KeyV", Action::PushToTalk),
                ask("KeyB", Action::PushToTalk),
            ],
            letter,
        );
        assert_eq!(watched.len(), 1);
        assert_eq!(watched[0].binding, 'V');
        assert_eq!(
            unheard,
            [
                "Escape can't be heard while another app is in front",
                "push-to-talk is bound twice"
            ]
        );
        let (watched, unheard) = watch_list(&[], letter);
        assert!(watched.is_empty() && unheard.is_empty());
    }

    #[test]
    fn watches_no_more_than_one_binding_a_keybind() {
        let many: Vec<BindingRequest> = [
            Action::PushToTalk,
            Action::PushToMute,
            Action::ToggleMute,
            Action::ToggleDeafen,
        ]
        .into_iter()
        .zip(["KeyA", "KeyB", "KeyC", "KeyD"])
        .map(|(action, code)| ask(code, action))
        .collect();
        let (watched, unheard) = watch_list(&many, letter);
        assert_eq!(watched.len(), MAX_BINDINGS);
        assert!(unheard.is_empty());
    }

    /// A key held down repeats its key-down every 30 ms or so: one toggle, however long it's held.
    #[test]
    fn a_held_toggle_key_toggles_once() {
        let start = Instant::now();
        let mut key = ToggleKey::default();
        assert!(key.press(start));
        for repeat in 1..60 {
            assert!(
                !key.press(start + Duration::from_millis(500 + 33 * repeat)),
                "repeat {repeat}"
            );
        }
        key.release();
        assert!(key.press(start + Duration::from_secs(3)), "the next press");
    }

    /// Pressed, let go and pressed again: each press toggles, unless the second comes within
    /// [`TOGGLE_GAP`] (a key that chatters), which is the same press.
    #[test]
    fn each_press_toggles_but_a_chattering_one() {
        let start = Instant::now();
        let mut key = ToggleKey::default();
        assert!(key.press(start));
        key.release();
        assert!(!key.press(start + Duration::from_millis(20)), "chatter");
        key.release();
        assert!(key.press(start + TOGGLE_GAP), "a real second press");
        key.release();
        assert!(!key.press(start + TOGGLE_GAP + Duration::from_millis(40)));
        key.release();
        // Releases alone toggle nothing, and a second release changes nothing.
        key.release();
        assert!(key.press(start + Duration::from_secs(1)));
    }
}
