//! Which server sends the uploads people open. They all go to main, and the others copy them
//! (crate::live_copy::files), so any that holds a file can send it. Admins choose one
//! (`servers.file_server`), to spare main's upload.

use std::sync::Arc;

use axum::extract::State;
use axum::http::{header, HeaderMap, Uri};
use axum::Json;
use serde::Serialize;

use crate::auth::AuthUser;
use crate::live_copy::Standing;
use crate::peers::Peer;
use crate::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileServerView {
    id: String,
    name: String,
    /// It answers right now.
    up: bool,
    /// Its live copy of main; none for main itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    copy: Option<CopyView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CopyView {
    standing: Standing,
    /// Uploads it lacks.
    files_to_come: usize,
}

/// GET /api/files/servers: main first (used when nobody chose), then the others with their copies.
pub async fn list(State(state): State<Arc<AppState>>, _user: AuthUser) -> Json<Vec<FileServerView>> {
    let config = &state.config;
    let own = FileServerView { id: config.server_id.clone(), name: config.server_name.clone(), up: true, copy: None };
    let others = state.peers.all().iter().map(|peer| {
        let (standing, files_to_come) = state.copies.standing(&peer.id);
        FileServerView {
            id: peer.id.clone(),
            name: peer.name.clone(),
            up: reachable(&state, &peer.id) && standing != Standing::Away,
            copy: Some(CopyView { standing, files_to_come }),
        }
    });
    Json(std::iter::once(own).chain(others).collect())
}

/// It answers at its public address, where the apps would go.
fn reachable(state: &AppState, id: &str) -> bool {
    state.music.remote(id).is_some_and(|remote| remote.up())
}

/// The address of attachment `id` on any server that holds it, for when this one lacks it.
pub fn anywhere(state: &AppState, id: &str, uri: &Uri) -> Option<String> {
    let has = |peer: &&Peer| state.copies.holds(&peer.id, id) && reachable(state, &peer.id);
    state.peers.all().iter().find(has).map(|peer| at(peer, uri))
}

fn at(peer: &Peer, uri: &Uri) -> String {
    format!("{}{}", peer.url, uri.path_and_query().map_or("", |path| path.as_str()))
}

/// The address of attachment `id` on the server admins chose, when it holds the file and is there.
/// Not for a script's request (one with an `Origin`): browsers strip that from one sent on to
/// another host, which would then be refused.
pub async fn elsewhere(state: &AppState, headers: &HeaderMap, id: &str, uri: &Uri) -> Option<String> {
    if state.peers.all().is_empty() || state.peers.main().is_some() || headers.contains_key(header::ORIGIN) {
        return None;
    }
    let chosen: Option<String> = sqlx::query_scalar("SELECT file_server FROM servers WHERE file_server IS NOT NULL LIMIT 1")
        .fetch_optional(&state.db)
        .await
        .unwrap_or_else(|e| {
            tracing::error!("Reading the file server: {e}");
            None
        });
    let peer = state.peers.get(&chosen?)?;
    let there = state.copies.holds(&peer.id, id) && reachable(state, &peer.id);
    there.then(|| at(peer, uri))
}
