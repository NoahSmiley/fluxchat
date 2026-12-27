//! Main's rooms whose music this server plays (crate::music::remote is main's side of it). Main
//! says every second, and at every change, what is on in them and who is there; this server gets
//! those tracks ready, and streams them only to those people, only while they are up.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::room::Entry;

/// How long a room stands without a word from main: people hear their track out while the two
/// servers can't reach each other.
const STANDS_FOR: Duration = Duration::from_secs(60);

/// A room as main tells of it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestRoom {
    pub channel_id: String,
    pub current: Option<Entry>,
    /// The next two, whichever server plays them.
    pub next: Vec<Entry>,
    /// The people in the room.
    pub listeners: Vec<String>,
}

impl GuestRoom {
    /// The entry if it is the room's current one (`.1` false) or the next (`.1` true).
    pub fn up(&self, entry_id: &str) -> Option<(&Entry, bool)> {
        let current = self.current.iter().map(|e| (e, false));
        current
            .chain(self.next.first().map(|e| (e, true)))
            .find(|(e, _)| e.id == entry_id)
    }

    /// Its current entry and the next two.
    pub fn soon(&self) -> impl Iterator<Item = &Entry> {
        self.current.iter().chain(&self.next)
    }
}

#[derive(Default)]
pub struct Guests {
    rooms: Mutex<HashMap<String, (Instant, GuestRoom)>>,
    /// Entries a listener was refused because the library stopped answering, until main is told.
    down: Mutex<HashSet<String>>,
}

impl Guests {
    /// Takes in one room (a listener asks for its stream before the next word on all of them).
    pub fn put(&self, room: GuestRoom) {
        self.rooms.lock().unwrap().insert(room.channel_id.clone(), (Instant::now(), room));
    }

    /// Takes in every room there is.
    pub fn replace(&self, rooms: Vec<GuestRoom>) {
        let now = Instant::now();
        *self.rooms.lock().unwrap() = rooms.into_iter().map(|room| (room.channel_id.clone(), (now, room))).collect();
    }

    pub fn get(&self, channel_id: &str) -> Option<GuestRoom> {
        let rooms = self.rooms.lock().unwrap();
        rooms.get(channel_id).filter(|(at, _)| at.elapsed() < STANDS_FOR).map(|(_, room)| room.clone())
    }

    pub fn all(&self) -> Vec<GuestRoom> {
        let mut rooms = self.rooms.lock().unwrap();
        rooms.retain(|_, (at, _)| at.elapsed() < STANDS_FOR);
        rooms.values().map(|(_, room)| room.clone()).collect()
    }

    pub fn note_down(&self, entry_id: &str) {
        self.down.lock().unwrap().insert(entry_id.to_string());
    }

    /// The entries noted down since last asked.
    pub fn take_down(&self) -> HashSet<String> {
        std::mem::take(&mut self.down.lock().unwrap())
    }
}
