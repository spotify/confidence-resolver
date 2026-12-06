//! Optional sealing of resolve tokens.
//!
//! The module's resolve token is not encrypted: it carries the targeting key, variants, rules and
//! segments. With a key configured, tokens leave the resolver sealed with AES-128-GCM as
//! `nonce(12) || ciphertext || tag(16)`, the Cloudflare worker's format, so a client can neither
//! read nor alter them. Without one, tokens pass through as the module produced them.

use aes_gcm::aead::Aead;
use aes_gcm::{Aes128Gcm, KeyInit, Nonce};
use base64::Engine as _;

const NONCE: usize = 12;
const TAG: usize = 16;

pub struct TokenKey(Aes128Gcm);

#[derive(Debug, thiserror::Error)]
#[error("invalid resolve token")]
pub struct InvalidToken;

impl TokenKey {
    /// Parses a base64 AES-128 key (16 bytes). The error never includes the key.
    pub fn from_base64(s: &str) -> Result<Self, &'static str> {
        let raw = base64::engine::general_purpose::STANDARD
            .decode(s.trim())
            .map_err(|_| "resolve token key is not valid base64")?;
        let cipher = Aes128Gcm::new_from_slice(&raw)
            .map_err(|_| "resolve token key must decode to 16 bytes")?;
        Ok(Self(cipher))
    }

    pub fn seal(&self, token: &[u8]) -> Vec<u8> {
        let mut nonce = [0u8; NONCE];
        getrandom::fill(&mut nonce).expect("system randomness");
        let sealed = self
            .0
            .encrypt(Nonce::from_slice(&nonce), token)
            .expect("AES-GCM encryption");
        [&nonce[..], &sealed].concat()
    }

    /// Opens a token from [`TokenKey::seal`]; fails if it was altered or sealed with another key.
    pub fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, InvalidToken> {
        if sealed.len() < NONCE + TAG {
            return Err(InvalidToken);
        }
        let (nonce, ciphertext) = sealed.split_at(NONCE);
        self.0
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .map_err(|_| InvalidToken)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AAECAwQFBgcICQoLDA0ODw==";

    #[test]
    fn round_trips_and_rejects_tampering() {
        let key = TokenKey::from_base64(KEY).unwrap();
        let sealed = key.seal(b"token");
        assert_ne!(&sealed[NONCE..], b"token");
        assert_eq!(key.open(&sealed).unwrap(), b"token");
        let mut tampered = sealed.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(key.open(&tampered).is_err());
        assert!(key.open(b"short").is_err());
        let other = TokenKey::from_base64("DwAAAAAAAAAAAAAAAAAAAA==").unwrap();
        assert!(other.open(&sealed).is_err());
    }

    #[test]
    fn rejects_bad_keys() {
        assert!(TokenKey::from_base64("not base64!").is_err());
        assert!(TokenKey::from_base64("AAEC").is_err());
    }
}
