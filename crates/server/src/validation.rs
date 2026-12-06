pub const MAX_MESSAGE_LENGTH: usize = 4000;
pub const MAX_SERVER_NAME_LENGTH: usize = 100;
pub const MAX_CHANNEL_NAME_LENGTH: usize = 100;
pub const MAX_USERNAME_LENGTH: usize = 32;
pub const MIN_USERNAME_LENGTH: usize = 2;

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
}
