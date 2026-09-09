import { useEffect, useMemo, useRef, useState } from 'react';
import type { ActivityCommit, GraphSnapshot, OrkConfig } from '@ork/core/types';
import { useOrk } from '../data/connection.js';
import {
  ENTRY_WINDOW,
  RAW_WINDOW,
  deriveEntries,
  groupByDay,
  keywordColor,
  relativeTime,
  verbColor,
  type NodeEntry,
  type SystemEntry,
} from './activity.js';
import { typeColor } from './palette.js';
import { MaximizeButton } from './MaximizeButton.js';
import { HIDDEN_PANE, type Maximized, type PaneLayout } from './maximize.js';

/**
 * The activity drawer: what changed since you last looked.
 *
 * A bottom drawer under the canvas+panel split (ruled at claim time over the
 * spec's right rail), listing the data branch's recent commits — `layout:`
 * noise dropped, same-node bursts coalesced, titles resolved from the live
 * snapshot. Full drawer width gives each entry one row; day headers become
 * sticky section dividers. Nothing animates: WKWebView, so the drawer appears
 * and disappears instantly.
 *
 * The feed can say what and when, never who — session attribution does not
 * exist in the data, and nothing here claims otherwise.
 */

/**
 * Fixed height: tall enough for a screenful of one-row entries, short enough
 * to leave the canvas its shape. Not draggable, not stored — see
 * `activityPrefs.ts` for why.
 */
const DRAWER_HEIGHT = 264;

/** Relative times refresh on a coarse tick; 60s is ample for `4m` → `5m`. */
const TICK_MS = 60_000;

export interface ActivityDrawerProps {
  snapshot: GraphSnapshot;
  config: OrkConfig | null;
  selectedId: string | null;
  /**
   * Select the node on the canvas. Never a focus change — the drawer selects,
   * it does not navigate — and never a zoom: the page raises the camera's
   * `user-select`, which pans an off-screen node into view and leaves one that
   * is already on screen exactly where it is.
   */
  onSelect: (id: string) => void;
  onClose: () => void;
  /**
   * How the page has sized this drawer: its own fixed height, the whole
   * workspace, or no box at all while another pane is maximized.
   *
   * `hidden` is a style and never an unmount — the log this drawer fetched, and
   * the subscription that keeps it fresh, belong to a drawer the reader is
   * coming back to.
   */
  layout: PaneLayout;
  /** Which pane has the workspace — the header's button reads it back. */
  maximized: Maximized;
  onToggleMaximize: () => void;
}

export function ActivityDrawer({
  snapshot,
  config,
  selectedId,
  onSelect,
  onClose,
  layout,
  maximized,
  onToggleMaximize,
}: ActivityDrawerProps) {
  const { rpc, subscribe, status } = useOrk();
  const [commits, setCommits] = useState<ActivityCommit[] | null>(null);
  const [failed, setFailed] = useState(false);
  /** When the log last arrived — the header's sync age. */
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  /**
   * Both take a new identity on every broadcast; the fetch effect must re-run
   * on neither — new data reaches it through the subscription, not through
   * effect churn.
   */
  const rpcRef = useRef(rpc);
  const subscribeRef = useRef(subscribe);
  useEffect(() => {
    rpcRef.current = rpc;
    subscribeRef.current = subscribe;
  });

  /**
   * Fetch on open, then again whenever the daemon broadcasts new graph state —
   * which covers every mutation, hand edits via the watcher, and sync (a sync
   * RPC broadcasts too). The derivation re-runs whole on each fetch; entries
   * are never patched in place.
   */
  useEffect(() => {
    if (status !== 'online') return;
    let cancelled = false;
    const refresh = () => {
      void rpcRef.current<ActivityCommit[]>('activityLog', [RAW_WINDOW])
        .then((log) => {
          if (cancelled) return;
          setCommits(log);
          setFailed(false);
          const at = Date.now();
          setSyncedAt(at);
          setNow(at);
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
    };
    refresh();
    const unsubscribe = subscribeRef.current((event) => {
      if (event.type === 'repo.snapshot' || event.type === 'repo.event') refresh();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [status]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const entries = useMemo(() => deriveEntries(commits ?? [], snapshot), [commits, snapshot]);
  const groups = useMemo(() => groupByDay(entries, now), [entries, now]);

  return (
    <div
      className={`flex flex-col overflow-hidden border-t border-ink-850 bg-ink-950 ${
        // Maximized it is the column; otherwise it is the fixed drawer it has
        // always been, and the fixed height is what makes restoring exact.
        layout === 'fills' ? 'min-h-0 flex-1' : 'shrink-0'
      }`}
      style={
        layout === 'hidden' ? HIDDEN_PANE : { height: layout === 'fills' ? undefined : DRAWER_HEIGHT }
      }
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-ink-850 px-3.5 py-[7px]">
        <span className="text-[12.5px] font-semibold text-ink-50">Activity</span>
        <span className="font-mono text-[10px] text-ink-600">last {ENTRY_WINDOW}</span>
        <span className="ml-auto font-mono text-[10px] text-ink-600">
          {failed
            ? 'log unavailable'
            : syncedAt === null
              ? 'loading…'
              : `synced ${relativeTime(syncedAt, now)}${relativeTime(syncedAt, now) === 'now' ? '' : ' ago'}`}
        </span>
        <MaximizeButton pane="activity" maximized={maximized} onToggle={onToggleMaximize} />
        <button
          type="button"
          onClick={onClose}
          title="close the activity feed"
          className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] border border-ink-800 text-[11px] text-ink-400 hover:text-ink-50"
        >
          ✕
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {groups.map((group) => (
          <div key={group.label}>
            <div className="sticky top-0 z-10 flex items-center gap-2.5 bg-ink-950 px-3.5 pb-1 pt-2 font-mono text-[10px] uppercase tracking-[0.09em] text-ink-600">
              {group.label}
              <span className="h-px flex-1 bg-ink-850" />
            </div>
            {group.entries.map((entry) =>
              entry.kind === 'system' ? (
                <SystemRow key={entry.hash} entry={entry} now={now} />
              ) : (
                <NodeRow
                  key={entry.hashes[0]}
                  entry={entry}
                  now={now}
                  config={config}
                  selected={entry.nodeId === selectedId}
                  onSelect={onSelect}
                />
              ),
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * The standard row, the spec's two-line entry anatomy adapted to one row:
 * type dot, coloured lead verb, current title (one-line clamp), short id,
 * relative time, then any coalesced secondary verbs inline after separators.
 * Clicking selects the node, and brings it into view if it is not already in
 * one — a pan, never a zoom, and nothing at all when it is on screen.
 */
function NodeRow({
  entry,
  now,
  config,
  selected,
  onSelect,
}: {
  entry: NodeEntry;
  now: number;
  config: OrkConfig | null;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(entry.nodeId)}
      className="flex h-7 w-full items-center gap-[9px] overflow-hidden border-l-2 px-3.5 text-left hover:bg-ink-900"
      style={{
        borderLeftColor: selected ? 'var(--color-type-feature)' : 'transparent',
        background: selected ? 'var(--color-ink-900)' : undefined,
      }}
    >
      <span
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{
          background: entry.type === undefined ? 'var(--color-ink-400)' : typeColor(entry.type),
          opacity: entry.archived ? 0.45 : 1,
        }}
      />
      <span
        className="shrink-0 whitespace-nowrap font-mono text-[10.5px] tracking-[0.04em]"
        style={{ color: verbColor(entry.lead, entry.type, config) }}
      >
        {entry.lead.text}
      </span>
      <span
        className="min-w-0 shrink truncate text-[12.5px]"
        style={{ color: entry.archived ? 'var(--color-ink-600)' : 'var(--color-ink-200)' }}
      >
        {entry.title}
      </span>
      <span className="shrink-0 font-mono text-[10.5px] text-ink-600">{entry.shortId}</span>
      <span className="shrink-0 font-mono text-[10.5px] text-ink-600">
        {relativeTime(entry.timestamp, now)}
      </span>
      {entry.secondary.length > 0 && (
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-400">
          {entry.secondary.map((piece, index) => (
            <span key={index}>
              <span className="text-ink-700">{`${index === 0 ? '' : '  '}${piece.marker} `}</span>
              {piece.text}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}

/**
 * A system interrupt — config / migrate. Full-width, visually distinct, never
 * coalesced, and not clickable: there is no node behind it.
 */
function SystemRow({ entry, now }: { entry: SystemEntry; now: number }) {
  return (
    <div className="flex items-center gap-[9px] overflow-hidden border-y border-ink-850 bg-ink-900 px-3.5 py-[7px]">
      <span
        className="shrink-0 font-mono text-[9.5px] uppercase tracking-[0.09em]"
        style={{ color: keywordColor(entry.keyword) }}
      >
        {entry.keyword}
      </span>
      <span className="min-w-0 flex-1 truncate text-[12px] text-ink-200">{entry.text}</span>
      <span className="shrink-0 font-mono text-[10.5px] text-ink-600">
        {relativeTime(entry.timestamp, now)}
      </span>
    </div>
  );
}
