use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use workbarn_common::{CryptoError, decrypt_string, encrypt_string};

const KEY: [u8; 32] = [0x42; 32];
const OTHER_KEY: [u8; 32] = [0x43; 32];

#[test]
fn round_trips_plaintexts_of_every_shape() {
    let large = "x".repeat(1_000_000);
    for plaintext in ["hello", "", "你好世界🌍", large.as_str()] {
        let sealed = encrypt_string(plaintext, &KEY).unwrap();
        assert_eq!(decrypt_string(&sealed, &KEY).unwrap(), plaintext);
    }
}

#[test]
fn ciphertext_is_nonce_then_data_then_tag_in_standard_base64() {
    for plaintext in ["hello", "", "你好世界🌍"] {
        let first = encrypt_string(plaintext, &KEY).unwrap();
        let second = encrypt_string(plaintext, &KEY).unwrap();
        assert_ne!(first, second, "a fresh nonce must be used every time");

        for sealed in [&first, &second] {
            let raw = STANDARD.decode(sealed).unwrap();
            assert_eq!(raw.len(), plaintext.len() + 28);
            assert_eq!(&STANDARD.encode(raw), sealed);
        }
    }
    let empty = STANDARD.decode(encrypt_string("", &KEY).unwrap()).unwrap();
    assert_eq!(empty.len(), 28);
}

#[test]
fn output_can_be_opened_by_plain_aes_256_gcm() {
    let raw = STANDARD.decode(encrypt_string("layout check", &KEY).unwrap()).unwrap();
    let (nonce, sealed) = raw.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(&KEY).unwrap();
    let opened = cipher.decrypt(Nonce::from_slice(nonce), sealed).unwrap();
    assert_eq!(opened, b"layout check");
}

#[test]
fn opens_ciphertexts_stored_by_earlier_versions() {
    let stored = [
        ("AAECAwQFBgcICQoLbbv9sd77HDfQhyCzmqYYw87Fe1tL", "hello"),
        ("AAECAwQFBgcICQoL4WMxOBSRFJ2LlirJBs6EZZhh8euQaA==", "你好"),
        ("AAECAwQFBgcICQoLE5O19WUdNpeE9xJRNwrg7Q==", ""),
        (
            "k2p7axGoazYNBRE5100PvAJdfjOOS1IYk/8ulqoewHvUxKDGPu4ZanBA1jNHuLhMlyTay8p3sI07bQ==",
            "made by the old implementation",
        ),
    ];
    for (ciphertext, plaintext) in stored {
        assert_eq!(decrypt_string(ciphertext, &KEY).unwrap(), plaintext, "{ciphertext}");
    }
}

#[test]
fn wrong_key_fails_authentication() {
    let sealed = encrypt_string("secret", &KEY).unwrap();
    assert!(matches!(
        decrypt_string(&sealed, &OTHER_KEY),
        Err(CryptoError::DecryptionFailed)
    ));
}

#[test]
fn any_modified_byte_fails_authentication() {
    let raw = STANDARD.decode(encrypt_string("secret", &KEY).unwrap()).unwrap();
    assert_eq!(raw.len(), 12 + 6 + 16);
    for at in 0..raw.len() {
        let mut tampered = raw.clone();
        tampered[at] ^= 0x01;
        let result = decrypt_string(&STANDARD.encode(tampered), &KEY);
        assert!(
            matches!(result, Err(CryptoError::DecryptionFailed)),
            "byte {at}: {result:?}"
        );
    }
}

#[test]
fn key_length_is_checked_before_anything_else() {
    for len in [0usize, 16, 31, 33] {
        let key = vec![0x42u8; len];

        let encrypt = encrypt_string("hello", &key);
        assert!(
            matches!(encrypt, Err(CryptoError::InvalidKeySize { expected: 32, actual }) if actual == len),
            "{encrypt:?}"
        );

        for ciphertext in ["not-valid-base64!!!", "", "AAECAwQFBgcICQoLE5O19WUdNpeE9xJRNwrg7Q=="] {
            let decrypt = decrypt_string(ciphertext, &key);
            assert!(
                matches!(decrypt, Err(CryptoError::InvalidKeySize { expected: 32, actual }) if actual == len),
                "{decrypt:?}"
            );
        }
    }
}

#[test]
fn malformed_ciphertexts_are_told_apart() {
    assert!(matches!(
        decrypt_string("not-valid-base64!!!", &KEY),
        Err(CryptoError::InvalidBase64(_))
    ));
    assert!(matches!(decrypt_string("", &KEY), Err(CryptoError::CiphertextTooShort)));
    assert!(matches!(
        decrypt_string(&STANDARD.encode([7u8; 5]), &KEY),
        Err(CryptoError::CiphertextTooShort)
    ));
    assert!(matches!(
        decrypt_string(&STANDARD.encode([7u8; 11]), &KEY),
        Err(CryptoError::CiphertextTooShort)
    ));
    // Long enough for a nonce but too short to hold a tag.
    for len in [12usize, 20, 27] {
        let result = decrypt_string(&STANDARD.encode(vec![7u8; len]), &KEY);
        assert!(
            matches!(result, Err(CryptoError::DecryptionFailed)),
            "{len} bytes: {result:?}"
        );
    }
}

#[test]
fn unpadded_base64_is_not_accepted() {
    let sealed = encrypt_string("", &KEY).unwrap();
    assert!(sealed.ends_with("=="), "{sealed}");
    let unpadded = sealed.trim_end_matches('=');
    assert!(matches!(
        decrypt_string(unpadded, &KEY),
        Err(CryptoError::InvalidBase64(_))
    ));
}

#[test]
fn authentic_but_non_utf8_plaintext_is_reported() {
    let nonce = [9u8; 12];
    let cipher = Aes256Gcm::new_from_slice(&KEY).unwrap();
    let sealed = cipher
        .encrypt(Nonce::from_slice(&nonce), &[0xff, 0xfe, 0xfd][..])
        .unwrap();
    let stored = STANDARD.encode([&nonce[..], &sealed[..]].concat());

    let result = decrypt_string(&stored, &KEY);
    assert!(matches!(result, Err(CryptoError::InvalidUtf8(_))), "{result:?}");
}

#[test]
fn errors_know_whether_the_caller_is_at_fault() {
    let s = || "why".to_owned();
    // (error, is_bad_request, display)
    let table = [
        (
            CryptoError::InvalidKeySize {
                expected: 32,
                actual: 16,
            },
            true,
            "AES-256 key must be exactly 32 bytes, got 16",
        ),
        (CryptoError::CipherInit(s()), false, "Failed to create cipher: why"),
        (CryptoError::Random(s()), false, "RNG failure: why"),
        (CryptoError::Encryption(s()), false, "Encryption failed: why"),
        (CryptoError::InvalidBase64(s()), true, "Invalid base64: why"),
        (CryptoError::CiphertextTooShort, true, "Ciphertext too short"),
        (
            CryptoError::DecryptionFailed,
            true,
            "Decryption failed: invalid key or corrupted data",
        ),
        (
            CryptoError::InvalidUtf8(s()),
            false,
            "Invalid UTF-8 in decrypted data: why",
        ),
    ];
    for (error, bad_request, display) in table {
        assert_eq!(error.is_bad_request(), bad_request, "{error:?}");
        assert_eq!(error.to_string(), display);
    }

    let real = encrypt_string("x", &[0u8; 16]).unwrap_err();
    assert_eq!(real.to_string(), "AES-256 key must be exactly 32 bytes, got 16");
    let boxed: Box<dyn std::error::Error> = Box::new(real);
    assert!(boxed.source().is_none());
}
