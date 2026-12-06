//! String encryption for secrets kept in the database.
//!
//! AES-256-GCM with a 32-byte key, a fresh 12-byte nonce per message, a
//! 16-byte tag and no associated data. The stored form is
//! `base64(nonce || ciphertext || tag)` using the standard padded alphabet.
//! Existing rows depend on this exact layout.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;

#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    #[error("AES-256 key must be exactly {expected} bytes, got {actual}")]
    InvalidKeySize { expected: usize, actual: usize },
    #[error("Failed to create cipher: {0}")]
    CipherInit(String),
    #[error("RNG failure: {0}")]
    Random(String),
    #[error("Encryption failed: {0}")]
    Encryption(String),
    #[error("Invalid base64: {0}")]
    InvalidBase64(String),
    #[error("Ciphertext too short")]
    CiphertextTooShort,
    #[error("Decryption failed: invalid key or corrupted data")]
    DecryptionFailed,
    #[error("Invalid UTF-8 in decrypted data: {0}")]
    InvalidUtf8(String),
}

impl CryptoError {
    /// True when the caller supplied bad input (a 400), false when the failure
    /// is on our side (a 500).
    pub fn is_bad_request(&self) -> bool {
        matches!(
            self,
            Self::InvalidKeySize { .. } | Self::InvalidBase64(_) | Self::CiphertextTooShort | Self::DecryptionFailed
        )
    }
}

fn cipher_for(key: &[u8]) -> Result<Aes256Gcm, CryptoError> {
    if key.len() != KEY_LEN {
        return Err(CryptoError::InvalidKeySize {
            expected: KEY_LEN,
            actual: key.len(),
        });
    }
    Aes256Gcm::new_from_slice(key).map_err(|error| CryptoError::CipherInit(error.to_string()))
}

/// Encrypts `plaintext` under a 32-byte `key`. Each call uses a new random
/// nonce, so encrypting the same text twice gives different output.
pub fn encrypt_string(plaintext: &str, key: &[u8]) -> Result<String, CryptoError> {
    let cipher = cipher_for(key)?;

    let mut nonce = [0u8; NONCE_LEN];
    getrandom::getrandom(&mut nonce).map_err(|error| CryptoError::Random(error.to_string()))?;

    let sealed = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext.as_bytes())
        .map_err(|error| CryptoError::Encryption(error.to_string()))?;

    let mut stored = Vec::with_capacity(NONCE_LEN + sealed.len());
    stored.extend_from_slice(&nonce);
    stored.extend_from_slice(&sealed);
    Ok(STANDARD.encode(stored))
}

/// Reverses [`encrypt_string`]. The key length is checked before anything
/// else; authentication failures carry no detail.
pub fn decrypt_string(ciphertext: &str, key: &[u8]) -> Result<String, CryptoError> {
    let cipher = cipher_for(key)?;

    let stored = STANDARD
        .decode(ciphertext)
        .map_err(|error| CryptoError::InvalidBase64(error.to_string()))?;
    if stored.len() < NONCE_LEN {
        return Err(CryptoError::CiphertextTooShort);
    }
    let (nonce, sealed) = stored.split_at(NONCE_LEN);

    let plaintext = cipher
        .decrypt(Nonce::from_slice(nonce), sealed)
        .map_err(|_| CryptoError::DecryptionFailed)?;
    String::from_utf8(plaintext).map_err(|error| CryptoError::InvalidUtf8(error.to_string()))
}
