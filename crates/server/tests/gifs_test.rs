//! GIFs (crate::gifs): every route with the fake provider, the rate limit, the rules that keep the
//! server from being an open proxy, the share call and the unfurl that give a GIF's message its
//! embed, GIFs off without a provider, and the KLIPY client against a local server shaped like
//! KLIPY's documented API (never the real one): what it asks, what it reads, and that its key is
//! never in an error or a log line.

mod common;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::{Json, Router};
use common::ws_helpers::{drain_messages, recv_json, send_json, start_server_with, ws_connect};
use flux_server::config::Config;
use flux_server::gifs::{GifConfig, ProviderKind};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const KEY: &str = "test-key-7Hq2ZpX9";

// ── Logs, captured for the whole test binary ──

#[derive(Clone)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn logs() -> Arc<Mutex<Vec<u8>>> {
    static LOGS: OnceLock<Arc<Mutex<Vec<u8>>>> = OnceLock::new();
    LOGS.get_or_init(|| {
        let buffer = Arc::new(Mutex::new(Vec::new()));
        let writer = Captured(buffer.clone());
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .init();
        buffer
    })
    .clone()
}

fn logged() -> String {
    String::from_utf8_lossy(&logs().lock().unwrap()).into_owned()
}

// ── The app ──

fn with_gifs(gifs: GifConfig) -> Config {
    Config {
        gifs,
        ..common::test_config()
    }
}

fn fake() -> GifConfig {
    GifConfig {
        provider: Some(ProviderKind::Fake),
        ..GifConfig::default()
    }
}

struct App {
    base: String,
    pool: sqlx::SqlitePool,
    noah: String,
    tim: String,
    channel: String,
}

/// The app with `config`; noah owns a server with a text channel, tim is a member.
async fn app(config: Config) -> App {
    logs();
    let (base, pool) = start_server_with(config).await;
    let (noah_id, noah) = common::create_test_user(&pool, "noah").await;
    let (tim_id, tim) = common::create_test_user(&pool, "tim").await;
    let server_id = common::create_test_server(&pool, &noah_id, "flux").await;
    common::add_member(&pool, &tim_id, &server_id, "member").await;
    let channel = common::create_text_channel(&pool, &server_id, "gifs").await;
    App {
        base,
        pool,
        noah,
        tim,
        channel,
    }
}

async fn get_json(base: &str, token: &str, path: &str) -> (StatusCode, Value) {
    let res = reqwest::Client::new()
        .get(format!("{base}{path}"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, res.json().await.unwrap_or(Value::Null))
}

async fn send(
    base: &str,
    token: &str,
    method: reqwest::Method,
    path: &str,
    body: Value,
) -> (StatusCode, Value) {
    let res = reqwest::Client::new()
        .request(method, format!("{base}{path}"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = res.status();
    (status, res.json().await.unwrap_or(Value::Null))
}

async fn media(base: &str, id: &str, range: Option<&str>) -> reqwest::Response {
    let mut request = reqwest::Client::new().get(format!("{base}/api/embed-media/{id}"));
    if let Some(range) = range {
        request = request.header(header::RANGE, range);
    }
    request.send().await.unwrap()
}

fn is_media_id(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

// ── Off ──

#[tokio::test]
async fn without_a_provider_or_a_key_gifs_are_off() {
    for config in [
        GifConfig::default(),
        GifConfig {
            provider: Some(ProviderKind::Klipy),
            ..GifConfig::default()
        },
    ] {
        let app = app(with_gifs(config)).await;
        let (_, member) = get_json(&app.base, &app.tim, "/api/gifs").await;
        assert_eq!(
            member,
            json!({ "enabled": false }),
            "members aren't told why"
        );
        let (_, admin) = get_json(&app.base, &app.noah, "/api/gifs").await;
        assert_eq!(admin, json!({ "enabled": false, "keyMissing": true }));

        for path in [
            "/api/gifs/trending",
            "/api/gifs/search?q=cat",
            "/api/me/gif-favorites",
        ] {
            let (status, body) = get_json(&app.base, &app.tim, path).await;
            assert_eq!(
                (status, &body["error"]),
                (
                    StatusCode::NOT_FOUND,
                    &json!("GIFs aren't set up on this server")
                ),
                "{path}"
            );
        }
        let (status, _) = send(
            &app.base,
            &app.tim,
            reqwest::Method::POST,
            "/api/gifs/share",
            json!({ "id": "wave-1" }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = send(
            &app.base,
            &app.tim,
            reqwest::Method::POST,
            "/api/me/gif-favorites",
            json!({ "id": "wave-1" }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}

// ── The fake provider ──

#[tokio::test]
async fn trending_and_search_give_flux_media_ids_never_addresses() {
    let app = app(with_gifs(fake())).await;
    let (_, status) = get_json(&app.base, &app.tim, "/api/gifs").await;
    assert_eq!(
        status,
        json!({ "enabled": true, "provider": "Test GIFs", "shareUrl": "https://gifs.invalid/gifs/" })
    );

    let (status, page) = get_json(&app.base, &app.tim, "/api/gifs/trending").await;
    assert_eq!(status, StatusCode::OK);
    let gifs = page["gifs"].as_array().unwrap();
    assert_eq!((gifs.len(), &page["next"]), (12, &json!(2)));
    assert_eq!(gifs[0]["id"], "wave-1");
    assert_eq!(gifs[0]["title"], "Wave");
    assert_eq!(gifs[0]["url"], "https://gifs.invalid/gifs/wave-1");
    for gif in gifs {
        for medium in [&gif["preview"], &gif["full"]] {
            assert!(is_media_id(&medium["id"]), "{medium}");
            assert!(
                medium["width"].as_u64().unwrap() > 0 && medium["height"].as_u64().unwrap() > 0
            );
        }
        assert_eq!(gif["preview"]["contentType"], "image/webp");
        assert_eq!(gif["full"]["contentType"], "video/mp4");
    }
    assert!(
        !page.to_string().contains("media.gifs.invalid"),
        "no provider address reaches the app"
    );
    let (_, last) = get_json(&app.base, &app.tim, "/api/gifs/trending?page=3").await;
    assert_eq!(last["next"], Value::Null);

    // The media path: the picker's WebP, and the message's MP4 by range (as WebKit asks).
    let res = media(&app.base, gifs[0]["preview"]["id"].as_str().unwrap(), None).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["content-type"], "image/webp");
    assert_eq!(res.headers()["cache-control"], "private, max-age=86400");
    assert_eq!(res.headers()["x-content-type-options"], "nosniff");
    assert_eq!(&res.bytes().await.unwrap()[8..12], b"WEBP");
    let res = media(
        &app.base,
        gifs[0]["full"]["id"].as_str().unwrap(),
        Some("bytes=0-1"),
    )
    .await;
    assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(res.headers()["content-type"], "video/mp4");
    assert!(res.headers()["content-range"]
        .to_str()
        .unwrap()
        .starts_with("bytes 0-1/"));
    assert_eq!(res.bytes().await.unwrap().len(), 2);

    let (_, found) = get_json(&app.base, &app.tim, "/api/gifs/search?q=%20hello%20").await;
    let titles: Vec<&str> = found["gifs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["Wave", "Good morning", "Hello there"]);
    let (_, nothing) = get_json(&app.base, &app.tim, "/api/gifs/search?q=zzzz").await;
    assert_eq!(nothing, json!({ "gifs": [], "next": null }));
    let (status, body) = get_json(&app.base, &app.tim, "/api/gifs/search?q=%20%20").await;
    assert_eq!(
        (status, &body["error"]),
        (
            StatusCode::BAD_REQUEST,
            &json!("Type something to search for")
        )
    );
    let long = "a".repeat(101);
    let (status, body) = get_json(&app.base, &app.tim, &format!("/api/gifs/search?q={long}")).await;
    assert_eq!(
        (status, &body["error"]),
        (
            StatusCode::BAD_REQUEST,
            &json!("Searches are at most 100 characters")
        )
    );

    // Signed-in members only.
    let res = reqwest::get(format!("{}/api/gifs/trending", app.base))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn favorites_are_kept_as_ids_and_looked_up_again() {
    let app = app(with_gifs(fake())).await;
    let add = |id: &'static str| {
        send(
            &app.base,
            &app.tim,
            reqwest::Method::POST,
            "/api/me/gif-favorites",
            json!({ "id": id }),
        )
    };
    assert_eq!(add("party-8").await.0, StatusCode::NO_CONTENT);
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert_eq!(add("wave-1").await.0, StatusCode::NO_CONTENT);
    assert_eq!(
        add("wave-1").await.0,
        StatusCode::NO_CONTENT,
        "again is fine"
    );
    let (status, body) = add("https://evil.example/x.gif").await;
    assert_eq!(
        (status, &body["error"]),
        (StatusCode::BAD_REQUEST, &json!("That isn't a GIF"))
    );

    let (_, favorites) = get_json(&app.base, &app.tim, "/api/me/gif-favorites").await;
    assert_eq!(
        favorites["ids"],
        json!(["wave-1", "party-8"]),
        "newest first"
    );
    let shown: Vec<&str> = favorites["gifs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["id"].as_str().unwrap())
        .collect();
    assert_eq!(shown, ["wave-1", "party-8"]);
    assert!(is_media_id(&favorites["gifs"][0]["preview"]["id"]));
    let stored: Vec<(String, String)> =
        sqlx::query_as("SELECT provider, gif_id FROM gif_favorites ORDER BY gif_id")
            .fetch_all(&app.pool)
            .await
            .unwrap();
    assert_eq!(
        stored,
        [
            ("fake".to_string(), "party-8".to_string()),
            ("fake".to_string(), "wave-1".to_string())
        ],
        "ids only"
    );

    // Someone else's are their own.
    let (_, noahs) = get_json(&app.base, &app.noah, "/api/me/gif-favorites").await;
    assert_eq!(noahs, json!({ "ids": [], "gifs": [] }));

    assert_eq!(
        send(
            &app.base,
            &app.tim,
            reqwest::Method::DELETE,
            "/api/me/gif-favorites/wave-1",
            json!(null)
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let (_, favorites) = get_json(&app.base, &app.tim, "/api/me/gif-favorites").await;
    assert_eq!(favorites["ids"], json!(["party-8"]));

    // At most 100.
    for n in 0..99 {
        sqlx::query("INSERT INTO gif_favorites (user_id, provider, gif_id, created_at) SELECT id, 'fake', ?, '2026-01-01' FROM \"user\" WHERE username = 'tim'")
            .bind(format!("old-{n}"))
            .execute(&app.pool)
            .await
            .unwrap();
    }
    let (status, body) = add("cool-34").await;
    assert_eq!(
        (status, &body["error"]),
        (
            StatusCode::CONFLICT,
            &json!("You can keep up to 100 favorite GIFs")
        )
    );
}

#[tokio::test]
async fn look_ups_are_limited_per_person() {
    let app = app(with_gifs(GifConfig {
        lookups_per_minute: 3,
        ..fake()
    }))
    .await;
    for _ in 0..3 {
        assert_eq!(
            get_json(&app.base, &app.tim, "/api/gifs/search?q=cat")
                .await
                .0,
            StatusCode::OK
        );
    }
    let (status, body) = get_json(&app.base, &app.tim, "/api/gifs/trending").await;
    assert_eq!(
        (status, &body["error"]),
        (
            StatusCode::TOO_MANY_REQUESTS,
            &json!("That's a lot of GIFs. Try again in a minute.")
        )
    );
    // Favorites' look-ups and shares count too; someone else isn't held up.
    assert_eq!(
        send(
            &app.base,
            &app.tim,
            reqwest::Method::POST,
            "/api/gifs/share",
            json!({ "id": "wave-1" })
        )
        .await
        .0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        get_json(&app.base, &app.noah, "/api/gifs/trending").await.0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn only_registered_provider_media_are_served() {
    let secret = Hits::start().await;
    let config = Config {
        link_preview_allow: vec![secret.addr],
        ..with_gifs(fake())
    };
    let app = app(config).await;

    // An id nobody registered.
    assert_eq!(
        media(&app.base, "0123456789abcdef0123456789abcdef", None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    // A streamed medium whose address isn't the provider's (planted in the table) isn't fetched.
    sqlx::query("INSERT INTO embed_media (id, url, kind, content_type, width, height, fetched_at) VALUES ('aaaabbbbccccddddeeeeffff00001111', ?, 'stream', 'image/webp', 10, 10, '2026-01-01')")
        .bind(format!("http://{}/internal.webp", secret.addr))
        .execute(&app.pool)
        .await
        .unwrap();
    assert_eq!(
        media(&app.base, "aaaabbbbccccddddeeeeffff00001111", None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    // Nor anything a client names: searches are text, ids are ids.
    let (status, _) = get_json(
        &app.base,
        &app.tim,
        &format!("/api/gifs/search?q=http://{}/x", secret.addr),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    for id in [format!("http://{}/x", secret.addr), "../../etc".to_string()] {
        let (status, _) = send(
            &app.base,
            &app.tim,
            reqwest::Method::POST,
            "/api/gifs/share",
            json!({ "id": id }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    assert_eq!(secret.count(), 0, "the server reached nothing it was named");
}

#[tokio::test]
async fn sharing_caches_the_embed_so_a_channel_message_has_it_at_once() {
    let app = app(with_gifs(fake())).await;
    let mut ws = ws_connect(&app.base, &app.tim).await;
    drain_messages(&mut ws).await;
    send_json(
        &mut ws,
        &json!({ "type": "join_channel", "channelId": app.channel }),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let (status, shared) = send(
        &app.base,
        &app.tim,
        reqwest::Method::POST,
        "/api/gifs/share",
        json!({ "id": "party-8", "q": " party " }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let url = shared["url"].as_str().unwrap().to_string();
    assert_eq!(url, "https://gifs.invalid/gifs/party-8");
    let cached: String = sqlx::query_scalar("SELECT data FROM link_previews WHERE url = ?")
        .bind(&url)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    let embed: Value = serde_json::from_str(&cached).unwrap();
    assert_eq!(
        (&embed["kind"], &embed["url"], &embed["provider"]["name"]),
        (&json!("gifv"), &json!(url), &json!("Test GIFs"))
    );
    assert!(is_media_id(&embed["video"]["id"]));
    assert_eq!(embed["video"]["contentType"], "video/mp4");

    let sent = Instant::now();
    send_json(
        &mut ws,
        &json!({ "type": "send_message", "channelId": app.channel, "content": url }),
    )
    .await;
    assert_eq!(recv_json(&mut ws).await.unwrap()["type"], "message");
    let embeds = recv_json(&mut ws).await.unwrap();
    assert!(
        sent.elapsed() < Duration::from_millis(500),
        "the embed was ready: {:?}",
        sent.elapsed()
    );
    assert_eq!(embeds["type"], "message_embeds");
    assert_eq!(embeds["embeds"][0]["video"]["id"], embed["video"]["id"]);

    let (status, body) = send(
        &app.base,
        &app.tim,
        reqwest::Method::POST,
        "/api/gifs/share",
        json!({ "id": "not-there-99" }),
    )
    .await;
    assert_eq!(
        (status, &body["error"]),
        (StatusCode::NOT_FOUND, &json!("That GIF is gone"))
    );
}

#[tokio::test]
async fn a_share_link_unfurls_through_the_provider() {
    let app = app(with_gifs(fake())).await;
    let preview = |url: &'static str| {
        let (base, token) = (app.base.clone(), app.tim.clone());
        async move {
            get_json(&base, &token, &format!("/api/link-preview?url={url}"))
                .await
                .1
        }
    };
    let embed = preview("https://gifs.invalid/gifs/cool-34").await;
    assert_eq!(
        (&embed["kind"], &embed["title"]),
        (&json!("gifv"), &json!("Cool"))
    );
    assert!(is_media_id(&embed["video"]["id"]));
    assert_eq!(
        preview("https://gifs.invalid/gifs/no-such-gif").await,
        Value::Null
    );
    // Anything else on the provider's site is never fetched as a page.
    assert_eq!(preview("https://gifs.invalid/about").await, Value::Null);
}

// ── KLIPY, against a local server shaped like its API ──

/// Counts requests: a server nothing should reach.
#[derive(Clone)]
struct Hits {
    addr: SocketAddr,
    hits: Arc<Mutex<usize>>,
}

impl Hits {
    async fn start() -> Self {
        let hits: Arc<Mutex<usize>> = Arc::default();
        let counted = hits.clone();
        let router = Router::new().fallback(move || {
            let counted = counted.clone();
            async move {
                *counted.lock().unwrap() += 1;
                "secret"
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self { addr, hits }
    }

    fn count(&self) -> usize {
        *self.hits.lock().unwrap()
    }
}

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    path: String,
    query: HashMap<String, String>,
    body: Value,
}

#[derive(Clone)]
struct KlipyStandIn {
    base: String,
    elsewhere: SocketAddr,
    seen: Arc<Mutex<Vec<Seen>>>,
    /// How the API answers: "ok", "unauthorized" or "garbage".
    mode: Arc<Mutex<&'static str>>,
}

impl KlipyStandIn {
    fn calls(&self, path_end: &str) -> Vec<Seen> {
        self.seen
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.path.ends_with(path_end))
            .cloned()
            .collect()
    }
}

fn file(base: &str, name: &str, width: u32, height: u32) -> Value {
    json!({ "url": format!("{base}/media/{name}"), "width": width, "height": height, "size": 4096 })
}

/// An item as KLIPY's docs show one (every size and format).
fn item(base: &str, slug: &str, title: &str) -> Value {
    let size = |s: &str, w: u32, h: u32| {
        json!({
            "gif": file(base, &format!("{slug}-{s}.gif"), w, h),
            "webp": file(base, &format!("{slug}-{s}.webp"), w, h),
            "jpg": file(base, &format!("{slug}-{s}.jpg"), w, h),
            "mp4": file(base, &format!("{slug}-{s}.mp4"), w, h),
            "webm": file(base, &format!("{slug}-{s}.webm"), w, h),
        })
    };
    json!({
        "id": 8041071659142944u64,
        "slug": slug,
        "title": title,
        "file": { "hd": size("hd", 498, 280), "md": size("md", 498, 280), "sm": size("sm", 220, 124), "xs": size("xs", 90, 50) },
        "tags": ["hello"],
        "type": "gif",
        "blur_preview": "data:image/jpeg;base64,/9j/4AAQ",
    })
}

async fn klipy_api(
    State(k): State<KlipyStandIn>,
    Path((key, rest)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    method: axum::http::Method,
    body: String,
) -> Response {
    k.seen.lock().unwrap().push(Seen {
        method: method.to_string(),
        path: format!("/api/v1/{key}/{rest}"),
        query: query.clone(),
        body: serde_json::from_str(&body).unwrap_or(Value::Null),
    });
    match *k.mode.lock().unwrap() {
        "unauthorized" => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "result": false, "message": format!("bad key {key}") })),
            )
                .into_response()
        }
        "garbage" => return "<html>not json</html>".into_response(),
        _ => {}
    }
    let base = &k.base;
    match rest.as_str() {
        "gifs/trending" => {
            let mut away = item(base, "goes-away", "Goes away");
            away["file"]["sm"]["webp"]["url"] = json!(format!("{base}/media/redirect-away.webp"));
            let mut huge = item(base, "too-big", "Too big");
            huge["file"]["md"]["mp4"]["url"] = json!(format!("{base}/media/huge.mp4"));
            let elsewhere = item("https://cdn.example.net", "elsewhere", "Elsewhere");
            let ad =
                json!({ "type": "ad", "content": "<div>ad</div>", "width": 300, "height": 250 });
            Json(json!({
                "result": true,
                "data": {
                    "data": [item(base, "hello-hi-662", "Hello"), ad, elsewhere, away, huge, item(base, "thumbs-up-12", "Thumbs up")],
                    "current_page": 1, "per_page": 24, "has_next": true,
                },
            }))
            .into_response()
        }
        "gifs/search" => {
            if query.get("q").is_some_and(|q| q == "slow") {
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
            Json(json!({
            "result": true,
            "data": { "data": [item(base, "cat-typing-5", query.get("q").map(String::as_str).unwrap_or(""))], "current_page": 1, "per_page": 24, "has_next": false },
            }))
            .into_response()
        }
        "gifs/items" => {
            let slugs = query.get("slugs").cloned().unwrap_or_default();
            let items: Vec<Value> = slugs
                .split(',')
                .filter(|s| *s != "gone-1")
                .map(|s| item(base, s, "Looked up"))
                .collect();
            Json(json!({ "result": true, "data": { "data": items } })).into_response()
        }
        share if share.starts_with("gifs/share/") => {
            Json(json!({ "result": true })).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn klipy_media(
    State(k): State<KlipyStandIn>,
    Path(name): Path<String>,
    headers: HeaderMap,
) -> Response {
    match name.as_str() {
        "redirect-away.webp" => {
            Redirect::temporary(&format!("http://{}/stolen.webp", k.elsewhere)).into_response()
        }
        // Says it is far over the limit, whatever is asked for.
        "huge.mp4" => (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, "video/mp4"),
                (header::CONTENT_RANGE, "bytes 0-1/99999999"),
            ],
            vec![0u8, 0],
        )
            .into_response(),
        mp4 if mp4.ends_with(".mp4") => {
            let file: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
            match headers.get(header::RANGE).and_then(|r| r.to_str().ok()) {
                Some("bytes=0-1") => (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        (header::CONTENT_TYPE, "video/mp4".to_string()),
                        (header::CONTENT_RANGE, format!("bytes 0-1/{}", file.len())),
                    ],
                    file[..2].to_vec(),
                )
                    .into_response(),
                _ => ([(header::CONTENT_TYPE, "video/mp4")], file).into_response(),
            }
        }
        // Whatever it says it is, it is served as what KLIPY's answer named.
        _ => (
            [(header::CONTENT_TYPE, "text/html")],
            b"RIFF\x10\0\0\0WEBPVP8 tiny".to_vec(),
        )
            .into_response(),
    }
}

async fn start_klipy() -> (KlipyStandIn, SocketAddr, Hits) {
    let elsewhere = Hits::start().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let k = KlipyStandIn {
        base: format!("http://{addr}"),
        elsewhere: elsewhere.addr,
        seen: Arc::default(),
        mode: Arc::new(Mutex::new("ok")),
    };
    let router = Router::new()
        .route("/api/v1/{key}/{*rest}", get(klipy_api).post(klipy_api))
        .route("/media/{name}", get(klipy_media))
        .with_state(k.clone());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (k, addr, elsewhere)
}

fn klipy_config(k: &KlipyStandIn, addr: SocketAddr, elsewhere: SocketAddr) -> Config {
    Config {
        // Both local servers may be reached, so only the media-host rule keeps a redirect home.
        link_preview_allow: vec![addr, elsewhere],
        ..with_gifs(GifConfig {
            provider: Some(ProviderKind::Klipy),
            api_key: Some(KEY.into()),
            locale: Some("us".into()),
            klipy_api: format!("{}/api/v1", k.base),
            klipy_media: vec![k.base.clone()],
            ..GifConfig::default()
        })
    }
}

#[tokio::test]
async fn the_klipy_client_asks_as_documented_and_reads_the_answers() {
    let (k, addr, elsewhere) = start_klipy().await;
    let app = app(klipy_config(&k, addr, elsewhere.addr)).await;
    let tim_id: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'tim'"#)
        .fetch_one(&app.pool)
        .await
        .unwrap();
    let (_, status) = get_json(&app.base, &app.tim, "/api/gifs").await;
    assert_eq!(
        status,
        json!({ "enabled": true, "provider": "KLIPY", "shareUrl": "https://klipy.com/gifs/" })
    );

    let (status, page) = get_json(&app.base, &app.tim, "/api/gifs/trending").await;
    assert_eq!(status, StatusCode::OK);
    let trending = &k.calls("gifs/trending")[0];
    assert_eq!(
        (trending.method.as_str(), trending.path.as_str()),
        ("GET", format!("/api/v1/{KEY}/gifs/trending").as_str())
    );
    let customer = trending.query["customer_id"].clone();
    assert_eq!(customer.len(), 32);
    assert!(!customer.contains(&tim_id[..8]), "a hash, never the id");
    let expected: HashMap<String, String> = [
        ("page", "1"),
        ("per_page", "24"),
        ("customer_id", customer.as_str()),
        ("content_filter", "low"),
        ("format_filter", "webp,mp4,jpg"),
        ("locale", "us"),
    ]
    .into_iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect();
    assert_eq!(trending.query, expected);

    // In KLIPY's order; the ad, and a GIF whose media aren't on KLIPY's hosts, can't be shown.
    let ids: Vec<&str> = page["gifs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        ["hello-hi-662", "goes-away", "too-big", "thumbs-up-12"]
    );
    assert_eq!(page["next"], 2);
    let hello = &page["gifs"][0];
    assert_eq!(
        (&hello["title"], &hello["url"]),
        (
            &json!("Hello"),
            &json!("https://klipy.com/gifs/hello-hi-662")
        )
    );
    assert_eq!(
        (&hello["preview"]["width"], &hello["preview"]["contentType"]),
        (&json!(220), &json!("image/webp"))
    );
    assert_eq!(
        (&hello["full"]["width"], &hello["full"]["contentType"]),
        (&json!(498), &json!("video/mp4"))
    );
    assert!(
        !page.to_string().contains(&k.base),
        "no KLIPY address reaches the app"
    );
    // Registered as given, exactly.
    let registered: String = sqlx::query_scalar("SELECT url FROM embed_media WHERE id = ?")
        .bind(hello["preview"]["id"].as_str())
        .fetch_one(&app.pool)
        .await
        .unwrap();
    assert_eq!(registered, format!("{}/media/hello-hi-662-sm.webp", k.base));

    // Search: the text as typed (trimmed), the same customer.
    let (_, found) = get_json(
        &app.base,
        &app.tim,
        "/api/gifs/search?q=%20cat%20typing%20&page=2",
    )
    .await;
    let search = &k.calls("gifs/search")[0];
    assert_eq!(
        (search.query["q"].as_str(), search.query["page"].as_str()),
        ("cat typing", "2")
    );
    assert_eq!(search.query["customer_id"], customer);
    assert_eq!(
        (&found["gifs"][0]["title"], &found["next"]),
        (&json!("cat typing"), &Value::Null)
    );

    // Favorites: looked up by slug, in one call.
    for id in ["thumbs-up-12", "gone-1", "hello-hi-662"] {
        send(
            &app.base,
            &app.tim,
            reqwest::Method::POST,
            "/api/me/gif-favorites",
            json!({ "id": id }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let (_, favorites) = get_json(&app.base, &app.tim, "/api/me/gif-favorites").await;
    let items = &k.calls("gifs/items")[0];
    assert_eq!(items.query["slugs"], "hello-hi-662,gone-1,thumbs-up-12");
    let shown: Vec<&str> = favorites["gifs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        shown,
        ["hello-hi-662", "thumbs-up-12"],
        "one KLIPY no longer has isn't shown"
    );

    // Share: looked up, then the share trigger with the customer and the search.
    let (_, shared) = send(
        &app.base,
        &app.tim,
        reqwest::Method::POST,
        "/api/gifs/share",
        json!({ "id": "hello-hi-662", "q": "hello" }),
    )
    .await;
    assert_eq!(shared["url"], "https://klipy.com/gifs/hello-hi-662");
    for _ in 0..50 {
        if !k.calls("gifs/share/hello-hi-662").is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let share = &k.calls("gifs/share/hello-hi-662")[0];
    assert_eq!(
        (share.method.as_str(), &share.body),
        ("POST", &json!({ "customer_id": customer, "q": "hello" }))
    );
    // And the link unfurls through the API (KLIPY's pages are never fetched).
    let embed = get_json(
        &app.base,
        &app.tim,
        "/api/link-preview?url=https://klipy.com/gifs/thumbs-up-12",
    )
    .await
    .1;
    assert_eq!(
        (&embed["kind"], &embed["provider"]["name"]),
        (&json!("gifv"), &json!("KLIPY"))
    );

    // Media: fetched for the request, streamed through as KLIPY named it, ranges passed along.
    let res = media(&app.base, hello["preview"]["id"].as_str().unwrap(), None).await;
    assert_eq!(
        (
            res.status(),
            res.headers()["content-type"].to_str().unwrap()
        ),
        (StatusCode::OK, "image/webp")
    );
    assert_eq!(&res.bytes().await.unwrap()[8..12], b"WEBP");
    let res = media(
        &app.base,
        hello["full"]["id"].as_str().unwrap(),
        Some("bytes=0-1"),
    )
    .await;
    assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(res.headers()["content-range"], "bytes 0-1/4096");
    // A redirect off KLIPY's media hosts is refused; one over the size limit isn't served.
    let away = page["gifs"][1]["preview"]["id"].as_str().unwrap();
    assert_eq!(
        media(&app.base, away, None).await.status(),
        StatusCode::BAD_GATEWAY
    );
    assert_eq!(elsewhere.count(), 0, "the redirect wasn't followed");
    let huge = page["gifs"][2]["full"]["id"].as_str().unwrap();
    assert_eq!(
        media(&app.base, huge, Some("bytes=0-1")).await.status(),
        StatusCode::BAD_GATEWAY
    );
    // Nothing is kept on disk.
    let kept = std::fs::read_dir(format!("{}/embed-media", common::UPLOAD_DIR))
        .map(|dir| {
            dir.filter_map(Result::ok)
                .filter(|e| {
                    e.file_name()
                        .to_string_lossy()
                        .starts_with(hello["preview"]["id"].as_str().unwrap())
                })
                .count()
        })
        .unwrap_or(0);
    assert_eq!(kept, 0);

    assert!(!logged().contains(KEY), "the key is never logged");
}

#[tokio::test]
async fn klipys_key_never_reaches_an_error_or_a_log_line() {
    let (k, addr, elsewhere) = start_klipy().await;
    let up = app(klipy_config(&k, addr, elsewhere.addr)).await;

    *k.mode.lock().unwrap() = "unauthorized";
    let (status, body) = get_json(&up.base, &up.tim, "/api/gifs/trending").await;
    assert_eq!(
        (status, &body["error"]),
        (
            StatusCode::BAD_GATEWAY,
            &json!("GIFs aren't working: the server's key was refused")
        )
    );
    *k.mode.lock().unwrap() = "garbage";
    let (status, body) = get_json(&up.base, &up.tim, "/api/gifs/search?q=cat").await;
    assert_eq!(
        (status, &body["error"]),
        (
            StatusCode::BAD_GATEWAY,
            &json!("GIFs aren't available right now")
        )
    );

    // KLIPY unreachable: reqwest's own errors name the address, key and all.
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let mut config = klipy_config(&k, addr, elsewhere.addr);
    config.gifs.klipy_api = format!("http://{closed}/api/v1");
    let down = app(config).await;
    let (status, body) = get_json(&down.base, &down.tim, "/api/gifs/search?q=dog").await;
    assert_eq!(
        (status, &body["error"]),
        (
            StatusCode::BAD_GATEWAY,
            &json!("GIFs aren't available right now")
        )
    );

    let logged = logged();
    for line in [
        "KLIPY trending: the app key was refused (401 Unauthorized)",
        "KLIPY search: unreadable answer",
        "KLIPY search: error sending request",
    ] {
        assert!(logged.contains(line), "logged {line:?} in:\n{logged}");
    }
    assert!(!logged.contains(KEY), "the key was logged:\n{logged}");
    assert!(!body.to_string().contains(KEY));
}

#[tokio::test]
async fn identical_look_ups_under_way_share_one_call() {
    let (k, addr, elsewhere) = start_klipy().await;
    let app = app(klipy_config(&k, addr, elsewhere.addr)).await;
    // KLIPY takes 400 ms over this one, so the four asked together overlap.
    let asks = (0..4).map(|_| get_json(&app.base, &app.tim, "/api/gifs/search?q=slow"));
    let answers = futures::future::join_all(asks).await;
    assert!(answers
        .iter()
        .all(|(status, body)| *status == StatusCode::OK && body["gifs"][0]["title"] == "slow"));
    assert_eq!(k.calls("gifs/search").len(), 1);
    // Nothing is kept once it is done: the next one asks again.
    get_json(&app.base, &app.tim, "/api/gifs/search?q=slow").await;
    assert_eq!(k.calls("gifs/search").len(), 2);
}
