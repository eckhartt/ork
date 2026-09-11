# Release evidence

Two of the specification's release gates cannot be met by a test that runs in
CI on its own. They need a machine, or they need artifacts that no longer exist
in this tree, so what they produce is *evidence*: numbers with the machine and
the settings they were taken on, and artifact identities recorded rather than
described. This directory is where that evidence is kept, and the two scripts
that produce it are `scripts/local-state-budget.mjs` and
`scripts/legacy-exclusion.mjs`.

Regenerate both on the machine a release is cut on. Neither is part of
`bun run test`: one takes a minute of exclusive use of the machine and the
other builds a second copy of the repository from an older revision.

```sh
bun scripts/local-state-budget.mjs --json release-evidence/local-state-budget.json
bun scripts/legacy-exclusion.mjs   --json release-evidence/legacy-exclusion.json
```

---

## Gate 7 — the local-state budget

`local-state-budget.json`. The fairness *rule* is asserted deterministically
and in process by `packages/daemon/test/localStateDriver.test.ts`; this is the
*budget*, which decision 6 says must be measured rather than assumed, on a
recorded machine and storage.

Measured 2026-09-10 on:

| | |
| --- | --- |
| machine | Mac15,3 — Apple M3, 8 cores, 16 GiB |
| system | Darwin 24.1.0 |
| runtime | Bun 1.4.2 |
| storage | the OS temporary directory (APFS, internal SSD) |

Settings, read back out of SQLite rather than assumed:

| pragma | value |
| --- | --- |
| `wal_autocheckpoint` | `0` — automatic checkpointing **disabled for the budget runs**, as the gate requires |
| `journal_mode` | `wal` |
| `synchronous` | `2` (FULL) |
| `page_size` | `4096` |

100 runs, each a fresh database built by the shipped ladder in a home of its
own, 200 writes of a 4 KB view snapshot per run, 20 unrelated RPCs per run
submitted at positions spread uniformly through the burst. The 99th percentile
is taken within a run and the gate applied to the median of those per-run
values.

| measurement | result | budget | |
| --- | --- | --- | --- |
| added dispatch delay (accept → handler start, less the no-burst median) | **0.146 ms** | < 5 ms | ok |
| synchronous transaction duration (BEGIN…COMMIT inside `bun:sqlite`) | **1.188 ms** | < 2 ms | ok |

Reported separately, outside the budget, as the gate asks:

| measurement | result |
| --- | --- |
| enqueue to acknowledgement | 328 ms |
| send to handler start (the number a caller feels) | 1.475 ms |
| `wal_checkpoint(TRUNCATE)` | 7.5 ms median, 12.9 ms at p99 |

The 328 ms is the whole burst, not a per-write cost: the two-hundredth write of
a burst waits for the hundred and ninety-nine ahead of it, which is what a
serialized single writer means. It is reported here because the gate says to
report it, and it is outside the budget for the same reason.

---

## Gate 11 — old writers are excluded

`legacy-exclusion.json`. The gate says a synthetic format predicate is not
sufficient evidence, and every legacy fixture elsewhere in this tree is exactly
that: a repository this build initialized with `{"format":2}` written over its
manifest afterwards. Nothing in this branch is old enough to prove more — the
cutover retired all of it — so `scripts/legacy-exclusion.mjs` builds the
retired artifacts from the revision that still had them, unmodified, and runs
them on Node, the runtime they shipped for.

Tested 2026-09-10, from revision `main` (`225fa62`), built by that revision's
own bundler and run on Node 20.20.2. The artifact IDs are the SHA-256 of each
file: a `git archive` extraction has no checkout for that build's bundler to
read a revision from, so its own `ORK_BUILD` stamp reads `nogit@…` and the
digest is the identity.

| retired artifact | SHA-256 | bytes |
| --- | --- | --- |
| `cli/ork.mjs` | `e0cc20c1f703933c7b40436f72d220ea9946f4e83916642210ad513f790e3a1c` | 612 924 |
| `daemon/main.mjs` | `921668b4b60e8efff231c2ffdbc87d471ba10eddbd672dfecde702ab9e6a4f6f` | 561 504 |
| `daemon/init.mjs` | `f9820331d5ba6059232caf7ad8bc9ea8d2894fa4cfb70dc8a6bae687d35a65eb` | 344 346 |

Nineteen probes, all passing, covering the three the gate names:

- **Already-open legacy processes block preparation.** A repository the retired
  CLI really initialized (format 2, its own manifest and taxonomy), with the
  retired per-repository daemon running on it and holding
  `.git/ork/ork.sock`. The cutover refuses with `ORK_CUTOVER_BLOCKED`, names
  that endpoint and how to clear it, and converts nothing.
- **Retired managed entry points refuse.** A real populated home — this build's
  install layout, with the chassis's own shim — and a cutover stopped at
  `cutover-prepared`. The shim refuses with the maintenance message and runs no
  client at all; its original bytes are already in the recovery set; and this
  build's own CLI is refused on that home too.
- **Post-conversion, format 3 is rejected.** After the cutover, five retired
  entry points are pointed at the converted repository — the reader, the
  writer, the migration command, the per-repository daemon and the one-shot
  initializer. Each refuses on the format stamp, and the data branch is exactly
  where the conversion left it.

---

## Gate 12 — one build, four artifacts, confirmed on the shipped bundle

Gate 12's five scenarios are automated: `scripts/smoke-resources.mjs` runs cold
start, two-repository edit, stop, reopen and upgrade in that order against the
packaged artifacts, along with the missing-Bun guidance from the shim and from
a Dock launch (135 checks, exit 0).

One part of it is a hand check, because the smoke script mints a fresh build ID
at the top of every run and so can never be looking at a bundle built earlier.
After `bun run tauri build --bundles app`, confirm that the four artifacts of
the shipped `ork.app` are the four the bundler produced, and that the frontend
inside it names the same build:

```sh
APP=app/src-tauri/target/release/bundle/macos/ork.app/Contents/Resources/resources
diff app/src-tauri/resources/ork-build.json "$APP/ork-build.json"
shasum -a 256 app/src-tauri/resources/{cli/ork.mjs,daemon/main.mjs,host/ork-service-host} \
              "$APP"/{cli/ork.mjs,daemon/main.mjs,host/ork-service-host}
grep -l "$(python3 -c 'import json;print(json.load(open("app/src-tauri/resources/ork-build.json"))["id"])')" app/dist/assets/*.js
```

Confirmed 2026-09-10 for build `35d3f99a-5041-4248-8a6e-9589ba202224`: the
manifests are byte-identical, the CLI, the daemon and the native host have
matching SHA-256 in the bundle and in `resources/`, and `app/dist/assets/`
carries that same ID — which is the UI's share of it, injected by the vite
build that `beforeBuildCommand` runs immediately after the bundler. The ID does
not appear in a `grep` of the Mach-O binary because Tauri embeds `app/dist`
compressed; the frontend asset is where to look.
