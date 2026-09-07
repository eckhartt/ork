/**
 * Which build of ork you are looking at, said in the status area.
 *
 * Two stamps reach the page: the chassis's, handed over with the loopback
 * endpoint, and the daemon's, which rides on the `hello` frame. They are the
 * same `ORK_BUILD` the CLI prints, and they are normally identical — the app
 * copies its own artifacts into `~/.ork/versions/<build>/` on launch and
 * spawns the daemon from there (decision `01M1WGV04P`).
 *
 * When they differ, the app was replaced under a daemon that is still running
 * from the build before it, and every op the new webview knows may be one the
 * old daemon does not. That is the same verdict `ork version` gives from the
 * terminal; this is it from the app's own side, where the fix — relaunch — is
 * one the reader can act on immediately.
 */

/** The stamp is `<short sha>@<ISO time>`; the sha is what identifies it to a
 *  reader, and the timestamp is what makes it too long for a header. The full
 *  text goes in the title attribute, so nothing is actually hidden. */
export function shortBuild(build: string): string {
  const at = build.indexOf('@');
  return at === -1 ? build : `${build.slice(0, at)}@…`;
}

export interface BuildStatus {
  /** What the status area shows. Null when neither side has said anything. */
  label: string | null;
  /** The untruncated stamps, for the title attribute. */
  detail: string | null;
  /** Whether the two disagree — the case worth drawing attention to. */
  mismatch: boolean;
}

export function buildStatus(chassis: string | null, daemon: string | null): BuildStatus {
  // Browser dev has no chassis, so the daemon's stamp stands alone; a page
  // that has not had its hello yet has nothing at all.
  if (chassis === null || daemon === null) {
    const only = chassis ?? daemon;
    return only === null
      ? { label: null, detail: null, mismatch: false }
      : { label: shortBuild(only), detail: only, mismatch: false };
  }
  if (chassis === daemon) {
    return { label: shortBuild(chassis), detail: chassis, mismatch: false };
  }
  return {
    label: `daemon ${shortBuild(daemon)} · app ${shortBuild(chassis)}  restart to update`,
    detail: `daemon ${daemon}\napp ${chassis}`,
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
}: {
  chassis: string | null;
  daemon: string | null;
}) {
  const { label, detail, mismatch } = buildStatus(chassis, daemon);
  if (label === null) return null;
  return (
    <span
      className="truncate"
      title={detail ?? undefined}
      style={mismatch ? { color: 'var(--color-danger)' } : { color: 'var(--color-ink-400)' }}
    >
      {label}
    </span>
  );
}
