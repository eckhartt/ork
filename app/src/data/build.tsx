/**
 * Which build of ork you are looking at, said in the status area.
 *
 * Three artifacts meet on this page and all three name a build: the page
 * itself, from the manifest vite substituted into it (`buildManifest.ts`); the
 * chassis, handed over with the loopback endpoint; and the daemon, which rides
 * on the `hello` frame. They are the same manifest the CLI reads, and in a
 * coherent install they are byte-identical — one build mints one ID and every
 * artifact of that build carries it (specification `01M21RJYQP`, decision 4).
 *
 * When they differ, two builds are in play on one machine: the app was
 * replaced under a daemon still running from the build before it, or a page
 * was loaded from one installation against another's daemon. Ordinary work is
 * already refused at that point — the daemon answers `ORK_BUILD_MISMATCH` and
 * the socket never gets a hello — so this is the passive half of the verdict:
 * what the reader sees before, and after, they act on it.
 *
 * A build ID is a UUID and nothing about it is readable, so what is *shown* is
 * the manifest's label (the source revision and the build time). Identity is
 * always the ID; the label is never compared.
 */
import type { BuildManifest } from '@ork/core/types';
import { appBuild } from './buildManifest';

/**
 * A build, short enough for a status line. The label is `<revision>@<ISO
 * time>`, and the revision is what identifies it to a reader; a bare ID has no
 * such half, so it is cut to its first group. The untruncated text goes in the
 * title attribute, so nothing is actually hidden.
 */
export function shortBuild(build: string): string {
  const at = build.indexOf('@');
  if (at !== -1) return `${build.slice(0, at)}@…`;
  const dash = build.indexOf('-');
  return dash === -1 ? build : `${build.slice(0, dash)}…`;
}

/** One of the three artifacts on this page, as far as it has spoken. */
export interface BuildParty {
  /** `app`, `chassis`, `daemon` — what the reader is told disagrees. */
  who: string;
  id: string;
  /** The readable form, where that party sent its whole manifest. */
  label: string | null;
}

export interface BuildStatus {
  /** What the status area shows. */
  label: string;
  /** The untruncated builds, for the title attribute. */
  detail: string;
  /** Whether the parties that have spoken disagree — the case worth drawing to. */
  mismatch: boolean;
}

const shown = (party: BuildParty): string => shortBuild(party.label ?? party.id);

/**
 * The verdict over every party that has said anything.
 *
 * The page always has: it read its own manifest at import. The chassis is
 * absent in browser development, and the daemon is absent until its hello — or
 * for good, when the daemon refused this page as a mismatch, which is exactly
 * when the two-build form has to be on screen.
 */
export function buildStatus(
  chassis: string | null,
  daemon: BuildManifest | null,
  app: BuildManifest = appBuild,
): BuildStatus {
  const parties: BuildParty[] = [{ who: 'app', id: app.id, label: app.label }];
  if (chassis !== null) parties.push({ who: 'chassis', id: chassis, label: null });
  if (daemon !== null) parties.push({ who: 'daemon', id: daemon.id, label: daemon.label });
  const first = parties[0]!;
  if (parties.every((party) => party.id === first.id)) {
    return { label: shown(first), detail: app.label, mismatch: false };
  }
  // Daemon first: it is the one that has to be restarted.
  const ordered = [...parties].sort((a, b) =>
    a.who === 'daemon' ? -1 : b.who === 'daemon' ? 1 : 0,
  );
  return {
    label: `${ordered.map((party) => `${party.who} ${shown(party)}`).join(' · ')}  restart to update`,
    detail: ordered.map((party) => `${party.who} ${party.label ?? party.id}`).join('\n'),
    mismatch: true,
  };
}

/**
 * The stamp, drawn. Split from the verdict the way `OfflineNotice` is split
 * from its ask: what it looks like in every state can be pinned as markup,
 * with no chassis, no daemon and no DOM.
 */
export function BuildStamp({
  chassis,
  daemon,
  app,
}: {
  chassis: string | null;
  daemon: BuildManifest | null;
  app?: BuildManifest;
}) {
  const { label, detail, mismatch } = buildStatus(chassis, daemon, app);
  return (
    <span
      className="truncate"
      title={detail}
      style={mismatch ? { color: 'var(--color-danger)' } : { color: 'var(--color-ink-400)' }}
    >
      {label}
    </span>
  );
}
