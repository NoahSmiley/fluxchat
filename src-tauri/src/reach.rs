//! Where the app's native side may send things the webview hands it: only to servers the window's
//! own Content Security Policy lets it reach (`connect-src` of tauri.conf.json's `csp`, or `devCsp`
//! in development builds). A page or frame that reached a command can't point the microphone or the
//! screen anywhere else.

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
    fn a_policy_without_connections_allows_none() {
        let csp = Csp::Policy("default-src 'self'; connect-src 'none'".into());
        assert!(!allowed("wss://flux.athion.me", &csp, &["wss"]));
        assert!(!allowed("https://flux.athion.me", &csp, &["https"]));
    }
}
