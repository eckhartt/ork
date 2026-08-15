//! Recent PTY output, kept so a reattaching page gets its screen back.
//!
//! A reload must not look like a new shell. The chassis keeps the last
//! `capacity` bytes the PTY produced and replays them to whoever attaches
//! next, which is the difference between a terminal that lives in the app and
//! one that merely runs inside it.
//!
//! Its own module because it is the one part of the session with arithmetic
//! worth testing on its own: the wrap is where an off-by-one costs somebody
//! the top of their screen, and a `VecDeque` inline in the session would only
//! ever be exercised through a real PTY.

use std::collections::VecDeque;

/// A fixed-size window over the tail of a byte stream.
pub struct ReplayRing {
    bytes: VecDeque<u8>,
    capacity: usize,
}

impl ReplayRing {
    /// A ring that remembers the last `capacity` bytes. A zero capacity is a
    /// ring that remembers nothing, which is a legal thing to ask for and
    /// must not be a panic.
    pub fn new(capacity: usize) -> Self {
        Self { bytes: VecDeque::with_capacity(capacity), capacity }
    }

    /// Take `chunk`, dropping whatever no longer fits from the front.
    ///
    /// A chunk larger than the whole ring keeps its own tail rather than
    /// clearing to empty: the newest bytes are the ones a replay wants, and a
    /// single huge write is exactly when that matters.
    pub fn push(&mut self, chunk: &[u8]) {
        if self.capacity == 0 {
            return;
        }
        let keep = chunk.len().min(self.capacity);
        self.bytes.extend(chunk[chunk.len() - keep..].iter().copied());
        let excess = self.bytes.len().saturating_sub(self.capacity);
        if excess > 0 {
            self.bytes.drain(..excess);
        }
    }

    /// What an attaching client is sent before anything live.
    ///
    /// Note what this is NOT: a byte window has no idea where escape
    /// sequences begin, so the head of a wrapped replay can be the tail of one
    /// somebody else started. xterm resynchronises within a few bytes, and the
    /// SIGWINCH nudge the session sends after this repairs anything
    /// full-screen. Making the ring sequence-aware would be a parser, and the
    /// session would then own two of them.
    pub fn replay(&self) -> Vec<u8> {
        self.bytes.iter().copied().collect()
    }

    /// Forget everything — a respawned shell must not replay the dead one's
    /// last words to the next page that attaches.
    pub fn clear(&mut self) {
        self.bytes.clear();
    }

    /// How much is held. Only the tests ask, but they ask a lot.
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.bytes.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_ring_replays_nothing() {
        let ring = ReplayRing::new(16);
        assert!(ring.replay().is_empty());
    }

    #[test]
    fn under_capacity_it_replays_exactly_what_it_was_given() {
        let mut ring = ReplayRing::new(16);
        ring.push(b"hello ");
        ring.push(b"world");
        assert_eq!(ring.replay(), b"hello world".to_vec());
        assert_eq!(ring.len(), 11);
    }

    #[test]
    fn past_capacity_it_keeps_the_newest_bytes_and_stops_growing() {
        let mut ring = ReplayRing::new(8);
        ring.push(b"abcdef");
        ring.push(b"ghijkl");
        // The last eight of "abcdefghijkl".
        assert_eq!(ring.replay(), b"efghijkl".to_vec());
        assert_eq!(ring.len(), 8);
    }

    #[test]
    fn a_chunk_bigger_than_the_ring_leaves_its_own_tail() {
        let mut ring = ReplayRing::new(4);
        ring.push(b"0123456789");
        assert_eq!(ring.replay(), b"6789".to_vec());
        assert_eq!(ring.len(), 4);
    }

    #[test]
    fn it_stays_at_capacity_across_many_wraps() {
        let mut ring = ReplayRing::new(100);
        for index in 0..1000u32 {
            ring.push(format!("{index:04}").as_bytes());
        }
        assert_eq!(ring.len(), 100);
        // Twenty-five four-digit numbers, ending at the last one written.
        assert_eq!(&ring.replay()[96..], b"0999");
    }

    #[test]
    fn a_ring_that_remembers_nothing_is_not_a_panic() {
        let mut ring = ReplayRing::new(0);
        ring.push(b"anything at all");
        assert!(ring.replay().is_empty());
    }

    #[test]
    fn clearing_drops_the_dead_shells_last_words() {
        let mut ring = ReplayRing::new(16);
        ring.push(b"segfault");
        ring.clear();
        assert!(ring.replay().is_empty());
        ring.push(b"fresh");
        assert_eq!(ring.replay(), b"fresh".to_vec());
    }
}
