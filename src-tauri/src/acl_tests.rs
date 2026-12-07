//! Who can run the shell's commands (docs/ARCHITECTURE.md, "Commands and permissions"): every
//! command needs a permission, the main window's own pages get them all, pop-outs none, and no
//! other frame any. The first tests read the files that decide it; the last ones ask through Tauri's
//! IPC on its mock runtime, with this app's real permissions and capabilities.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tauri::http::{header::ORIGIN, HeaderMap};
use tauri::ipc::{CallbackFn, Channel, InvokeBody, InvokeResponseBody};
use tauri::Listener;
use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::commands::COMMANDS;

const CAPABILITIES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
/// The origin of the app's own pages as Tauri sees it on this platform: a custom scheme on
/// macOS, plain http on Windows (`useHttpsScheme` is off).
const APP_ORIGIN: &str = if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" };

fn capability(name: &str) -> Value {
    let path = Path::new(CAPABILITIES).join(name);
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap()
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect()
}

/// The permission build.rs gives a command.
fn permission(command: &str) -> String {
    format!("allow-{}", command.replace('_', "-"))
}

/// The commands `generate_handler!` registers in lib.rs, by name: its lines up to the one that
/// closes it (`#[cfg(windows)]` lines are attributes, not commands).
fn registered() -> BTreeSet<String> {
    let lib = include_str!("lib.rs");
    let start = lib
        .find("generate_handler![")
        .expect("lib.rs registers its commands");
    lib[start..]
        .lines()
        .skip(1)
        .map(str::trim)
        .take_while(|line| !line.starts_with(']'))
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("//"))
        .map(|line| {
            line.trim_end_matches(',')
                .rsplit("::")
                .next()
                .unwrap()
                .to_string()
        })
        .collect()
}

/// Command names the web client invokes in `source` (`invoke("name"`, `invoke<T>(\n "name"`).
fn invoked(source: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut rest = source;
    while let Some(at) = rest.find("invoke") {
        let before = rest[..at].chars().next_back();
        rest = &rest[at + "invoke".len()..];
        if before.is_some_and(|c| c.is_alphanumeric() || c == '_') {
            continue;
        }
        let mut s = rest.trim_start();
        if let Some(generic) = s.strip_prefix('<') {
            // Skip the type argument, nested ones included.
            let mut depth = 1;
            let mut end = None;
            for (i, c) in generic.char_indices() {
                match c {
                    '<' => depth += 1,
                    '>' => {
                        depth -= 1;
                        if depth == 0 {
                            end = Some(i + 1);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            let Some(end) = end else { continue };
            s = generic[end..].trim_start();
        }
        let Some(args) = s.strip_prefix('(') else {
            continue;
        };
        let args = args.trim_start();
        let Some(quote) = args
            .chars()
            .next()
            .filter(|c| matches!(c, '"' | '\'' | '`'))
        else {
            continue;
        };
        let name: String = args[1..].chars().take_while(|&c| c != quote).collect();
        if !name.is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        {
            found.push(name);
        }
    }
    found
}

/// Every file of the web client but its tests, with its path.
fn client_files() -> Vec<(String, String)> {
    fn walk(dir: &Path, out: &mut Vec<(String, String)>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            if path.is_dir() {
                if name != "__tests__" {
                    walk(&path, out);
                }
            } else if (name.ends_with(".ts") || name.ends_with(".tsx")) && !name.contains(".test.")
            {
                out.push((
                    path.display().to_string(),
                    std::fs::read_to_string(&path).unwrap(),
                ));
            }
        }
    }
    let mut out = Vec::new();
    walk(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../src"),
        &mut out,
    );
    out
}

#[test]
fn every_registered_command_has_a_permission() {
    let listed: BTreeSet<String> = COMMANDS.iter().map(|c| c.to_string()).collect();
    assert_eq!(
        listed.len(),
        COMMANDS.len(),
        "a command listed twice in src/commands.rs"
    );
    assert_eq!(
        registered(),
        listed,
        "lib.rs's handler and src/commands.rs differ"
    );
}

#[test]
fn the_main_window_gets_every_command_and_only_on_its_own_pages() {
    let main = capability("main.json");
    assert_eq!(strings(&main["windows"]), ["main"]);
    assert!(main.get("webviews").is_none());
    // Local pages only: no remote URL gets anything.
    assert!(main.get("remote").is_none());
    assert_ne!(main.get("local"), Some(&Value::Bool(false)));
    let granted = strings(&main["permissions"]);
    let commands: BTreeSet<String> = granted
        .iter()
        .filter(|p| !p.contains(':'))
        .cloned()
        .collect();
    assert_eq!(
        commands,
        COMMANDS
            .iter()
            .map(|c| permission(c))
            .collect::<BTreeSet<_>>()
    );
    for p in &granted {
        // Single permissions, never a plugin's whole default set; nothing for the plugins the
        // webview never calls (the dialog and the updater are driven from Rust).
        assert!(!p.ends_with(":default") && !p.contains(":deny-"), "{p}");
        assert!(
            !p.starts_with("dialog:") && !p.starts_with("updater:") && p != "process:allow-exit",
            "{p}"
        );
    }
}

#[test]
fn pop_outs_get_no_command() {
    let popout = capability("popout.json");
    assert_eq!(strings(&popout["windows"]), ["popout-*"]);
    assert!(popout.get("remote").is_none() && popout.get("webviews").is_none());
    for p in strings(&popout["permissions"]) {
        assert!(
            p.starts_with("core:event:allow-") || p.starts_with("core:window:allow-"),
            "{p}"
        );
    }
}

#[test]
fn no_other_capability_grants_anything() {
    let mut files: Vec<String> = std::fs::read_dir(CAPABILITIES)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    files.sort();
    assert_eq!(files, ["main.json", "popout.json"]);
}

#[test]
fn the_client_invokes_exactly_the_registered_commands_and_pop_outs_none() {
    let files = client_files();
    let mut used = BTreeSet::new();
    for (path, source) in &files {
        for name in invoked(source) {
            assert!(
                COMMANDS.contains(&name.as_str()),
                "{path} invokes {name}, which no capability grants"
            );
            used.insert(name);
        }
        if path.ends_with("/PopoutApp.tsx") || path.contains("/components/popout/") {
            assert!(
                invoked(source).is_empty(),
                "{path} is a pop-out's and invokes a command"
            );
        }
    }
    let unused: Vec<_> = COMMANDS.iter().filter(|c| !used.contains(**c)).collect();
    assert!(
        unused.is_empty(),
        "registered but never invoked: {unused:?}"
    );
}

#[test]
fn the_scanner_finds_invokes_however_they_are_written() {
    let source = r#"
        invoke("one"); await invoke<void>("two", { a });
        invoke<Pick<A, "x" | "y"> | null>(
          "three",
        );
        x.invoke("set_e2ee_key"); invoke("plugin:shell|open");
        reinvoke("nope"); invokeLater("nope"); invoke(variable);
    "#;
    assert_eq!(invoked(source), ["one", "two", "three", "set_e2ee_key"]);
}

// ---- Through Tauri's IPC, on its mock runtime, with this app's permissions ----

fn mock_app() -> tauri::App<MockRuntime> {
    crate::protocols(mock_builder())
        .invoke_handler(crate::ipc_origin::guard(tauri::generate_handler![
            crate::dm_keys::device_name,
            crate::logs::native_logs,
            crate::oauth::start_oauth_listener,
        ]))
        .build(tauri::generate_context!(test = true))
        .unwrap()
}

/// Asks for `cmd` as a frame on `origin` does over Tauri's IPC protocol (which sends `Origin`),
/// or, `origin_header` false, as the top frame does through the webview's message handler.
fn ask(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    origin: &str,
    origin_header: bool,
) -> Result<Value, Value> {
    ask_with(webview, cmd, origin, origin_header, InvokeBody::default())
}

/// `ask`, with arguments.
fn ask_with(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    origin: &str,
    origin_header: bool,
    body: InvokeBody,
) -> Result<Value, Value> {
    let mut headers = HeaderMap::new();
    if origin_header {
        headers.insert(ORIGIN, origin.parse().unwrap());
    }
    let request = InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: origin.parse().unwrap(),
        body,
        headers,
        invoke_key: INVOKE_KEY.into(),
    };
    get_ipc_response(webview, request).map(|body| body.deserialize::<Value>().unwrap())
}

#[test]
fn the_spotify_code_goes_only_to_the_flux_server() {
    let app = mock_app();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    // Even the main window's own page can't have the listener hand the code to another server:
    // it is refused before anything listens.
    for server in [
        "https://evil.example",
        "https://api.spotify.com",
        "https://flux.athion.me.evil.example",
        "https://user:pass@flux.athion.me",
        "file:///etc/passwd",
        "",
    ] {
        let body = InvokeBody::Json(serde_json::json!({ "serverUrl": server }));
        let answer = ask_with(&main, "start_oauth_listener", APP_ORIGIN, true, body);
        assert!(
            matches!(&answer, Err(Value::String(e)) if e.contains("isn't this app's Flux server")),
            "{server}: {answer:?}"
        );
    }
}

#[test]
fn ipc_runs_commands_for_the_main_windows_own_pages() {
    let app = mock_app();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    assert!(ask(&main, "device_name", APP_ORIGIN, true).is_ok());
    assert!(ask(&main, "native_logs", APP_ORIGIN, false).is_ok());
}

#[test]
fn ipc_refuses_pop_outs_remote_frames_and_the_spotify_frame() {
    let app = mock_app();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    let popout = WebviewWindowBuilder::new(&app, "popout-screenshare", WebviewUrl::default())
        .build()
        .unwrap();
    // A pop-out's own page: popout.json grants no command.
    assert!(ask(&popout, "device_name", APP_ORIGIN, true).is_err());
    assert!(ask(&popout, "native_logs", APP_ORIGIN, false).is_err());
    // A player's frame in the main window (WebView2 gives it the bridge): not local, so nothing.
    assert!(ask(
        &main,
        "device_name",
        "https://www.youtube-nocookie.com",
        true
    )
    .is_err());
    assert!(ask(
        &main,
        "plugin:event|listen",
        "https://www.youtube-nocookie.com",
        true
    )
    .is_err());
    // The Spotify SDK's frame: Tauri counts the scheme as the app's own, and main.json would let
    // it in; the origin check refuses it.
    assert!(ask(&main, "device_name", "flux-spotify://localhost", true).is_err());
    assert!(ask(&main, "native_logs", "http://flux-spotify.localhost", true).is_err());
}

/// What the shell sends on a channel, as the page receives it.
fn channel_json(body: InvokeResponseBody) -> Value {
    match body {
        InvokeResponseBody::Json(json) => serde_json::from_str(&json).unwrap(),
        InvokeResponseBody::Raw(_) => panic!("push-to-talk sends JSON"),
    }
}

/// Push-to-talk's presses reach the page only over the channel it handed the shell
/// (hold_channel.rs). A pop-out's page, the Spotify frame and the main window's own page may all
/// emit `global-key-down` and `global-key-up` through the IPC (main.json and popout.json allow
/// events, and Tauri counts the frame's scheme as the app's own): every listener of those events
/// hears them, but push-to-talk never does.
#[test]
fn an_emitted_key_event_never_reaches_push_to_talk() {
    let app = mock_app();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    let popout = WebviewWindowBuilder::new(&app, "popout-screenshare", WebviewUrl::default())
        .build()
        .unwrap();
    let presses = Arc::new(Mutex::new(Vec::new()));
    let heard = presses.clone();
    crate::hold_channel::listen(Channel::new(move |body| {
        heard.lock().unwrap().push(channel_json(body));
        Ok(())
    }));
    let emitted = Arc::new(AtomicUsize::new(0));
    for event in ["global-key-down", "global-key-up"] {
        let emitted = emitted.clone();
        app.listen_any(event, move |_| {
            emitted.fetch_add(1, Ordering::SeqCst);
        });
    }

    // The Spotify SDK's frame, as Tauri sees its origin on this platform (spotify.rs).
    let spotify = if cfg!(windows) {
        "http://flux-spotify.localhost"
    } else {
        "flux-spotify://localhost"
    };
    for (webview, origin) in [
        (&popout, APP_ORIGIN),
        (&main, spotify),
        (&main, APP_ORIGIN),
    ] {
        for event in ["global-key-down", "global-key-up"] {
            let body = InvokeBody::Json(serde_json::json!({ "event": event, "payload": null }));
            let answer = ask_with(webview, "plugin:event|emit", origin, true, body);
            assert!(answer.is_ok(), "{origin} couldn't emit {event}: {answer:?}");
        }
    }
    assert_eq!(emitted.load(Ordering::SeqCst), 6, "every emit went out as an event");
    assert!(presses.lock().unwrap().is_empty(), "an event reached push-to-talk");

    // The hook's own presses do, and only while a page listens.
    crate::hold_channel::report(true);
    crate::hold_channel::report(false);
    crate::hold_channel::stop();
    crate::hold_channel::report(true);
    assert_eq!(
        *presses.lock().unwrap(),
        [serde_json::json!({ "down": true }), serde_json::json!({ "down": false })]
    );
}
