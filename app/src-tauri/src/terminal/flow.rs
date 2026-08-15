//! Parse-ack flow control: the reason ctrl-c lands.
//!
//! Without this, `cat` of a big file shovels megabytes into xterm's parser
//! queue and the ctrl-c after it feels dead for as long as that queue takes to
//! drain. The fix is not a bigger buffer, it is a smaller one: the page
//! acknowledges bytes it has actually PARSED — reported from xterm's own
//! `write` callback, not from the socket — and the reader stops draining the
//! PTY while more than `high_water` is unacknowledged. The backlog in front of
//! a ctrl-c is then bounded by that number instead of by the size of the file.
//!
//! The spike measured 5–10ms for ctrl-c mid-flood with this in place. It is
//! the whole reason the pane feels like a terminal, and it is the first thing
//! somebody will delete for looking like ceremony.
//!
//! What changed from the spike: a client that stops acknowledging is DROPPED
//! rather than quietly unthrottled. The spike waited three seconds and then
//! let the output through, which keeps the shell alive but hands the wedged
//! page an unbounded queue — the exact condition the watermark exists to
//! prevent, arrived at by a different road. A page that has stopped answering
//! has already lost its screen; taking its socket is honest, and reattaching
//! is one reload away.
//!
//! Its own module so the accounting can be tested with threads and a clock
//! instead of a shell: everything here is arithmetic and a condvar.

use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

/// What the reader does next, having handed a chunk to the client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admit {
    /// There is room (or nobody to make room for). Keep draining the PTY.
    Proceed,
    /// This client stopped acknowledging and its patience ran out. Evict it —
    /// the shell is not going to hang for a page that has stopped listening.
    DropClient,
}

/// Bytes owed by one attached client.
///
/// `client` is an attach number rather than a socket: acknowledgements from a
/// client that has since been replaced must not credit its successor's budget,
/// and a reload produces exactly that overlap.
#[derive(Debug)]
struct Budget {
    unacked: usize,
    client: u64,
}

/// The gate the PTY reader passes every chunk through.
pub struct Gate {
    budget: Mutex<Budget>,
    /// Woken when a client acknowledges, attaches, or goes away.
    drained: Condvar,
    high_water: usize,
}

impl Gate {
    /// A gate that holds the reader past `high_water` unacknowledged bytes.
    pub fn new(high_water: usize) -> Self {
        Self {
            budget: Mutex::new(Budget { unacked: 0, client: 0 }),
            drained: Condvar::new(),
            high_water,
        }
    }

    /// A new client owns the budget, and owes nothing. Wakes the reader: it
    /// may be holding for the client this one just replaced.
    pub fn attach(&self, client: u64) {
        let mut budget = self.budget.lock().unwrap();
        budget.client = client;
        budget.unacked = 0;
        drop(budget);
        self.drained.notify_all();
    }

    /// `client` is gone. Only clears the budget if it is still that client's —
    /// a socket closing after a newer attach must not credit the new one.
    pub fn detach(&self, client: u64) {
        let mut budget = self.budget.lock().unwrap();
        if budget.client == client {
            budget.unacked = 0;
        }
        drop(budget);
        self.drained.notify_all();
    }

    /// The page reports bytes parsed. Counted, never identified: the wire
    /// carries a number, and `attach` has already zeroed the budget for a new
    /// client, so a late ack from the old one can only credit bytes that are
    /// no longer owed.
    pub fn ack(&self, bytes: usize) {
        let mut budget = self.budget.lock().unwrap();
        budget.unacked = budget.unacked.saturating_sub(bytes);
        drop(budget);
        self.drained.notify_all();
    }

    /// Charge `bytes` to `client` without waiting for room.
    ///
    /// For the replay: those bytes go out on the client thread rather than
    /// through the reader, so there is nobody to hold — but the page will
    /// acknowledge them all the same, and an acknowledgement for bytes that
    /// were never charged is a credit against the NEXT thing the shell says.
    /// Uncharged, a 256KB replay buys the client 256KB of unmetered flood.
    pub fn charge(&self, client: u64, bytes: usize) {
        let mut budget = self.budget.lock().unwrap();
        if budget.client == client {
            budget.unacked += bytes;
        }
    }

    /// Unacknowledged bytes right now. The tests' whole window onto the
    /// invariant; nothing in the session asks, and nothing should — a reader
    /// that consulted this instead of `admit` would be re-deriving the gate.
    #[cfg(test)]
    pub fn unacked(&self) -> usize {
        self.budget.lock().unwrap().unacked
    }

    /// Charge `sent` bytes to `client`, then hold the reader until there is
    /// room again — or until this client proves it is not going to make any.
    ///
    /// Returns immediately when the charge does not belong to the current
    /// client: that attach is already gone, and its budget is meaningless.
    pub fn admit(&self, client: u64, sent: usize, patience: Duration) -> Admit {
        let mut budget = self.budget.lock().unwrap();
        if budget.client != client {
            return Admit::Proceed;
        }
        budget.unacked += sent;
        let deadline = Instant::now() + patience;
        while budget.client == client && budget.unacked > self.high_water {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                // Nothing is cleared here: the caller evicts, and eviction is
                // what clears the budget. Doing both would race a client that
                // reattaches between the two.
                return Admit::DropClient;
            }
            budget = self.drained.wait_timeout(budget, left).unwrap().0;
        }
        Admit::Proceed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;

    /// Long enough that nothing in these tests trips it by being slow.
    const PATIENT: Duration = Duration::from_secs(30);

    #[test]
    fn under_the_watermark_it_never_holds() {
        let gate = Gate::new(1000);
        gate.attach(1);
        assert_eq!(gate.admit(1, 400, PATIENT), Admit::Proceed);
        assert_eq!(gate.admit(1, 400, PATIENT), Admit::Proceed);
        assert_eq!(gate.unacked(), 800);
    }

    #[test]
    fn an_ack_lets_the_reader_through_again() {
        let gate = Arc::new(Gate::new(1000));
        gate.attach(1);
        // Over the watermark: this call must block until somebody acks.
        gate.admit(1, 1200, PATIENT);
        assert_eq!(gate.unacked(), 1200);

        let held = Arc::new(AtomicBool::new(true));
        let reader = {
            let gate = Arc::clone(&gate);
            let held = Arc::clone(&held);
            thread::spawn(move || {
                let admitted = gate.admit(1, 100, PATIENT);
                held.store(false, Ordering::SeqCst);
                admitted
            })
        };
        // The reader is now holding at 1300 unacked. Prove it is held, then
        // let it out — a gate that never actually blocks would pass every
        // other assertion in this file.
        thread::sleep(Duration::from_millis(30));
        assert!(held.load(Ordering::SeqCst), "the reader was let through over the watermark");
        gate.ack(1000);
        assert_eq!(reader.join().unwrap(), Admit::Proceed);
        assert_eq!(gate.unacked(), 300);
    }

    /// The invariant that makes ctrl-c land: a producer that never stops
    /// cannot get more than a watermark plus one chunk ahead of a consumer
    /// that parses slowly.
    #[test]
    fn the_watermark_holds_against_a_slow_consumer() {
        const HIGH_WATER: usize = 4096;
        const CHUNK: usize = 512;
        const CHUNKS: usize = 200;
        const TOTAL: usize = CHUNKS * CHUNK;
        let gate = Arc::new(Gate::new(HIGH_WATER));
        gate.attach(7);
        let sent = Arc::new(AtomicUsize::new(0));

        // A producer with nothing to slow it down — the shell mid-`cat`.
        let producer = {
            let gate = Arc::clone(&gate);
            let sent = Arc::clone(&sent);
            thread::spawn(move || {
                for _ in 0..CHUNKS {
                    assert_eq!(gate.admit(7, CHUNK, PATIENT), Admit::Proceed);
                    sent.fetch_add(CHUNK, Ordering::SeqCst);
                }
            })
        };

        // A consumer that parses in its own time, the way a page under load
        // does. The assertion inside the loop IS the proof: `admit` only
        // returns once the backlog is back under the watermark, so the
        // producer can never be more than a watermark ahead of what this
        // thread has acknowledged. Without the gate the producer would reach
        // 102400 sent against ~0 acked on the very first pass, and the first
        // iteration would fail.
        let mut acked = 0;
        while acked < TOTAL {
            thread::sleep(Duration::from_millis(1));
            let ahead = sent.load(Ordering::SeqCst) - acked;
            assert!(ahead <= HIGH_WATER, "the reader ran {ahead} bytes ahead of the page");
            gate.ack(CHUNK);
            acked += CHUNK;
        }
        producer.join().unwrap();

        // Held, not throttled to a halt: everything got through in the end.
        assert_eq!(sent.load(Ordering::SeqCst), TOTAL);
        assert_eq!(gate.unacked(), 0);
    }

    #[test]
    fn a_client_that_stops_acknowledging_is_dropped_not_unthrottled() {
        let gate = Gate::new(1000);
        gate.attach(1);
        let patience = Duration::from_millis(120);
        let started = Instant::now();
        assert_eq!(gate.admit(1, 5000, patience), Admit::DropClient);
        assert!(started.elapsed() >= patience, "it gave up before its patience ran out");
        // The budget is untouched: eviction clears it, so a reattach that
        // lands in between cannot be charged for the stalled client's bytes.
        assert_eq!(gate.unacked(), 5000);
    }

    #[test]
    fn a_charge_for_a_departed_client_is_not_a_charge_at_all() {
        let gate = Gate::new(1000);
        gate.attach(1);
        gate.attach(2);
        // The reader was mid-chunk for client 1 when client 2 arrived.
        assert_eq!(gate.admit(1, 9999, Duration::from_millis(1)), Admit::Proceed);
        assert_eq!(gate.unacked(), 0, "the departed client charged its successor");
    }

    #[test]
    fn detaching_frees_a_reader_that_was_holding_for_that_client() {
        let gate = Arc::new(Gate::new(1000));
        gate.attach(1);
        gate.admit(1, 1200, PATIENT);
        let reader = {
            let gate = Arc::clone(&gate);
            thread::spawn(move || gate.admit(1, 100, PATIENT))
        };
        thread::sleep(Duration::from_millis(30));
        // The page closed its socket. The reader must not keep holding for it.
        gate.attach(2);
        assert_eq!(reader.join().unwrap(), Admit::Proceed);
    }

    #[test]
    fn detach_only_clears_its_own_budget() {
        let gate = Gate::new(1000);
        gate.attach(1);
        gate.admit(1, 100, PATIENT);
        gate.attach(2);
        gate.admit(2, 300, PATIENT);
        // Client 1's socket finally notices it was replaced and tidies up.
        gate.detach(1);
        assert_eq!(gate.unacked(), 300, "a stale detach cleared the live client's budget");
    }

    /// The replay goes out on the client's own thread, so nothing charges it
    /// through `admit` — but the page acknowledges it like any other bytes.
    /// Left uncharged, those acks are a credit against the shell's next words
    /// and the session starts a whole replay's worth over its budget.
    #[test]
    fn the_replay_is_charged_so_its_acks_are_not_a_free_credit() {
        let gate = Gate::new(1000);
        gate.attach(1);
        gate.charge(1, 800);
        assert_eq!(gate.unacked(), 800);
        // The page reports the replay parsed, then the shell says 400 more.
        gate.ack(800);
        assert_eq!(gate.admit(1, 400, PATIENT), Admit::Proceed);
        assert_eq!(gate.unacked(), 400, "the replay's ack was spent on live output");
    }

    #[test]
    fn a_replay_charge_for_a_departed_client_is_ignored() {
        let gate = Gate::new(1000);
        gate.attach(1);
        gate.attach(2);
        gate.charge(1, 900);
        assert_eq!(gate.unacked(), 0);
    }

    #[test]
    fn with_nobody_attached_the_reader_is_never_held() {
        let gate = Gate::new(10);
        // Attach id 0 is the "nobody" the gate starts at; the reader only
        // charges a client `publish` handed it, so this is the shape of a
        // flood into an empty room.
        assert_eq!(gate.admit(1, 1_000_000, Duration::from_millis(1)), Admit::Proceed);
        assert_eq!(gate.unacked(), 0);
    }
}
