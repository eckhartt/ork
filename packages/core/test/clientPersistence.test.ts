import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  DEFAULT_PRESENTATION,
  SNAPSHOT_VERSION,
  type TabSnapshot,
} from '../src/viewState.js';
import {
  ORK_DEVICE_STATE_BAD_PATCH,
  ORK_DEVICE_STATE_CONFLICT,
  ORK_DEVICE_STATE_INVALID,
  ORK_DEVICE_STATE_LOCKED,
  ORK_DEVICE_STATE_UNSAFE,
  ORK_DEVICE_STATE_UNSUPPORTED,
  ORK_DEVICE_STATE_WRITE_FAILED,
  applyDeviceStatePatch,
  deviceStateRoot,
  emptyDeviceState,
  openClientPersistence,
  readDeviceState,
  withDeviceLock,
  type GraphRef,
  type RecordReader,
} from '../src/clientPersistence.js';

/**
 * ClientPersistence (`01M44WRCFC`): durable versioned device state with no
 * daemon. Every case runs against a disposable directory; nothing here reads
 * or writes a real Ork home.
 */

const A: GraphRef = { serviceId: 'svc-1', graphId: 'G1' };
const B: GraphRef = { serviceId: 'svc-1', graphId: 'G2' };
/** Same graph ID, different service: a different graph. */
const A_ELSEWHERE: GraphRef = { serviceId: 'svc-2', graphId: 'G1' };

const TABS: TabSnapshot = {
  v: SNAPSHOT_VERSION,
  tabs: [
    {
      id: 't1',
      focus: '01ROOT',
      sel: null,
      mode: null,
      viewport: { x: 10, y: -4, zoom: 1.5 },
      filter: {
        statuses: [],
        types: [],
        needsMe: false,
        frontier: false,
        touchedWithin: null,
        text: '',
        neighbourhood: null,
      },
    },
  ],
  activeId: 't1',
  mru: [],
};

let box: string;
let root: string;

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), 'ork-device-'));
  root = deviceStateRoot(join(box, 'home'));
  mkdirSync(join(box, 'home'), { mode: 0o700 });
});

afterEach(() => {
  try {
    chmodSync(root, 0o700);
  } catch {
    /* not every case creates it */
  }
  rmSync(box, { recursive: true, force: true });
});

const text = (path: string) => readFileSync(path, 'utf8');

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
}

describe('the state document, as pure functions', () => {
  it('moves open and selection together and keeps the selection in the set', () => {
    const start = emptyDeviceState();
    const opened = applyDeviceStatePatch(start, { open: [A, B], selected: B });
    expect(opened.ok && opened.state).toMatchObject({ revision: 1, open: [A, B], selected: B });
    if (!opened.ok) throw new Error('unreachable');
    // Closing the selected graph without moving the selection is refused,
    // not repaired.
    const closing = applyDeviceStatePatch(opened.state, { open: [A] });
    expect(closing).toMatchObject({ ok: false, code: ORK_DEVICE_STATE_BAD_PATCH });
    const closed = applyDeviceStatePatch(opened.state, { open: [A], selected: A });
    expect(closed.ok && closed.state.selected).toEqual(A);
  });

  it('merges preferences one field at a time', () => {
    const one = applyDeviceStatePatch(emptyDeviceState(), { preferences: { panelWidth: 500 } });
    if (!one.ok) throw new Error('unreachable');
    const two = applyDeviceStatePatch(one.state, { preferences: { railMode: 'collapsed' } });
    expect(two.ok && two.state.preferences).toEqual({
      ...DEFAULT_PREFERENCES,
      panelWidth: 500,
      railMode: 'collapsed',
    });
  });

  it('is a compare-and-swap when a revision is expected', () => {
    const result = applyDeviceStatePatch(emptyDeviceState(), { expectedRevision: 3, preferences: {} });
    expect(result).toMatchObject({ ok: false, code: ORK_DEVICE_STATE_CONFLICT });
  });

  it('refuses unknown versions and damaged fields instead of defaulting them', () => {
    expect(readDeviceState({ ...emptyDeviceState(), v: 2 })).toMatchObject({
      ok: false,
      code: ORK_DEVICE_STATE_UNSUPPORTED,
      version: 2,
    });
    const { terminalShell: _dropped, ...partial } = DEFAULT_PREFERENCES;
    expect(readDeviceState({ ...emptyDeviceState(), preferences: partial })).toMatchObject({
      ok: false,
      code: ORK_DEVICE_STATE_INVALID,
    });
    expect(readDeviceState({ ...emptyDeviceState(), open: [A], selected: B })).toMatchObject({
      ok: false,
      code: ORK_DEVICE_STATE_INVALID,
    });
  });
});

describe('ClientPersistence on disk', () => {
  it('starts empty without creating anything, and round-trips through a fresh instance', () => {
    const store = openClientPersistence(root);
    expect(store.readState()).toEqual({ ok: true, state: emptyDeviceState(), stored: false });
    expect(existsSync(root)).toBe(false);

    store.patchState({ open: [A, B], selected: A, preferences: { terminalWidth: 720 } });
    // A second instance is a second process as far as the store can tell:
    // nothing is cached between them.
    const again = openClientPersistence(root).readState();
    expect(again).toMatchObject({
      ok: true,
      stored: true,
      state: { revision: 1, open: [A, B], selected: A, preferences: { terminalWidth: 720 } },
    });
  });

  it('keeps everything owner-only and names files by opaque identity', () => {
    const store = openClientPersistence(root);
    store.patchState({ open: [A], selected: A });
    store.writeView({ serviceId: 'svc-1', graphId: '../../etc/passwd' }, { presentation: { viewMode: 'tree' } });
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, 'state.json')).mode & 0o777).toBe(0o600);
    const views = readdirSync(join(root, 'records', 'view'));
    expect(views).toHaveLength(1);
    expect(views[0]).toMatch(/^[0-9a-f]{64}\.json$/);
  });

  it('retains the previous valid document on every write', () => {
    const store = openClientPersistence(root);
    store.patchState({ open: [A], selected: A });
    const first = text(join(root, 'state.json'));
    store.patchState({ preferences: { activityOpen: true } });
    expect(text(join(root, 'state.previous.json'))).toBe(first);
  });

  it('refuses an unsupported stored version and leaves its bytes alone', () => {
    const store = openClientPersistence(root);
    store.patchState({ open: [A], selected: A });
    const newer = JSON.stringify({ v: 9, revision: 4, somethingNew: true });
    writeFileSync(join(root, 'state.json'), newer);
    expect(store.readState()).toMatchObject({ ok: false, code: ORK_DEVICE_STATE_UNSUPPORTED, version: 9 });
    expect(codeOf(() => store.patchState({ preferences: { panelWidth: 300 } }))).toBe(
      ORK_DEVICE_STATE_UNSUPPORTED,
    );
    expect(text(join(root, 'state.json'))).toBe(newer);
  });

  it('refuses a damaged document, keeps the previous one, and recovers only when asked', () => {
    const store = openClientPersistence(root);
    store.patchState({ open: [A], selected: A });
    store.patchState({ open: [A, B], selected: B });
    writeFileSync(join(root, 'state.json'), '{"v":1,"revis');
    expect(store.readState()).toMatchObject({
      ok: false,
      code: ORK_DEVICE_STATE_INVALID,
      previousAvailable: true,
    });
    expect(codeOf(() => store.patchState({ selected: A }))).toBe(ORK_DEVICE_STATE_INVALID);
    expect(text(join(root, 'state.json'))).toBe('{"v":1,"revis');

    const restored = store.restorePreviousState();
    expect(restored).toMatchObject({ open: [A], selected: A });
    expect(restored.revision).toBeGreaterThan(1);
    // The damaged document was set aside for diagnosis, not deleted.
    const aside = readdirSync(root).filter((name) => name.startsWith('state.refused-'));
    expect(aside).toHaveLength(1);
    expect(text(join(root, aside[0]!))).toBe('{"v":1,"revis');
  });

  it('reports a write that did not become durable, and the stored state is unchanged', () => {
    const failing = openClientPersistence(root, {
      faults: {
        beforeRename: (path) => {
          if (path.endsWith('state.json')) throw new Error('injected: disk full');
        },
      },
    });
    openClientPersistence(root).patchState({ open: [A], selected: A });
    const before = text(join(root, 'state.json'));
    expect(codeOf(() => failing.patchState({ preferences: { panelWidth: 999 } }))).toBe(
      ORK_DEVICE_STATE_WRITE_FAILED,
    );
    expect(text(join(root, 'state.json'))).toBe(before);
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('reports a real filesystem refusal as not saved', () => {
    const store = openClientPersistence(root);
    store.patchState({ open: [A], selected: A });
    chmodSync(root, 0o500);
    expect(codeOf(() => store.patchState({ preferences: { panelWidth: 999 } }))).toBe(
      ORK_DEVICE_STATE_WRITE_FAILED,
    );
    chmodSync(root, 0o700);
    expect(store.readState()).toMatchObject({ ok: true, state: { revision: 1 } });
  });

  it('refuses a directory or lock wider than its owner, without repairing it', () => {
    mkdirSync(root, { mode: 0o700 });
    chmodSync(root, 0o755);
    const store = openClientPersistence(root);
    expect(codeOf(() => store.readState())).toBe(ORK_DEVICE_STATE_UNSAFE);
    expect(codeOf(() => store.patchState({ selected: null }))).toBe(ORK_DEVICE_STATE_UNSAFE);
    expect(statSync(root).mode & 0o777).toBe(0o755);

    chmodSync(root, 0o700);
    writeFileSync(join(root, 'device.lock'), '', { mode: 0o644 });
    chmodSync(join(root, 'device.lock'), 0o644);
    expect(codeOf(() => store.patchState({ selected: null }))).toBe(ORK_DEVICE_STATE_UNSAFE);
    expect(statSync(join(root, 'device.lock')).mode & 0o777).toBe(0o644);
  });

  it('holds the lock only briefly and reports, not hangs, when another writer has it', () => {
    const store = openClientPersistence(root, { lockTimeoutMs: 50 });
    store.patchState({ open: [A], selected: A });
    // flock belongs to the open file description, so a second open in this
    // same process contends exactly as another process would.
    withDeviceLock(join(root, 'device.lock'), () => {
      expect(codeOf(() => store.patchState({ preferences: { panelWidth: 1 } }))).toBe(ORK_DEVICE_STATE_LOCKED);
    });
    expect(store.patchState({ preferences: { panelWidth: 2 } }).revision).toBe(2);
  });
});

describe('short writes', () => {
  it('finishes a document that the disk accepts a few bytes at a time', () => {
    let calls = 0;
    const store = openClientPersistence(root, {
      faults: {
        write: (fd, bytes, offset) => {
          calls += 1;
          return writeSync(fd, bytes, offset, Math.min(7, bytes.length - offset));
        },
      },
    });
    store.patchState({ open: [A, B], selected: B, preferences: { panelWidth: 480 } });
    expect(calls).toBeGreaterThan(10);
    expect(openClientPersistence(root).readState()).toMatchObject({
      ok: true,
      state: { open: [A, B], selected: B, preferences: { panelWidth: 480 } },
    });
  });

  it('refuses a write that stops short, and publishes nothing', () => {
    openClientPersistence(root).patchState({ open: [A], selected: A });
    const before = text(join(root, 'state.json'));
    const store = openClientPersistence(root, {
      faults: {
        // The first call takes a few bytes, and then the disk takes no more.
        write: (fd, bytes, offset) => (offset === 0 ? writeSync(fd, bytes, 0, 5) : 0),
      },
    });
    expect(codeOf(() => store.patchState({ preferences: { panelWidth: 999 } }))).toBe(
      ORK_DEVICE_STATE_WRITE_FAILED,
    );
    expect(text(join(root, 'state.json'))).toBe(before);
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('per-graph views', () => {
  it('are keyed by service and graph identity, never by graph ID alone', () => {
    const store = openClientPersistence(root);
    store.writeView(A, { tabs: TABS, presentation: { viewMode: 'tree' } });
    expect(store.readView(A)).toMatchObject({ view: { tabs: TABS }, refusal: null, revision: 1 });
    expect(store.readView(A).view.presentation).toEqual({ ...DEFAULT_PRESENTATION, viewMode: 'tree' });
    expect(store.readView(A_ELSEWHERE)).toMatchObject({ view: { tabs: null }, revision: 0 });
    // A view write never touches the shared state document.
    expect(existsSync(join(root, 'state.json'))).toBe(false);
  });

  it('patch presentation fields without dropping the tabs', () => {
    const store = openClientPersistence(root);
    store.writeView(A, { tabs: TABS });
    store.writeView(A, { presentation: { showArchived: true } });
    expect(store.readView(A)).toMatchObject({
      view: { tabs: TABS, presentation: { showArchived: true } },
      revision: 2,
    });
  });

  it('preserve refused tabs until a tab write sets the record aside', () => {
    const store = openClientPersistence(root);
    store.writeView(A, { tabs: TABS });
    const [file] = readdirSync(join(root, 'records', 'view'));
    const path = join(root, 'records', 'view', file!);
    const doc = JSON.parse(text(path));
    doc.value.tabs = { v: 7, future: true };
    writeFileSync(path, JSON.stringify(doc));

    expect(store.readView(A)).toMatchObject({ view: { tabs: null }, refusal: expect.stringMatching(/version 7/) });
    store.writeView(A, { presentation: { direction: 'DOWN' } });
    expect(JSON.parse(text(path)).value.tabs).toEqual({ v: 7, future: true });

    store.writeView(A, { tabs: TABS });
    expect(store.readView(A)).toMatchObject({ view: { tabs: TABS }, refusal: null });
    const aside = readdirSync(join(root, 'records', 'view')).filter((name) => name.includes('.refused-'));
    expect(aside).toHaveLength(1);
  });

  it('refuse a newer record envelope rather than downgrade it', () => {
    const store = openClientPersistence(root);
    store.writeView(A, { tabs: TABS });
    const [file] = readdirSync(join(root, 'records', 'view'));
    const path = join(root, 'records', 'view', file!);
    const newer = JSON.stringify({ v: 2, kind: 'view', key: 'x', revision: 5, value: {} });
    writeFileSync(path, newer);
    expect(codeOf(() => store.writeView(A, { presentation: { viewMode: 'tree' } }))).toBe(
      ORK_DEVICE_STATE_UNSUPPORTED,
    );
    expect(text(path)).toBe(newer);
  });
});

describe('a failed write never turns retained state into empty defaults', () => {
  const failOn = (suffix: RegExp) =>
    openClientPersistence(root, {
      faults: {
        beforeRename: (path) => {
          if (suffix.test(path)) throw new Error('injected: disk full');
        },
      },
    });

  const viewPath = (): string => {
    const [file] = readdirSync(join(root, 'records', 'view')).filter((name) => !name.includes('.refused-'));
    return join(root, 'records', 'view', file!);
  };

  it('keeps a damaged view record in place when its replacement fails', () => {
    openClientPersistence(root).writeView(A, { tabs: TABS });
    const path = viewPath();
    writeFileSync(path, '{"v":1,"kind":"view","key":');
    const store = failOn(/records\/view\/[0-9a-f]{64}\.json$/);
    expect(codeOf(() => store.writeView(A, { presentation: { viewMode: 'tree' } }))).toBe(
      ORK_DEVICE_STATE_WRITE_FAILED,
    );
    expect(text(path)).toBe('{"v":1,"kind":"view","key":');
    // Still reported as refused — not silently an empty, clean view.
    expect(store.readView(A).refusal).not.toBeNull();
  });

  it('keeps refused tabs in place when the tab write that would replace them fails', () => {
    openClientPersistence(root).writeView(A, { tabs: TABS });
    const path = viewPath();
    const doc = JSON.parse(text(path));
    doc.value.tabs = { v: 7, future: true };
    writeFileSync(path, JSON.stringify(doc));
    const before = text(path);
    const store = failOn(/records\/view\/[0-9a-f]{64}\.json$/);
    expect(codeOf(() => store.writeView(A, { tabs: TABS }))).toBe(ORK_DEVICE_STATE_WRITE_FAILED);
    expect(text(path)).toBe(before);
    expect(store.readView(A)).toMatchObject({ refusal: expect.stringMatching(/version 7/) });
    // Once the disk recovers, the write lands and the refused copy is kept aside.
    openClientPersistence(root).writeView(A, { tabs: TABS });
    expect(store.readView(A)).toMatchObject({ view: { tabs: TABS }, refusal: null });
    const aside = readdirSync(join(root, 'records', 'view')).filter((name) => name.includes('.refused-'));
    expect(aside.map((name) => text(join(root, 'records', 'view', name)))).toContain(before);
  });

  it('keeps the current document when an explicit restore fails', () => {
    const ok = openClientPersistence(root);
    ok.patchState({ open: [A], selected: A });
    ok.patchState({ open: [A, B], selected: B });
    writeFileSync(join(root, 'state.json'), '{"v":1,"revis');
    const store = failOn(/state\.json$/);
    expect(codeOf(() => store.restorePreviousState())).toBe(ORK_DEVICE_STATE_WRITE_FAILED);
    expect(text(join(root, 'state.json'))).toBe('{"v":1,"revis');
    expect(store.readState()).toMatchObject({ ok: false, code: ORK_DEVICE_STATE_INVALID });
  });

  it('refuses a missing current document while a previous one is retained', () => {
    const store = openClientPersistence(root);
    store.patchState({ open: [A], selected: A });
    store.patchState({ preferences: { panelWidth: 300 } });
    rmSync(join(root, 'state.json'));
    expect(store.readState()).toMatchObject({ ok: false, code: ORK_DEVICE_STATE_INVALID, previousAvailable: true });
    expect(codeOf(() => store.patchState({ selected: null }))).toBe(ORK_DEVICE_STATE_INVALID);
    expect(store.restorePreviousState()).toMatchObject({ open: [A], selected: A });
  });
});

describe('the per-record compare-and-swap primitive', () => {
  interface Note {
    text: string;
  }
  const readNote: RecordReader<Note> = (value) =>
    typeof value === 'object' && value !== null && typeof (value as Note).text === 'string'
      ? { ok: true, value: { text: (value as Note).text } }
      : { ok: false, reason: 'not a note' };

  it('lands on the expected revision and answers a stale writer with the current record', () => {
    const store = openClientPersistence(root);
    const key = 'svc-1\u0000G1\u000001NODE';
    expect(store.readRecord('draft', key, readNote)).toEqual({ state: 'absent', revision: 0 });
    expect(store.casRecord('draft', key, 0, { text: 'first' }, readNote)).toMatchObject({ ok: true, revision: 1 });
    expect(store.casRecord('draft', key, 1, { text: 'window one' }, readNote)).toMatchObject({
      ok: true,
      revision: 2,
    });
    // Window two read revision 1 and is now stale: it is told what is there,
    // so it can keep its own text as a recovery copy. Nothing is replaced.
    const stale = store.casRecord('draft', key, 1, { text: 'window two' }, readNote);
    expect(stale).toEqual({
      ok: false,
      code: ORK_DEVICE_STATE_CONFLICT,
      current: { state: 'ok', revision: 2, value: { text: 'window one' } },
    });
    expect(store.readRecord('draft', key, readNote)).toMatchObject({ value: { text: 'window one' } });
  });

  it('refuses values its reader refuses, and kinds that are not short machine words', () => {
    const store = openClientPersistence(root);
    expect(codeOf(() => store.casRecord('draft', 'k', 0, { text: 1 } as unknown as Note, readNote))).toBe(
      ORK_DEVICE_STATE_BAD_PATCH,
    );
    expect(codeOf(() => store.readRecord('../x', 'k', readNote))).toBe(ORK_DEVICE_STATE_BAD_PATCH);
  });

  it('removes a record only at its current revision, keeping a copy aside; a stale removal removes nothing', () => {
    const store = openClientPersistence(root);
    const key = '/laptop/plans';
    expect(store.removeRecord('note', key, 0, readNote)).toEqual({ ok: true, removed: false, aside: null });
    store.casRecord('note', key, 0, { text: 'first' }, readNote);
    store.casRecord('note', key, 1, { text: 'second' }, readNote);
    const stale = store.removeRecord('note', key, 1, readNote);
    expect(stale).toEqual({ ok: false, code: ORK_DEVICE_STATE_CONFLICT, current: { state: 'ok', revision: 2, value: { text: 'second' } } });
    const removed = store.removeRecord('note', key, 2, readNote);
    expect(removed).toMatchObject({ ok: true, removed: true });
    expect(store.readRecord('note', key, readNote)).toEqual({ state: 'absent', revision: 0 });
    const aside = (removed as { aside: string }).aside;
    expect(JSON.parse(readFileSync(aside, 'utf8'))).toMatchObject({ v: 1, kind: 'note', key, revision: 2, value: { text: 'second' } });
  });
});

describe('several processes at once', () => {
  it('serialize, and independent preference fields from each survive', async () => {
    // Four writers, each owning one preference field and patching only it,
    // plus open/selection churn. Run as real processes against one root.
    const script = join(box, 'writer.ts');
    const entry = join(import.meta.dirname, '..', 'src', 'clientPersistence.ts');
    writeFileSync(
      script,
      `import { openClientPersistence } from ${JSON.stringify(entry)};
const [root, field, rounds] = process.argv.slice(2);
const store = openClientPersistence(root, { lockTimeoutMs: 10000 });
const graphs = [{ serviceId: 's', graphId: 'G1' }, { serviceId: 's', graphId: 'G2' }];
for (let i = 1; i <= Number(rounds); i += 1) {
  if (field === 'open') {
    const open = i % 2 ? graphs : [graphs[0]];
    store.patchState({ open, selected: open[open.length - 1] });
  } else if (field === 'railMode') {
    store.patchState({ preferences: { railMode: i === Number(rounds) ? 'collapsed' : 'auto' } });
  } else {
    store.patchState({ preferences: { [field]: 100 + i } });
  }
}
`,
    );
    const rounds = 15;
    const fields = ['terminalWidth', 'panelWidth', 'railMode', 'open'];
    await Promise.all(
      fields.map(
        (field) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, [script, root, field, String(rounds)], { stdio: 'pipe' });
            let err = '';
            child.stderr.on('data', (chunk) => (err += chunk));
            child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${field}: ${err}`))));
          }),
      ),
    );
    const read = openClientPersistence(root).readState();
    if (!read.ok) throw new Error(read.reason);
    expect(read.state.revision).toBe(rounds * fields.length);
    expect(read.state.preferences).toMatchObject({
      terminalWidth: 100 + rounds,
      panelWidth: 100 + rounds,
      railMode: 'collapsed',
    });
    expect(read.state.open).toEqual([
      { serviceId: 's', graphId: 'G1' },
      { serviceId: 's', graphId: 'G2' },
    ]);
    expect(read.state.selected).toEqual({ serviceId: 's', graphId: 'G2' });
  }, 60_000);
});
