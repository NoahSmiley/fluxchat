//! The live copy (flux_server::live_copy): two servers on this machine, each with a database file of
//! its own, where one copies the other.

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use flux_server::config::Config;
use flux_server::live_copy::{self, log, Ask, FilesTold, Position, Standing};
use flux_server::peers::Peer;
use flux_server::{db, routes, AppState};
use serde_json::{json, Value};
use sqlx::SqlitePool;

const KEY: &str = "the-key-that-two-test-servers-share";

struct Node {
    base: String,
    pool: SqlitePool,
    state: Arc<AppState>,
    dir: PathBuf,
    /// The server and its copying.
    running: Vec<tokio::task::JoinHandle<()>>,
}

impl Node {
    fn uploads(&self) -> &Path {
        Path::new(&self.state.config.upload_dir)
    }

    async fn stop(&mut self) {
        for task in self.running.drain(..) {
            task.abort();
            let _ = task.await;
        }
    }

    async fn get(&self, path: &str) -> reqwest::Response {
        client().get(format!("{}{path}", self.base)).send().await.unwrap()
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

fn peer(id: &str, port: u16) -> Peer {
    Peer { id: id.into(), name: format!("{id}'s"), url: format!("http://127.0.0.1:{port}"), key: KEY.into() }
}

/// A server as main.rs starts one, in `dir`, on `port`, with one other; `main` when it is main.
async fn node(id: &str, port: u16, dir: &Path, other: (&str, u16), main: bool) -> Node {
    let path = dir.join("flux.db").to_string_lossy().to_string();
    let pool = db::connect(&path).await.unwrap();
    log::prepare(&pool, main, main).await.unwrap();
    let config = Config {
        database_path: path,
        upload_dir: dir.join("uploads").to_string_lossy().into(),
        public_url: format!("http://127.0.0.1:{port}"),
        server_id: id.into(),
        server_name: format!("{id}'s"),
        peers: vec![peer(other.0, other.1)],
        main_server: (!main).then(|| other.0.into()),
        yt_dlp: Some("no-yt-dlp-here".into()),
        copy_files_kbps: 0,
        ..common::test_config()
    };
    let state = common::test_state(pool.clone(), config);
    flux_server::music::start(state.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    let app = routes::build_router(state.clone());
    let mut running = vec![tokio::spawn(async move { axum::serve(listener, app).await.unwrap() })];
    if main {
        running.push(tokio::spawn(live_copy::files::fetch_back(state.clone())));
    } else {
        running.push(tokio::spawn(live_copy::follow::follow(state.clone())));
    }
    Node { base: format!("http://127.0.0.1:{port}"), pool, state, dir: dir.into(), running }
}

fn a_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("flux-copy-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Two free ports.
async fn ports() -> (u16, u16) {
    let bind = || tokio::net::TcpListener::bind("127.0.0.1:0");
    let (a, b) = (bind().await.unwrap(), bind().await.unwrap());
    (a.local_addr().unwrap().port(), b.local_addr().unwrap().port())
}

/// Every copied table's rows, exactly as SQLite holds them.
async fn dump(pool: &SqlitePool) -> Vec<(String, Vec<String>)> {
    let mut db = pool.acquire().await.unwrap();
    let mut all = Vec::new();
    for table in live_copy::copied(&mut db).await.unwrap().tables {
        let columns: Vec<String> = table.columns.iter().map(|c| format!("quote(\"{c}\")")).collect();
        let sql = format!("SELECT {} FROM \"{}\" ORDER BY 1", columns.join(" || '|' || "), table.name);
        all.push((table.name, sqlx::query_scalar(&sql).fetch_all(&mut *db).await.unwrap()));
    }
    all
}

async fn eventually<F: std::future::Future<Output = bool>>(what: &str, mut check: impl FnMut() -> F) {
    for _ in 0..200 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never: {what}");
}

async fn same(main: &Node, copy: &Node) {
    eventually("the copy is as main", || async { dump(&main.pool).await == dump(&copy.pool).await }).await;
}

async fn run(pool: &SqlitePool, sql: &str) {
    sqlx::raw_sql(sql).execute(pool).await.unwrap_or_else(|e| panic!("{sql}: {e}"));
}

async fn found(pool: &SqlitePool, word: &str) -> Vec<String> {
    sqlx::query_scalar("SELECT message_id FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid")
        .bind(word)
        .fetch_all(pool)
        .await
        .unwrap()
}

async fn say(pool: &SqlitePool, id: &str, channel: &str, sender: &str, text: &str) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, '2026-12-27')")
        .bind(id).bind(channel).bind(sender).bind(text).execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES (?, ?)").bind(id).bind(text).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

/// Main with a little community in it: its owner's id and token, the community and a text channel.
struct Home {
    main: Node,
    owner: (String, String),
    server: String,
    channel: String,
    ports: (u16, u16),
}

async fn home() -> Home {
    let ports = ports().await;
    let main = node("noah", ports.0, &a_dir(), ("trevor", ports.1), true).await;
    let owner = common::create_test_user(&main.pool, "owner").await;
    let server = common::create_test_server(&main.pool, &owner.0, "Home").await;
    let channel = common::create_text_channel(&main.pool, &server, "talk").await;
    Home { main, owner, server, channel, ports }
}

impl Home {
    async fn copy_in(&self, dir: &Path) -> Node {
        node("trevor", self.ports.1, dir, ("noah", self.ports.0), false).await
    }

    async fn upload(&self, name: &str, mime: &str, bytes: Vec<u8>) -> String {
        let part = reqwest_part(name, mime, &bytes);
        let answer: Value = client()
            .post(format!("{}/api/upload", self.main.base))
            .bearer_auth(&self.owner.1)
            .header("content-type", "multipart/form-data; boundary=XX")
            .body(part)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        answer["id"].as_str().unwrap_or_else(|| panic!("{answer}")).to_string()
    }

    async fn patch(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let answer = client().patch(format!("{}/api{path}", self.main.base)).bearer_auth(&self.owner.1).json(&body).send().await.unwrap();
        (answer.status(), answer.json().await.unwrap())
    }

    async fn file_servers(&self) -> Value {
        let answer = client().get(format!("{}/api/files/servers", self.main.base)).bearer_auth(&self.owner.1).send().await.unwrap();
        answer.json().await.unwrap()
    }
}

fn reqwest_part(name: &str, mime: &str, bytes: &[u8]) -> Vec<u8> {
    let head = format!("--XX\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n");
    [head.as_bytes(), bytes, b"\r\n--XX--\r\n"].concat()
}

#[tokio::test]
async fn everything_main_has_and_every_change_reaches_the_copy() {
    let home = home().await;
    let (pool, owner, channel) = (&home.main.pool, &home.owner.0, &home.channel);
    say(pool, "m1", channel, owner, "first words").await;
    say(pool, "m2", channel, owner, "second words").await;
    let copy = home.copy_in(&a_dir()).await;
    same(&home.main, &copy).await;
    assert_eq!(found(&copy.pool, "words").await, ["m1", "m2"]);

    // Added, changed, and taken away with all that hangs on it.
    let (maya, _) = common::create_test_user(pool, "maya").await;
    let (tim, _) = common::create_test_user(pool, "tim").await;
    common::add_member(pool, &maya, &home.server, "member").await;
    let attic = common::create_text_channel(pool, &home.server, "attic").await;
    say(pool, "m3", &attic, owner, "third words").await;
    run(pool, "INSERT INTO reactions VALUES ('r1', 'm1', (SELECT id FROM \"user\" WHERE username = 'maya'), ':)', 'now')").await;
    same(&home.main, &copy).await;
    assert_eq!(found(&copy.pool, "words").await, ["m1", "m2", "m3"]);
    db::delete_channel(pool, &attic).await.unwrap();
    // A pin leaves a message its place in the search, an edit doesn't.
    run(pool, "UPDATE messages SET pinned_at = 'now' WHERE id = 'm1'").await;
    same(&home.main, &copy).await;
    assert_eq!(found(&copy.pool, "words").await, ["m1", "m2"]);
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("UPDATE messages SET content = 'other words' WHERE id = 'm1'").execute(&mut *tx).await.unwrap();
    db::unindex_message(&mut tx, "m1").await.unwrap();
    sqlx::query("INSERT INTO messages_fts (message_id, plaintext) VALUES ('m1', 'other words')").execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    same(&home.main, &copy).await;
    assert_eq!(found(&copy.pool, "words").await, ["m2", "m1"]);
    assert!(found(&copy.pool, "first").await.is_empty());

    // Two people trade names: each is unique all along.
    let mut tx = pool.begin().await.unwrap();
    for (name, id) in [("between", &maya), ("maya", &tim), ("tim", &maya)] {
        sqlx::query("UPDATE \"user\" SET username = ? WHERE id = ?").bind(name).bind(id).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
    same(&home.main, &copy).await;

    // Values of every kind, a key that changes, and words of any alphabet.
    run(
        pool,
        "INSERT INTO server_secrets VALUES ('a', 'æøå 日本 \"quoted\" ''and'' \n more');
         INSERT INTO server_secrets VALUES ('bytes', x'00ff10');
         UPDATE server_secrets SET name = 'b' WHERE name = 'a';
         INSERT INTO attachments (id, uploader_id, filename, content_type, size, created_at) VALUES ('s', (SELECT id FROM \"user\" LIMIT 1), 'f', 't', 9007199254740993, 'now');
         INSERT INTO soundboard_sounds SELECT 'x', id, 'n', NULL, 's', 0.1 + 0.2, owner_id, 'now' FROM servers;",
    )
    .await;
    same(&home.main, &copy).await;

    // Someone leaves altogether: main's cascades arrive as removals.
    run(pool, "DELETE FROM \"user\" WHERE username = 'tim'").await;
    same(&home.main, &copy).await;
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reactions").fetch_one(&copy.pool).await.unwrap();
    assert_eq!(left, 0);
    let broken: Vec<(String,)> = sqlx::query_as("SELECT \"table\" FROM pragma_foreign_key_check").fetch_all(&copy.pool).await.unwrap();
    assert!(broken.is_empty(), "{broken:?}");
    // Loudness is each server's own.
    run(pool, "INSERT INTO music_loudness VALUES ('library', 't', -10.0, 0.0, 'now'); INSERT INTO server_secrets VALUES ('last', 'one')").await;
    same(&home.main, &copy).await;
    let loudness: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM music_loudness").fetch_one(&copy.pool).await.unwrap();
    assert_eq!(loudness, 0);
}

#[tokio::test]
async fn a_copy_taken_while_people_write_is_whole() {
    let home = home().await;
    let (pool, owner, channel) = (home.main.pool.clone(), home.owner.0.clone(), home.channel.clone());
    for n in 0..5_000 {
        sqlx::query("INSERT INTO messages (id, channel_id, sender_id, content, created_at) VALUES (?, ?, ?, 'old', 'now')")
            .bind(format!("old-{n}")).bind(&channel).bind(&owner).execute(&pool).await.unwrap();
        if n == 100 {
            // Written in one go from here on, for speed.
            run(&pool, "PRAGMA synchronous = OFF").await;
        }
    }
    let writing = tokio::spawn(async move {
        for n in 0..600 {
            say(&pool, &format!("new-{n}"), &channel, &owner, "fresh").await;
            sqlx::query("DELETE FROM messages WHERE id = ?").bind(format!("old-{}", n * 7)).execute(&pool).await.unwrap();
            sqlx::query("UPDATE messages SET content = 'changed' WHERE id = ?").bind(format!("old-{}", n * 7 + 1)).execute(&pool).await.unwrap();
            sqlx::query("UPDATE \"user\" SET username = ? WHERE id = ?").bind(format!("owner{n}")).bind(&owner).execute(&pool).await.unwrap();
        }
    });
    let copy = home.copy_in(&a_dir()).await;
    writing.await.unwrap();
    same(&home.main, &copy).await;
    assert_eq!(found(&copy.pool, "fresh").await.len(), 600);
}

fn ask(from: Option<Position>, shape: &str) -> Ask {
    Ask { from, shape: shape.into(), files: FilesTold::default() }
}

#[tokio::test]
async fn a_copy_goes_on_from_where_it_was_unless_the_log_did_not() {
    let home = home().await;
    let dir = a_dir();
    let mut copy = home.copy_in(&dir).await;
    same(&home.main, &copy).await;
    let at = |pool: SqlitePool| async move {
        sqlx::query_as::<_, Position>("SELECT seq, mark FROM copy_position").fetch_one(&pool).await.unwrap()
    };
    copy.stop().await;
    let stood = at(copy.pool.clone()).await;
    copy.pool.close().await;

    // Main starts again, and people write while the copy is off. It needs only what it missed.
    log::prepare(&home.main.pool, true, true).await.unwrap();
    common::create_test_user(&home.main.pool, "late").await;
    let mark: Option<String> = sqlx::query_scalar("SELECT mark FROM copy_log WHERE seq = ?").bind(stood.seq).fetch_optional(&home.main.pool).await.unwrap();
    assert_eq!(mark.as_ref(), Some(&stood.mark), "the log goes on");
    let mut copy = home.copy_in(&dir).await;
    same(&home.main, &copy).await;
    let asides = || std::fs::read_dir(&dir).unwrap().filter(|f| f.as_ref().unwrap().file_name().to_string_lossy().contains("before-copy")).count();
    assert_eq!(asides(), 0, "no full copy was taken");
    copy.stop().await;
    copy.pool.close().await;

    // For a while main ran with nobody to tell, and kept no log: the copy starts over, and what it
    // had is put aside.
    log::prepare(&home.main.pool, true, false).await.unwrap();
    common::create_test_user(&home.main.pool, "unlogged").await;
    log::prepare(&home.main.pool, true, true).await.unwrap();
    let copy = home.copy_in(&dir).await;
    same(&home.main, &copy).await;
    assert_eq!(asides(), 1);

    // Cut short past what a copy has, the log can't serve it either.
    for name in ["a1", "a2", "a3"] {
        common::create_test_user(&home.main.pool, name).await;
    }
    log::prune(&home.main.pool, 1).await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM copy_log").fetch_one(&home.main.pool).await.unwrap();
    assert_eq!(left, 1, "the last note stays");
}

#[tokio::test]
async fn a_copy_outlives_a_main_that_lost_everything() {
    let mut home = home().await;
    let dir = a_dir();
    let copy = home.copy_in(&dir).await;
    same(&home.main, &copy).await;
    let before = dump(&copy.pool).await;

    // Main's disk is gone, and it starts with an empty database.
    home.main.stop().await;
    let emptied = node("noah", home.ports.0, &a_dir(), ("trevor", home.ports.1), true).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(dump(&copy.pool).await, before);

    // Once it has people of its own it is a community again, and copied. What was there is kept.
    common::create_test_user(&emptied.pool, "someone").await;
    same(&emptied, &copy).await;
    let aside = std::fs::read_dir(&copy.dir).unwrap().map(|f| f.unwrap().path()).find(|p| p.to_string_lossy().contains("before-copy")).unwrap();
    let aside = SqlitePool::connect(&format!("sqlite://{}", aside.display())).await.unwrap();
    assert_eq!(dump(&aside).await, before);
}

#[tokio::test]
async fn a_copy_can_become_main_and_the_old_main_its_copy() {
    let mut home = home().await;
    say(&home.main.pool, "m1", &home.channel, &home.owner.0, "before").await;
    let dir = a_dir();
    let mut copy = home.copy_in(&dir).await;
    same(&home.main, &copy).await;
    home.main.stop().await;
    copy.stop().await;
    copy.pool.close().await;

    let trevors = node("trevor", home.ports.1, &dir, ("noah", home.ports.0), true).await;
    // Everyone is still signed in, and the talk goes on.
    let session = client().get(format!("{}/api/auth/get-session", trevors.base)).bearer_auth(&home.owner.1).send().await.unwrap();
    assert_eq!(session.json::<Value>().await.unwrap()["user"]["id"], json!(home.owner.0));
    say(&trevors.pool, "m2", &home.channel, &home.owner.0, "after").await;

    let noahs = node("noah", home.ports.0, &home.main.dir, ("trevor", home.ports.1), false).await;
    same(&trevors, &noahs).await;
    assert_eq!(found(&noahs.pool, "after").await, ["m2"]);
    let triggers: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'").fetch_one(&noahs.pool).await.unwrap();
    assert_eq!(triggers, 0);
}

#[tokio::test]
async fn only_a_peer_copies_only_from_main_and_only_the_same_version() {
    let home = home().await;
    let copy = home.copy_in(&a_dir()).await;
    same(&home.main, &copy).await;
    let body = ask(None, "another shape");
    for path in ["changes", "page"] {
        let body = if path == "page" { json!({ "shape": "x", "table": "user" }) } else { json!(body) };
        let post = |base: &str, key: &str| {
            client().post(format!("{base}/api/peer/copy/{path}")).bearer_auth(key).json(&body).send()
        };
        assert_eq!(post(&home.main.base, "not-the-key").await.unwrap().status(), 401);
        assert_eq!(post(&home.main.base, &home.owner.1).await.unwrap().status(), 401, "nor a person's session");
        assert_eq!(post(&copy.base, KEY).await.unwrap().status(), 421);
        assert_eq!(post(&home.main.base, KEY).await.unwrap().status(), 409);
    }
    assert_eq!(home.main.state.copies.standing("trevor").0, Standing::OtherVersion);
    // An ask that is right again clears that.
    eventually("the copy stands well", || async { home.main.state.copies.standing("trevor").0 == Standing::Current }).await;
}

const PIXEL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

#[tokio::test]
async fn uploads_are_copied_and_sent_by_the_server_admins_chose() {
    let home = home().await;
    let early = home.upload("early.txt", "text/plain", b"early".to_vec()).await;
    let half: Vec<u8> = (0..200_000u32).map(|n| (n % 251) as u8).collect();
    let resumed = home.upload("clip.mp4", "video/mp4", half.clone()).await;
    let gone = home.upload("gone.txt", "text/plain", b"gone".to_vec()).await;
    std::fs::remove_file(home.main.uploads().join(format!("{gone}.txt"))).unwrap();
    let (status, me) = home.patch("/users/me", json!({ "image": PIXEL })).await;
    assert_eq!(status, StatusCode::OK, "{me}");

    // An earlier try got half of one.
    let dir = a_dir();
    std::fs::create_dir_all(dir.join("uploads/copying")).unwrap();
    std::fs::write(dir.join("uploads/copying").join(&resumed), &half[..70_000]).unwrap();
    let copy = home.copy_in(&dir).await;
    eventually("the files are there", || async {
        copy.get(&format!("/api/files/{early}/x")).await.status() == 200 && copy.get(&format!("/api/files/{resumed}/x")).await.status() == 200
    })
    .await;
    assert_eq!(copy.get(&format!("/api/files/{resumed}/x")).await.bytes().await.unwrap(), half);
    assert_eq!(copy.get(&format!("/api/files/{gone}/x")).await.status(), 404);
    let picture = me["image"].as_str().unwrap().replace(&home.main.base, "");
    eventually("the avatar is there", || async { copy.get(&picture).await.status() == 200 }).await;
    assert_eq!(std::fs::read_dir(dir.join("uploads/copying")).unwrap().count(), 0);
    // Anything else there is main's to answer.
    assert_eq!(copy.get("/api/servers").await.status(), 421);
    assert_eq!(copy.get("/api/files/servers").await.status(), 421);

    // Nobody chose: main sends them.
    let file = format!("/api/files/{early}/early.txt?w=5");
    eventually("the copy stands well", || async {
        home.file_servers().await == json!([
            { "id": "noah", "name": "noah's", "up": true },
            { "id": "trevor", "name": "trevor's", "up": true, "copy": { "standing": "current", "filesToCome": 1 } },
        ])
    })
    .await;
    assert_eq!(home.main.get(&file).await.status(), 200);

    let path = format!("/servers/{}", home.server);
    assert_eq!(home.patch(&path, json!({ "fileServer": "nobody" })).await.0, 400);
    let (status, server) = home.patch(&path, json!({ "fileServer": "trevor" })).await;
    assert_eq!((status, &server["fileServer"]), (StatusCode::OK, &json!("trevor")));
    let told: String = sqlx::query_scalar("SELECT details FROM audit_log ORDER BY id DESC LIMIT 1").fetch_one(&home.main.pool).await.unwrap();
    assert!(told.contains("trevor's"), "{told}");
    // It takes the copy up to ten seconds to tell main what it holds.
    eventually("main sends people on", || async { home.main.get(&file).await.status() == 302 }).await;
    let sent_on = home.main.get(&file).await;
    assert_eq!(sent_on.headers()["location"], format!("{}{file}", copy.base).as_str());
    assert_eq!(reqwest::get(format!("{}{file}", home.main.base)).await.unwrap().text().await.unwrap(), "early");
    // A script's request stays, and so does one for a file the copy lacks.
    let scripted = client().get(format!("{}{file}", home.main.base)).header("origin", "tauri://localhost").send().await.unwrap();
    assert_eq!(scripted.status(), 200);
    assert_eq!(home.main.get(&format!("/api/files/{gone}/gone.txt")).await.status(), 404);

    // One uploaded now is main's to send until the copy has it.
    let late = home.upload("late.txt", "text/plain", b"late".to_vec()).await;
    assert_eq!(home.main.get(&format!("/api/files/{late}/late.txt")).await.status(), 200);
    eventually("the new one is copied", || async { copy.get(&format!("/api/files/{late}/x")).await.status() == 200 }).await;
}

/// Main went away before its copy had every upload. The copy, now main, sends people to the old one
/// for them once that is back, and fetches them.
#[tokio::test]
async fn a_new_main_gets_back_what_only_the_old_one_has() {
    let mut home = home().await;
    let id = home.upload("a.txt", "text/plain", b"only here".to_vec()).await;
    let (_, me) = home.patch("/users/me", json!({ "image": PIXEL })).await;
    let picture = me["image"].as_str().unwrap().replace(&home.main.base, "");
    let dir = a_dir();
    let mut copy = home.copy_in(&dir).await;
    same(&home.main, &copy).await;
    let has_both = |node: &Node| node.uploads().join(format!("{id}.txt")).exists() && node.uploads().join(&picture["/api/".len()..]).exists();
    eventually("both files are copied", || async { has_both(&copy) }).await;
    home.main.stop().await;
    copy.stop().await;
    copy.pool.close().await;
    std::fs::remove_dir_all(dir.join("uploads")).unwrap();

    let trevors = node("trevor", home.ports.1, &dir, ("noah", home.ports.0), true).await;
    assert!(!has_both(&trevors));
    let _noahs = node("noah", home.ports.0, &home.main.dir, ("trevor", home.ports.1), false).await;
    let file = format!("{}/api/files/{id}/a.txt", trevors.base);
    eventually("it can be opened", || async { reqwest::get(&file).await.unwrap().text().await.unwrap() == "only here" }).await;
    for _ in 0..30 {
        if has_both(&trevors) {
            return;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    panic!("they were never fetched back");
}

/// What only an old database has is left out, and a pair of rows main allows and a copy wouldn't
/// stops the copying rather than losing one.
#[tokio::test]
async fn an_old_main_is_copied_but_not_one_that_allows_what_a_copy_does_not() {
    let home = home().await;
    run(&home.main.pool, "CREATE TABLE economy (id TEXT PRIMARY KEY, coins INTEGER); INSERT INTO economy VALUES ('a', 1); ALTER TABLE soundboard_sounds ADD COLUMN image_attachment_id TEXT").await;
    let copy = home.copy_in(&a_dir()).await;
    same(&home.main, &copy).await;

    let home = self::home().await;
    run(&home.main.pool, "DROP INDEX idx_user_username_any_case").await;
    common::create_test_user(&home.main.pool, "Owner").await;
    let copy = home.copy_in(&a_dir()).await;
    eventually("main says they differ", || async { home.main.state.copies.standing("trevor").0 == Standing::OtherVersion }).await;
    let people: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM \"user\"").fetch_one(&copy.pool).await.unwrap();
    assert_eq!(people, 0);
}

#[tokio::test]
async fn main_sends_files_itself_when_the_other_server_is_away() {
    let home = home().await;
    let file = format!("/api/files/{}/a.txt", home.upload("a.txt", "text/plain", b"a".to_vec()).await);
    let mut copy = home.copy_in(&a_dir()).await;
    home.patch(&format!("/servers/{}", home.server), json!({ "fileServer": "trevor" })).await;
    eventually("main sends people on", || async { home.main.get(&file).await.status() == 302 }).await;
    copy.stop().await;
    for _ in 0..25 {
        if home.main.get(&file).await.status() == 200 {
            assert_eq!(home.main.state.copies.standing("trevor").0, Standing::Away);
            return;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    panic!("main kept sending people to a server that is away");
}
