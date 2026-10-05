import { EXIT_UNKNOWN, isUnknownOutcome, type NodeSnapshot } from '@ork/core';

/**
 * Output discipline: --json output and exit codes are a public API.
 *
 * Exit 0 = completed, 1 = every rejected or failed outcome and every usage
 * error, 3 = the two unknown classes — a mutation whose reply was lost, and a
 * navigation whose result never came (specification `01M21RJYQP`, decision 4).
 * The identifier, not the exit status, is the precise signal; the status is
 * what a shell script can branch on without parsing anything.
 *
 * JSON errors go to stdout as { "error": { "code", "message" } } so scripts
 * never parse prose.
 */

// The node projection and the tree walk are the shared query adapter's
// (`@ork/core/remote`): the server answers `list` with the same two
// functions, so they are re-exported here rather than kept as copies.
export { nodeJson, walkTree, type TreeEntry } from '@ork/core/remote';

export function shortId(id: string): string {
  return id.slice(0, 10).toLowerCase();
}

/**
 * Facts about a node that its own frontmatter line cannot show. Archived is
 * here rather than in the status column because it is no longer a status: the
 * column says what happened to the node, and this says whether you should be
 * seeing it — which, in a listing that had to be asked for (`--all`,
 * `--archived`), is the thing that distinguishes one row from the next.
 */
export function badge(node: NodeSnapshot): string {
  const parts: string[] = [];
  if (node.derived.archived) parts.push('📦 archived');
  if (node.derived.blocked) parts.push('⛔ blocked');
  if (node.derived.superseded) parts.push('↯ superseded');
  return parts.length ? `  [${parts.join(', ')}]` : '';
}

export function nodeLine(node: NodeSnapshot): string {
  const status = node.fm.status.padEnd(8);
  return `${shortId(node.fm.id)}  ${status} ${node.fm.type.padEnd(9)} ${node.fm.title}${badge(node)}`;
}

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export function fail(message: string, json: boolean, code = 'ORK_ERROR'): never {
  if (json) printJson({ error: { code, message } });
  else process.stderr.write(`ork: ${message}\n`);
  // One rule, in one place: an unknown outcome is not a failure and must not
  // be reported as one. A script that branches on 1 would treat "it may have
  // committed" as "it did not", which is the mistake that produces duplicates.
  process.exit(isUnknownOutcome(code) ? EXIT_UNKNOWN : 1);
}
