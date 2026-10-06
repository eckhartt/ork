import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Terminal } from '@xterm/xterm';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { useOrk } from '../data/connection.js';
import {
  readTerminalShell,
  terminalShellTitle,
  toggleTerminalShell,
  type TerminalShell,
} from './terminalShell.js';
import { ACK_CHUNK, readTerminalFrame } from './terminalState.js';
import { terminalAsk, terminalTrouble, type TerminalAskInput } from './terminalEndpoint.js';
import { terminalOptions } from './terminalTheme.js';
import { MaximizeButton } from './MaximizeButton.js';
import type { Maximized } from './maximize.js';

/**
 * A real shell, in the left region of the split.
 *
 * This component owns a VIEW of a shell, never the shell. The PTY lives in the
 * chassis (`src-tauri/src/terminal/`) and is reached over a loopback WebSocket
 * whose URL and token come from `terminal_endpoint`: unmounting closes the
 * socket and leaves the shell running, mounting again replays the last
 * screenful and asks whatever is in the foreground to redraw itself. Closing
 * the pane is closing a window onto something that is still there.
 *
 * Two things here are load-bearing, and both are about feel rather than
 * features:
 *
 *   * bytes, not IPC — binary frames carry raw PTY output straight into
 *     `term.write`, so nothing on the path base64s or JSON-quotes a byte;
 *   * acknowledged writes — every chunk is acked back to the chassis from
 *     xterm's own parse callback, which is what lets the chassis stop reading
 *     the PTY while this end is behind. A ctrl-c mid-flood then lands on a
 *     backlog measured in kilobytes instead of megabytes. Removing the ack
 *     costs nothing visible until somebody cats a log file.
 */

/**
 * A URL in the output, clicked. The same path a link in a node body takes —
 * an anchor with `_blank` — so the two open the same way in the chassis and
 * there is no second opinion here about what "open a link" means.
 */
function openLink(_event: MouseEvent, uri: string): void {
  const anchor = document.createElement('a');
  anchor.href = uri;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  anchor.click();
}

export interface TerminalPaneProps {
  /** Close the pane. The shell keeps running; this is closing a window. */
  onClose: () => void;
  /**
   * Which pane has the workspace, if any — the whole state rather than a
   * boolean, because the header's button reads it back to say what it will do.
   *
   * Maximizing and restoring must never remount this component: the shell is
   * the chassis's, but the socket, the xterm instance and its scrollback are
   * this view's, and they are all created in one effect that runs on mount. So
   * the page changes this element's STYLE and nothing else — same tree
   * position, same key, no conditional around it — and xterm follows the new
   * box through the ResizeObserver the fit already hangs on.
   */
  maximized: Maximized;
  onToggleMaximize: () => void;
  /**
   * Where this pane publishes its "take the keyboard" handle, so the page's
   * Ctrl+` can reach a terminal it does not otherwise hold a reference to.
   * A ref rather than a callback prop because the target is an imperative
   * thing inside an effect, and there is nothing to re-render when it changes.
   */
  focusRef: RefObject<(() => void) | null>;
  /**
   * The stored preference: what a NEW shell is. The chassis is told it when
   * the pane asks for its endpoint and honours it for a shell it starts then;
   * a shell already running is what it is, and the header says which.
   */
  shell: TerminalShell;
  /** The header's button stores the other mode here, then asks for the switch. */
  onSetShell: (next: TerminalShell) => void;
}

export function TerminalPane({
  onClose,
  maximized,
  onToggleMaximize,
  focusRef,
  shell,
  onSetShell,
}: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  /**
   * The selected repository's checkout, for the chassis's own decision about
   * where a *new* shell opens: the launch checkout, else this, else the user's
   * home (specification `01M21RJYQP`, decision 7). On migrated graphs, the
   * graph on screen and its associated checkout, or unavailable
   * (`terminalEndpoint.ts`).
   *
   * A ref, and read at the moment the endpoint is asked for, because the ask
   * must not re-run when the selection moves: the shell is the window's, and a
   * second ask gets the endpoint that already exists whatever it names here.
   */
  const ork = useOrk();
  const selectedRef = useRef<TerminalAskInput>(ork);
  selectedRef.current = ork;
  const [trouble, setTrouble] = useState<string | null>(null);
  /**
   * The shell's parting words, or null while it is alive. This is the whole of
   * the dead-pane state: the header swaps to a restart button, and the screen
   * is left exactly as the shell left it — a dead terminal you cannot read is
   * worse than a dead terminal.
   */
  const [gone, setGone] = useState<string | null>(null);
  /**
   * What the shell in the slot actually is, and the chassis's one line when
   * that is not what was asked — "tmux is not installed". Null until the
   * endpoint answers; the header shows nothing until then.
   */
  const [running, setRunning] = useState<TerminalShell | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /**
   * The preference at the moment the endpoint is asked for. A ref for the
   * same reason `selectedRef` is: the ask must not re-run when it changes.
   */
  const shellRef = useRef(shell);
  shellRef.current = shell;
  /** Kept so the header's buttons can reach the live socket and terminal. */
  const termRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);

  const send = useCallback((payload: string | ArrayBufferView) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(payload);
  }, []);

  /**
   * Ask the chassis for a fresh shell in the same session slot.
   *
   * A request, not a rebuild: the socket, the terminal and this component all
   * survive it, and what comes back is a `respawned` frame that resets the
   * screen. The alternative — tearing down the pane and remounting it — would
   * reconnect to the same dead session and change nothing.
   */
  const restart = useCallback(() => {
    send(JSON.stringify({ respawn: true }));
    termRef.current?.focus();
  }, [send]);

  /**
   * Flip the preference and switch the running shell to match. The chassis
   * ends the one in the slot and starts the other kind: an `exit` frame and
   * then a `respawned` one, which is what the screen shows too.
   */
  const switchShell = useCallback(() => {
    const next = toggleTerminalShell(running ?? shell);
    onSetShell(next);
    send(JSON.stringify({ shell: next }));
    termRef.current?.focus();
  }, [onSetShell, running, send, shell]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // Look and palette come from the chrome's tokens (`terminalTheme.ts`),
    // read at mount: the pane opens in the app's colours, not xterm's.
    const term = new Terminal(terminalOptions());
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon(openLink));
    // OSC 52: what tmux's copy mode uses to reach the clipboard through us.
    term.loadAddon(new ClipboardAddon());
    term.open(host);
    termRef.current = term;
    focusRef.current = () => term.focus();

    // WebGL is what makes a flood cost nothing; xterm's built-in DOM renderer
    // is the silent fallback when the addon cannot start or loses its context.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // The DOM renderer is already in place; nothing to do.
    }

    const refit = () => {
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
    };
    refit();
    // Opening the pane is asking for the shell, so the keyboard comes here
    // without a second gesture. This is also what makes Ctrl+`'s open case
    // work without the page reaching into a component that does not exist yet.
    term.focus();

    let closed = false;
    /** Bytes parsed since the last acknowledgement went out. */
    let acking = 0;
    let ackQueued = false;
    const encoder = new TextEncoder();

    const flushAck = () => {
      ackQueued = false;
      if (acking === 0) return;
      send(JSON.stringify({ ack: acking }));
      acking = 0;
    };
    /**
     * Coalesced to one ack per task: a flood delivers many chunks per frame,
     * and one small frame back per chunk would spend the socket on
     * bookkeeping. The threshold is the safety valve — a very large chunk must
     * not wait for a timer to unblock the chassis.
     */
    const ack = (bytes: number) => {
      acking += bytes;
      if (acking >= ACK_CHUNK) {
        flushAck();
        return;
      }
      if (!ackQueued) {
        ackQueued = true;
        setTimeout(flushAck, 0);
      }
    };

    const resize = () => send(JSON.stringify({ resize: { cols: term.cols, rows: term.rows } }));

    const onData = term.onData((data) => send(encoder.encode(data)));
    // Mouse reports and bracketed paste arrive as a binary-ish string of code
    // units; each is one byte and has to go out as one byte.
    const onBinary = term.onBinary((data) => {
      const bytes = new Uint8Array(data.length);
      for (let index = 0; index < data.length; index += 1) {
        bytes[index] = data.charCodeAt(index) & 0xff;
      }
      send(bytes);
    });
    const onResize = term.onResize(() => resize());

    // The divider drag resizes this element live, at no re-renders per pixel,
    // so the grid follows from the element rather than from a prop.
    const observer = new ResizeObserver(refit);
    observer.observe(host);

    // A window on migrated graphs asks for its shell by the graph on screen;
    // with no associated checkout the chassis answers unavailable, and says
    // so in the pane rather than opening a shell anywhere else.
    const ask = terminalAsk(selectedRef.current, shellRef.current);
    void invoke<{ url: string; shell?: unknown; note?: unknown }>(ask.command, ask.args)
      .then((endpoint) => {
        if (closed) return;
        setRunning(readTerminalShell(endpoint.shell));
        setNote(typeof endpoint.note === 'string' && endpoint.note !== '' ? endpoint.note : null);
        const ws = new WebSocket(endpoint.url);
        ws.binaryType = 'arraybuffer';
        socketRef.current = ws;
        ws.onopen = () => {
          setTrouble(null);
          // Always, rather than only on a change: the chassis opens the pty at
          // 80×24 and the fit above has often already landed on that same size
          // for a default-width pane, so `onResize` would never fire.
          resize();
          refit();
          resize();
          term.focus();
        };
        ws.onmessage = (event) => {
          if (typeof event.data === 'string') {
            const frame = readTerminalFrame(event.data);
            if (frame.kind === 'exit') {
              term.write(`\r\n\x1b[33m${frame.note}\x1b[0m\r\n`);
              setGone(frame.note);
            } else if (frame.kind === 'respawned') {
              // A new shell in the same slot, and a new screen to match: the
              // chassis has already cleared its replay ring, so anything left
              // here would be the dead shell's, with a live prompt under it.
              term.reset();
              setGone(null);
              if (frame.shell !== null) setRunning(frame.shell);
              setNote(frame.note);
              resize();
            }
            return;
          }
          const bytes = new Uint8Array(event.data as ArrayBuffer);
          term.write(bytes, () => ack(bytes.length));
        };
        ws.onerror = () => setTrouble('the terminal connection failed');
        ws.onclose = () => {
          if (!closed) setTrouble('the terminal connection dropped — reopen the pane to reattach');
        };
      })
      .catch((err: unknown) => {
        const said = terminalTrouble(err);
        if (said.unavailable && !closed) term.write(`\x1b[33munavailable: ${said.message}\x1b[0m\r\n`);
        setTrouble(said.unavailable ? 'unavailable for this graph on this device' : said.message);
      });

    return () => {
      closed = true;
      observer.disconnect();
      onData.dispose();
      onBinary.dispose();
      onResize.dispose();
      // Closed, not killed: the shell is the chassis's and outlives this view.
      socketRef.current?.close();
      socketRef.current = null;
      term.dispose();
      termRef.current = null;
      focusRef.current = null;
    };
  }, [focusRef, send]);

  return (
    <section className="flex min-w-0 flex-1 flex-col bg-ink-950">
      <div className="flex shrink-0 items-center gap-2 border-b border-ink-850 px-3 py-2.5">
        <span className="text-[12.5px] font-semibold text-ink-50">Terminal</span>
        {/* A shell that exited is not an error — `exit` is a thing people
            type — so the note is ink rather than danger, and the restart
            button beside it carries the whole affordance. A connection that
            broke under us IS a fault, and says so. */}
        {gone !== null ? (
          <span className="truncate font-mono text-[10px] text-ink-400">{gone}</span>
        ) : (
          trouble !== null && (
            <span className="truncate font-mono text-[10px] text-danger">{trouble}</span>
          )
        )}
        {note !== null && gone === null && trouble === null && (
          <span className="truncate font-mono text-[10px] text-ink-400">{note}</span>
        )}
        <div className="min-w-0 flex-1" />
        {/* The shell's kind, and the switch. Pressed while tmux is what is
            running — the answer, not the preference — so a machine without
            tmux shows the button up even with the preference set. */}
        {running !== null && (
          <button
            type="button"
            onClick={switchShell}
            title={terminalShellTitle(running)}
            aria-pressed={running === 'tmux'}
            className="flex h-[22px] shrink-0 items-center rounded-[5px] border px-2 font-mono text-[10.5px] hover:text-ink-50"
            style={
              running === 'tmux'
                ? {
                    borderColor: 'var(--color-ink-700)',
                    background: 'var(--color-ink-800)',
                    color: 'var(--color-ink-50)',
                  }
                : { borderColor: 'var(--color-ink-800)', color: 'var(--color-ink-400)' }
            }
          >
            tmux
          </button>
        )}
        {gone !== null && (
          <button
            type="button"
            onClick={restart}
            title="start a new shell in this pane"
            className="flex h-[22px] shrink-0 items-center rounded-[5px] border border-ink-700 px-2 text-[11px] text-ink-50 hover:border-ink-600"
          >
            restart shell
          </button>
        )}
        {/* Beside the close, because the two are the same kind of thing: what
            this window onto the shell is doing with the space it has. */}
        <MaximizeButton pane="terminal" maximized={maximized} onToggle={onToggleMaximize} />
        <button
          type="button"
          onClick={onClose}
          title="close the terminal — the shell keeps running"
          className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] border border-ink-800 text-[11px] text-ink-400 hover:text-ink-50"
        >
          ✕
        </button>
      </div>
      {/* Clicking anywhere in the body takes the keyboard: xterm's own hit
          target is the rendered rows, and the margin around them is not it.
          The padding is on the wrapper rather than the host, because the fit
          addon measures the host and would size the grid past its own box. */}
      <div
        className="min-h-0 flex-1 overflow-hidden px-2 py-1"
        onMouseDown={() => termRef.current?.focus()}
      >
        <div className="h-full w-full" ref={hostRef} />
      </div>
    </section>
  );
}
