//! The terminal pane's chassis half: one PTY per workspace, its shell, and a
//! byte pipe to whichever page is currently looking at it.
//!
//! One session per window, keyed by window label. A workspace is one window,
//! one repo, one daemon (decision `01M11DYFC3`) and one terminal with it: two
//! windows sharing a shell would have the second attach evict the first, which
//! is last-attach-wins doing exactly what it is for to somebody who never
//! reloaded anything.
//!
//! Three decisions carry the whole design, and all three were measured in the
//! spike this grew out of:
//!
//!   * **The PTY lives here, not in the webview.** The app reloads to root on
//!     every repo switch (`reload_root` in main.rs) and macOS throws the
//!     WKWebView away on window close — a shell owned by the page would die of
//!     both. This one survives every reload the page can do to itself, and the
//!     shell's working directory stays wherever its owner cd'd it to. It never
//!     teleports: a repo switch moves the app, not the shell.
//!
//!   * **The bytes travel over a loopback WebSocket, not Tauri's JSON IPC.**
//!     IPC would base64 and JSON-quote every chunk through the same channel
//!     that carries shell chrome. A terminal is a byte pipe and wants a byte
//!     pipe: binary frames are raw PTY bytes in both directions, text frames
//!     are JSON control (`resize`, `ack` and `respawn` in; `exit` and
//!     `respawned` out).
//!
//!   * **Flow control is parse-acknowledged and load-bearing.** See `flow.rs`.
//!     Delete it and ctrl-c mid-flood goes back to feeling dead.
//!
//! The listener is loopback-only and gated by a bearer token that exists in
//! exactly two places: the URL this module hands the `terminal_endpoint`
//! command, and this process's memory. Nothing logs it — a token on stderr is
//! a token in every crash reporter and terminal scrollback on the machine.

mod flow;
mod ring;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use tungstenite::http::{Response, StatusCode};
use tungstenite::{accept_hdr, Message};

use flow::{Admit, Gate};
use ring::ReplayRing;

/// Recent output kept for replay, so a reload gets its screen back instead of
/// a blank pane. A few screens of scrollback at any font size anyone reads at.
const RING_BYTES: usize = 256 * 1024;

/// How many bytes may be in flight to the attached client — sent but not yet
/// reported parsed — before the reader stops draining the PTY. Small enough
/// that a ctrl-c mid-flood has almost nothing queued in front of it, large
/// enough that steady output never round-trips per chunk.
const HIGH_WATER: usize = 128 * 1024;

/// How long the reader holds the shell back for a client that has stopped
/// acknowledging before dropping it. Generous: a page busy with a big layout
/// can be a second behind and still be a page worth keeping. Past this it is
/// not slow, it is gone.
const FLOW_PATIENCE: Duration = Duration::from_secs(3);

/// How long a client thread may sit in `read` before it looks at its outbound
/// queue. One socket, one thread, so the thread alternates: this is the worst
/// case latency the arrangement adds to output, and 1ms is a tenth of a frame.
const POLL: Duration = Duration::from_millis(1);

/// How long a freshly accepted connection has to complete its WebSocket
/// handshake. On loopback the whole handshake arrives in one packet, so
/// anything slower than this is not a page — it is something holding a socket
/// open, and a thread of ours with it.
const HANDSHAKE_IDLE: Duration = Duration::from_secs(5);

/// How many connections may be mid-handshake at once. The token makes reaching
/// the listener useless; this makes *knocking* on it useless too, by bounding
/// the threads an unauthenticated peer can cost us to a number we choose.
const MAX_PENDING_HANDSHAKES: usize = 8;

/// How long the terminal pretends to be one row taller while nudging a
/// reattached screen into repainting itself. Long enough that a program gets
/// scheduled and services the signal, short enough that the row it briefly
/// believes in is never a frame anybody sees.
const NUDGE_GAP: Duration = Duration::from_millis(40);

/// One read from the PTY. Big enough that a flood is a few thousand reads a
/// second rather than a few hundred thousand.
const READ_CHUNK: usize = 32 * 1024;

/// The shell to fall back to when the environment names none.
const FALLBACK_SHELL: &str = "/bin/zsh";

/// What the page is handed to reach the PTY.
///
/// Returned by the `terminal_endpoint` command and never written anywhere
/// else. It carries a bearer token, which is why it has no `Debug`: the
/// easiest way to leak a secret is to derive the thing that prints it.
#[derive(Clone, serde::Serialize)]
pub struct Endpoint {
    /// `ws://127.0.0.1:<port>/pty?token=<token>` — the token rides in the URL
    /// because a browser WebSocket cannot set request headers.
    pub url: String,
}

/// What the client thread owes its socket.
enum Out {
    /// Raw PTY bytes — a binary frame.
    Data(Vec<u8>),
    /// JSON control — a text frame.
    Text(String),
    /// A newer client took the session; this one closes without disturbing it.
    Bye,
}

/// The attached client, if any. Last attach wins: one shell, one screen, and
/// two live views of the same shell is a question nobody has asked yet.
struct Attached {
    /// Which attach this is. Acknowledgements and evictions both have to name
    /// a client, because a reload puts two of them briefly in the same room.
    id: u64,
    /// Dropping this is how a client is told to go: its thread sees the
    /// channel disconnect within one `POLL` and closes the socket.
    tx: Sender<Out>,
}

/// The live PTY. Replaced wholesale when a dead shell is respawned.
struct Shell {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
}

/// One terminal session: a shell, its recent output, and whatever is watching.
struct Session {
    shell: Mutex<Shell>,
    /// Recent output, replayed to whoever attaches next.
    ring: Mutex<ReplayRing>,
    /// Locked BEFORE `ring` by everything that touches both — which is what
    /// makes "append to the ring and hand it to the client" one indivisible
    /// act. Take them the other way round and an attach that lands between the
    /// two either duplicates a chunk or drops it. Nothing else nests these
    /// locks at all: `respawn` takes each in turn and holds none across
    /// another.
    client: Mutex<Option<Attached>>,
    gate: Gate,
    /// The shell's parting words, once it has any. Kept so a client attaching
    /// after the fact is told rather than left staring at a dead screen, and
    /// so `respawn` can refuse to replace a shell that is still running.
    exited: Mutex<Option<String>>,
    attaches: Mutex<u64>,
    /// Which shell is current. A pump thread writes an exit note only if it is
    /// still pumping the generation it was spawned for, so a respawn can never
    /// be declared dead by the corpse it replaced.
    generation: AtomicU64,
    /// Where a respawned shell opens. The FIRST shell's directory, not
    /// today's repo: a respawn is meant to feel like the shell coming back,
    /// and coming back somewhere else is a different thing.
    cwd: Option<String>,
    /// How the current shell is ended from outside its pump thread — the one
    /// thing a closing window needs and `pump`, which owns the child, cannot
    /// give it. Replaced with the shell on every respawn, so this always kills
    /// the shell that is actually up.
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

impl Session {
    fn next_attach(&self) -> u64 {
        let mut counter = self.attaches.lock().unwrap();
        *counter += 1;
        *counter
    }

    /// Hand `bytes` to the ring and to whoever is attached, and answer which
    /// attach took them, so the reader knows whose budget to charge.
    fn publish(&self, bytes: &[u8]) -> Option<u64> {
        let attached = self.client.lock().unwrap();
        self.ring.lock().unwrap().push(bytes);
        let client = attached.as_ref()?;
        client.tx.send(Out::Data(bytes.to_vec())).ok().map(|()| client.id)
    }

    /// Tell the attached client something in JSON.
    fn announce(&self, text: String) {
        if let Some(client) = self.client.lock().unwrap().as_ref() {
            let _ = client.tx.send(Out::Text(text));
        }
    }

    /// Take this client's socket away. Dropping the sender is the whole
    /// mechanism: the client's own thread notices and closes.
    ///
    /// Only if the slot is still theirs — a client replaced by a newer attach
    /// must not clear the newer one on its way out.
    fn evict(&self, id: u64) {
        let mut attached = self.client.lock().unwrap();
        if attached.as_ref().is_some_and(|client| client.id == id) {
            *attached = None;
        }
        drop(attached);
        self.gate.detach(id);
    }

    fn resize(&self, cols: u16, rows: u16) {
        let size = PtySize { cols, rows, pixel_width: 0, pixel_height: 0 };
        let _ = self.shell.lock().unwrap().master.resize(size);
    }

    fn size(&self) -> Option<PtySize> {
        self.shell.lock().unwrap().master.get_size().ok()
    }

    /// Write what the page typed, straight through. Answers whether the PTY
    /// took it — a shell that has gone away fails here, and its client should
    /// stop pretending to be a terminal.
    fn feed(&self, bytes: &[u8]) -> bool {
        let mut shell = self.shell.lock().unwrap();
        shell.writer.write_all(bytes).is_ok() && shell.writer.flush().is_ok()
    }

    fn is_dead(&self) -> bool {
        self.exited.lock().unwrap().is_some()
    }

    /// End the shell. The pump thread reads EOF (EIO on macOS) within a beat
    /// and ends with it; a shell that has already exited is killed harmlessly.
    fn kill(&self) {
        let _ = self.killer.lock().unwrap().kill();
    }
}

/// Make whatever owns the screen paint the whole of it again.
///
/// This is the replay fix, and it is the second thing tried. The ring is a
/// byte window with no idea what an escape sequence is, so replaying it to a
/// page that reloaded in the middle of a full-screen TUI paints whatever
/// happened to be in the last 256KB — a partial picture, possibly starting
/// mid-sequence. TUIs repaint completely when the terminal resizes, so after
/// the replay we resize.
///
/// Not a bare SIGWINCH to the foreground process group, which is the obvious
/// reading and does not work: the signal arrives, vim asks the kernel how big
/// the terminal is, gets the same answer as before, and correctly does
/// nothing. Measured — the signal was delivered and the pane stayed blank.
/// So the size has to actually change, which means changing it and changing it
/// back, with enough of a gap that the program gets to look in between. That
/// gap is why this runs on its own thread: an attach must not wait for it.
///
/// The restore is conditional. The page sends its own resize within a few ms
/// of attaching, well inside the window, and putting the old size back over
/// the top of a size the page just asked for would leave the shell believing
/// in a terminal nobody has. So the old size goes back only if nothing else
/// has moved it — and if something has, the change it made was the nudge.
fn nudge(session: Arc<Session>) {
    std::thread::spawn(move || {
        let Some(before) = session.size() else { return };
        let grown = PtySize { rows: before.rows.saturating_add(1), ..before };
        session.resize(grown.cols, grown.rows);
        std::thread::sleep(NUDGE_GAP);
        if session.size() == Some(grown) {
            session.resize(before.cols, before.rows);
        }
    });
}

/// Read the PTY forever, publish everything, and stop for the client when the
/// client needs stopping for. Ends when the shell does — or when a respawn has
/// moved on without it.
fn pump(
    session: Arc<Session>,
    generation: u64,
    mut reader: Box<dyn Read + Send>,
    mut child: Box<dyn Child + Send>,
) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        // A pty master reports the far end closing as EOF on some systems and
        // as EIO on others; on macOS it is EIO. Both mean the same thing.
        let read = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        if session.generation.load(Ordering::SeqCst) != generation {
            return; // superseded mid-read; these bytes belong to a dead shell
        }
        if let Some(id) = session.publish(&buf[..read]) {
            // The one waiter on the gate is this thread, which is why nothing
            // here has to wake anybody after the loop ends.
            if session.gate.admit(id, read, FLOW_PATIENCE) == Admit::DropClient {
                session.evict(id);
            }
        }
    }
    let note = match child.wait() {
        Ok(status) if status.success() => "the shell exited".to_string(),
        Ok(status) => format!("the shell exited ({})", status.exit_code()),
        Err(err) => format!("the shell is gone ({err})"),
    };
    if session.generation.load(Ordering::SeqCst) != generation {
        return;
    }
    *session.exited.lock().unwrap() = Some(note.clone());
    session.announce(exit_frame(&note));
}

fn exit_frame(note: &str) -> String {
    serde_json::json!({ "exit": { "note": note } }).to_string()
}

/// Put a fresh shell in a dead session's slot.
///
/// Only a dead one: a respawn is the answer to a pane that says the shell
/// exited, and quietly replacing a live shell would orphan whatever somebody
/// was running in it. The ring is cleared with it — the next page to attach
/// should see a new prompt, not the last words of the shell before it.
fn respawn(session: &Arc<Session>) -> Result<(), String> {
    if !session.is_dead() {
        return Err("the shell is still running".to_string());
    }
    let (shell, reader, child) = open_shell(session.cwd.as_deref())?;
    // Each lock taken and released in turn — nothing here nests, so this can
    // never meet `publish`'s client-then-ring order head on.
    *session.killer.lock().unwrap() = child.clone_killer();
    *session.shell.lock().unwrap() = shell;
    session.ring.lock().unwrap().clear();
    *session.exited.lock().unwrap() = None;
    let generation = session.generation.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let session = Arc::clone(session);
        std::thread::spawn(move || pump(session, generation, reader, child));
    }
    session.announce(serde_json::json!({ "respawned": {} }).to_string());
    Ok(())
}

/// What a text frame from the page can ask for.
///
/// An unknown control is ignored rather than fatal: the page and the chassis
/// ship together but reload independently, and a stale page asking for
/// something we no longer do should not lose its shell over it.
fn control(session: &Arc<Session>, text: &str) {
    let Ok(message) = serde_json::from_str::<serde_json::Value>(text) else { return };
    if let Some(resize) = message.get("resize") {
        let cols = resize.get("cols").and_then(serde_json::Value::as_u64);
        let rows = resize.get("rows").and_then(serde_json::Value::as_u64);
        if let (Some(cols), Some(rows)) = (cols, rows) {
            session.resize(cols.clamp(1, 1000) as u16, rows.clamp(1, 1000) as u16);
        }
    }
    // The acknowledgement carries a count of bytes PARSED, not received: the
    // page reports from xterm's write callback, so the budget tracks the
    // renderer's real appetite rather than the socket's.
    if let Some(acked) = message.get("ack").and_then(serde_json::Value::as_u64) {
        session.gate.ack(acked as usize);
    }
    if message.get("respawn").is_some() {
        if let Err(err) = respawn(session) {
            session.announce(exit_frame(&format!("could not restart the shell: {err}")));
        }
    }
}

/// One attached page, start to finish, on its own thread.
fn serve(session: Arc<Session>, stream: TcpStream, token: Arc<String>, pending: Pending) {
    let _ = stream.set_nodelay(true);
    // The handshake gets its own patience, and it is short. Until this
    // succeeds the peer has proved nothing about itself, and the only thing it
    // costs us should be a socket it cannot hold.
    let _ = stream.set_read_timeout(Some(HANDSHAKE_IDLE));
    let _ = stream.set_write_timeout(Some(HANDSHAKE_IDLE));
    let socket = accept_hdr(stream, |request: &tungstenite::handshake::server::Request, response| {
        let query = request.uri().query().unwrap_or("");
        let offered = query.split('&').find_map(|pair| pair.strip_prefix("token="));
        if offered.is_some_and(|offered| same_token(offered, &token)) {
            Ok(response)
        } else {
            Err(Response::builder()
                .status(StatusCode::FORBIDDEN)
                .body(Some("bad token".to_string()))
                .expect("a constant response builds"))
        }
    });
    // Whatever happened, this connection is no longer knocking — either it is
    // a client now, or it never will be. Either way it stops counting against
    // the peers waiting to be let in.
    drop(pending);
    let Ok(mut socket) = socket else { return };
    // Handshake done, so the socket stops being patient: from here the thread
    // alternates between reading input and writing output, and a read that
    // blocks is a write that has not happened yet.
    let _ = socket.get_ref().set_read_timeout(Some(POLL));
    let _ = socket.get_ref().set_write_timeout(None);

    let (tx, rx) = channel::<Out>();
    let id = session.next_attach();
    // Install and snapshot in ONE critical section — see `Session::client`.
    let backlog: Vec<u8> = {
        let mut attached = session.client.lock().unwrap();
        let backlog = session.ring.lock().unwrap().replay();
        if let Some(previous) = attached.take() {
            let _ = previous.tx.send(Out::Bye);
        }
        session.gate.attach(id);
        // The replay goes out below on this thread rather than through the
        // reader, but the page acknowledges it like anything else — so it is
        // charged here. Uncharged, those acks would be a credit against the
        // shell's next words and the watermark would start the session a
        // replay's worth too generous.
        session.gate.charge(id, backlog.len());
        *attached = Some(Attached { id, tx });
        backlog
    };

    // The replayed screen, then whatever the shell has already said about
    // being dead. Written straight rather than queued: it is this thread's
    // first act and there is nothing to interleave with yet.
    if !backlog.is_empty() && socket.send(Message::binary(backlog)).is_err() {
        return session.evict(id);
    }
    if let Some(note) = session.exited.lock().unwrap().clone() {
        let _ = socket.send(Message::text(exit_frame(&note)));
    }
    // The replay is a byte window; anything full-screen repairs itself here.
    nudge(Arc::clone(&session));

    loop {
        let mut wrote = false;
        loop {
            match rx.try_recv() {
                Ok(Out::Data(bytes)) => {
                    if socket.write(Message::binary(bytes)).is_err() {
                        return session.evict(id);
                    }
                    wrote = true;
                }
                Ok(Out::Text(text)) => {
                    if socket.write(Message::text(text)).is_err() {
                        return session.evict(id);
                    }
                    wrote = true;
                }
                Ok(Out::Bye) => {
                    let _ = socket.close(None);
                    let _ = socket.flush();
                    return; // a newer client already owns the slot
                }
                Err(TryRecvError::Empty) => break,
                // The session dropped our sender: we were evicted, either by a
                // newer attach or for not keeping up. Nothing to tidy — the
                // eviction already did it.
                Err(TryRecvError::Disconnected) => return,
            }
        }
        if wrote && socket.flush().is_err() {
            return session.evict(id);
        }

        match socket.read() {
            Ok(Message::Binary(bytes)) => {
                if !session.feed(&bytes) {
                    return session.evict(id);
                }
            }
            Ok(Message::Text(text)) => control(&session, text.as_str()),
            Ok(Message::Close(_)) => return session.evict(id),
            Ok(_) => {}
            Err(tungstenite::Error::Io(err))
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) => {}
            Err(_) => return session.evict(id),
        }
    }
}

/// One connection's place among the peers still proving who they are. Held for
/// the length of a handshake and no longer; dropping it makes room.
struct Pending(Arc<AtomicUsize>);

impl Drop for Pending {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Compare in constant time. Loopback and a 128-bit secret make a timing
/// attack fanciful, but the alternative is one `==` away and this is the sort
/// of thing that is only ever cheap to have already done.
fn same_token(offered: &str, token: &str) -> bool {
    if offered.len() != token.len() {
        return false;
    }
    offered
        .bytes()
        .zip(token.bytes())
        .fold(0u8, |differences, (a, b)| differences | (a ^ b))
        == 0
}

/// 32 hex characters from the OS, the same shape of secret the daemon mints
/// for its own loopback listener.
fn mint_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|err| format!("no randomness for a token: {err}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Open a PTY and start the user's shell in it.
///
/// A LOGIN shell: a Dock launch inherits the LaunchServices environment, and
/// the whole point of this pane is that what runs in it is what runs in their
/// terminal. Reading their profile is how that becomes true rather than
/// nearly true.
fn open_shell(
    cwd: Option<&str>,
) -> Result<(Shell, Box<dyn Read + Send>, Box<dyn Child + Send>), String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
        .map_err(|err| format!("opening a pty: {err}"))?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| FALLBACK_SHELL.to_string());
    let mut command = CommandBuilder::new(&shell);
    command.arg("-l");
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    // A GUI launch can arrive with no locale at all, and a terminal that
    // cannot say it speaks UTF-8 gets fed mojibake by everything in it. Only
    // when there is none: overriding somebody's real locale would be worse.
    if std::env::var("LANG").is_err() {
        command.env("LANG", "en_US.UTF-8");
    }
    if let Some(dir) = cwd.filter(|dir| std::path::Path::new(dir).is_dir()) {
        command.cwd(dir);
    }

    let child =
        pair.slave.spawn_command(command).map_err(|err| format!("spawning {shell}: {err}"))?;
    // Dropped explicitly: the slave fd staying open in this process is what
    // stops the master ever reporting EOF, so a shell that exits would look
    // like a shell that went quiet.
    drop(pair.slave);

    let reader = pair.master.try_clone_reader().map_err(|err| format!("reading the pty: {err}"))?;
    let writer = pair.master.take_writer().map_err(|err| format!("writing the pty: {err}"))?;
    Ok((Shell { master: pair.master, writer }, reader, child))
}

/// Open the PTY, start the shell, and put a loopback listener in front of it.
fn start(cwd: Option<String>) -> Result<(Endpoint, Arc<Session>), String> {
    let (shell, reader, child) = open_shell(cwd.as_deref())?;
    let session = Arc::new(Session {
        shell: Mutex::new(shell),
        ring: Mutex::new(ReplayRing::new(RING_BYTES)),
        client: Mutex::new(None),
        gate: Gate::new(HIGH_WATER),
        exited: Mutex::new(None),
        attaches: Mutex::new(0),
        generation: AtomicU64::new(0),
        cwd,
        killer: Mutex::new(child.clone_killer()),
    });

    // Loopback, explicitly and only. Nothing about this listener is safe to
    // expose to a network, and the bind address is the one line that decides.
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|err| format!("binding the terminal listener: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("reading the terminal port: {err}"))?
        .port();
    let token = Arc::new(mint_token()?);

    {
        let session = Arc::clone(&session);
        let token = Arc::clone(&token);
        let pending = Arc::new(AtomicUsize::new(0));
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                // Over the bound, the connection is dropped without a thread.
                // An unauthenticated peer gets to cost us a socket, never a
                // thread it can keep.
                if pending.fetch_add(1, Ordering::SeqCst) >= MAX_PENDING_HANDSHAKES {
                    pending.fetch_sub(1, Ordering::SeqCst);
                    continue;
                }
                let guard = Pending(Arc::clone(&pending));
                let session = Arc::clone(&session);
                let token = Arc::clone(&token);
                std::thread::spawn(move || serve(session, stream, token, guard));
            }
        });
    }
    let pumped = Arc::clone(&session);
    std::thread::spawn(move || pump(pumped, 0, reader, child));

    Ok((Endpoint { url: format!("ws://127.0.0.1:{port}/pty?token={token}") }, session))
}

/// One window's terminal: its endpoint, where its shell was started, and the
/// session behind it.
///
/// Generic in the session so the memoization — which is the whole of the "one
/// PTY per window" promise — can be exercised without opening a real PTY,
/// spawning a real login shell and binding a real socket.
struct Open<S> {
    endpoint: Endpoint,
    /// Where the shell was started. Recorded rather than derived, because the
    /// question a later ask asks is exactly "did this move?" — which is what
    /// the tests below read it for, and nothing in the running app needs to
    /// know.
    #[cfg_attr(not(test), allow(dead_code))]
    cwd: Option<String>,
    session: S,
}

/// The endpoint for `window`, starting its shell on the first ask and on no
/// other.
///
/// This is where "one shared terminal PTY belongs to the application window"
/// lives (specification `01M21RJYQP`, decision 7). A later ask carrying a
/// different working directory — the reader switched repositories and opened
/// the pane again — gets the endpoint that already exists, and the shell is
/// neither restarted nor moved: where it is, is its owner's business, and
/// graph navigation "never cd's, restarts it, or changes its ATC attachment".
fn attach_or_start<S>(
    sessions: &Mutex<HashMap<String, Open<S>>>,
    window: &str,
    cwd: Option<String>,
    start: impl FnOnce(Option<String>) -> Result<(Endpoint, S), String>,
) -> Result<Endpoint, String> {
    let mut sessions = sessions.lock().unwrap();
    if let Some(open) = sessions.get(window) {
        return Ok(open.endpoint.clone());
    }
    let (endpoint, session) = start(cwd.clone())?;
    sessions.insert(window.to_string(), Open { endpoint: endpoint.clone(), cwd, session });
    Ok(endpoint)
}

/// The chassis's terminals: nothing until a page asks, one session per window
/// after that.
#[derive(Default)]
pub struct Terminal {
    sessions: Mutex<HashMap<String, Open<Arc<Session>>>>,
}

impl Terminal {
    /// The ws URL for `window`'s page, starting that window's shell on the
    /// first ask.
    ///
    /// `cwd` is where the shell opens — the launch checkout, the selected one,
    /// or the user's home, decided by the caller. Resolved once, at the first
    /// ask, and then never again.
    pub fn endpoint(&self, window: &str, cwd: Option<String>) -> Result<Endpoint, String> {
        attach_or_start(&self.sessions, window, cwd, start)
    }

    /// The window is going: end its shell.
    ///
    /// A login shell nobody can reach any more is not "its owner's business",
    /// it is a process left running with no window to type into. The listener
    /// thread behind it stays until the app exits — it is a bound loopback
    /// socket and a blocked accept, and unwinding it would cost a shutdown
    /// channel this does not otherwise need.
    pub fn close(&self, window: &str) {
        let open = self.sessions.lock().unwrap().remove(window);
        if let Some(open) = open {
            open.session.kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A start that opens nothing: it records what it was asked for and hands
    /// back an endpoint naming the call it was.
    fn recorder() -> (Arc<Mutex<Vec<Option<String>>>>, impl Fn(Option<String>) -> Result<(Endpoint, ()), String>)
    {
        let seen: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let recording = Arc::clone(&seen);
        (seen, move |cwd: Option<String>| {
            let mut seen = recording.lock().unwrap();
            seen.push(cwd);
            Ok((Endpoint { url: format!("ws://127.0.0.1:1/pty?token=t{}", seen.len()) }, ()))
        })
    }

    // — one PTY for the window's lifetime —

    #[test]
    fn a_second_ask_starts_no_second_shell() {
        let sessions: Mutex<HashMap<String, Open<()>>> = Mutex::new(HashMap::new());
        let (seen, start) = recorder();
        let first =
            attach_or_start(&sessions, "main", Some("/work/a".into()), &start).expect("started");
        let again =
            attach_or_start(&sessions, "main", Some("/work/b".into()), &start).expect("attached");
        assert_eq!(first.url, again.url, "the same endpoint, so the same PTY");
        assert_eq!(seen.lock().unwrap().len(), 1, "the shell was started exactly once");
        assert_eq!(sessions.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_repository_switch_never_moves_the_shell() {
        // The reader opens the pane in one repository, switches to another and
        // opens it again. The shell stays where its owner left it: "no
        // navigation cd's, restarts or re-attaches it" (specification
        // `01M21RJYQP`, decision 7).
        let sessions: Mutex<HashMap<String, Open<()>>> = Mutex::new(HashMap::new());
        let (seen, start) = recorder();
        attach_or_start(&sessions, "main", Some("/work/a".into()), &start).expect("started");
        attach_or_start(&sessions, "main", Some("/work/b".into()), &start).expect("attached");
        assert_eq!(*seen.lock().unwrap(), vec![Some("/work/a".to_string())]);
        assert_eq!(
            sessions.lock().unwrap()["main"].cwd,
            Some("/work/a".to_string()),
            "the recorded directory is the one it was started in"
        );
    }

    #[test]
    fn a_window_with_no_repository_still_gets_a_shell() {
        let sessions: Mutex<HashMap<String, Open<()>>> = Mutex::new(HashMap::new());
        let (seen, start) = recorder();
        attach_or_start(&sessions, "main", None, &start).expect("started");
        assert_eq!(*seen.lock().unwrap(), vec![None]);
    }

    #[test]
    fn a_failed_start_leaves_nothing_behind_to_attach_to() {
        let sessions: Mutex<HashMap<String, Open<()>>> = Mutex::new(HashMap::new());
        // `Endpoint` has no `Debug` on purpose — it carries a token — so the
        // refusal is read rather than compared.
        let refused = attach_or_start(&sessions, "main", None, |_| Err("no pty".to_string()));
        assert_eq!(refused.err(), Some("no pty".to_string()));
        assert!(sessions.lock().unwrap().is_empty(), "the next ask may still try");
    }

    #[test]
    fn a_token_matches_only_itself() {
        assert!(same_token("abc123", "abc123"));
        assert!(!same_token("abc123", "abc124"));
        assert!(!same_token("abc12", "abc123"));
        assert!(!same_token("abc1234", "abc123"));
        assert!(!same_token("", "abc123"));
    }

    #[test]
    fn a_minted_token_is_thirty_two_hex_characters() {
        let token = mint_token().expect("the OS has randomness");
        assert_eq!(token.len(), 32);
        assert!(token.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(token, mint_token().expect("the OS has randomness"));
    }

    #[test]
    fn the_exit_frame_says_what_happened() {
        let frame: serde_json::Value =
            serde_json::from_str(&exit_frame("the shell exited")).expect("valid json");
        assert_eq!(frame["exit"]["note"], "the shell exited");
    }
}
