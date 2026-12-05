//! Link embeds end to end, against a local site standing in for the web: page
//! metadata, oEmbed discovery, the media proxy, providers, the private-network
//! block on every redirect, caching, and embeds arriving on messages.

mod common;

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::Router;
use common::ws_helpers::{drain_messages, recv_json, send_json, start_server_with, ws_connect};
use flux_server::embeds::Endpoints;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/embeds");

fn fixture(name: &str) -> String {
    std::fs::read_to_string(format!("{FIXTURES}/{name}")).unwrap()
}

/// A PNG signature and header for a `width` x `height` image (no pixels; the
/// proxy only reads the header).
fn png(width: u32, height: u32) -> Vec<u8> {
    let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&width.to_be_bytes());
    png.extend_from_slice(&height.to_be_bytes());
    png.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
    png
}

fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = ((body.len() + 8) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    out
}

/// A real 2400x1600 photo-like JPEG (gradients and grain), made once.
fn big_photo() -> &'static [u8] {
    static PHOTO: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    PHOTO.get_or_init(|| {
        let image = image::RgbImage::from_fn(2400, 1600, |x, y| {
            let grain = ((x * 7919 + y * 104_729) % 29) as u8;
            image::Rgb([
                (x * 255 / 2400) as u8 ^ grain,
                (y * 255 / 1600) as u8,
                ((x / 3 + y / 5) % 256) as u8,
            ])
        });
        let mut out = Vec::new();
        jpeg_encoder::Encoder::new(&mut out, 92)
            .encode(image.as_raw(), 2400, 1600, jpeg_encoder::ColorType::Rgb)
            .unwrap();
        out
    })
}

/// A real 1200x1200 PNG, see-through around a disc.
fn logo() -> Vec<u8> {
    let image = image::RgbaImage::from_fn(1200, 1200, |x, y| {
        let (dx, dy) = (x as i64 - 600, y as i64 - 600);
        let inside = dx * dx + dy * dy < 500 * 500;
        image::Rgba([
            (x % 256) as u8,
            (y % 256) as u8,
            90,
            if inside { 255 } else { 0 },
        ])
    });
    let mut out = Vec::new();
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .unwrap();
    out
}

/// An MP4 header with one 640x360 video track, padded to 4 KB.
fn mp4() -> Vec<u8> {
    let mut tkhd = vec![0u8; 76];
    tkhd.extend_from_slice(&(640u32 << 16).to_be_bytes());
    tkhd.extend_from_slice(&(360u32 << 16).to_be_bytes());
    let moov = mp4_box(b"moov", &mp4_box(b"trak", &mp4_box(b"tkhd", &tkhd)));
    let mut file = [mp4_box(b"ftyp", b"isom\0\0\x02\0"), moov].concat();
    file.resize(4096, 0);
    file
}

#[derive(Clone)]
struct Site {
    base: String,
    secret: String,
    hits: Arc<Mutex<HashMap<String, usize>>>,
}

impl Site {
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    fn hits(&self, path: &str) -> usize {
        self.hits.lock().unwrap().get(path).copied().unwrap_or(0)
    }
}

async fn serve(router: Router) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    addr
}

/// The stand-in web, plus a "secret" server on another port that nothing may reach.
async fn start_site() -> (Site, SocketAddr) {
    let hits: Arc<Mutex<HashMap<String, usize>>> = Arc::default();

    let secret_hits = hits.clone();
    let secret = serve(Router::new().fallback(move |uri: axum::http::Uri| {
        let hits = secret_hits.clone();
        async move {
            *hits
                .lock()
                .unwrap()
                .entry(format!("secret{}", uri.path()))
                .or_default() += 1;
            Html(r#"<meta property="og:title" content="internal admin page">"#)
        }
    }))
    .await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let site = Site {
        base: format!("http://{addr}"),
        secret: format!("http://127.0.0.1:{}", secret.port()),
        hits,
    };
    let router = Router::new()
        .route("/article", get(|| async { Html(fixture("article.html")) }))
        .route("/img/bridge-1200.jpg", get(|| async { ([(header::CONTENT_TYPE, "image/jpeg")], png(1200, 630)) }))
        .route("/icons/icon-48.png", get(|| async { ([(header::CONTENT_TYPE, "image/png")], png(48, 48)) }))
        .route("/summary", get(|site: State<Site>| async move {
            Html(fixture("summary.html").replace("https://blog.example.org", &site.base))
        }))
        .route("/avatar.png", get(|| async { png(400, 400) }))
        .route("/photo-page", get(|site: State<Site>| async move {
            Html(format!(
                r#"<title>Photo page</title><link rel="alternate" type="application/json+oembed" href="{}/oembed.json?u=1&amp;f=json">"#,
                site.base
            ))
        }))
        .route("/oembed.json", get(|site: State<Site>| async move {
            fixture("oembed_photo.json").replace("https://photos.example.com/full/9.jpg", &format!("{}/photo.png", site.base))
        }))
        .route("/photo.png", get(|| async { png(2048, 1365) }))
        .route("/image.png", get(|| async { ([(header::CONTENT_TYPE, "image/png")], png(800, 600)) }))
        .route("/big-photo.jpg", get(|site: State<Site>| async move {
            *site.hits.lock().unwrap().entry("/big-photo.jpg".into()).or_default() += 1;
            ([(header::CONTENT_TYPE, "image/jpeg")], big_photo())
        }))
        .route("/logo.png", get(|| async { ([(header::CONTENT_TYPE, "image/png")], logo()) }))
        .route("/clip.mp4", get(clip))
        .route("/counted", get(|site: State<Site>| async move {
            *site.hits.lock().unwrap().entry("/counted".into()).or_default() += 1;
            tokio::time::sleep(Duration::from_millis(150)).await;
            Html(r#"<meta property="og:title" content="Counted"><meta property="og:description" content="Fetched once.">"#)
        }))
        .route("/svg-page", get(|site: State<Site>| async move {
            Html(format!(
                r#"<meta property="og:title" content="Vector"><meta name="twitter:card" content="summary_large_image"><meta property="og:image" content="{}/evil.svg">"#,
                site.base
            ))
        }))
        .route("/evil.svg", get(|| async {
            ([(header::CONTENT_TYPE, "image/png")], r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#)
        }))
        .route("/private-image", get(|site: State<Site>| async move {
            Html(format!(
                r#"<meta property="og:title" content="Has a private image"><meta property="og:image" content="{}/secret.png">"#,
                site.secret
            ))
        }))
        .route("/redirect-private", get(|| async { Redirect::temporary("http://10.255.255.1/admin") }))
        .route("/redirect-metadata", get(|| async { Redirect::temporary("http://169.254.169.254/latest/meta-data/") }))
        .route("/redirect-other-port", get(|site: State<Site>| async move { Redirect::temporary(&format!("{}/secret", site.secret)) }))
        .route("/redirect-localhost", get(|site: State<Site>| async move {
            Redirect::temporary(&site.secret.replace("127.0.0.1", "localhost"))
        }))
        .route("/redirect-chain", get(|| async { Redirect::temporary("/redirect-other-port") }))
        .route("/meta-refresh-private", get(|site: State<Site>| async move {
            Html(format!(r#"<meta http-equiv="refresh" content="0;url={}/secret">"#, site.secret))
        }))
        .route("/meta-refresh", get(|| async { Html(r#"<meta http-equiv="refresh" content="0; url=/article">"#) }))
        .route("/huge", get(|| async {
            let mut page = String::from(r#"<head><meta property="og:title" content="Big page"><meta property="og:description" content="Metadata first."></head><body>"#);
            page.push_str(&"<p>filler</p>".repeat(300_000));
            Html(page)
        }))
        .route("/latin1", get(|| async {
            let body: Vec<u8> = b"<meta charset=\"iso-8859-1\"><title>Caf\xe9 cr\xe8me</title><meta name=description content=\"Na\xefve.\">".to_vec();
            ([(header::CONTENT_TYPE, "text/html")], body)
        }))
        .route("/not-found", get(|| async { (StatusCode::NOT_FOUND, Html("<title>Not found</title>")) }))
        .route("/yt/oembed", get(|| async { fixture("youtube_oembed.json") }))
        .route("/yt/vi/{id}/{file}", get(|Path((_, file)): Path<(String, String)>| async move {
            if file == "hqdefault.jpg" {
                png(480, 360).into_response()
            } else {
                StatusCode::NOT_FOUND.into_response()
            }
        }))
        .route("/fx/{handle}/status/{id}", get(|site: State<Site>| async move {
            fixture("fxtwitter_photo.json").replace("https://pbs.twimg.com", &format!("{}/twimg", site.base))
        }))
        .route("/twimg/{*path}", get(|| async { png(1920, 1080) }))
        .route("/gh/repos/{owner}/{repo}", get(|site: State<Site>| async move {
            fixture("github_repo.json").replace("https://avatars.githubusercontent.com", &format!("{}/avatars", site.base))
        }))
        .route("/avatars/{*path}", get(|| async { png(460, 460) }))
        .with_state(site.clone());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (site, addr)
}

/// Serves the 4 KB clip, honouring `Range: bytes=a-b`.
async fn clip(headers: HeaderMap) -> Response {
    let file = mp4();
    let range = headers
        .get(header::RANGE)
        .and_then(|r| r.to_str().ok())
        .and_then(|r| r.strip_prefix("bytes="))
        .and_then(|r| r.split_once('-'))
        .and_then(|(a, b)| {
            Some((
                a.parse::<usize>().ok()?,
                b.parse::<usize>().ok().unwrap_or(file.len() - 1),
            ))
        });
    match range {
        Some((start, end)) => {
            let end = end.min(file.len() - 1);
            (
                StatusCode::PARTIAL_CONTENT,
                [
                    (header::CONTENT_TYPE, "video/mp4".to_string()),
                    (
                        header::CONTENT_RANGE,
                        format!("bytes {start}-{end}/{}", file.len()),
                    ),
                    (header::ACCEPT_RANGES, "bytes".to_string()),
                ],
                file[start..=end].to_vec(),
            )
                .into_response()
        }
        None => ([(header::CONTENT_TYPE, "video/mp4")], file).into_response(),
    }
}

/// The app, allowed to reach the stand-in web (and nothing else private).
async fn start_app(site: &Site, site_addr: SocketAddr) -> (String, sqlx::SqlitePool, String) {
    let config = flux_server::config::Config {
        link_preview_allow: vec![site_addr],
        link_preview_endpoints: Endpoints {
            youtube_oembed: site.url("/yt/oembed"),
            youtube_thumbnails: site.url("/yt/vi"),
            fxtwitter: site.url("/fx"),
            github_api: site.url("/gh"),
            ..Endpoints::default()
        },
        ..common::test_config()
    };
    let (base, pool) = start_server_with(config).await;
    let (_, token) = common::create_test_user(&pool, "alice").await;
    (base, pool, token)
}

async fn preview(base: &str, token: &str, url: &str) -> Value {
    let client = reqwest::Client::new();
    let res = client
        .get(format!("{base}/api/link-preview"))
        .query(&[("url", url)])
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    res.json().await.unwrap()
}

#[tokio::test]
async fn articles_get_text_color_and_proxied_measured_images() {
    let (site, addr) = start_site().await;
    let (base, _pool, token) = start_app(&site, addr).await;

    let embed = preview(&base, &token, &site.url("/article")).await;
    assert_eq!(embed["kind"], "article");
    assert_eq!(embed["url"], site.url("/article"));
    assert_eq!(
        embed["title"],
        "Volunteers rebuild the old harbour bridge, plank by plank"
    );
    assert_eq!(embed["provider"]["name"], "The Example Times");
    assert_eq!(embed["author"]["name"], "Ines Calder");
    assert_eq!(embed["color"], "#0a3d62");
    let image = &embed["images"][0];
    assert_eq!(
        (image["width"].as_u64(), image["height"].as_u64()),
        (Some(1200), Some(630))
    );
    assert_eq!(
        image["contentType"], "image/png",
        "measured from the bytes, not the header"
    );
    assert_eq!(image["url"], site.url("/img/bridge-1200.jpg"));
    assert_eq!(embed["provider"]["icon"]["width"], 48);

    // The client loads the image from Flux, not from the site.
    let res = reqwest::get(format!(
        "{base}/api/embed-media/{}",
        image["id"].as_str().unwrap()
    ))
    .await
    .unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["content-type"], "image/png");
    assert_eq!(res.headers()["x-content-type-options"], "nosniff");
    assert!(res.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("sandbox"));
    assert_eq!(res.bytes().await.unwrap().to_vec(), png(1200, 630));

    let res = reqwest::get(format!("{base}/api/embed-media/doesnotexist"))
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
    let res = reqwest::get(format!("{base}/api/embed-media/..%2F..%2Fetc%2Fpasswd"))
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
}

#[tokio::test]
async fn summary_cards_get_a_thumbnail_and_oembed_is_discovered() {
    let (site, addr) = start_site().await;
    let (base, _pool, token) = start_app(&site, addr).await;

    let embed = preview(&base, &token, &site.url("/summary")).await;
    assert_eq!(embed["kind"], "link");
    assert!(embed.get("images").is_none());
    assert_eq!(embed["thumbnail"]["width"], 400);

    let embed = preview(&base, &token, &site.url("/photo-page")).await;
    assert_eq!(embed["title"], "Harbour at dawn");
    assert_eq!(embed["author"]["name"], "Ines Calder");
    assert_eq!(embed["provider"]["name"], "Example Photos");
    assert_eq!(embed["images"][0]["width"], 2048);
    assert_eq!(embed["images"][0]["height"], 1365);
}

#[tokio::test]
async fn direct_media_links_embed_as_media() {
    let (site, addr) = start_site().await;
    let (base, _pool, token) = start_app(&site, addr).await;

    let embed = preview(&base, &token, &site.url("/image.png")).await;
    assert_eq!(embed["kind"], "image");
    assert_eq!(embed["images"][0]["width"], 800);
    assert!(embed.get("title").is_none());

    let embed = preview(&base, &token, &site.url("/clip.mp4")).await;
    assert_eq!(embed["kind"], "video");
    let video = &embed["video"];
    assert_eq!(
        (video["width"].as_u64(), video["height"].as_u64()),
        (Some(640), Some(360))
    );
    assert_eq!(video["contentType"], "video/mp4");

    // Streams through the proxy, ranges and all.
    let res = reqwest::Client::new()
        .get(format!(
            "{base}/api/embed-media/{}",
            video["id"].as_str().unwrap()
        ))
        .header("Range", "bytes=0-99")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.headers()["content-range"], "bytes 0-99/4096");
    assert_eq!(res.headers()["content-type"], "video/mp4");
    assert_eq!(res.bytes().await.unwrap().len(), 100);
}

async fn embed_image(base: &str, id: &str, width: Option<&str>) -> reqwest::Response {
    let mut url = format!("{base}/api/embed-media/{id}");
    if let Some(width) = width {
        url = format!("{url}?w={width}");
    }
    reqwest::get(url).await.unwrap()
}

/// The response's image: its type, pixel size and bytes.
async fn served(res: reqwest::Response) -> (String, (u32, u32), Vec<u8>) {
    assert_eq!(res.status(), 200);
    assert_eq!(res.headers()["x-content-type-options"], "nosniff");
    let content_type = res.headers()["content-type"].to_str().unwrap().to_string();
    let bytes = res.bytes().await.unwrap().to_vec();
    let size = image::load_from_memory(&bytes).unwrap();
    (content_type, (size.width(), size.height()), bytes)
}

#[tokio::test]
async fn images_are_served_at_the_size_they_are_shown() {
    let (site, addr) = start_site().await;
    let (base, _pool, token) = start_app(&site, addr).await;

    let embed = preview(&base, &token, &site.url("/big-photo.jpg")).await;
    let photo = &embed["images"][0];
    assert_eq!(
        (photo["width"].as_u64(), photo["height"].as_u64()),
        (Some(2400), Some(1600))
    );
    let id = photo["id"].as_str().unwrap();

    // Rounded up to a served width, scaled down and re-encoded.
    let (content_type, size, chat) = served(embed_image(&base, id, Some("800")).await).await;
    assert_eq!(content_type, "image/jpeg");
    assert_eq!(size, (840, 560));
    assert!(chat.len() * 4 < big_photo().len(), "{} bytes", chat.len());
    let (_, size, thumb) = served(embed_image(&base, id, Some("100")).await).await;
    assert_eq!(size, (160, 107));
    assert!(thumb.len() < chat.len());

    // Clients from before widths get the in-chat size.
    let (_, _, default) = served(embed_image(&base, id, None).await).await;
    assert_eq!(default, chat);
    // Never scaled up: wider than the photo, it's the photo.
    let (_, size, full) = served(embed_image(&base, id, Some("5000")).await).await;
    assert_eq!(size, (2400, 1600));
    assert_eq!(full, big_photo());

    // Made once and kept: viewers asking at once get the same copy, and it
    // outlives the original on disk.
    let copies =
        futures::future::join_all((0..4).map(|_| embed_image(&base, id, Some("320")))).await;
    let mut first = None;
    for res in copies {
        let (_, size, bytes) = served(res).await;
        assert_eq!(size, (320, 213));
        assert_eq!(first.get_or_insert_with(|| bytes.clone()), &bytes);
    }
    let dir = std::path::Path::new(common::UPLOAD_DIR).join("embed-media");
    assert!(dir.join(format!("{id}.w320")).exists());
    std::fs::remove_file(dir.join(id)).unwrap();
    let (_, _, again) = served(embed_image(&base, id, Some("320")).await).await;
    assert_eq!(Some(again), first);
    assert_eq!(site.hits("/big-photo.jpg"), 1);
    // A width not made yet fetches the original again.
    let (_, size, _) = served(embed_image(&base, id, Some("1280")).await).await;
    assert_eq!(size, (1280, 853));
    assert_eq!(site.hits("/big-photo.jpg"), 2);

    // Transparency stays.
    let embed = preview(&base, &token, &site.url("/logo.png")).await;
    let logo_id = embed["images"][0]["id"].as_str().unwrap();
    let (content_type, size, bytes) = served(embed_image(&base, logo_id, Some("160")).await).await;
    assert_eq!(content_type, "image/png");
    assert_eq!(size, (160, 160));
    let pixels = image::load_from_memory(&bytes).unwrap().to_rgba8();
    assert_eq!(pixels.get_pixel(0, 0)[3], 0);
    assert_eq!(pixels.get_pixel(80, 80)[3], 255);

    let res = embed_image(&base, id, Some("wide")).await;
    assert_eq!(res.status(), 400);
}

#[tokio::test]
async fn every_redirect_is_checked_against_the_private_network_block() {
    let (site, addr) = start_site().await;
    let (base, _pool, token) = start_app(&site, addr).await;

    for path in [
        "/redirect-private",
        "/redirect-metadata",
        "/redirect-other-port",
        "/redirect-localhost",
        "/redirect-chain",
        "/meta-refresh-private",
    ] {
        let embed = preview(&base, &token, &site.url(path)).await;
        assert_eq!(embed, Value::Null, "{path} must not unfurl");
    }
    // Straight at the internal server, too.
    assert_eq!(
        preview(&base, &token, &format!("{}/secret", site.secret)).await,
        Value::Null
    );
    for url in [
        "http://127.0.0.1:3001/api/health",
        "http://[::1]/",
        "http://169.254.169.254/",
        "file:///etc/passwd",
    ] {
        assert_eq!(
            preview(&base, &token, url).await,
            Value::Null,
            "{url} must not unfurl"
        );
    }

    // An image on a private address is dropped; the rest of the embed stays.
    let embed = preview(&base, &token, &site.url("/private-image")).await;
    assert_eq!(embed["title"], "Has a private image");
    assert!(embed.get("thumbnail").is_none() && embed.get("images").is_none());

    let reached: usize = site
        .hits
        .lock()
        .unwrap()
        .iter()
        .filter(|(k, _)| k.starts_with("secret"))
        .map(|(_, n)| n)
        .sum();
    assert_eq!(reached, 0, "the internal server was reached");

    // A meta refresh to a public page is followed.
    let embed = preview(&base, &token, &site.url("/meta-refresh")).await;
    assert_eq!(embed["kind"], "article");
}

#[tokio::test]
async fn untrusted_pages_are_contained() {
    let (site, addr) = start_site().await;
    let (base, _pool, token) = start_app(&site, addr).await;

    // SVG (which could carry script) is never proxied, whatever the header says.
    let embed = preview(&base, &token, &site.url("/svg-page")).await;
    assert_eq!(embed["title"], "Vector");
    assert!(embed.get("images").is_none());

    // Only the first megabyte is read.
    let embed = preview(&base, &token, &site.url("/huge")).await;
    assert_eq!(embed["title"], "Big page");

    // Other encodings are decoded.
    let embed = preview(&base, &token, &site.url("/latin1")).await;
    assert_eq!(embed["title"], "Café crème");
    assert_eq!(embed["description"], "Naïve.");

    assert_eq!(
        preview(&base, &token, &site.url("/not-found")).await,
        Value::Null
    );
}

#[tokio::test]
async fn results_are_cached_and_concurrent_requests_share_a_fetch() {
    let (site, addr) = start_site().await;
    let (base, pool, token) = start_app(&site, addr).await;
    let url = site.url("/counted");

    let all = futures::future::join_all((0..5).map(|_| preview(&base, &token, &url))).await;
    assert!(all.iter().all(|e| e["title"] == "Counted"));
    assert_eq!(
        site.hits("/counted"),
        1,
        "concurrent requests share one fetch"
    );

    preview(&base, &token, &url).await;
    assert_eq!(site.hits("/counted"), 1, "served from the cache");

    let stale = (chrono::Utc::now() - chrono::Duration::hours(25)).to_rfc3339();
    sqlx::query("UPDATE link_previews SET fetched_at = ? WHERE url = ?")
        .bind(stale)
        .bind(&url)
        .execute(&pool)
        .await
        .unwrap();
    preview(&base, &token, &url).await;
    assert_eq!(site.hits("/counted"), 2, "fetched again once stale");

    // Rows cached before embeds existed are fetched again.
    sqlx::query("UPDATE link_previews SET data = NULL WHERE url = ?")
        .bind(&url)
        .execute(&pool)
        .await
        .unwrap();
    preview(&base, &token, &url).await;
    assert_eq!(site.hits("/counted"), 3);
}

#[tokio::test]
async fn providers_youtube_x_and_github() {
    let (site, addr) = start_site().await;
    let (base, _pool, token) = start_app(&site, addr).await;

    let embed = preview(
        &base,
        &token,
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43",
    )
    .await;
    assert_eq!(embed["kind"], "video");
    assert_eq!(embed["provider"]["name"], "YouTube");
    assert_eq!(embed["author"]["name"], "Rick Astley");
    assert_eq!(embed["player"]["kind"], "youtube");
    assert_eq!(
        embed["player"]["src"],
        "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&start=43"
    );
    // maxresdefault is missing here, so the next size down.
    assert_eq!(embed["images"][0]["width"], 480);

    let embed = preview(
        &base,
        &token,
        "https://x.com/TheEllenShow/status/440322224407314432",
    )
    .await;
    assert_eq!(embed["kind"], "rich");
    assert!(embed.get("provider").is_none(), "the footer names X");
    assert_eq!(embed["footer"]["text"], "X");
    assert!(embed["author"]["name"]
        .as_str()
        .unwrap()
        .contains("(@TheEllenShow)"));
    assert_eq!(embed["images"][0]["width"], 1920);
    assert!(embed["timestamp"].is_string());

    let embed = preview(&base, &token, "https://github.com/tauri-apps/tauri").await;
    assert_eq!(embed["title"], "tauri-apps/tauri");
    assert_eq!(embed["author"]["icon"]["width"], 460);
    assert_eq!(embed["fields"][0]["name"], "Stars");
}

#[tokio::test]
async fn channel_messages_get_their_embeds_over_the_gateway() {
    let (site, addr) = start_site().await;
    let (base, pool, token) = start_app(&site, addr).await;
    let user_id: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'alice'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    let (_, bob_token) = common::create_test_user(&pool, "bob").await;
    let server_id = common::create_test_server(&pool, &user_id, "S").await;
    let bob_id: String = sqlx::query_scalar(r#"SELECT id FROM "user" WHERE username = 'bob'"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    common::add_member(&pool, &bob_id, &server_id, "member").await;
    let channel_id = common::create_text_channel(&pool, &server_id, "links").await;

    let mut ws = ws_connect(&base, &token).await;
    let mut bob = ws_connect(&base, &bob_token).await;
    drain_messages(&mut ws).await;
    drain_messages(&mut bob).await;
    for socket in [&mut ws, &mut bob] {
        send_json(
            socket,
            &json!({"type": "join_channel", "channelId": channel_id}),
        )
        .await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;

    let content = format!(
        "read this {} and <{}> but not `{}`",
        site.url("/article"),
        site.url("/summary"),
        site.url("/image.png")
    );
    send_json(
        &mut ws,
        &json!({"type": "send_message", "channelId": channel_id, "content": content}),
    )
    .await;

    let message = recv_json(&mut bob).await.unwrap();
    assert_eq!(message["type"], "message");
    assert!(
        message["message"].get("embeds").is_none(),
        "embeds follow the message"
    );
    let message_id = message["message"]["id"].as_str().unwrap().to_string();

    let update = recv_json(&mut bob).await.unwrap();
    assert_eq!(update["type"], "message_embeds");
    assert_eq!(update["messageId"], message_id.as_str());
    let embeds = update["embeds"].as_array().unwrap();
    assert_eq!(
        embeds.len(),
        1,
        "the <suppressed> link and the code are skipped"
    );
    assert_eq!(embeds[0]["kind"], "article");

    // History carries them.
    let page: Value = reqwest::Client::new()
        .get(format!("{base}/api/channels/{channel_id}/messages"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page["items"][0]["embeds"][0]["title"], embeds[0]["title"]);

    // An edit replaces them.
    send_json(&mut ws, &json!({"type": "edit_message", "messageId": message_id, "content": format!("now {}", site.url("/image.png"))})).await;
    assert_eq!(recv_json(&mut bob).await.unwrap()["type"], "message_edit");
    let update = recv_json(&mut bob).await.unwrap();
    assert_eq!(update["type"], "message_embeds");
    assert_eq!(update["embeds"][0]["kind"], "image");

    // Only the author can remove them.
    send_json(
        &mut bob,
        &json!({"type": "suppress_embeds", "messageId": message_id}),
    )
    .await;
    assert_eq!(recv_json(&mut bob).await.unwrap()["type"], "error");
    drain_messages(&mut ws).await;
    send_json(
        &mut ws,
        &json!({"type": "suppress_embeds", "messageId": message_id}),
    )
    .await;
    let update = recv_json(&mut bob).await.unwrap();
    assert_eq!(update["type"], "message_embeds");
    assert_eq!(update["suppressEmbeds"], true);
    assert_eq!(update["embeds"], json!([]));

    // And they stay removed through an edit.
    send_json(
        &mut ws,
        &json!({"type": "edit_message", "messageId": message_id, "content": site.url("/article")}),
    )
    .await;
    assert_eq!(recv_json(&mut bob).await.unwrap()["type"], "message_edit");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(drain_messages(&mut bob)
        .await
        .iter()
        .all(|m| m["type"] != "message_embeds"));
    let (suppressed, stored): (bool, Option<String>) =
        sqlx::query_as("SELECT suppress_embeds, embeds FROM messages WHERE id = ?")
            .bind(&message_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(suppressed);
    assert_eq!(stored, None);
}
