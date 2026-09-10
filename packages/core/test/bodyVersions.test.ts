import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bodyVersion } from '../src/body.js';
import { bodyConflictDetails } from '../src/protocol.js';
import { DirectClient } from '../src/client.js';
import { git } from '../src/git.js';
import { OrkStore } from '../src/store.js';
import {
  ORK_BODY_CONFLICT,
  ORK_PRECONDITION_REQUIRED,
  OrkAppAuthoredError,
  OrkBodyConflictError,
  OrkFrozenError,
  OrkPreconditionRequiredError,
  type OrkError,
} from '../src/types.js';

/**
 * Conditional body saves (`01M21W85DD`), at the store — the invariants that
 * hold whatever transport is in front of them.
 *
 * The racing half of gate 6 ("race body replacements from one base") lives in
 * `packages/daemon/test/bodyVersions.test.ts`, where there is a real service
 * and two real clients to race.
 */

let repo: string;
let store: OrkStore;
const scratch: string[] = [];

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-bodyver-'));
  scratch.push(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  store = await OrkStore.init(repo);
});

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A doc with a body, and the version that body is at. */
async function doc(body: string): Promise<{ id: string; at: string }> {
  const made = await store.createNode({ type: 'doc', title: 'notes', body });
  return { id: made.fm.id, at: bodyVersion(made.body) };
}

describe('what a read carries', () => {
  it('puts the same version on a created node, a loaded one and a snapshot', async () => {
    const made = await store.createNode({ type: 'doc', title: 'notes', body: 'first draft' });
    const loaded = (await store.load(true)).get(made.fm.id)!;
    // The read path change: a loaded body no longer carries the serializer's
    // terminal newline, so these three are one string and one version.
    expect(loaded.body).toBe(made.body);
    expect(loaded.body).toBe('first draft');

    const client = new DirectClient(store);
    const seen = await client.resolve(made.fm.id);
    expect(seen.body).toBe('first draft');
    expect(seen.bodyVersion).toBe(bodyVersion('first draft'));

    const snapshot = await client.snapshot();
    const inGraph = snapshot.nodes.find((node) => node.fm.id === made.fm.id)!;
    expect(inGraph.bodyVersion).toBe(seen.bodyVersion);
  });

  it('gives one version to a body written with CRLF and trailing blank lines', async () => {
    const made = await store.createNode({
      type: 'doc',
      title: 'windows',
      body: 'line one\r\nline two\r\n\r\n\r\n',
    });
    const client = new DirectClient(store);
    const seen = await client.resolve(made.fm.id);
    expect(seen.body).toBe('line one\nline two');
    expect(seen.bodyVersion).toBe(bodyVersion('line one\nline two'));
  });
});

describe('a save that names the current version', () => {
  it('commits, and answers with the committed body and its new version', async () => {
    const { id, at } = await doc('before');
    const saved = await store.setBody(id, 'after', at);
    expect(saved.body).toBe('after');

    const client = new DirectClient(store);
    const seen = await client.resolve(id);
    expect(seen.body).toBe('after');
    expect(seen.bodyVersion).toBe(bodyVersion('after'));
    expect(seen.bodyVersion).not.toBe(at);
  });

  it('accepts a version read from text spelled differently on the way in', async () => {
    // The caller composed with CRLF and a trailing blank line; the version it
    // read is over the canonical form, and the save lands.
    const { id, at } = await doc('before');
    const saved = await store.setBody(id, 'after\r\nmore\n\n', at);
    expect(saved.body).toBe('after\nmore');
  });

  it('lets a caller save again against the version its own save committed', async () => {
    const { id, at } = await doc('one');
    await store.setBody(id, 'two', at);
    await store.setBody(id, 'three', bodyVersion('two'));
    expect((await new DirectClient(store).resolve(id)).body).toBe('three');
  });
});

describe('a save from a stale version', () => {
  it('is refused with ORK_BODY_CONFLICT carrying the current body and version', async () => {
    const { id, at } = await doc('the original');
    await store.setBody(id, 'somebody else got here first', at);

    const err = (await store
      .setBody(id, 'my edit, written against the original', at)
      .catch((e: OrkError) => e)) as OrkBodyConflictError;
    expect(err).toBeInstanceOf(OrkBodyConflictError);
    expect(err.code).toBe(ORK_BODY_CONFLICT);
    expect(err.body).toBe('somebody else got here first');
    expect(err.bodyVersion).toBe(bodyVersion('somebody else got here first'));
    expect(err.expected).toBe(at);
    // The machine-readable half the RPC envelope carries.
    expect(err.details).toEqual({
      id,
      body: 'somebody else got here first',
      bodyVersion: bodyVersion('somebody else got here first'),
      expected: at,
    });
  });

  it('writes nothing: the refusal means the body is exactly as it was', async () => {
    const { id, at } = await doc('the original');
    await store.setBody(id, 'theirs', at);
    const before = await store.nodeHistory(id);
    await expect(store.setBody(id, 'mine', at)).rejects.toBeInstanceOf(OrkBodyConflictError);
    expect((await new DirectClient(store).resolve(id)).body).toBe('theirs');
    // Not even a commit: a refused save is not a no-op write.
    expect(await store.nodeHistory(id)).toBe(before);
  });

  it('names a recovery that works — read again, redo the edit, save', async () => {
    const { id, at } = await doc('the original');
    await store.setBody(id, 'theirs', at);
    const err = (await store.setBody(id, 'mine', at).catch((e: OrkError) => e)) as OrkBodyConflictError;
    expect(err.message).toMatch(/read the body again/i);
    const merged = await store.setBody(id, `${err.body}\n\nmine`, err.bodyVersion);
    expect(merged.body).toBe('theirs\n\nmine');
  });
});

describe('a save that names no version', () => {
  it('is refused with ORK_PRECONDITION_REQUIRED and told how to get one', async () => {
    const { id } = await doc('untouched');
    const err = (await store.setBody(id, 'over the top', '').catch((e: OrkError) => e)) as OrkError;
    expect(err).toBeInstanceOf(OrkPreconditionRequiredError);
    expect(err.code).toBe(ORK_PRECONDITION_REQUIRED);
    expect(err.message).toContain('--expect-body-version');
    expect((await new DirectClient(store).resolve(id)).body).toBe('untouched');
  });

  it('is refused when the argument is missing on the wire, not defaulted', async () => {
    // RPC args arrive as an array; a client that sends two of them has named
    // no precondition, and that is the refusal rather than a free pass.
    const { id } = await doc('untouched');
    const wire = store as unknown as { setBody(id: string, body: string): Promise<unknown> };
    await expect(wire.setBody(id, 'over the top')).rejects.toBeInstanceOf(
      OrkPreconditionRequiredError,
    );
    expect((await new DirectClient(store).resolve(id)).body).toBe('untouched');
  });
});

describe('what does not invalidate a body precondition', () => {
  it('survives a title, a status, a claim and a metadata write in between', async () => {
    const made = await store.createNode({ type: 'feature', title: 'a ticket', body: 'the plan' });
    const at = bodyVersion(made.body);

    await store.setTitle(made.fm.id, 'a renamed ticket');
    await store.setStatus(made.fm.id, 'active');
    const held = await store.acquireClaim(made.fm.id, 'warboss');
    await store.setMeta(made.fm.id, { reviewed: true });
    await store.releaseClaim(made.fm.id, held.token);

    // Metadata is excluded from the version by construction, so the draft
    // written before all of that still lands.
    const saved = await store.setBody(made.fm.id, 'the plan, revised', at);
    expect(saved.body).toBe('the plan, revised');
    expect(saved.fm.title).toBe('a renamed ticket');
    expect(saved.fm.meta?.reviewed).toBe(true);
  });
});

describe('the rules a precondition does not buy past', () => {
  it('refuses a frozen node even with the current version', async () => {
    const made = await store.createNode({ type: 'decision', title: 'settled?' });
    await store.setStatus(made.fm.id, 'ruled');
    await expect(store.setBody(made.fm.id, 'rewrite history', bodyVersion(''))).rejects.toThrow(
      OrkFrozenError,
    );
  });

  it('refuses an app-authored record even with the current version', async () => {
    const target = await store.createNode({ type: 'feature', title: 'work', status: 'active' });
    const record = await store.createNode({
      type: 'session',
      title: 'a close-out',
      parent: target.fm.id,
      body: 'what happened',
    });
    await expect(
      store.setBody(record.fm.id, 'rewrote the audit record', bodyVersion('what happened')),
    ).rejects.toThrow(OrkAppAuthoredError);
    expect((await new DirectClient(store).resolve(record.fm.id)).body).toBe('what happened');
  });
});


describe('reading a conflict’s details off the wire', () => {
  /**
   * `details` rides the envelope as `unknown`, so the one caller that acts on
   * it rather than printing it checks the shape (`01M21W87H9`). A draft
   * reconciles against `body` and `bodyVersion`; reconciling against a cast
   * that happened to be wrong would put whatever a malformed envelope carried
   * in front of the reader as their node's text.
   */
  const conflict = (details: unknown) => Object.assign(new Error('moved on'), { details });

  it('reads the body and version a real refusal carries', () => {
    const err = conflict({
      id: '01aaa',
      body: 'what it stores now',
      bodyVersion: bodyVersion('what it stores now'),
      expected: bodyVersion(''),
    });
    expect(bodyConflictDetails(err)).toEqual({
      id: '01aaa',
      body: 'what it stores now',
      bodyVersion: bodyVersion('what it stores now'),
      expected: bodyVersion(''),
    });
  });

  it('answers null for anything that is not a body conflict’s payload', () => {
    expect(bodyConflictDetails(undefined)).toBeNull();
    expect(bodyConflictDetails(new Error('no details at all'))).toBeNull();
    expect(bodyConflictDetails(conflict(null))).toBeNull();
    expect(bodyConflictDetails(conflict('a string'))).toBeNull();
    expect(bodyConflictDetails(conflict({ owner: 'somebody' }))).toBeNull();
    // The two fields a draft reconciles against are required; a payload
    // missing either of them is not something to reconcile with.
    expect(bodyConflictDetails(conflict({ body: 'text' }))).toBeNull();
    expect(bodyConflictDetails(conflict({ bodyVersion: 'body-v1:ff' }))).toBeNull();
  });

  it('takes an empty body, which is a real body', () => {
    // A node emptied elsewhere conflicts like any other, and '' is the text it
    // now holds — falsy, and not absent.
    expect(bodyConflictDetails(conflict({ body: '', bodyVersion: bodyVersion('') }))).toEqual({
      id: '',
      body: '',
      bodyVersion: bodyVersion(''),
      expected: '',
    });
  });
});
