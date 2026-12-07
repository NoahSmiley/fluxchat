//! Where the app's native side may send things the webview hands it: only to servers the window's
//! own Content Security Policy lets it reach (`connect-src` of tauri.conf.json's `csp`, or `devCsp`
//! in development builds). A page or frame that reached a command can't point the microphone, the
//! screen or an OAuth code anywhere else.

use std::collections::HashMap;
use tauri::utils::config::{Csp, CspDirectiveSources};
use tauri::{AppHandle, Runtime};
use url::Url;

/// The window's own policy: `devCsp` in development builds (Tauri's `dev`), else `csp`.
pub fn window_policy<R: Runtime>(app: &AppHandle<R>) -> Option<Csp> {
    let security = &app.config().app.security;
    if cfg!(dev) {
        security.dev_csp.clone().or_else(|| security.csp.clone())
    } else {
        security.csp.clone()
    }
}

/// Whether `url` is under one of `csp`'s `connect-src` sources whose scheme is one of `schemes`:
/// the same scheme, host and port, under its path if it names one, with no user name or password.
pub fn allowed(url: &str, csp: &Csp, schemes: &[&str]) -> bool {
    let Ok(url) = Url::parse(url) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let directives: HashMap<String, CspDirectiveSources> = csp.clone().into();
    let sources: Vec<String> = directives
        .get("connect-src")
        .cloned()
        .map(Vec::from)
        .unwrap_or_default();
    sources
        .iter()
        .filter_map(|source| Url::parse(source).ok())
        .filter(|source| schemes.contains(&source.scheme()))
        .any(|source| {
            source.scheme() == url.scheme()
                && source.host_str() == url.host_str()
                && source.port_or_known_default() == url.port_or_known_default()
                && url.path().starts_with(source.path())
        })
}

/// Whether `url` is the Flux server itself: one `csp` lets the window reach over `http:`/`https:`
/// (its API) and, on the same host and port, over `ws:`/`wss:` (its gateway). Other HTTP sources the
/// window may reach (Spotify's API) aren't the Flux server.
pub fn flux_server(url: &str, csp: &Csp) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    let gateway = match parsed.scheme() {
        "https" => "wss",
        "http" => "ws",
        _ => return false,
    };
    let mut socket = parsed.clone();
    if socket.set_scheme(gateway).is_err() {
        return false;
    }
    allowed(url, csp, &["http", "https"]) && allowed(socket.as_str(), csp, &["ws", "wss"])
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The app's own policies, from tauri.conf.json: `csp` (release) and `devCsp`.
    pub fn policy(name: &str) -> Csp {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        serde_json::from_value(config["app"]["security"][name].clone()).unwrap()
    }

    #[test]
    fn release_builds_know_only_the_flux_server_as_flux() {
        let csp = policy("csp");
        for url in ["https://flux.athion.me", "https://flux.athion.me/", "https://flux.athion.me:443"] {
            assert!(flux_server(url, &csp), "{url}");
        }
        for url in [
            "http://flux.athion.me",
            "wss://flux.athion.me",
            "https://api.spotify.com",
            "https://flux.athion.me:8443",
            "https://flux.athion.me.evil.example",
            "https://evil.example",
            "https://user:pass@flux.athion.me",
            "http://127.0.0.1:3001",
            "not a url",
            "",
        ] {
            assert!(!flux_server(url, &csp), "{url}");
        }
    }

    #[test]
    fn development_builds_know_only_the_local_server_as_flux() {
        let csp = policy("devCsp");
        assert!(flux_server("http://127.0.0.1:3001", &csp));
        assert!(flux_server("http://localhost:3001", &csp));
        // The dev server takes reloads over ws only; Spotify's API is not Flux.
        assert!(!flux_server("http://localhost:1420", &csp));
        assert!(!flux_server("https://api.spotify.com", &csp));
        assert!(!flux_server("http://evil.example:3001", &csp));
        assert!(!flux_server("https://flux.athion.me", &csp));
    }

    #[test]
    fn a_policy_without_connections_allows_none() {
        let csp = Csp::Policy("default-src 'self'; connect-src 'none'".into());
        assert!(!allowed("wss://flux.athion.me", &csp, &["wss"]));
        assert!(!flux_server("https://flux.athion.me", &csp));
    }
}
