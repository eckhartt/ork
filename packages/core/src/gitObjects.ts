import { createHash } from 'node:crypto';

/**
 * Git object IDs, computed here rather than asked of `git`.
 *
 * The migration has to "persist in the backup manifest the **expected result
 * tree hash** ... before each Git conversion" (specification `01M21RJYQP`,
 * decision 9), and *before* is the load-bearing word: the record is what lets
 * a resume recognize a conversion that completed while the checkpoint was
 * being lost. Asking Git for that hash would mean staging the result first,
 * which is a mutation — and a record written after the mutation it describes
 * answers a different question than the one decision 9 asks.
 *
 * Git's object IDs are a pure function of content, so there is nothing to ask.
 * A blob is `blob <length>\0<bytes>`; a tree is its entries concatenated as
 * `<mode> <name>\0<20 raw id bytes>`, sorted by name with a `/` appended to
 * directory names for the comparison only. Both hashes here are SHA-1, which
 * is Git's default object format; a repository on SHA-256 objects is detected
 * by the caller and the expected hash is recorded as absent rather than wrong.
 */

const NUL = Buffer.from([0]);

function objectId(kind: string, payload: Buffer): string {
  const header = Buffer.from(`${kind} ${payload.length}\0`, 'utf8');
  return createHash('sha1').update(Buffer.concat([header, payload])).digest('hex');
}

/** The object ID Git would give this content as a blob. */
export function blobId(content: Buffer | string): string {
  return objectId('blob', Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
}

/** One entry of a tree: the mode Git records, the name, and the object. */
export interface TreeEntry {
  /** `100644`, `100755`, `120000` for blobs; `40000` for a subtree. */
  mode: string;
  name: string;
  id: string;
}

/**
 * Git's tree entry order: byte-wise by name, with subtree names compared as
 * though they ended in `/`.
 *
 * The trailing slash is not cosmetic. Without it `foo.txt` sorts before the
 * directory `foo`, and a tree whose entries are in the wrong order hashes to
 * something Git would never have written — the object would be *valid* and
 * simply not the one the commit is about to contain.
 */
function compareEntries(a: TreeEntry, b: TreeEntry): number {
  const an = a.mode === '40000' ? `${a.name}/` : a.name;
  const bn = b.mode === '40000' ? `${b.name}/` : b.name;
  return Buffer.compare(Buffer.from(an, 'utf8'), Buffer.from(bn, 'utf8'));
}

export function treeId(entries: readonly TreeEntry[]): string {
  const sorted = [...entries].sort(compareEntries);
  const parts: Buffer[] = [];
  for (const entry of sorted) {
    parts.push(Buffer.from(`${entry.mode} ${entry.name}`, 'utf8'), NUL, Buffer.from(entry.id, 'hex'));
  }
  return objectId('tree', Buffer.concat(parts));
}

/** One file in a flat path → object map: what `git ls-tree -r` reports. */
export interface FlatEntry {
  mode: string;
  id: string;
}

interface Directory {
  files: Map<string, FlatEntry>;
  dirs: Map<string, Directory>;
}

function emptyDirectory(): Directory {
  return { files: new Map(), dirs: new Map() };
}

function hashDirectory(dir: Directory): string {
  const entries: TreeEntry[] = [];
  for (const [name, file] of dir.files) entries.push({ mode: file.mode, name, id: file.id });
  // Empty directories are already gone: `prune` removes them before this
  // runs, because Git holds no empty trees and a directory whose every file
  // was removed is a directory that is not in the result at all.
  for (const [name, sub] of dir.dirs) {
    entries.push({ mode: '40000', name, id: hashDirectory(sub) });
  }
  return treeId(entries);
}

function isEmpty(dir: Directory): boolean {
  if (dir.files.size > 0) return false;
  for (const sub of dir.dirs.values()) if (!isEmpty(sub)) return false;
  return true;
}

function prune(dir: Directory): void {
  for (const [name, sub] of [...dir.dirs]) {
    prune(sub);
    if (isEmpty(sub)) dir.dirs.delete(name);
  }
}

/**
 * The root tree ID of a whole flat file list — `git write-tree` without an
 * index, a worktree, or a mutation.
 *
 * Paths are `/`-separated and relative to the root, exactly as `git ls-tree
 * -r` prints them. Directories that end up holding nothing are dropped, which
 * is what Git does: there is no empty tree entry in a real tree.
 */
export function treeIdOfFiles(files: ReadonlyMap<string, FlatEntry>): string {
  const root = emptyDirectory();
  for (const [path, entry] of files) {
    const parts = path.split('/');
    const name = parts.pop() as string;
    let dir = root;
    for (const part of parts) {
      let next = dir.dirs.get(part);
      if (next === undefined) {
        next = emptyDirectory();
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.set(name, entry);
  }
  prune(root);
  return hashDirectory(root);
}

/** Parse `git ls-tree -r -z <ref>` output into the flat map above. */
export function parseLsTree(output: string): Map<string, FlatEntry> {
  const files = new Map<string, FlatEntry>();
  for (const record of output.split('\0')) {
    if (record === '') continue;
    // `<mode> <type> <id>\t<path>`
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const meta = record.slice(0, tab).split(/\s+/);
    if (meta.length < 3) continue;
    const [mode, type, id] = meta as [string, string, string];
    if (type !== 'blob') continue;
    files.set(record.slice(tab + 1), { mode, id });
  }
  return files;
}
