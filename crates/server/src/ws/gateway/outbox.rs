//! A connection's queue of events waiting for its socket, with a limit: a client that stops
//! reading (a frozen app, a network the socket hasn't noticed is gone) would otherwise have the
//! server keep every event sent to it, without end.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use axum::extract::ws::Utf8Bytes;
use tokio::sync::mpsc::{self, error::TryRecvError};
use tokio::sync::Notify;

/// How far behind a connection may fall, in bytes of events not yet handed to its socket, before
/// it is closed. Far above what a working client ever has waiting: the people online sent at
/// connect are a few kilobytes per hundred, and the largest single events (an MLS welcome into a
/// big call, a message with its embeds) tens of kilobytes. A client cut off reconnects and loads
/// what it missed.
pub const DEFAULT_LIMIT: usize = 8 * 1024 * 1024;

/// The sending side, one per connection; clones share the queue and its limit.
#[derive(Clone)]
pub struct Outbox {
    tx: mpsc::UnboundedSender<Utf8Bytes>,
    shared: Arc<Shared>,
}

/// The connection's writer reads the queue through this.
pub struct OutboxReceiver {
    rx: mpsc::UnboundedReceiver<Utf8Bytes>,
    shared: Arc<Shared>,
}

struct Shared {
    /// Bytes queued and not yet taken by the writer.
    queued: AtomicUsize,
    limit: usize,
    overflowed: Notify,
    /// Closed on purpose (its session was revoked), not for falling behind.
    revoked: AtomicBool,
}

impl Outbox {
    pub fn new(limit: usize) -> (Self, OutboxReceiver) {
        let (tx, rx) = mpsc::unbounded_channel();
        let shared = Arc::new(Shared {
            queued: AtomicUsize::new(0),
            limit,
            overflowed: Notify::new(),
            revoked: AtomicBool::new(false),
        });
        let receiver = OutboxReceiver {
            rx,
            shared: Arc::clone(&shared),
        };
        (Self { tx, shared }, receiver)
    }

    /// Queues an event, unless the connection is already `limit` bytes behind with it: then the
    /// event is dropped and [`Self::overflowed`] fires, for the connection to close. Events for a
    /// connection that is closing are dropped.
    pub fn send(&self, text: Utf8Bytes) {
        let len = text.len();
        let queued = self.shared.queued.fetch_add(len, Ordering::Relaxed) + len;
        if queued > self.shared.limit {
            self.shared.queued.fetch_sub(len, Ordering::Relaxed);
            self.shared.overflowed.notify_one();
            return;
        }
        if self.tx.send(text).is_err() {
            self.shared.queued.fetch_sub(len, Ordering::Relaxed);
        }
    }

    /// Resolves once an event didn't fit (at once if one already hasn't), or the connection was
    /// told to close.
    pub async fn overflowed(&self) {
        self.shared.overflowed.notified().await;
    }

    /// Closes the connection, as an overflow does (its session was revoked).
    pub fn close(&self) {
        self.shared.revoked.store(true, Ordering::Relaxed);
        self.shared.overflowed.notify_one();
    }

    /// Whether close() ended it.
    pub fn revoked(&self) -> bool {
        self.shared.revoked.load(Ordering::Relaxed)
    }
}

impl OutboxReceiver {
    pub async fn recv(&mut self) -> Option<Utf8Bytes> {
        let text = self.rx.recv().await?;
        self.taken(&text);
        Some(text)
    }

    pub fn try_recv(&mut self) -> Result<Utf8Bytes, TryRecvError> {
        let text = self.rx.try_recv()?;
        self.taken(&text);
        Ok(text)
    }

    fn taken(&self, text: &Utf8Bytes) {
        self.shared.queued.fetch_sub(text.len(), Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_outbox_over_its_limit_drops_the_event_and_says_so() {
        let (outbox, mut rx) = Outbox::new(10);
        outbox.send("12345".into());
        outbox.send("67890".into());
        // 15 bytes would be over 10: dropped, and the connection is told.
        outbox.send("abcde".into());
        tokio::time::timeout(std::time::Duration::from_secs(1), outbox.overflowed())
            .await
            .expect("overflow reported");
        assert_eq!(rx.try_recv().unwrap().as_str(), "12345");
        assert_eq!(rx.try_recv().unwrap().as_str(), "67890");
        assert!(rx.try_recv().is_err());

        // Taken by the writer, the bytes no longer count.
        outbox.send("fghij".into());
        assert_eq!(rx.recv().await.unwrap().as_str(), "fghij");
    }

    #[tokio::test]
    async fn a_reading_connection_never_overflows() {
        let (outbox, mut rx) = Outbox::new(64);
        for _ in 0..10_000 {
            outbox.send("0123456789".into());
            rx.try_recv().unwrap();
        }
        let overflowed =
            tokio::time::timeout(std::time::Duration::from_millis(50), outbox.overflowed()).await;
        assert!(overflowed.is_err());
    }
}
