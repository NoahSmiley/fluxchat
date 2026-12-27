//! What the live copies ask of main (crate::live_copy). Every route takes a peer's key, and only main
//! answers (crate::peers::FromCopy): this is everything the database holds.

use std::sync::Arc;

use axum::extract::State;
use axum::Json;

use crate::error::AppResult;
use crate::live_copy::{log, Answer, Ask, Page, PageAsk};
use crate::peers::FromCopy;
use crate::AppState;

/// POST /api/peer/copy/changes: what changed since the copy's position, held until something has.
pub async fn changes(FromCopy(peer): FromCopy, State(state): State<Arc<AppState>>, Json(ask): Json<Ask>) -> AppResult<Json<Answer>> {
    Ok(Json(log::changes(&state.db, &state.copies, &peer.id, ask).await?))
}

/// POST /api/peer/copy/page: a stretch of one table, for a copy that starts over.
pub async fn page(FromCopy(peer): FromCopy, State(state): State<Arc<AppState>>, Json(ask): Json<PageAsk>) -> AppResult<Json<Page>> {
    Ok(Json(log::page(&state.db, &state.copies, &peer.id, &ask).await?))
}
