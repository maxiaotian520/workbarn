//! Concrete transport: newline-delimited JSON envelopes over a byte stream.
//!
//! `encode` + `LineReader` are the pure framing layer (fully tested). `TcpTransport`
//! implements `connect::Transport` over a non-blocking TCP socket so the
//! connection state machine's `try_recv` never blocks. The production build
//! wraps the TCP socket in TLS (see `tls.rs`); the framing is identical because
//! a TLS stream is just another `Read + Write`.

use crate::connect::{Transport, TransportError};
use crate::protocol::Envelope;
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;

/// Serialize an envelope as one line (JSON + '\n').
pub fn encode(env: &Envelope) -> Vec<u8> {
    let mut v = serde_json::to_vec(env).unwrap_or_default();
    v.push(b'\n');
    v
}

/// Accumulates bytes and yields complete envelopes, one newline-terminated
/// line at a time. Malformed lines are skipped rather than aborting the stream.
#[derive(Default)]
pub struct LineReader {
    buf: Vec<u8>,
}

impl LineReader {
    pub fn new() -> Self {
        LineReader::default()
    }
    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }
    pub fn next_envelope(&mut self) -> Option<Envelope> {
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            let slice = &line[..line.len() - 1];
            if slice.is_empty() {
                continue;
            }
            if let Ok(env) = serde_json::from_slice::<Envelope>(slice) {
                return Some(env);
            }
            // skip malformed line, keep going
        }
        None
    }
}

/// TCP implementation of `Transport`. Outbound only: the agent dials the host.
pub struct TcpTransport {
    stream: Option<TcpStream>,
    reader: LineReader,
    connected: bool,
}

impl TcpTransport {
    pub fn new() -> Self {
        TcpTransport { stream: None, reader: LineReader::new(), connected: false }
    }
}

impl Default for TcpTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl Transport for TcpTransport {
    fn connect(&mut self, addr: &str) -> Result<(), TransportError> {
        let s = TcpStream::connect(addr).map_err(|_| TransportError::ConnectFailed)?;
        s.set_nonblocking(true).map_err(|_| TransportError::ConnectFailed)?;
        self.stream = Some(s);
        self.reader = LineReader::new();
        self.connected = true;
        Ok(())
    }

    fn send(&mut self, msg: &Envelope) -> Result<(), TransportError> {
        let bytes = encode(msg);
        let res = match self.stream.as_mut() {
            Some(s) => s.write_all(&bytes),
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
    use serde_json::json;
    use std::net::TcpListener;
    use std::thread;
    use std::time::{Duration, Instant};

    fn env(typ: &str) -> Envelope {
        Envelope::new(typ, "dev_1", "2026-10-20T10:00:00Z", "msg_1", json!({ "k": "v" }))
    }

    #[test]
    fn encode_decode_roundtrip() {
        let mut r = LineReader::new();
        r.push(&encode(&env("hello")));
        let got = r.next_envelope().unwrap();
        assert_eq!(got.typ, "hello");
        assert_eq!(got.device_id, "dev_1");
        assert!(r.next_envelope().is_none());
    }

    #[test]
    fn linereader_handles_partial_and_multiple() {
        let mut r = LineReader::new();
        let bytes = encode(&env("a"));
        // Feed first half, then the rest + a full second message.
        let half = bytes.len() / 2;
        r.push(&bytes[..half]);
        assert!(r.next_envelope().is_none(), "incomplete line yields nothing");
        r.push(&bytes[half..]);
        r.push(&encode(&env("b")));
        assert_eq!(r.next_envelope().unwrap().typ, "a");
        assert_eq!(r.next_envelope().unwrap().typ, "b");
        assert!(r.next_envelope().is_none());
    }

    #[test]
    fn linereader_skips_malformed_line() {
        let mut r = LineReader::new();
        r.push(b"not json\n");
        r.push(&encode(&env("good")));
        assert_eq!(r.next_envelope().unwrap().typ, "good");
    }

    #[test]
    fn tcp_loopback_sends_and_receives() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();

        // Server: accept, read one line from the client, then send one back.
        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = Vec::new();
            let mut tmp = [0u8; 512];
            // read until we have a newline
            loop {
                let n = sock.read(&mut tmp).unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
                if buf.contains(&b'\n') {
                    break;
                }
            }
            let mut r = LineReader::new();
            r.push(&buf);
            let got = r.next_envelope().unwrap();
            assert_eq!(got.typ, "from_client");
            sock.write_all(&encode(&env("from_server"))).unwrap();
        });

        let mut t = TcpTransport::new();
        t.connect(&addr).unwrap();
        assert!(t.is_connected());
        t.send(&env("from_client")).unwrap();

        // Poll (non-blocking) for the server's reply.
        let deadline = Instant::now() + Duration::from_secs(5);
        let reply = loop {
            if let Some(e) = t.try_recv() {
                break Some(e);
            }
            if Instant::now() > deadline {
                break None;
            }
            thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(reply.map(|e| e.typ), Some("from_server".to_string()));
        server.join().unwrap();
    }
}
