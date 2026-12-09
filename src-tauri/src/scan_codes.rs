//! The physical key a `KeyboardEvent.code` names, as Windows reports it to a low-level keyboard
//! hook: the PC keyboard's scan code (set 1) and whether it carries the E0 prefix (the hook's
//! "extended" flag).
//!
//! The webview names keys by where they are (`code`: "Backquote" is the key left of 1), and so
//! does the scan code, whatever the keyboard layout. Windows' virtual-key codes follow the layout
//! instead: that key is VK_OEM_3 in US English, VK_OEM_8 in UK English, VK_OEM_5 in German,
//! VK_OEM_7 in French, and letters move between AZERTY, QWERTZ and QWERTY. A hook matching
//! virtual keys misses the bound key on every layout but the one the table was written for, so
//! global_keys.rs matches scan codes. The table is the one Chromium (and so WebView2) uses to name
//! keys on Windows, read the other way.

/// The scan code and E0 flag for a `KeyboardEvent.code`, or `None` for a key push to talk can't
/// use (Escape cancels recording; the Windows keys open the Start menu).
pub fn scan_code(code: &str) -> Option<(u32, bool)> {
    let plain = |scan: u32| Some((scan, false));
    let extended = |scan: u32| Some((scan, true));
    if let Some(letter) = code.strip_prefix("Key") {
        // QWERTY rows, by position.
        const LETTERS: &[(u8, u32)] = &[
            (b'Q', 0x10), (b'W', 0x11), (b'E', 0x12), (b'R', 0x13), (b'T', 0x14), (b'Y', 0x15),
            (b'U', 0x16), (b'I', 0x17), (b'O', 0x18), (b'P', 0x19), (b'A', 0x1E), (b'S', 0x1F),
            (b'D', 0x20), (b'F', 0x21), (b'G', 0x22), (b'H', 0x23), (b'J', 0x24), (b'K', 0x25),
            (b'L', 0x26), (b'Z', 0x2C), (b'X', 0x2D), (b'C', 0x2E), (b'V', 0x2F), (b'B', 0x30),
            (b'N', 0x31), (b'M', 0x32),
        ];
        return match letter.as_bytes() {
            [c] => LETTERS.iter().find(|(l, _)| l == c).and_then(|&(_, s)| plain(s)),
            _ => None,
        };
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        return match digit.as_bytes() {
            [b'0'] => plain(0x0B),
            [c @ b'1'..=b'9'] => plain(0x02 + u32::from(c - b'1')),
            _ => None,
        };
    }
    if let Some(n) = code.strip_prefix('F').and_then(|n| n.parse::<u32>().ok()) {
        return match n {
            1..=10 => plain(0x3B + n - 1),
            11 => plain(0x57),
            12 => plain(0x58),
            13..=23 => plain(0x64 + n - 13),
            24 => plain(0x76),
            _ => None,
        };
    }
    if let Some(digit) = code.strip_prefix("Numpad") {
        if let [c @ b'0'..=b'9'] = digit.as_bytes() {
            const NUMPAD: [u32; 10] = [0x52, 0x4F, 0x50, 0x51, 0x4B, 0x4C, 0x4D, 0x47, 0x48, 0x49];
            return plain(NUMPAD[usize::from(c - b'0')]);
        }
    }
    match code {
        "Backquote" => plain(0x29),
        "Minus" => plain(0x0C),
        "Equal" => plain(0x0D),
        "Backspace" => plain(0x0E),
        "Tab" => plain(0x0F),
        "BracketLeft" => plain(0x1A),
        "BracketRight" => plain(0x1B),
        "Enter" => plain(0x1C),
        "ControlLeft" => plain(0x1D),
        "Semicolon" => plain(0x27),
        "Quote" => plain(0x28),
        "ShiftLeft" => plain(0x2A),
        "Backslash" => plain(0x2B),
        "Comma" => plain(0x33),
        "Period" => plain(0x34),
        "Slash" => plain(0x35),
        "ShiftRight" => plain(0x36),
        "NumpadMultiply" => plain(0x37),
        "AltLeft" => plain(0x38),
        "Space" => plain(0x39),
        "CapsLock" => plain(0x3A),
        "ScrollLock" => plain(0x46),
        "NumpadSubtract" => plain(0x4A),
        "NumpadAdd" => plain(0x4E),
        "NumpadDecimal" => plain(0x53),
        // The extra key beside left Shift on ISO keyboards (UK, most of Europe).
        "IntlBackslash" => plain(0x56),
        "NumpadEqual" => plain(0x59),
        "IntlRo" => plain(0x73),
        "IntlYen" => plain(0x7D),
        "NumpadEnter" => extended(0x1C),
        "ControlRight" => extended(0x1D),
        "NumpadDivide" => extended(0x35),
        "AltRight" => extended(0x38),
        // Num Lock carries the extended flag; Pause, its scan code without it, is left out.
        "NumLock" => extended(0x45),
        "Home" => extended(0x47),
        "ArrowUp" => extended(0x48),
        "PageUp" => extended(0x49),
        "ArrowLeft" => extended(0x4B),
        "ArrowRight" => extended(0x4D),
        "End" => extended(0x4F),
        "ArrowDown" => extended(0x50),
        "PageDown" => extended(0x51),
        "Insert" => extended(0x52),
        "Delete" => extended(0x53),
        "ContextMenu" => extended(0x5D),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The keys around the main block that move between layouts are where a US keyboard has them,
    /// by position: what WebView2 names them by whatever the layout.
    #[test]
    fn punctuation_is_found_by_position() {
        assert_eq!(scan_code("Backquote"), Some((0x29, false)));
        assert_eq!(scan_code("Minus"), Some((0x0C, false)));
        assert_eq!(scan_code("Equal"), Some((0x0D, false)));
        assert_eq!(scan_code("BracketLeft"), Some((0x1A, false)));
        assert_eq!(scan_code("BracketRight"), Some((0x1B, false)));
        assert_eq!(scan_code("Backslash"), Some((0x2B, false)));
        assert_eq!(scan_code("Semicolon"), Some((0x27, false)));
        assert_eq!(scan_code("Quote"), Some((0x28, false)));
        assert_eq!(scan_code("Comma"), Some((0x33, false)));
        assert_eq!(scan_code("Period"), Some((0x34, false)));
        assert_eq!(scan_code("Slash"), Some((0x35, false)));
        assert_eq!(scan_code("IntlBackslash"), Some((0x56, false)));
    }

    #[test]
    fn letters_digits_and_function_keys() {
        assert_eq!(scan_code("KeyQ"), Some((0x10, false)));
        assert_eq!(scan_code("KeyA"), Some((0x1E, false)));
        assert_eq!(scan_code("KeyV"), Some((0x2F, false)));
        assert_eq!(scan_code("KeyM"), Some((0x32, false)));
        assert_eq!(scan_code("Digit1"), Some((0x02, false)));
        assert_eq!(scan_code("Digit9"), Some((0x0A, false)));
        assert_eq!(scan_code("Digit0"), Some((0x0B, false)));
        assert_eq!(scan_code("F1"), Some((0x3B, false)));
        assert_eq!(scan_code("F10"), Some((0x44, false)));
        assert_eq!(scan_code("F11"), Some((0x57, false)));
        assert_eq!(scan_code("F13"), Some((0x64, false)));
        assert_eq!(scan_code("F23"), Some((0x6E, false)));
        assert_eq!(scan_code("F24"), Some((0x76, false)));
        assert_eq!(scan_code("Numpad0"), Some((0x52, false)));
        assert_eq!(scan_code("Numpad7"), Some((0x47, false)));
    }

    /// A scan code shared by two keys tells them apart by the E0 flag alone: Enter and the keypad's,
    /// the left and right Ctrl and Alt, the arrows and the keypad digits under them.
    #[test]
    fn keys_that_share_a_scan_code_differ_by_the_extended_flag() {
        for (plain, extended) in [
            ("Enter", "NumpadEnter"),
            ("ControlLeft", "ControlRight"),
            ("AltLeft", "AltRight"),
            ("Slash", "NumpadDivide"),
            ("Numpad8", "ArrowUp"),
            ("Numpad4", "ArrowLeft"),
            ("Numpad6", "ArrowRight"),
            ("Numpad2", "ArrowDown"),
            ("Numpad7", "Home"),
            ("Numpad1", "End"),
            ("Numpad9", "PageUp"),
            ("Numpad3", "PageDown"),
            ("Numpad0", "Insert"),
            ("NumpadDecimal", "Delete"),
        ] {
            let (a, a_ext) = scan_code(plain).unwrap();
            let (b, b_ext) = scan_code(extended).unwrap();
            assert_eq!((a, a_ext, b_ext), (b, false, true), "{plain} / {extended}");
        }
        // Right Shift has a scan code of its own, without the flag.
        assert_eq!(scan_code("ShiftLeft"), Some((0x2A, false)));
        assert_eq!(scan_code("ShiftRight"), Some((0x36, false)));
    }

    #[test]
    fn every_code_names_one_key() {
        let codes: Vec<String> = (b'A'..=b'Z')
            .map(|c| format!("Key{}", c as char))
            .chain((0..=9).map(|d| format!("Digit{d}")))
            .chain((0..=9).map(|d| format!("Numpad{d}")))
            .chain((1..=24).map(|n| format!("F{n}")))
            .chain(
                [
                    "Backquote", "Minus", "Equal", "Backspace", "Tab", "BracketLeft", "BracketRight",
                    "Enter", "ControlLeft", "Semicolon", "Quote", "ShiftLeft", "Backslash", "Comma",
                    "Period", "Slash", "ShiftRight", "NumpadMultiply", "AltLeft", "Space", "CapsLock",
                    "ScrollLock", "NumpadSubtract", "NumpadAdd", "NumpadDecimal", "IntlBackslash",
                    "NumpadEqual", "IntlRo", "IntlYen", "NumpadEnter", "ControlRight", "NumpadDivide",
                    "AltRight", "NumLock", "Home", "ArrowUp", "PageUp", "ArrowLeft", "ArrowRight",
                    "End", "ArrowDown", "PageDown", "Insert", "Delete", "ContextMenu",
                ]
                .map(String::from),
            )
            .collect();
        let mut seen = std::collections::HashMap::new();
        for code in &codes {
            let key = scan_code(code).unwrap_or_else(|| panic!("{code} has no scan code"));
            if let Some(other) = seen.insert(key, code) {
                panic!("{code} and {other} both map to {key:?}");
            }
        }
    }

    #[test]
    fn keys_push_to_talk_cant_use() {
        for code in [
            "", "Key", "KeyAB", "Keya", "Digit10", "F0", "F25", "Numpad", "Escape", "MetaLeft",
            "MetaRight", "Pause", "PrintScreen", "Mouse0", "Unidentified",
        ] {
            assert_eq!(scan_code(code), None, "{code}");
        }
    }
}
