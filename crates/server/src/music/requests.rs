//! Asking for a missing song's album in the library: MusicBrainz names the album (the release
//! group of the earliest official album or single holding the recording), and athion-books
//! takes it as `mb:<release-group>`, the key it already takes from ListenBrainz picks, and
//! files it under the Jellyfin user Flux signs in as. athion-books holds it for the owner's
//! approval in Volumes, then Lidarr brings it into Jellyfin.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::matching;

const TIMEOUT: Duration = Duration::from_secs(20);
/// MusicBrainz asks every client to say who it is.
const USER_AGENT: &str = "Flux/0.6 ( https://flux.athion.me )";

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Album {
    pub release_group: String,
    pub title: String,
    pub artist: String,
}

/// What athion-books said about the request.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filed {
    pub album: String,
    pub artist: String,
    /// athion-books' state: `pending` (waiting for the owner), `searching`, `held`, ...
    pub state: String,
}

#[derive(Debug)]
pub enum RequestError {
    /// MusicBrainz has no album for the song.
    NotFound,
    /// athion-books said no, with its reason.
    Refused(String),
    Unreachable(String),
}

pub struct Requests {
    http: reqwest::Client,
    books: String,
    musicbrainz: String,
    token: String,
}

/// The album to ask for from a MusicBrainz recording search: among recordings of this song by
/// this artist, the earliest official release group that is an album, else a single or EP, with
/// no secondary type (not a compilation, live album or soundtrack).
pub fn pick_album(search: &Value, artist: &str, title: &str) -> Option<Album> {
    let want = matching::title_key(title);
    let mut best: Option<(u8, String, Album)> = None;
    for recording in search["recordings"].as_array()? {
        if recording["score"].as_u64().unwrap_or(0) < 80 || matching::title_key(recording["title"].as_str()?) != want {
            continue;
        }
        let credit: String = recording["artist-credit"]
            .as_array()
            .map(|c| c.iter().filter_map(|a| a["name"].as_str()).collect::<Vec<_>>().join(", "))
            .unwrap_or_default();
        if !matching::artists_match(&credit, artist) {
            continue;
        }
        for release in recording["releases"].as_array().into_iter().flatten() {
            let group = &release["release-group"];
            if release["status"].as_str().is_some_and(|s| s != "Official")
                || group["secondary-types"].as_array().is_some_and(|t| !t.is_empty())
            {
                continue;
            }
            let rank = match group["primary-type"].as_str() {
                Some("Album") => 0,
                Some("Single") | Some("EP") => 1,
                _ => continue,
            };
            let (Some(id), Some(name)) = (group["id"].as_str(), group["title"].as_str()) else { continue };
            // Undated releases sort last.
            let date = release["date"].as_str().filter(|d| !d.is_empty()).unwrap_or("9999").to_string();
            let better = best.as_ref().is_none_or(|(r, d, _)| (rank, &date) < (*r, d));
            if better {
                let album = Album { release_group: id.to_string(), title: name.to_string(), artist: credit.clone() };
                best = Some((rank, date, album));
            }
        }
    }
    best.map(|(_, _, album)| album)
}

impl Requests {
    pub fn new(http: reqwest::Client, books: &str, musicbrainz: &str, token: &str) -> Self {
        Self {
            http,
            books: books.trim_end_matches('/').to_string(),
            musicbrainz: musicbrainz.trim_end_matches('/').to_string(),
            token: token.to_string(),
        }
    }

    pub async fn find_album(&self, artist: &str, title: &str) -> Result<Album, RequestError> {
        let quote = |s: &str| s.replace(['"', '\\'], " ");
        let query = format!(
            "recording:\"{}\" AND artist:\"{}\"",
            quote(&matching::clean_title(title)),
            quote(artist)
        );
        let search: Value = self
            .http
            .get(format!("{}/ws/2/recording", self.musicbrainz))
            .query(&[("query", query.as_str()), ("fmt", "json"), ("limit", "10")])
            .header(reqwest::header::USER_AGENT, USER_AGENT)
            .timeout(TIMEOUT)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| RequestError::Unreachable(format!("MusicBrainz: {e}")))?
            .json()
            .await
            .map_err(|e| RequestError::Unreachable(format!("MusicBrainz: {e}")))?;
        pick_album(&search, artist, title).ok_or(RequestError::NotFound)
    }

    /// Files the album with athion-books.
    pub async fn file(&self, album: &Album) -> Result<Filed, RequestError> {
        let response = self
            .http
            .post(format!("{}/v1/music/requests", self.books))
            .bearer_auth(&self.token)
            .json(&json!({ "spotify_album_id": format!("mb:{}", album.release_group) }))
            .timeout(TIMEOUT)
            .send()
            .await
            .map_err(|e| RequestError::Unreachable(format!("athion-books: {e}")))?;
        let status = response.status();
        let body: Value = response.json().await.unwrap_or_default();
        if !status.is_success() {
            let said = body["error"].as_str().unwrap_or("no reason given").to_string();
            return Err(RequestError::Refused(said));
        }
        Ok(Filed {
            album: body["title"].as_str().unwrap_or(&album.title).to_string(),
            artist: body["artist"].as_str().unwrap_or(&album.artist).to_string(),
            state: body["state"].as_str().unwrap_or("pending").to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recording(title: &str, artist: &str, score: u64, releases: Value) -> Value {
        json!({ "title": title, "score": score, "artist-credit": [{ "name": artist }], "releases": releases })
    }

    fn release(group: &str, name: &str, primary: &str, secondary: Value, date: &str) -> Value {
        json!({
            "status": "Official", "date": date,
            "release-group": { "id": group, "title": name, "primary-type": primary, "secondary-types": secondary },
        })
    }

    #[test]
    fn the_earliest_studio_album_wins_over_singles_compilations_and_other_songs() {
        let search = json!({ "recordings": [
            recording("Harder, Better, Faster, Stronger", "Daft Punk", 100, json!([
                release("rg-best-of", "Musique Vol. 1", "Album", json!(["Compilation"]), "2006-04-03"),
                release("rg-single", "Harder, Better, Faster, Stronger", "Single", json!([]), "2001-10-13"),
                release("rg-discovery", "Discovery", "Album", json!([]), "2001-03-12"),
            ])),
            recording("Harder, Better, Faster, Stronger (Alive 2007)", "Daft Punk", 95, json!([
                release("rg-alive", "Alive 2007", "Album", json!(["Live"]), "2007-11-19"),
            ])),
            recording("Harder Better Faster Stronger", "Someone Covering", 90, json!([
                release("rg-cover", "Covers", "Album", json!([]), "1999-01-01"),
            ])),
        ]});
        let album = pick_album(&search, "Daft Punk", "Harder, Better, Faster, Stronger (Official Video)").unwrap();
        assert_eq!(album.release_group, "rg-discovery");
        assert_eq!(album.title, "Discovery");
    }

    #[test]
    fn a_single_is_asked_for_when_no_album_holds_the_song() {
        let search = json!({ "recordings": [recording("New Song", "Band", 100, json!([
            release("rg-single", "New Song", "Single", json!([]), "2026-11-01"),
        ]))]});
        assert_eq!(pick_album(&search, "Band", "New Song").unwrap().release_group, "rg-single");
        assert!(pick_album(&search, "Someone Else", "New Song").is_none());
        assert!(pick_album(&json!({ "recordings": [] }), "Band", "New Song").is_none());
    }
}
