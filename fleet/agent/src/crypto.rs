//! Approval-signature verification. The agent trusts exactly one key: the
//! host's public key, baked in at install time. An approval token is only
//! honored if its Ed25519 signature over the canonical payload verifies
//! against that key. This is what makes "no operator click, no change" hold
//! even if the host software or channel is compromised.

use crate::protocol::Approval;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};

/// Canonical bytes the host signs when the operator approves an op. Both sides
/// MUST build this identically. Fields are joined with '\n'; none of them may
/// contain a newline (op_hash/nonce are hex, timestamps are ISO-8601, ids are
/// opaque tokens without newlines). v2 adds the confirmed tier, so a tier-1
/// approval cannot be relabelled as tier 2.
pub fn signing_payload(a: &Approval) -> String {
    format!(
        "fleet-approval-v2\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
        a.op_id, a.device_id, a.op_hash, a.issued_at, a.expires_at, a.nonce, a.tier
    )
}

#[derive(Debug, PartialEq, Eq)]
pub enum SigError {
    BadPublicKey,
    BadSignatureEncoding,
    VerifyFailed,
}

/// Verify a hex Ed25519 signature over `msg` with the host public key (hex,
/// 32 bytes). Shared by approvals and self-update (messages.md §8.6).
pub fn verify_host_sig(host_pubkey_hex: &str, msg: &[u8], sig_hex: &str) -> Result<(), SigError> {
    let pk_bytes = hex::decode(host_pubkey_hex.trim()).map_err(|_| SigError::BadPublicKey)?;
    let pk_arr: [u8; 32] = pk_bytes.as_slice().try_into().map_err(|_| SigError::BadPublicKey)?;
    let vk = VerifyingKey::from_bytes(&pk_arr).map_err(|_| SigError::BadPublicKey)?;

    let sig_bytes = hex::decode(sig_hex.trim()).map_err(|_| SigError::BadSignatureEncoding)?;
    let sig_arr: [u8; 64] =
        sig_bytes.as_slice().try_into().map_err(|_| SigError::BadSignatureEncoding)?;
    let sig = Signature::from_bytes(&sig_arr);

    vk.verify(msg, &sig).map_err(|_| SigError::VerifyFailed)
}

/// Verify an approval's signature against the host public key (hex, 32 bytes).
pub fn verify_approval_sig(host_pubkey_hex: &str, a: &Approval) -> Result<(), SigError> {
    verify_host_sig(host_pubkey_hex, signing_payload(a).as_bytes(), &a.sig)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn make_approval() -> Approval {
        Approval {
            op_id: "op_1".into(),
            device_id: "dev_1".into(),
            op_hash: "abcd".into(),
            issued_at: "2026-10-20T09:59:00Z".into(),
            expires_at: "2026-10-20T10:04:00Z".into(),
            nonce: "n1".into(),
            tier: 1,
            sig: String::new(),
        }
    }

    #[test]
    fn signing_payload_matches_the_host_byte_for_byte() {
        // Same literal as the host test approvals.test.ts ("signing payload
        // has the exact contract shape"). If either side changes, both break.
        let a = Approval {
            op_id: "op_1".into(),
            device_id: "dev_1".into(),
            op_hash: "abcd".into(),
            issued_at: "2026-10-20T10:00:00Z".into(),
            expires_at: "2026-10-20T10:05:00Z".into(),
            nonce: "n1".into(),
            tier: 2,
            sig: String::new(),
        };
        assert_eq!(
            signing_payload(&a),
            "fleet-approval-v2\nop_1\ndev_1\nabcd\n2026-10-20T10:00:00Z\n2026-10-20T10:05:00Z\nn1\n2"
        );
    }

    #[test]
    fn raising_the_tier_after_signing_breaks_the_signature() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let pk_hex = hex::encode(sk.verifying_key().to_bytes());
        let mut a = make_approval();
        sign(&sk, &mut a);
        a.tier = 2; // pretend the operator did the two-step confirmation
        assert_eq!(verify_approval_sig(&pk_hex, &a), Err(SigError::VerifyFailed));
    }

    fn sign(sk: &SigningKey, a: &mut Approval) {
        let sig = sk.sign(signing_payload(a).as_bytes());
        a.sig = hex::encode(sig.to_bytes());
    }

    #[test]
    fn valid_signature_verifies() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let pk_hex = hex::encode(sk.verifying_key().to_bytes());
        let mut a = make_approval();
        sign(&sk, &mut a);
        assert_eq!(verify_approval_sig(&pk_hex, &a), Ok(()));
    }

    #[test]
    fn tampered_field_fails() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let pk_hex = hex::encode(sk.verifying_key().to_bytes());
        let mut a = make_approval();
        sign(&sk, &mut a);
        // Attacker swaps the operation this approval points at.
        a.op_hash = "ffff".into();
        assert_eq!(verify_approval_sig(&pk_hex, &a), Err(SigError::VerifyFailed));
    }

    #[test]
    fn wrong_key_fails() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let other = SigningKey::from_bytes(&[9u8; 32]);
        let pk_hex = hex::encode(other.verifying_key().to_bytes());
        let mut a = make_approval();
        sign(&sk, &mut a);
        assert_eq!(verify_approval_sig(&pk_hex, &a), Err(SigError::VerifyFailed));
    }

    #[test]
    fn garbage_pubkey_rejected() {
        let mut a = make_approval();
        a.sig = "00".repeat(64);
        assert_eq!(verify_approval_sig("not-hex", &a), Err(SigError::BadPublicKey));
    }
}
