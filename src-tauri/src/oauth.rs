//! Loopback receiver for the Spotify OAuth redirect.
//!
//! The desktop app has no web origin Spotify could redirect to, so the client registers
//! [`REDIRECT_URI`] and calls `start_oauth_listener` before opening the consent page. The listener
//! accepts that one redirect and forwards the browser to the backend's
//! `GET /api/spotify/callback`, which exchanges the code using the PKCE verifier the client
//! registered through `/api/spotify/init-auth`. The backend must be the Flux server itself, as the
//! window's policy names it (crate::reach): the code goes nowhere else.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Runtime};
use url::Url;

const LISTEN_ADDR: &str = "127.0.0.1:29170";
const REDIRECT_URI: &str = "http://127.0.0.1:29170/callback";
/// Matches the client's polling window; afterwards the port is free for another attempt.
const WAIT_FOR_REDIRECT: Duration = Duration::from_secs(5 * 60);
const ACCEPT_POLL_INTERVAL: Duration = Duration::from_millis(200);
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUEST_LINE: u64 = 8 * 1024;

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct OAuthRedirect {
    code: String,
    state: String,
    error: String,
}

impl OAuthRedirect {
    fn from_query(query: &str) -> Self {
        let mut redirect = Self::default();
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match &*key {
                "code" => redirect.code = value.into_owned(),
                "state" => redirect.state = value.into_owned(),
                "error" => redirect.error = value.into_owned(),
                _ => {}
            }
        }
        redirect
    }
}

/// Waits for Spotify to redirect the browser to [`REDIRECT_URI`] and hands the authorization
/// code to the backend at `server_url`, which must be the Flux server the window's policy names
/// (its API over https and its gateway over wss on the same name; the local server in
/// development builds).
#[tauri::command]
pub async fn start_oauth_listener<R: Runtime>(app: AppHandle<R>, server_url: String) -> Result<OAuthRedirect, String> {
    if !crate::reach::window_policy(&app).is_some_and(|csp| crate::reach::flux_server(&server_url, &csp)) {
        log::warn!("oauth: refused to forward the Spotify code to {server_url}");
        return Err(format!("{server_url} isn't this app's Flux server"));
    }
    tauri::async_runtime::spawn_blocking(move || receive_redirect(&server_url))
        .await
        .map_err(|e| e.to_string())?
}

fn receive_redirect(server_url: &str) -> Result<OAuthRedirect, String> {
    let backend_callback = callback_endpoint(server_url)
        .map_err(|e| format!("invalid server URL {server_url}: {e}"))?;
    let listener = TcpListener::bind(LISTEN_ADDR)
        .and_then(|listener| listener.set_nonblocking(true).map(|()| listener))
        .map_err(|e| format!("cannot listen on {LISTEN_ADDR}: {e}"))?;

    let deadline = Instant::now() + WAIT_FOR_REDIRECT;
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                // A stray request (favicon, another local client) must not end the flow.
                if let Ok(Some(redirect)) = handle_request(stream, &backend_callback) {
                    return Ok(redirect);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err("timed out waiting for the Spotify redirect".into());
                }
                thread::sleep(ACCEPT_POLL_INTERVAL);
            }
            Err(e) => return Err(format!("accepting the Spotify redirect failed: {e}")),
        }
    }
}

/// Answers one HTTP request. Returns the redirect parameters if this was the callback.
fn handle_request(stream: TcpStream, backend_callback: &Url) -> io::Result<Option<OAuthRedirect>> {
    // Accepted sockets inherit the listener's non-blocking mode on some platforms.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(READ_TIMEOUT))?;

    // "GET /callback?code=...&state=... HTTP/1.1"
    let mut request_line = String::new();
    BufReader::new((&stream).take(MAX_REQUEST_LINE)).read_line(&mut request_line)?;
    let target = request_line.split_whitespace().nth(1).unwrap_or_default();
    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    if path != "/callback" {
        respond(&stream, "404 Not Found", "", "")?;
        return Ok(None);
    }

    let redirect = OAuthRedirect::from_query(query);
    if redirect.error.is_empty() {
        let location = forward_url(backend_callback, &redirect);
        respond(
            &stream,
            "302 Found",
            &format!("Location: {location}\r\n"),
            "",
        )?;
    } else {
        respond(&stream, "200 OK", "", &failure_page(&redirect.error))?;
    }
    Ok(Some(redirect))
}

fn callback_endpoint(server_url: &str) -> Result<Url, url::ParseError> {
    Url::parse(&format!(
        "{}/api/spotify/callback",
        server_url.trim_end_matches('/')
    ))
}

fn forward_url(backend_callback: &Url, redirect: &OAuthRedirect) -> Url {
    let mut url = backend_callback.clone();
    url.query_pairs_mut()
        .append_pair("code", &redirect.code)
        .append_pair("state", &redirect.state)
        .append_pair("redirect_uri", REDIRECT_URI);
    url
}

fn respond(mut stream: &TcpStream, status: &str, headers: &str, html: &str) -> io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status}\r\n{headers}Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{html}",
        html.len()
    )?;
    stream.flush()
}

fn failure_page(error: &str) -> String {
    format!(
        "<!doctype html><title>Flux</title>\
         <body style=\"font-family:system-ui;text-align:center;margin-top:20vh\">\
         <h2>Spotify authorization failed</h2><p>{}</p><p>You can close this tab.</p></body>",
        escape_html(error)
    )
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_decodes_the_callback_query() {
        assert_eq!(
            OAuthRedirect::from_query("code=a%2Fb+c&state=xyz&extra=1"),
            OAuthRedirect {
                code: "a/b c".into(),
                state: "xyz".into(),
                error: String::new()
            }
        );
        assert_eq!(
            OAuthRedirect::from_query("error=access_denied").error,
            "access_denied"
        );
        assert_eq!(OAuthRedirect::from_query(""), OAuthRedirect::default());
    }

    #[test]
    fn forwards_code_and_state_to_the_backend() {
        let callback = callback_endpoint("http://flux.example:3001/").expect("valid server URL");
        let redirect = OAuthRedirect {
            code: "a/b c".into(),
            state: "s&t".into(),
            error: String::new(),
        };
        let url = forward_url(&callback, &redirect);

        assert_eq!(
            url.as_str().split('?').next(),
            Some("http://flux.example:3001/api/spotify/callback")
        );
        let params: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        assert_eq!(
            params,
            [
                ("code".to_string(), "a/b c".to_string()),
                ("state".to_string(), "s&t".to_string()),
                ("redirect_uri".to_string(), REDIRECT_URI.to_string()),
            ]
        );
    }

    #[test]
    fn rejects_an_unparseable_server_url() {
        assert!(callback_endpoint("not a url").is_err());
    }

    #[test]
    fn escapes_the_error_text() {
        assert_eq!(
            escape_html("<b>\"&\"</b>"),
            "&lt;b&gt;&quot;&amp;&quot;&lt;/b&gt;"
        );
    }
}
