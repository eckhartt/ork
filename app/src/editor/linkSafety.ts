/**
 * Which links in a node body the window will hand to the system to open
 * (ticket `01M44WRW8H`; specification `01M44SZ5ZZ` §8 and §12).
 *
 * A body is graph data, and on a migrated graph it is whatever the service
 * sent — which anyone holding a write key could have written. "An Ork graph
 * response does not provide an executable remote path" (decision
 * `01m42p6dvrac`): so only web and mail addresses become clickable. A
 * `file:` URL, an application or custom scheme, a script URL or a bare or
 * relative path stays on the page as inert text, with the address shown, and
 * nothing is opened, launched or resolved against this device.
 */

const OPENABLE = /^(https?:\/\/|mailto:)/i;

/** The href when a click may open it, otherwise null. */
export function openableHref(href: string): string | null {
  const trimmed = href.trim();
  return OPENABLE.test(trimmed) ? trimmed : null;
}
