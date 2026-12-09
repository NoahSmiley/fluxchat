pub const MAX_MESSAGE_LENGTH: usize = 4000;
pub const MAX_SERVER_NAME_LENGTH: usize = 100;
pub const MAX_CHANNEL_NAME_LENGTH: usize = 100;
pub const MAX_USERNAME_LENGTH: usize = 32;
pub const MIN_USERNAME_LENGTH: usize = 2;
/// Discord's: 1 to 32 characters, counted as characters rather than bytes.
pub const MAX_NICKNAME_LENGTH: usize = 32;

pub fn validate_server_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Server name is required".into());
    }
    if trimmed.len() > MAX_SERVER_NAME_LENGTH {
        return Err(format!(
            "Server name must be at most {MAX_SERVER_NAME_LENGTH} characters"
        ));
    }
    Ok(())
}

pub fn validate_channel_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Channel name is required".into());
    }
    if trimmed.len() > MAX_CHANNEL_NAME_LENGTH {
        return Err(format!(
            "Channel name must be at most {MAX_CHANNEL_NAME_LENGTH} characters"
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(
            "Channel name can only contain lowercase letters, numbers, hyphens, and underscores"
                .into(),
        );
    }
    Ok(())
}

/// Messages arrive encrypted and base64-encoded, so the limit on the ciphertext
/// is twice the plaintext limit to leave room for that overhead.
pub fn validate_message_content(ciphertext: &str) -> Result<(), String> {
    if ciphertext.is_empty() {
        return Err("Message content is required".into());
    }
    if ciphertext.len() > MAX_MESSAGE_LENGTH * 2 {
        return Err("Message too long".into());
    }
    Ok(())
}

pub fn is_username_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-' || c == '_'
}

pub fn validate_username(username: &str) -> Result<(), String> {
    if !(MIN_USERNAME_LENGTH..=MAX_USERNAME_LENGTH).contains(&username.len()) {
        return Err(format!(
            "Username must be {MIN_USERNAME_LENGTH}-{MAX_USERNAME_LENGTH} characters"
        ));
    }
    if !username.chars().all(is_username_char) {
        return Err("Username can only contain letters, numbers, hyphens, and underscores".into());
    }
    Ok(())
}

/// Characters that draw nothing: a nickname made only of these (and spaces) would show as no name.
fn is_invisible(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}'
                | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{206F}' | '\u{3164}' | '\u{FEFF}' | '\u{FFA0}'
        )
}

/// A nickname as it is kept: trimmed, `None` to clear it (an empty one clears it, as Discord's
/// does). 1 to 32 characters, with no control characters (line breaks, tabs, escapes, direction
/// overrides) and at least one that draws something.
pub fn validate_nickname(nickname: &str) -> Result<Option<String>, String> {
    let trimmed = nickname.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_NICKNAME_LENGTH {
        return Err(format!(
            "Nickname must be at most {MAX_NICKNAME_LENGTH} characters"
        ));
    }
    // The bidirectional embeddings, overrides and isolates count too: they turn the text around
    // them, and everything after the name, backwards.
    let bidi_control = |c: char| matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}');
    if trimmed.chars().any(|c| c.is_control() || bidi_control(c)) {
        return Err("Nickname can't contain control characters".into());
    }
    if trimmed.chars().all(is_invisible) {
        return Err("Nickname must have a visible character".into());
    }
    Ok(Some(trimmed.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_names() {
        assert!(validate_server_name("  Flux  ").is_ok());
        assert!(validate_server_name("   ").is_err());
        assert!(validate_server_name(&"x".repeat(MAX_SERVER_NAME_LENGTH + 1)).is_err());
    }

    #[test]
    fn channel_names() {
        assert!(validate_channel_name("general-2_b").is_ok());
        assert!(validate_channel_name("General").is_err());
        assert!(validate_channel_name("has space").is_err());
        assert!(validate_channel_name("").is_err());
    }

    #[test]
    fn message_content() {
        assert!(validate_message_content("abc").is_ok());
        assert!(validate_message_content("").is_err());
        assert!(validate_message_content(&"a".repeat(MAX_MESSAGE_LENGTH * 2 + 1)).is_err());
    }

    #[test]
    fn usernames() {
        assert!(validate_username("al").is_ok());
        assert!(validate_username("a-b_C9").is_ok());
        assert_eq!(
            validate_username("a").unwrap_err(),
            "Username must be 2-32 characters"
        );
        assert!(validate_username(&"a".repeat(33)).is_err());
        assert!(validate_username("josé").is_err());
        assert!(validate_username("a b").is_err());
    }

    #[test]
    fn nicknames() {
        assert_eq!(validate_nickname("  Captain  "), Ok(Some("Captain".into())));
        assert_eq!(validate_nickname("Noah S."), Ok(Some("Noah S.".into())));
        // Empty or only spaces: cleared.
        assert_eq!(validate_nickname(""), Ok(None));
        assert_eq!(validate_nickname("   "), Ok(None));
        // 32 characters, not bytes: accents and emoji count once.
        assert!(validate_nickname(&"é".repeat(MAX_NICKNAME_LENGTH)).is_ok());
        assert!(validate_nickname(&"x".repeat(MAX_NICKNAME_LENGTH + 1)).is_err());
        assert!(validate_nickname("José \u{1F680}").is_ok());
        assert!(validate_nickname("two\nlines").is_err());
        assert!(validate_nickname("tab\there").is_err());
        assert!(validate_nickname("bell\u{7}").is_err());
        assert!(validate_nickname("\u{200B}\u{200B}").is_err());
        assert!(validate_nickname("a\u{200B}b").is_ok());
        assert!(validate_nickname("evil\u{202E}txt.exe").is_err());
    }
}
