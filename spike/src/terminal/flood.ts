// Synthetic terminal flood. Lines imitate what ork's panes will actually
// carry — build output, agent tool events, diffs, stack traces — with ANSI
// color and the occasional wide/unicode glyph to stress the glyph atlas.
//
// The pool is pre-generated with a seeded RNG so runs are comparable across
// machines and engines, and so string construction stays off the hot path:
// the flood loop only slices and joins.

const ESC = "\x1b[";
const R = `${ESC}0m`;
const dim = (s: string) => `${ESC}2m${s}${R}`;
const red = (s: string) => `${ESC}31m${s}${R}`;
const green = (s: string) => `${ESC}32m${s}${R}`;
const yellow = (s: string) => `${ESC}33m${s}${R}`;
const cyan = (s: string) => `${ESC}36m${s}${R}`;
const bold = (s: string) => `${ESC}1m${s}${R}`;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS =
  "graph node edge writer queue socket session worktree frontmatter ulid canvas layout branch commit rebase daemon executor planner context assembly".split(
    " ",
  );

const FILES = [
  "src/graph/store.ts",
  "src/graph/edge-index.ts",
  "src/daemon/socket.ts",
  "src/daemon/writer-queue.ts",
  "src/cli/session-close.ts",
  "src/canvas/NodeCard.tsx",
  "src/executor/worktree.ts",
];

export function buildLinePool(count = 1024, seed = 0x0421): string[] {
  const rnd = mulberry32(seed);
  const pick = <T,>(arr: T[]) => arr[Math.floor(rnd() * arr.length)];
  const word = () => pick(WORDS);
  const ts = () => {
    const h = String(Math.floor(rnd() * 24)).padStart(2, "0");
    const m = String(Math.floor(rnd() * 60)).padStart(2, "0");
    const s = String(Math.floor(rnd() * 60)).padStart(2, "0");
    const ms = String(Math.floor(rnd() * 1000)).padStart(3, "0");
    return dim(`[${h}:${m}:${s}.${ms}]`);
  };

  const pool: string[] = [];
  for (let i = 0; i < count; i++) {
    const roll = rnd();
    let line: string;
    if (roll < 0.35) {
      line = `${ts()} ${green("✓")} compiled ${pick(FILES)} ${dim(`(${Math.floor(rnd() * 90 + 3)}ms)`)}`;
    } else if (roll < 0.55) {
      line = `${ts()} ${cyan("tool_use")} Bash ${dim(JSON.stringify({ command: `git ${word()} --${word()}` }))}`;
    } else if (roll < 0.7) {
      line =
        rnd() < 0.5
          ? green(`+  const ${word()} = await ${word()}.${word()}(${Math.floor(rnd() * 100)})`)
          : red(`-  let ${word()} = ${word()}.${word()} // stale`);
    } else if (roll < 0.8) {
      line = `${ts()} ${yellow("warn")} ${word()} ${word()} exceeds budget: ${Math.floor(rnd() * 4096)} bytes`;
    } else if (roll < 0.87) {
      line = [
        `${ts()} ${red(bold("error"))} ${word()}: cannot read ${word()} of undefined`,
        red(`    at ${word()}Handler (${pick(FILES)}:${Math.floor(rnd() * 400)}:${Math.floor(rnd() * 80)})`),
        red(`    at processQueue (src/daemon/writer-queue.ts:${Math.floor(rnd() * 200)}:12)`),
        red(`    at async run (src/daemon/index.ts:${Math.floor(rnd() * 100)}:5)`),
      ].join("\r\n");
    } else if (roll < 0.93) {
      // long line: wrapped output stresses reflow
      line = dim(
        `${word()}=${Array.from({ length: 24 }, () => word()).join(",")}`,
      );
    } else {
      line = `${ts()} ${green("session")} 01J9F3ZK ${word()} ⚙️ 進捗 ${Math.floor(rnd() * 100)}% █▓▒░`;
    }
    pool.push(line + "\r\n");
  }
  return pool;
}

export function poolAvgBytes(pool: string[]): number {
  const total = pool.reduce((a, l) => a + l.length, 0);
  return total / pool.length;
}
