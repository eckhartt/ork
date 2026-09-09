import {
  STATUS_CATEGORIES,
  bodyVersion,
  type GraphSnapshot,
  type NodeSnapshot,
  type StatusCategory,
} from '@ork/core/types';

/**
 * A graph the size of the one we promise to draw, generated rather than
 * recorded. The benchmark needs a shape nobody hand-writes — 1500 nodes, nested
 * several deep, with relations that mostly cross container boundaries, which is
 * exactly the case sibling-only layout ignores — and it needs the same shape
 * every run, or a wall-clock comparison is comparing two different graphs.
 *
 * So: no `Math.random`, no `Date.now`. Everything here is a pure function of the
 * seed, down to the order the edges come out in.
 */

/** Every generated node has an empty body, and they all name the same version. */
const EMPTY_BODY_VERSION = bodyVersion('');

/**
 * The statuses the generated graph uses. The names are the category words
 * themselves — this graph has no config behind it, and what the benchmark
 * needs from a status is a spread of states to colour and count, not a
 * vocabulary. A real repo's names are its own; the categories are everyone's.
 */
const BENCH_STATUSES: readonly StatusCategory[] = STATUS_CATEGORIES;

/** mulberry32 — small, fast, and identical on every platform we run on. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Ids that sort the way real ones do. A ULID is fixed-width and monotonic in
 * creation time, so sorting by id is sorting by age — which is the whole reason
 * model order buys us stability, and the benchmark would flatter itself if it
 * used ids that sorted some other way. Base-32 rather than Crockford's alphabet;
 * the digits differ, the ordering property is the same.
 */
export function benchId(index: number): string {
  return `01KZS${index.toString(32).toUpperCase().padStart(21, '0')}`;
}

const EDGE_KINDS = ['blocks', 'relates', 'informs', 'supersedes'] as const;

/**
 * The instant the bench graph's `lastActivity` dates are spread back from —
 * fixed, not the clock, so one seed is always one graph. A benchmark that
 * wants the recency axis to do real work passes this as `projectTree`'s `now`.
 */
export const BENCH_NOW = Date.parse('2026-06-01T00:00:00Z');

const TITLES = [
  'auth',
  'the daemon watches the working tree for changes',
  'worktree executor',
  'a title long enough to wrap onto a second line in the card',
  'canvas',
  'relation-aware auto-layout, measured end to end and then some more words',
  'cli surface',
  'editor save path',
];

export interface SyntheticSpec {
  /** Total nodes, including containers. */
  nodes: number;
  seed: number;
  /** Top-level containers — the roll-up level a reader navigates by. */
  topLevel: number;
  /** Deepest nesting; 4 means top-level plus three levels inside it. */
  maxDepth: number;
  /** Mean relation edges per node. */
  relationsPerNode: number;
  /** Share of relations whose endpoints live under different top-level nodes. */
  crossFraction: number;
  /**
   * Share of relations between actual siblings. These are the only ones
   * sibling-only layout can already see, so a fixture without them would hand
   * stage 1 an empty graph and flatter anything compared against it.
   */
  siblingFraction: number;
  /**
   * Whether cross-area relations respect an underlying order — area 3 may
   * depend on area 7, never the other way round. A project with a real flow
   * through it looks like this; one where everything blocks everything looks
   * like the default. The difference decides whether there is any order for a
   * layout to find, so both get measured.
   */
  areaFlow?: boolean;
}

/**
 * Roughly what the real graph looks like at the size we promised: a dozen
 * top-level areas, four levels deep, and most relations pointing outside their
 * own container — a fifth of them between siblings, which is the share layout
 * has always been able to act on.
 */
export const BENCH_SPEC: SyntheticSpec = {
  nodes: 1500,
  seed: 0x0ec0de,
  topLevel: 12,
  maxDepth: 4,
  relationsPerNode: 1.2,
  crossFraction: 0.55,
  siblingFraction: 0.2,
};

interface Built {
  snapshot: GraphSnapshot;
  /** Depth of each node, 0 for top-level. */
  depth: Map<string, number>;
  /** The top-level ancestor of each node — itself, for a top-level node. */
  area: Map<string, string>;
}

/** Weights per depth; most nodes sit two or three levels in, as they do for real. */
const DEPTH_WEIGHTS = [0.12, 0.3, 0.36, 0.22];

function pickDepth(next: () => number, maxDepth: number): number {
  const roll = next();
  let acc = 0;
  for (let d = 1; d <= maxDepth; d += 1) {
    acc += DEPTH_WEIGHTS[d - 1] ?? 0;
    if (roll < acc) return d;
  }
  return maxDepth;
}

export function syntheticGraph(spec: SyntheticSpec = BENCH_SPEC): GraphSnapshot {
  return buildSynthetic(spec).snapshot;
}

/**
 * The generator proper. Containment first, then relations over the finished
 * forest — an edge needs to know which area each end is in before it can be
 * asked to cross between them.
 */
export function buildSynthetic(spec: SyntheticSpec): Built {
  const next = rng(spec.seed);
  const depth = new Map<string, number>();
  const area = new Map<string, string>();
  const parentOf = new Map<string, string | undefined>();
  /** Candidate parents by depth — anything already created can take children. */
  const atDepth: string[][] = Array.from({ length: spec.maxDepth }, () => []);
  const ids: string[] = [];

  for (let i = 0; i < spec.nodes; i += 1) {
    const id = benchId(i);
    ids.push(id);
    if (i < spec.topLevel) {
      depth.set(id, 0);
      area.set(id, id);
      parentOf.set(id, undefined);
      atDepth[0]!.push(id);
      continue;
    }
    // Deepest first, so an early node still lands somewhere when the level it
    // drew has nothing in it yet.
    let d = pickDepth(next, spec.maxDepth);
    while (d > 0 && atDepth[d - 1]!.length === 0) d -= 1;
    const pool = atDepth[d - 1]!;
    const parent = pool[Math.floor(next() * pool.length)]!;
    depth.set(id, d);
    area.set(id, area.get(parent)!);
    parentOf.set(id, parent);
    if (d < spec.maxDepth) atDepth[d]!.push(id);
  }

  // Relations. Sources are walked in id order and each target is drawn from a
  // sorted pool, so the edge list is a function of the seed alone.
  const byArea = new Map<string, string[]>();
  const byParent = new Map<string, string[]>();
  for (const id of ids) {
    const list = byArea.get(area.get(id)!);
    if (list) list.push(id);
    else byArea.set(area.get(id)!, [id]);
    // Top-level nodes are siblings of each other; they just have no parent to
    // key on.
    const key = parentOf.get(id) ?? '';
    const siblings = byParent.get(key);
    if (siblings) siblings.push(id);
    else byParent.set(key, [id]);
  }
  const areas = [...byArea.keys()].sort();
  const ancestorsOf = (id: string): Set<string> => {
    const out = new Set<string>();
    let current = parentOf.get(id);
    while (current) {
      out.add(current);
      current = parentOf.get(current);
    }
    return out;
  };

  const edges = new Map<string, { to: string; type: string }[]>();
  for (const id of ids) {
    // A mean of 1.2 is two edges 20% of the time and one the rest, which keeps
    // link density near the readable ceiling the research flagged.
    const whole = Math.floor(spec.relationsPerNode);
    const count = whole + (next() < spec.relationsPerNode - whole ? 1 : 0);
    for (let e = 0; e < count; e += 1) {
      const roll = next();
      const home = area.get(id)!;
      let pool: string[];
      if (roll < spec.crossFraction) {
        const others = spec.areaFlow
          ? areas.filter((a) => a > home)
          : areas.filter((a) => a !== home);
        if (others.length === 0) continue;
        pool = byArea.get(others[Math.floor(next() * others.length)]!)!;
      } else if (roll < spec.crossFraction + spec.siblingFraction) {
        pool = byParent.get(parentOf.get(id) ?? '')!;
      } else {
        pool = byArea.get(home)!;
      }
      const to = pool[Math.floor(next() * pool.length)]!;
      // Ancestor-to-descendant relations are a real shape, but they are their
      // own hazard under hierarchy handling and would muddy a timing number.
      // A unit test covers them; the benchmark stays on the intended case.
      if (to === id || ancestorsOf(id).has(to) || ancestorsOf(to).has(id)) continue;
      const type = EDGE_KINDS[Math.floor(next() * EDGE_KINDS.length)]!;
      const list = edges.get(id);
      if (list) list.push({ to, type });
      else edges.set(id, [{ to, type }]);
    }
  }

  const nodes: NodeSnapshot[] = ids.map((id, i) => {
    const title = TITLES[Math.floor(next() * TITLES.length)]!;
    const status = BENCH_STATUSES[Math.floor(next() * BENCH_STATUSES.length)]!;
    const parent = parentOf.get(id);
    const own = edges.get(id);
    const type = depth.get(id)! < 2 ? 'plan' : 'feature';
    return {
      fm: {
        id,
        type,
        title: `${title} ${i}`,
        status,
        ...(parent ? { parent } : {}),
        ...(own ? { edges: own } : {}),
      },
      body: '',
      bodyVersion: EMPTY_BODY_VERSION,
      file: `nodes/${id}.md`,
      derived: {
        // The name is the category here, and archiving is its own axis now: a
        // tenth of the graph is put away, spread over every state, which is the
        // shape a badge counting two axes has to draw.
        category: status,
        archived: i % 10 === 0,
        blocked: false,
        blockers: [],
        superseded: false,
        supersededBy: [],
        // Spread back from a FIXED instant rather than from the clock, so two
        // builds of the same seed are the same graph. A recency benchmark
        // passes `BENCH_NOW` as `projectTree`'s `now`; everything else ignores
        // the field, which is the point of pinning it.
        lastActivity: new Date(BENCH_NOW - Math.floor(next() * 180) * 86_400_000).toISOString(),
      },
    };
  });

  return { snapshot: { nodes, problems: [] }, depth, area };
}

// ── mutations ────────────────────────────────────────────────────────────
// Churn is what happens between two layouts, so the harness needs a second
// graph that differs from the first by one realistic edit. Each of these
// returns a new snapshot and touches nothing else.

function clone(snapshot: GraphSnapshot): GraphSnapshot {
  return {
    nodes: snapshot.nodes.map((n) => ({ ...n, fm: { ...n.fm }, derived: { ...n.derived } })),
    problems: [...snapshot.problems],
  };
}

/** Deterministic pick: the node at a fixed fraction through the sorted ids. */
function pickAt(snapshot: GraphSnapshot, fraction: number): NodeSnapshot {
  const sorted = [...snapshot.nodes].sort((a, b) => a.fm.id.localeCompare(b.fm.id));
  return sorted[Math.floor(sorted.length * fraction)]!;
}

/**
 * A new node, with a fresh id that sorts after everything — the case model
 * order is supposed to absorb without moving anyone else.
 */
export function addNode(snapshot: GraphSnapshot, parentFraction = 0.4): GraphSnapshot {
  const out = clone(snapshot);
  const parent = pickAt(snapshot, parentFraction);
  out.nodes.push({
    fm: {
      id: benchId(snapshot.nodes.length + 1),
      type: 'feature',
      title: 'a node that did not exist a moment ago',
      status: 'todo',
      parent: parent.fm.id,
    },
    body: '',
    bodyVersion: EMPTY_BODY_VERSION,
    file: 'nodes/added.md',
    derived: {
      category: 'todo',
      archived: false,
      blocked: false,
      blockers: [],
      superseded: false,
      supersededBy: [],
      // It did not exist a moment ago, so it was touched a moment ago.
      lastActivity: new Date(BENCH_NOW).toISOString(),
    },
  });
  return out;
}

/**
 * One relation between two areas that had none. The whole point of stage 2 is
 * that this edge moves things; the question the churn number answers is how
 * much of the canvas it is allowed to move.
 */
export function addCrossEdge(snapshot: GraphSnapshot): GraphSnapshot {
  const out = clone(snapshot);
  const source = pickAt(out, 0.25);
  const target = pickAt(out, 0.85);
  source.fm.edges = [...(source.fm.edges ?? []), { to: target.fm.id, type: 'blocks' }];
  return out;
}

/**
 * A status change. Nothing in the layout input reads status, so this is the
 * control arm: any displacement at all means the harness is measuring noise.
 */
export function flipStatus(snapshot: GraphSnapshot): GraphSnapshot {
  const out = clone(snapshot);
  const node = pickAt(out, 0.6);
  node.fm.status = node.fm.status === 'done' ? 'active' : 'done';
  return out;
}

/**
 * A node becomes blocked. Unlike status this one is visible to layout — the
 * badge makes the card taller — so it is the smallest real geometry change
 * there is, and a useful floor for the other numbers.
 */
export function blockNode(snapshot: GraphSnapshot): GraphSnapshot {
  const out = clone(snapshot);
  const node = pickAt(out, 0.5);
  node.derived = { ...node.derived, blocked: true, blockers: ['whoever'] };
  return out;
}
