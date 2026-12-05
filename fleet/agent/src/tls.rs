//! TLS transport with certificate pinning.
//!
//! The channel is encrypted (so employee data in transit is not readable on the
//! LAN) and the agent authenticates the host by pinning its certificate
//! fingerprint — baked in at install time. There is no CA: the agent trusts
//! exactly the one certificate whose SHA-256 matches `pinned_fingerprint`, so a
//! LAN attacker cannot impersonate the host even with a valid public CA cert.
//!
//! Note: confidentiality and host authentication come from TLS; authorization
//! to change anything still comes only from the operator-signed approval tokens
//! verified in `policy`/`crypto`. TLS is defense in depth, not the gate.

use crate::connect::{Transport, TransportError};
use crate::protocol::Envelope;
use crate::stream::{encode, LineReader};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme, StreamOwned};
use sha2::{Digest, Sha256};
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;

/// SHA-256 of a DER-encoded certificate, lowercase hex. This is the value the
/// host prints at install time and that the agent pins.
pub fn cert_fingerprint(der: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(der);
    hex::encode(h.finalize())
}

/// A verifier that accepts exactly one leaf certificate, identified by its
/// SHA-256 fingerprint. Handshake signatures are still verified cryptographically
/// via the crypto provider.
#[derive(Debug)]
struct PinnedVerifier {
    fingerprint: String,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if cert_fingerprint(end_entity.as_ref()).eq_ignore_ascii_case(&self.fingerprint) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("server certificate fingerprint mismatch".into()))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

fn build_config(pinned_fingerprint: String) -> Result<ClientConfig, TransportError> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = Arc::new(PinnedVerifier { fingerprint: pinned_fingerprint, provider: provider.clone() });
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| TransportError::ConnectFailed)?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok(config)
}

/// TLS implementation of `Transport`. Dials the host over TCP, completes the
/// TLS handshake (validating the pinned cert), then runs the same newline-JSON
/// framing used by the plain transport.
pub struct TlsTransport {
    pinned_fingerprint: String,
    stream: Option<StreamOwned<ClientConnection, TcpStream>>,
    reader: LineReader,
    connected: bool,
}

impl TlsTransport {
    pub fn new(pinned_fingerprint: String) -> Self {
        TlsTransport { pinned_fingerprint, stream: None, reader: LineReader::new(), connected: false }
    }
}

impl Transport for TlsTransport {
    fn connect(&mut self, addr: &str) -> Result<(), TransportError> {
        let config = build_config(self.pinned_fingerprint.clone())?;
        let tcp = TcpStream::connect(addr).map_err(|_| TransportError::ConnectFailed)?;
        // The pinning verifier ignores the SNI name, so a placeholder is fine.
        let server_name = ServerName::try_from("fleet-host").map_err(|_| TransportError::ConnectFailed)?;
        let conn = ClientConnection::new(Arc::new(config), server_name).map_err(|_| TransportError::ConnectFailed)?;
        let mut tls = StreamOwned::new(conn, tcp);
        // Drive the handshake to completion while the socket is still blocking.
        while tls.conn.is_handshaking() {
            tls.conn.complete_io(&mut tls.sock).map_err(|_| TransportError::ConnectFailed)?;
        }
        tls.sock.set_nonblocking(true).map_err(|_| TransportError::ConnectFailed)?;
        self.stream = Some(tls);
        self.reader = LineReader::new();
        self.connected = true;
        Ok(())
    }

    fn send(&mut self, msg: &Envelope) -> Result<(), TransportError> {
        let bytes = encode(msg);
        // The socket is non-blocking for `try_recv`; a large reply (scan
        // output, up to 1 MB of command output) would hit WouldBlock half way.
        // Send in blocking mode with a timeout, then switch back.
        let res = match self.stream.as_mut() {
            Some(s) => {
                let _ = s.sock.set_nonblocking(false);
                let _ = s.sock.set_write_timeout(Some(std::time::Duration::from_secs(30)));
                let _ = s.sock.set_read_timeout(Some(std::time::Duration::from_secs(30)));
                let r = s.write_all(&bytes).and_then(|_| s.flush());
                let _ = s.sock.set_nonblocking(true);
                r
            }
            None => return Err(TransportError::SendFailed),
        };
        match res {
            Ok(()) => Ok(()),
            Err(_) => {
                self.connected = false;
                Err(TransportError::SendFailed)
            }
        }
    }

    fn try_recv(&mut self) -> Option<Envelope> {
        if let Some(env) = self.reader.next_envelope() {
            return Some(env);
        }
        let mut tmp = [0u8; 4096];
        if let Some(s) = self.stream.as_mut() {
            loop {
                match s.read(&mut tmp) {
                    Ok(0) => {
                        self.connected = false;
                        break;
                    }
                    Ok(n) => self.reader.push(&tmp[..n]),
                    Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                    Err(_) => {
                        self.connected = false;
                        break;
                    }
                }
            }
        }
        self.reader.next_envelope()
    }

    fn is_connected(&self) -> bool {
        self.connected
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_stable_sha256() {
        // SHA-256 of "abc" is a known vector.
        assert_eq!(
            cert_fingerprint(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn pinned_verifier_matches_only_its_fingerprint() {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let fake_cert = b"fake-certificate-bytes".to_vec();
        let fp = cert_fingerprint(&fake_cert);
        let v = PinnedVerifier { fingerprint: fp, provider };

        let der = CertificateDer::from(fake_cert.clone());
        let name = ServerName::try_from("fleet-host").unwrap();
        let now = UnixTime::now();
        // Matching fingerprint accepts.
        assert!(v.verify_server_cert(&der, &[], &name, &[], now).is_ok());

        // A different cert is rejected.
        let other = CertificateDer::from(b"different-cert".to_vec());
        assert!(v.verify_server_cert(&other, &[], &name, &[], now).is_err());
    }
}
