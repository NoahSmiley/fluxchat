use sha2::{Digest, Sha256};

/// The call code: 30 decimal digits in six groups of five, from the MLS epoch authenticator.
/// Group `i` (0..6) is the first 5 bytes of SHA-256(authenticator || i), with `i` as one
/// byte, read as a big-endian integer, mod 100000, zero-padded to 5 digits.
pub fn call_code(authenticator: &[u8]) -> String {
    (0u8..6)
        .map(|i| {
            let digest = Sha256::new()
                .chain_update(authenticator)
                .chain_update([i])
                .finalize();
            let value = digest[..5]
                .iter()
                .fold(0u64, |acc, &b| (acc << 8) | u64::from(b));
            format!("{:05}", value % 100_000)
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_answer() {
        // Computed independently (Python hashlib) for authenticator = bytes(range(32)).
        let auth: Vec<u8> = (0u8..32).collect();
        assert_eq!(call_code(&auth), KNOWN);
    }

    #[test]
    fn shape() {
        let code = call_code(b"anything");
        assert_eq!(code.len(), 35);
        let groups: Vec<&str> = code.split(' ').collect();
        assert_eq!(groups.len(), 6);
        assert!(groups
            .iter()
            .all(|g| g.len() == 5 && g.bytes().all(|b| b.is_ascii_digit())));
    }

    const KNOWN: &str = "97037 54593 04436 82166 47746 11492";
}
