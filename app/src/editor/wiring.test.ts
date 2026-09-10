import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Where draft reconciliation is wired in (`01M21W87H9`).
 *
 * Three of decision 5's rules are properties of the code's *shape* rather than
 * of any one state transition, and driving them would need a daemon, a socket
 * and a DOM — which this app's static renders do not have. So they are claimed
 * against the source, the same split `repos/wiring.test.ts` already makes.
 */

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const CONNECTION = read('../data/connection.tsx');
const DRAFTS = read('./drafts.ts');
const BANNER = read('./UnsavedDrafts.tsx');

describe('a refusal reaches the draft that has to reconcile with it', () => {
  it('carries `details` off the envelope and not just the code', () => {
    // The competing body rides the refusal (`01M21W85DD`). A client that
    // dropped it would have to read the node again to find out what it nearly
    // destroyed — one more round trip, during which it can move again.
    expect(CONNECTION).toMatch(/code: body\.error\.code,\s*\n\s*details: body\.error\.details,/);
  });

  it('reconciles against the body the refusal carried, checking its shape', () => {
    expect(DRAFTS).toContain('bodyConflictDetails(err)');
    expect(DRAFTS).toContain("if (code === 'ORK_BODY_CONFLICT')");
  });
});

describe('a save goes out on the registration its text was typed in', () => {
  it('names that registration on the RPC, never the selected one', () => {
    // "Pending drafts continue saving through their original registration and
    // handle acquisition" (specification `01M21RJYQP`, decision 7). The
    // switcher's own wiring test pins the handle lookup; this pins that the
    // saver asks for one by registration at all.
    expect(DRAFTS).toContain("rpcOn<NodeSnapshot>(registration === '' ? null : registration");
    expect(DRAFTS).toContain('saver(entry.scope, entry.nodeId, text, base)');
  });

  it('retries a stranded row through the registration on the row', () => {
    expect(BANNER).toContain('flushDraft(draft.nodeId, draft.scope)');
    expect(BANNER).toContain('discardRecovery(draft.nodeId, draft.scope, draft.recoveryId ?? undefined)');
    expect(BANNER).toContain('discardDraft(draft.nodeId, draft.scope)');
  });
});

describe('the reconnect half of the comparison', () => {
  it('reconciles every open repository’s graph, not only the one on screen', () => {
    // The stranded draft is usually not the node on screen — it may be in
    // another tab, or in a repository this window is not showing — so the
    // comparison is driven from the shell's transport hook, where every
    // repository's snapshot arrives.
    expect(DRAFTS).toMatch(/for \(const \[registration, graph\] of graphs\)/);
    expect(DRAFTS).toContain('reconcileFromSnapshot(registration, graph.snapshot)');
  });

  it('is driven from the store, so the connection does not import it back', () => {
    // drafts.ts is wired *into* the connection (`setDraftSaver`, `useOrk`). A
    // connection that imported the store back would close the circle, and a
    // cycle between the two module-scope stores is a debugging afternoon
    // nobody needs.
    expect(CONNECTION).not.toContain("from '../editor/drafts");
  });
});
