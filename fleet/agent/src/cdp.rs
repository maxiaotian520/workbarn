//! v0.6 `browser_do` (rules.md §17, messages.md §9.5): drive the clean
//! browser that `browser_open` started, through its DevTools port on
//! 127.0.0.1. Only that throwaway browser is reachable this way: the
//! employee's own browser has no DevTools port open.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

const ACTION_TIMEOUT: Duration = Duration::from_secs(15);
const READ_MAX: u64 = 200_000;

/// The first page target's WebSocket URL from `GET /json/list`.
fn page_ws_url(port: u16) -> Result<String, String> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).map_err(|_| "no-browser: the clean browser is not running (open it with browser_open)".to_string())?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    s.write_all(b"GET /json/list HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    let _ = s.read_to_end(&mut raw);
    let text = String::from_utf8_lossy(&raw);
    let body = text.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
    let list: Value = serde_json::from_str(body.trim()).map_err(|e| format!("browser: bad target list: {e}"))?;
    list.as_array()
        .into_iter()
        .flatten()
        .find(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"))
        .and_then(|t| t.get("webSocketDebuggerUrl").and_then(|v| v.as_str()))
        .map(str::to_string)
        .ok_or_else(|| "browser: no open tab".to_string())
}

struct Cdp {
    ws: WebSocket<TcpStream>,
    next: u64,
}

impl Cdp {
    fn connect(port: u16) -> Result<Cdp, String> {
        let url = page_ws_url(port)?;
        let stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let (ws, _) = tungstenite::client(url.as_str(), stream).map_err(|e| format!("browser: cannot attach: {e}"))?;
        Ok(Cdp { ws, next: 0 })
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next += 1;
        let id = self.next;
        let msg = json!({ "id": id, "method": method, "params": params });
        self.ws.send(Message::text(msg.to_string())).map_err(|e| format!("browser: {e}"))?;
        let deadline = Instant::now() + ACTION_TIMEOUT;
        loop {
            if Instant::now() > deadline {
                return Err(format!("browser: {method} timed out"));
            }
            match self.ws.read() {
                Ok(Message::Text(t)) => {
                    let v: Value = serde_json::from_str(t.as_str()).unwrap_or(Value::Null);
                    if v.get("id").and_then(|i| i.as_u64()) == Some(id) {
                        if let Some(err) = v.get("error") {
                            return Err(format!("browser: {method}: {}", err.get("message").and_then(|m| m.as_str()).unwrap_or("error")));
                        }
                        return Ok(v.get("result").cloned().unwrap_or(Value::Null));
                    }
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                Err(e) => return Err(format!("browser: {e}")),
            }
        }
    }

    /// Runtime.evaluate with the value returned; page exceptions become errors.
    fn eval(&mut self, expression: &str) -> Result<Value, String> {
        let r = self.call(
            "Runtime.evaluate",
            json!({ "expression": expression, "returnByValue": true, "awaitPromise": true, "timeout": 14000 }),
        )?;
        if let Some(ex) = r.get("exceptionDetails") {
            let text = ex.pointer("/exception/description").or_else(|| ex.get("text")).and_then(|v| v.as_str()).unwrap_or("script error");
            return Err(format!("page script error: {text}"));
        }
        Ok(r.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }
}

/// Run one `browser_do` action against the clean browser on `port`.
pub fn run(port: u16, params: &Value) -> Result<Value, String> {
    let action = params.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let s = |k: &str| params.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut c = Cdp::connect(port)?;
    match action {
        "navigate" => {
            let url = s("url");
            let lower = url.to_ascii_lowercase();
            if !(lower.starts_with("http://") || lower.starts_with("https://") || lower == "about:blank") {
                return Err("navigate needs an http(s) URL".into());
            }
            c.call("Page.navigate", json!({ "url": url }))?;
            let deadline = Instant::now() + ACTION_TIMEOUT;
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(300));
                if c.eval("document.readyState").ok().and_then(|v| v.as_str().map(str::to_string)).as_deref() == Some("complete") {
                    break;
                }
            }
            let v = c.eval("JSON.stringify({url: location.href, title: document.title})")?;
            Ok(serde_json::from_str(v.as_str().unwrap_or("{}")).unwrap_or(Value::Null))
        }
        "read" => {
            let max = params.get("maxChars").and_then(|v| v.as_u64()).unwrap_or(50_000).clamp(100, READ_MAX);
            let v = c.eval(&format!(
                "JSON.stringify({{url: location.href, title: document.title, text: (document.body ? document.body.innerText : '').slice(0, {max})}})"
            ))?;
            Ok(serde_json::from_str(v.as_str().unwrap_or("{}")).unwrap_or(Value::Null))
        }
        "eval" => {
            let js = s("js");
            if js.trim().is_empty() {
                return Err("eval needs js".into());
            }
            Ok(json!({ "value": c.eval(&js)? }))
        }
        "click" | "type" => {
            let sel = serde_json::to_string(&s("selector")).unwrap_or_default();
            let found = c.eval(&format!(
                "(() => {{ const e = document.querySelector({sel}); if (!e) return false; e.scrollIntoView({{block: 'center'}}); e.focus(); {} return true; }})()",
                if action == "click" { "e.click();" } else { "" }
            ))?;
            if found != Value::Bool(true) {
                return Err(format!("no element matches {}", s("selector")));
            }
            if action == "type" {
                c.call("Input.insertText", json!({ "text": s("text") }))?;
            }
            Ok(json!({ "ok": true }))
        }
        "screenshot" => {
            let q = params.get("quality").and_then(|v| v.as_u64()).unwrap_or(70).clamp(30, 90);
            let r = c.call("Page.captureScreenshot", json!({ "format": "jpeg", "quality": q }))?;
            let data = r.get("data").and_then(|v| v.as_str()).ok_or("browser: no screenshot data")?;
            Ok(json!({ "format": "jpeg", "data": data }))
        }
        other => Err(format!("unknown browser action {other:?} (navigate, read, eval, click, type, screenshot)")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_browser_gives_a_clear_error() {
        // Nothing listens on this port.
        let e = run(1, &json!({ "action": "read" })).unwrap_err();
        assert!(e.starts_with("no-browser"), "{e}");
    }
}
