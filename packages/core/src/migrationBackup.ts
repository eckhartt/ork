import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { hashDocument } from './fence.js';
import type { Format3Plan } from './format3.js';
import { directGit, type GitSeam } from './git.js';
import { fsyncDirectory, fsyncFile } from './service.js';
import { OrkError } from './types.js';

/**
 * The immutable backup inventory: what a conversion saved before it touched
 * anything, hashed so the fence can name it.
 *
 * Decision 9's second checkpoint — "Save Git bundles covering each data
 * branch's reachable history, byte copies of legacy layouts/tethers/recents
 * and available UI exports ... Hash the inventory and verify readable bundles
 * ... Store backups in a migration-ID directory under Ork home, outside
 * versions. Retain indefinitely until an explicit operator prune; never prune
 * the last recovery set automatically."
 *
 * The document is written **once** and never rewritten. That is what lets the
 * fence carry its hash: "fence hashes identify the immutable inventory, not a
 * changing checkpoint document". The checkpoint that does change is the
 * journal, and it is a different file for exactly this reason.
 *
 * The inventory also carries the conversion record — expected result tree,
 * source head, commit marker, and every file the transformation is permitted
 * to touch — because decision 9 requires that record to exist *before* the
 * conversion, and this is the durable document that exists before it.
 */

/** One saved artifact: where it came from, where it went, and its hash. */
export interface BackupItem {
  kind: 'bundle' | 'file';
  /** The path it was read from, absolute. */
  source: string;
  /** Its path inside the migration directory, relative to that directory. */
  stored: string;
  bytes: number;
  /** SHA-256 over the stored bytes. */
  hash: string;
  /** Set on a legacy artifact this conversion retires after publication. */
  retire?: true;
}

/** The exact permitted transformation, as the inventory records it. */
export interface ConversionRecord {
  sourceHead: string;
  expectedTree: string | null;
  marker: string;
  /** Every node file the splice rewrites, with its before and after hashes. */
  nodes: Format3Plan['nodes'];
  writes: string[];
  removals: string[];
  retainedUnmigrated: Format3Plan['retainedUnmigrated'];
  format: { from: unknown; to: number };
}

export interface BackupInventory {
  ork: 'migration-inventory';
  version: 1;
  migration: string;
  createdAt: string;
  repository: {
    commonDir: string;
    dataDir: string;
    branch: string;
    head: string;
  };
  items: BackupItem[];
  conversion: ConversionRecord;
}

/** The inventory's file name inside a migration-ID directory. */
export const INVENTORY_FILE = 'inventory.json';

/** Where one repository's backup set lives inside a migration directory. */
export function repositoryBackupDir(migrationDir: string, registration: string): string {
  return join(migrationDir, 'repositories', registration);
}

async function hashFile(path: string): Promise<{ hash: string; bytes: number }> {
  const bytes = await readFile(path);
  return { hash: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

async function saveCopy(source: string, target: string): Promise<BackupItem | null> {
  if (!existsSync(source)) return null;
  await mkdir(dirname(target), { recursive: true });
  // A byte copy, not a read-and-write: a legacy document this build cannot
  // parse still has to survive verbatim, because parsing it is exactly what
  // recovery may need to do later with a different tool.
  await copyFile(source, target);
  fsyncFile(target);
  const { hash, bytes } = await hashFile(target);
  return { kind: 'file', source, stored: target, bytes, hash };
}

/**
 * Save everything this repository would need to be put back, verify it, and
 * write the hashed inventory.
 *
 * Verification is not optional and not deferred: an unreadable bundle
 * discovered after the conversion is a recovery set that never existed. `git
 * bundle verify` is run against the bundle this function just wrote, and a
 * failure throws before any conversion is permitted to begin.
 */
export async function backUpRepository(input: {
  migrationId: string;
  migrationDir: string;
  registration: string;
  commonDir: string;
  dataDir: string;
  branch: string;
  head: string;
  plan: Format3Plan;
  seam?: GitSeam;
}): Promise<{ dir: string; inventory: BackupInventory; hash: string }> {
  const seam = input.seam ?? directGit;
  const dir = repositoryBackupDir(input.migrationDir, input.registration);
  await mkdir(dir, { recursive: true });

  const items: BackupItem[] = [];

  // The data branch's reachable history, as one file. `--all` would carry
  // branches this migration has no business restoring; the data branch is the
  // thing being converted and it is the thing that is saved.
  const bundle = join(dir, 'data-branch.bundle');
  await rm(bundle, { force: true });
  await seam.git(input.dataDir, 'bundle', 'create', bundle, input.branch);
  fsyncFile(bundle);
  if (!(await seam.gitOk(input.dataDir, 'bundle', 'verify', bundle))) {
    throw new OrkError(
      `the backup bundle at ${bundle} does not verify — the conversion stops before it starts`,
      'ORK_MIGRATE_BACKUP',
    );
  }
  const bundleHash = await hashFile(bundle);
  items.push({
    kind: 'bundle',
    source: join(input.dataDir, '.git'),
    stored: bundle,
    bytes: bundleHash.bytes,
    hash: bundleHash.hash,
  });

  // Byte copies of every layout document, migrated or not. The migrated one
  // is about to change and the rest are about to be recorded as retained; a
  // recovery set that held only the one that changed would not restore the
  // directory.
  const layoutDir = join(input.dataDir, 'layout');
  const layout = await readdir(layoutDir, { withFileTypes: true }).catch(() => []);
  for (const entry of layout.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    const item = await saveCopy(join(layoutDir, entry.name), join(dir, 'layout', entry.name));
    if (item !== null) items.push(item);
  }

  // The legacy per-repository tether file, if this repository still has one.
  // "Backed-up legacy tether files are retired and the new registry receives
  // no imported legacy tethers" — saved here, removed at publication, and
  // never read as tethers by anything.
  const legacyTethers = join(input.commonDir, 'ork', 'tethers.json');
  const tetherItem = await saveCopy(legacyTethers, join(dir, 'legacy', 'tethers.json'));
  if (tetherItem !== null) items.push({ ...tetherItem, retire: true });

  const inventory: BackupInventory = {
    ork: 'migration-inventory',
    version: 1,
    migration: input.migrationId,
    createdAt: new Date().toISOString(),
    repository: {
      commonDir: input.commonDir,
      dataDir: input.dataDir,
      branch: input.branch,
      head: input.head,
    },
    items,
    conversion: {
      sourceHead: input.plan.head,
      expectedTree: input.plan.expectedTree,
      marker: input.plan.marker,
      nodes: input.plan.nodes,
      writes: input.plan.writes.map((write) => write.file),
      removals: [...input.plan.removals],
      retainedUnmigrated: input.plan.retainedUnmigrated,
      format: input.plan.format,
    },
  };
  const text = JSON.stringify(inventory, null, 2) + '\n';
  const path = join(dir, INVENTORY_FILE);
  await writeFile(path, text, 'utf8');
  fsyncFile(path);
  fsyncDirectory(dir);
  return { dir, inventory, hash: hashDocument(text) };
}

/** Read an inventory back, and answer null when it is absent or foreign. */
export async function readInventory(dir: string): Promise<BackupInventory | null> {
  const text = await readFile(join(dir, INVENTORY_FILE), 'utf8').catch(() => null);
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const doc = value as Record<string, unknown> | null;
  if (doc === null || doc.ork !== 'migration-inventory' || doc.version !== 1) return null;
  return doc as unknown as BackupInventory;
}

/**
 * The inventory's hash, as the fence recorded it, checked against the file.
 *
 * "An upgrade record whose backup hash no longer matches its file stops in
 * maintenance until explicit recovery" is decision 6's rule for local state,
 * and this is the same rule for a repository's recovery set: a resume that
 * trusted an inventory somebody had edited would be resuming against a
 * transformation record that is no longer the one the conversion committed to.
 */
export async function inventoryHashMatches(dir: string, expected: string): Promise<boolean> {
  const text = await readFile(join(dir, INVENTORY_FILE), 'utf8').catch(() => null);
  if (text === null) return false;
  return hashDocument(text) === expected;
}

/** Retire the legacy artifacts this inventory marked, after publication. */
export async function retireLegacySources(inventory: BackupInventory): Promise<string[]> {
  const retired: string[] = [];
  for (const item of inventory.items) {
    if (item.retire !== true) continue;
    // Only ever after the copy has been verified to exist: a retirement that
    // removed a source whose backup was missing would be a deletion.
    const saved = await stat(item.stored).catch(() => null);
    if (saved === null || saved.size !== item.bytes) continue;
    await rm(item.source, { force: true });
    fsyncDirectory(dirname(item.source));
    retired.push(item.source);
  }
  return retired;
}
