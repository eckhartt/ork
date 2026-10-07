# Pilot cutover runbook: the stopped-service handover

This is the concrete procedure for moving one existing laptop graph to the Ork API service and retiring the laptop daemon. It implements *Centralized Ork API/server v1 — spec* (`01M44SZ5ZZ`) §8, §10 and §12 and ticket `01M44WRXYP`. It ships beside `README.md` in the artifact's `examples/`.

**Nothing here is authorized by reading it, building it or rehearsing it.** Running it on the real laptop graph needs Nicholas's explicit operational approval, given after the release-acceptance evidence is complete. Until then the real laptop graph, its `~/.ork` home and its daemon are untouched. Every rehearsal so far used disposable homes, repositories, a local bare "GitHub", a disposable App and stand-in credentials.

There is no rollback software here. Before activation, the one way back is `resume-original`, and it needs the server's proof that it never activated. After activation there is no way back to the laptop copy at all: recovery is the manual procedure below, and it never restarts that copy.

## Contents

1. [Roles and names](#roles-and-names)
2. [Before the outage](#before-the-outage)
3. [The outage, step by step](#the-outage-step-by-step)
4. [Where an interruption leaves you](#where-an-interruption-leaves-you)
5. [Pre-activation failure: resume the original authority](#pre-activation-failure-resume-the-original-authority)
6. [Another attempt after an abandon](#another-attempt-after-an-abandon)
7. [Post-activation recovery](#post-activation-recovery)
8. [Artifact and state inventory](#artifact-and-state-inventory)
9. [Rehearsal evidence](#rehearsal-evidence)
10. [Gates still open](#gates-still-open)

## Roles and names

| Name | What it is |
| --- | --- |
| **laptop** | The Mac running the pilot graph's checkout, its `~/.ork` home, the desktop app and the legacy daemon. |
| **HTPC** | The headless service host running `ork-api serve` (`README.md`). |
| `<checkout>` | The pilot repository's checkout on the laptop. |
| `<hs>` | The service's protected host-state directory on the HTPC (the administrator socket is `<hs>/admin.sock`). |
| `<capture>` | The capture directory (`manifest.json` + `history.bundle`). The laptop writes it; the operator copies it to the HTPC unchanged. |
| `<serviceId>`, `<graphId>`, `<importId>` | Printed by `import-history`. The import ID is also the **handover ID** on the laptop. |
| `htpc` | The laptop's endpoint profile for the service. |

Every command below prints machine-readable output with `--json`. Keep each output: together they are the cutover's record.

## Before the outage

None of these stop anything.

1. **The service is running and ready** on the HTPC: `ork admin service status --host-state <hs>` reports ready. Its GitHub App can read the pilot repository, and has contents write on the private recovery repository that the import names (step 5).
2. **Install the compatible build on the laptop**, replacing the old app and CLI.
   - It starts in legacy mode, on the same daemon and home, with local behavior unchanged.
   - Quit the old app first, with its own ordinary quit. That quit saves each draft to the daemon. A held or conflicting draft keeps the old window open until it is resolved, exactly as before.
   - **How this reads spec §8** ("flush current in-memory drafts through the new persistence interface before closing the old application"):
     - The shipped old GUI (`main` a7ed88c and earlier) has **no** bridge to the new interface, and nothing here pretends it does. Its in-memory buffers leave it through its own ordinary quit, which saves them to its daemon. From there they are committed graph text — captured with the graph's history — or they keep the window open.
     - The "old application" whose in-memory drafts are flushed through the new durable interface is the **compatible build's legacy window**: the window the operator runs from installation until the outage. Step 1 of the outage (`prepare-drafts`, then quit) is that flush.
     - Copying the daemon's SQLite file is never treated as draft capture.
   - Remove or quarantine every older build's app and CLI on the laptop. An older binary does not know the daemon is retired: it could elect its own daemon after the cutover. It cannot write the migrated graph, whose format-4 stamp it refuses, but it would write the old device-state database the conversion has moved on from.
3. **Issue the laptop's key** on the HTPC and store it in the laptop's OS credential store, never in a file:

   ```sh
   # HTPC
   ork admin keys issue laptop-pilot --tier read-write --host-state <hs>   # the secret is shown once
   # laptop
   ork remote profile add htpc --origin https://<ork host> --service-id <serviceId> --credential laptop-pilot
   security add-generic-password -s ork -a laptop-pilot -w                 # macOS: the command profile add prints; it prompts for the key
   ```

4. **Fetch GitHub** so the laptop's tracking ref is current: `git -C <checkout> fetch origin`. Capture compares the local data branch with it, and the server reads GitHub live again at import and at activation.
5. **Review and commit stored graph-file changes.** A modified, unknown or ignored file in the data worktree pauses capture (`dirty-graph`). Uncommitted application source and GUI drafts never block it.

## The outage, step by step

The outage starts at step 1 and ends at step 12. Record the time each step takes.

1. **Ask the open window — the compatible build's legacy window — to flush its drafts, then quit it.**

   ```sh
   ork handover prepare-drafts
   ```

   Quit the desktop window (Cmd-Q). Before it closes, it saves what it can to the daemon as usual. Then every buffer still holding work goes through the durable client interface to this device: pending, failed and held text, and every in-memory recovery copy. Each buffer is written as one owner-only, fsynced record under `~/.ork/device/records/legacy-draft/`. The window closes only once each write has answered. A buffer that could not be written keeps the window open, as an unsaved draft always did.

   ```sh
   ork handover drafts        # what was flushed, per checkout and node
   ```

   Copying the daemon's SQLite file is **not** draft capture: the daemon never held these drafts.
2. **Stop the daemon and confirm it is stopped.**

   ```sh
   ork daemon stop
   ork daemon status          # stopped
   ```

3. **Capture.**

   ```sh
   ork handover capture --checkout <checkout> --out <capture>
   ```

   Capture holds the repository lock for its whole duration. A running writer, or a Git child one left behind, pauses it (`writer-active`). Record the digest and the GitHub relation it prints (`local-ahead` is normal: local-only commits are what the import keeps).
4. **Copy the capture to the HTPC** unchanged, for example `scp -r <capture> htpc:<capture>`. Compare `sha256sum <capture>/*` on both hosts.
5. **Import into inactive staging** (HTPC):

   ```sh
   ork admin graphs import-history <owner>/<name> --capture <capture> --host-state <hs> [--publication-ref refs/heads/<graph ref>] \
     --recovery-repository <owner>/<private recovery repository> --recovery-ref refs/heads/<recovery ref>
   ```

   **Name the recovery target here.** It is checked live (granted, private, contents write, not the graph repository's own publication ref) before anything is reserved, and binds with the reservation. A resume keeps it, and nothing adds or changes it later. An import without one has no recovery checkpoints: publication, if configured, still runs, but the graph cannot be restored by *Restoring from a recovery checkpoint*.

   This answers `verified` and inactive, with `<graphId>` and `<importId>`. It is not served, not published, and not activated. A refusal names its reason and keeps every file. Resume it with `--import-id <importId>` and the same capture.
6. **Fence the former local copy** (laptop):

   ```sh
   ork handover fence --checkout <checkout> --capture <capture> \
     --service-id <serviceId> --graph-id <graphId> --import-id <importId> --out fence.json
   ```

   The fence refuses unless the daemon's election lock and the repository lock are both free. It holds both while it works. It then makes one commit on exactly the captured head, changing only `manifest.json` to the format-4 server-authority manifest for this service and graph.
   - It writes the commit without running Git in the repository.
   - It writes the data worktree's `manifest.json` **before** it moves the branch. Older builds (a7ed88c among them) read the format from the worktree file, so from the moment the worktree is fenced they refuse. No interruption leaves a fenced branch beneath a format-3 worktree, which an older writer would commit on and un-fence.
   - It refuses to overwrite a worktree manifest that is neither the captured one nor the fence's.
   - It keeps `refs/ork-handover/<importId>/source` (the original head) and `refs/ork-handover/<importId>/fenced`.
   - After it:
     - compatible local entrypoints refuse the branch (`ORK_SERVER_AUTHORITY_REQUIRED`);
     - older builds refuse it as a format above their ceiling.

   Copy `fence.json` to the HTPC.
7. **Route the checkout explicitly** (laptop):

   ```sh
   ork handover route --import-id <importId> --profile htpc
   ork ls                     # ORK_UNAVAILABLE (staging): expected until activation
   ```

   This is an explicit association, made while the service still lists the graph as staging. Until activation every graph command through it answers unavailable. Nothing local starts.
8. **Convert device state and retire the daemon** (laptop):

   ```sh
   ork handover convert --import-id <importId>
   ork handover status --import-id <importId>
   ```

   The conversion holds the daemon's election lock throughout. An open window refuses it.

   **What it reads.** It copies `state.sqlite3` and its WAL under the lock, checks the copy and reads it in one transaction. It hashes the original before and after. Nothing writes the original: it stays where it is as the recovery source, and the report prints its SHA-256.

   **What it converts**, through the checkout associations only:
   - preferences;
   - open graphs and the selection;
   - tabs and presentation;
   - the flushed drafts.

   **What it keeps as unavailable historical state**, verbatim, in the conversion record:
   - unmapped registrations, legacy recents and their views;
   - refused tabs;
   - tethers (never active liveness);
   - drafts with no association or no base.

   Then it writes `~/.ork/daemon-retired.json` and sets the desktop to direct mode. From then on these refuse `ORK_DAEMON_RETIRED`:
   - `ork daemon start`;
   - the CLI's election from any checkout;
   - the native host's launch of the daemon.

   Converted drafts carry a pre-activation placeholder generation, so they are held for explicit reconciliation, never restamped.
9. **Activate** (HTPC):

   ```sh
   ork admin graphs activate-import <graphId> --capture <capture> --fence fence.json --host-state <hs>
   ```

   **What it checks first.** It refuses, changing nothing, unless:
   - the capture is the one the import is bound to;
   - the fence names this service, graph and import, moved the laptop off exactly the captured head, and carries exactly the server manifest;
   - GitHub, read live now, holds nothing the capture lacks;
   - App access is positively granted;
   - the store passes every start-time check at the verified candidate head.

   **What it records**, in one protected transaction: the active lifecycle, the accepted head, a fresh generation, the activation event (with the fence and GitHub evidence) and its audit. The graph is then active, or still verified — never anything in between.
10. **Refresh the clients** (laptop):

    ```sh
    ork ls && ork show <a node>
    ork remote draft list
    ork remote draft sync <node>          # held: generation-changed — the text is kept
    ork remote draft rebase <node> [--text …]
    ork remote draft sync <node>          # accepted
    ```

    Open the desktop app. It opens direct, on the service.
11. **Verify retirement:**
    - `ork daemon start` refuses `ORK_DAEMON_RETIRED`.
    - `ork handover status --import-id <importId>` shows `fenced`, `remote …`, `retired`, `direct`.
    - No `~/.ork/daemon.sock` exists.
12. **Verify on the HTPC:**
    - `ork admin graphs list` shows the graph `active`.
    - `ork admin publication status <graphId>` shows publication proceeding.
    - The recovery checkpoint covers the activated head before the outage is declared over (`ork sync`, then `ork admin service status`).

## Where an interruption leaves you

Every step either completed or did not. `ork handover status` and `ork admin graphs list` read the state back; nothing is inferred. No point leaves two writers.

| Interrupted | Laptop | Server | What runs | Next |
| --- | --- | --- | --- | --- |
| before step 3 | original authority | nothing | the daemon, if restarted | start again from step 1 |
| during capture (3) | original authority; capture dir incomplete | nothing | nothing | delete nothing; capture again into a new directory |
| during import (5) | original authority | staging or needs-recovery, files kept | nothing | `import-history --import-id <importId>` with the same capture, or abandon |
| during fence (6), before the worktree write | intent recorded; objects and recovery refs may exist; branch and worktree still the captured head; **no fence record** | verified, inactive | the original laptop authority: activation is impossible without the fence record | rerun `fence`. It completes; it re-plans a commit that never reached the repository. If anything wrote the branch meanwhile, the rerun refuses `source-moved`: capture again, or abandon and resume. |
| during fence (6), after the worktree write | worktree is the fence; branch at the captured head or at the fence; no fence record | verified, inactive | nothing: the old build and the compatible CLI both refuse the checkout | rerun `fence`; it completes to the same fence commit |
| between fence and route (6–7) | fenced, not routed | verified, inactive | a compatible CLI elects the daemon, which refuses the fenced branch | run `route` |
| during route (7) | the association is one atomic write: present or absent | verified, inactive | routed: unavailable; unrouted: as above | rerun `route` (idempotent) |
| during convert (8) | plan recorded first; device state, views and drafts written only by the plan; daemon not yet retired; original database untouched; every flushed text kept | verified, inactive | nothing: the graph is fenced, the checkout routed (unavailable) | rerun `convert`: the same plan digest, then retirement |
| an older build was run during the outage (after 8 began) | its daemon refuses the fenced graph, but writes its own database | verified, inactive | nothing on the graph | `convert` refuses the changed state (`ORK_HANDOVER_CONVERTED`); nothing is lost or retired. Stop: abandon on the server and `resume-original`, then remove the older build before trying again ([Another attempt after an abandon](#another-attempt-after-an-abandon)). |
| before the activation transaction (9) | fenced, routed, retired | **verified**, staging generation | nothing serves the graph | run `activate-import` again, or abandon |
| after the activation transaction (9) | fenced, routed, retired | **active**, fresh generation | the service | continue at step 10; never abandon |
| during `release-abandoned` (another attempt) | original authority, resumed | abandoned; released or not — one transaction | nothing serves the graph | rerun `release-abandoned`; a repeat answers the same release |
| after `release-abandoned`, before or during the new import | original authority, resumed | the abandoned graph stays abandoned; the new reservation staging or needs-recovery, files kept | nothing | `import-history` the repository (a new import), or resume the reserved one by its `--import-id` with the same capture |
| network outage at any point after 7 | routed | either | routed commands answer unavailable; a body edit with a recorded base saves a local draft; **no local writer starts** | wait; never undo the route |

What has been rehearsed, and how:
- The activation transaction: SIGKILL of a real service process just before it and just after it, then a restart on the same home.
- The fenced-and-unrouted, routed-and-staging, retired and outage states: real CLI, daemon and native-host processes, both old and compatible builds.
- **The fence:** a real SIGKILL at each durable boundary:
  - after the intent, after the objects, after the recovery refs;
  - after the worktree write, after the branch move, before the record.

  At each, the state is read back. Then the real old build's `create` and the compatible CLI are run against the checkout. From the worktree write on, both refuse and nothing moves. The fence is then rerun to completion, and source integrity is checked: refs, recovery refs, worktree bytes, `fsck`, no stray lock or temporary object, and the capture bundle hash. A constructed never-copied plan is also re-planned.
- **The conversion:** a real SIGKILL after the plan, after the device state, after the views, after the drafts, and before the retirement. In each interrupted state:
  - the original database is untouched;
  - the flushed text is kept;
  - the daemon is not retired;
  - the routed CLI elects nothing.

  The rerun gives the same plan digest and retires the daemon only at the end, and a further rerun is a no-op. An older build run mid-conversion makes the rerun refuse, with nothing lost.
- Repeated `fence`, `route` and `convert`: idempotent.
- **Not rehearsed:** a SIGKILL in the middle of `capture` or `route`. Capture writes only a new directory, never the source. Route is one atomic association write.

See [Rehearsal evidence](#rehearsal-evidence).

## Pre-activation failure: resume the original authority

Use this only if something fails **before** step 9 commits, and only on the server's own proof that it never activated.

```sh
# HTPC
ork admin graphs abandon-import <graphId> --host-state <hs> --reason "<why>" --out abandon.json
# laptop (copy abandon.json across)
ork handover resume-original --import-id <importId> --abandon abandon.json
```

**On the server.** `abandon-import` refuses an active graph (`ORK_HANDOVER_ACTIVE`). Otherwise it marks the import `needs-recovery: handover-abandoned` for good: neither `activate-import` nor an import resume accepts it again. History and files are kept.

**On the laptop.** `resume-original` checks the abandon record against the handover. When the service answers, it also asks the service:
- a graph the service serves refuses `ORK_HANDOVER_ACTIVE`;
- a graph still listed as staging refuses `ORK_HANDOVER_NOT_ABANDONED`.

It then makes these changes, in this order:
1. It moves the data branch back to exactly the captured head, compare-and-swap, and restores the worktree manifest byte for byte. The fence commit stays reachable from `refs/ork-handover/<importId>/fenced`.
2. It removes the routing association; a copy of the record is set aside.
3. It restores the previous desktop mode.
4. It lifts the daemon's retirement.
5. It records the resume as complete. A complete resume is final: rerunning it changes nothing, even after a later attempt owns the checkout's routing, desktop mode and retirement. An interrupted resume is rerun until it is complete.

The device-state conversion and the flushed drafts stay on the device: `ork handover drafts` lists them, and nothing discards them.

## Another attempt after an abandon

The owner approved a second attempt for the same repository after an abandon. Until then, the abandoned registration held the repository for good. The attempt is a **new import**, under a new graph ID and a new import ID, through the whole outage again. The abandoned import is never resumed, reused or activated.

```sh
# laptop: only after resume-original has completed (ork handover status --import-id <old importId>)
# HTPC: the maintenance — free the repository from the abandoned import
ork admin graphs release-abandoned <old graphId> --host-state <hs> --reason "<why>"
# then the outage from step 1, with a fresh capture and the new IDs import-history prints
ork admin graphs import-history <owner>/<name> --capture <new capture> --host-state <hs> --recovery-repository … --recovery-ref …
```

**On the server.** `release-abandoned` is explicit administrator maintenance, audited (`graph.import-release`), one protected transaction:
- It releases **only** an import that was abandoned and never activated:
  - an active graph refuses `ORK_HANDOVER_ACTIVE`;
  - anything not abandoned refuses `ORK_HANDOVER_NOT_ABANDONED`.
- A repeat answers the same release.
- **The released registration keeps** its graph ID, history, files, capture binding and abandon record. It stays `needs-recovery: handover-abandoned` for ever, and `graphs list` shows its `releasedAt`.
- **The schema enforces this** (migration `0008-abandoned-import-release`):
  - a released row can be nothing but that abandoned, never-activated import;
  - a release is never undone;
  - at most one unreleased registration holds each repository.
- **The new import's reservation names the attempts it follows** (`follows` on its `reserved` event).
- **Only `import-history` may follow a released import.** An ordinary `register` of the same repository still refuses `ORK_DUPLICATE_REGISTRATION`, released or not.
- **Once any attempt activates**, nothing is abandoned or released, and the repository stays held.

**On the laptop.**
- **Capture needs the resume first.** A fenced (format-4) branch does not capture (`source-format`). Resume the original authority first.
- **Fence needs the resume to be complete.** The new `fence` refuses `earlier-handover` while an earlier handover of the same repository has not completed its resume. Run `ork handover resume-original` until it is complete.
- **Convert may replace one kind of device state.** The new `convert` writes over device state only when it is exactly what the abandoned handover's conversion wrote, and that handover resumed completely (`state.replacedAbandoned` in its report). Anything else on the device refuses as before (`ORK_HANDOVER_CONVERTED`). The replaced document is the store's retained previous copy, and the abandoned plan stays in its conversion record.
- **The abandoned attempt's evidence is kept**: its handover record, fence record, conversion record and its `refs/ork-handover/<old importId>/*`.
- **Older builds:** remove or quarantine every older build before trying again, as in *Before the outage*. Its daemon refuses the fenced branch again from the new fence on.

**Where another attempt refuses on the laptop, and stays refused.** These refusals are safe: nothing is fenced, converted or retired, and nothing is lost. This build offers no command that clears them, and none of the recorded files is to be edited by hand to get past them.
- **The device state changed after the abandoned conversion wrote it.** For example, a window in direct mode changed the selection or a preference before the resume. The new `convert` then refuses `ORK_HANDOVER_CONVERTED`, because the state is no longer exactly what the abandoned plan wrote.
- **A handover record in `~/.ork/handover/` is unreadable.** Every new `fence` and `convert` reads every handover record in the home, and an unreadable one stops both with `ORK_HANDOVER_STATE`.

In either case, stop and escalate. Do not proceed with the attempt.

**What the abandoned attempt leaves on the device, by design.** `ork handover drafts` still lists every flushed draft, and nothing discards them. The abandoned attempt's converted drafts and views are keyed to the released graph ID, so they stay on the device, permanently pending or unavailable: that graph is never served. The new attempt converts the flushed drafts afresh under its own graph.

## Post-activation recovery

After step 9 the service is the only authority. **Never restart, downgrade or re-fence the laptop copy as a writer:**
- it stays fenced;
- the daemon stays retired;
- `resume-original` refuses.

Recovery preserves the service's accepted edits:

- **Service restart or host reboot.** Stop and start the service as `README.md` describes. Ordinary restart keeps each graph's generation and every accepted edit. Rehearsed: an edit accepted after activation survived a stop/start with the same generation and accepted head, and was read through the laptop's routed client afterwards.
- **Service host lost or replaced.** Follow *Restoring from a recovery checkpoint* in `README.md`. Restores preserve all accepted edits up to the last recoverable checkpoint. A catastrophic loss accepts the last-checkpoint boundary explicitly (`--accept-loss`).
- **A deliberate reverse handover** is a manual procedure, not a product:
  - it preserves all of the service's accepted Git history (its published graph ref and recovery checkpoints);
  - it ends with one compatible server-authority runtime;
  - it never reactivates the laptop copy or downgrades the format-4 manifest.
- **The laptop's recovery copy** is kept, never deleted: the capture directory, `refs/ork-handover/<importId>/source`, the original `state.sqlite3` and the handover record. It is evidence and reference. It is not a fallback writer.

## Artifact and state inventory

After a completed cutover:

| Where | What | Kept for |
| --- | --- | --- |
| laptop `<capture>/` | `manifest.json`, `history.bundle` (complete graph history incl. local-only commits) | source recovery copy; activation's capture binding |
| laptop `<checkout>/.git` | data branch at the fence commit; `refs/ork-handover/<importId>/source` and `/fenced` | recovery copy, provenance |
| laptop `~/.ork/state.sqlite3` (+ `-wal`) | the daemon's device state, untouched (hash in the conversion report) | recovery source |
| laptop `~/.ork/handover/<importId>/` | `handover.json` (phases), `fence.json`, `source-manifest.json` | the cutover's own record |
| laptop `~/.ork/device/state.json` | converted open graphs, selection, preferences | device state |
| laptop `~/.ork/device/records/view/` | converted tabs and presentation per graph | device state |
| laptop `~/.ork/device/records/draft/` | converted drafts, held for reconciliation | drafts |
| laptop `~/.ork/device/records/legacy-draft/` | every flushed old-window buffer, verbatim | drafts that could not be mapped stay here |
| laptop `~/.ork/device/records/legacy-conversion/` | the conversion plan, digest and all unavailable historical state | history |
| laptop `~/.ork/device/records/remote-association/`, `remote-desktop/` | routing and desktop mode | routing |
| laptop `~/.ork/daemon-retired.json` | the retirement | exclusion |
| HTPC `<home>/graphs/<graphId>/imports/<importId>.bundle` | the imported bundle | provenance |
| HTPC graph repository | `refs/ork/import/<importId>/…`, the documented conversion commit, then accepted history | authority |
| HTPC `service.db` | registration events `import-verified`, `activated` (fence, GitHub evidence); audit `graph.import-history`, `graph.import-activate` | audit |

## Rehearsal evidence

The rehearsals are in the repository and run on the HTPC:

- `packages/api/test/cutoverRehearsal.test.ts` runs the real old supported build (`main` a7ed88c CLI, daemon and native host), built unmodified (`ORK_OLD_ARTIFACTS`), against the build under test (`ORK_CLI_UNDER_TEST`). It covers the whole sequence above plus the pre-activation resume:
  - a live writer blocks capture;
  - the old window's in-memory drafts are flushed through the real bridge process, and the SQLite file holds none of them;
  - the old build and the compatible CLI both refuse the fence;
  - the original database is byte-identical after conversion;
  - the retired daemon is never elected: by an unassociated checkout, `daemon start`, the native host, or an outage;
  - the converted draft is held and then explicitly reconciled;
  - post-activation edits survive a restart;
  - forged or premature resumes are refused;
  - an abandoned import never activates, and the old build writes again after resuming.
- `packages/api/test/cutoverActivation.test.ts`: activation refusals; abandon terminality; SIGKILL of a real service process before and after the activation transaction.
- `packages/api/test/cutoverRetry.test.ts` (with `cutoverRetryChild.ts`), on another attempt after an abandon:
  - release, then a new import of the same repository as a new graph, fenced and activated;
  - neither attempt's evidence activates the other;
  - every release refusal, audited;
  - after activation nothing is abandoned or released;
  - a real SIGKILL inside and after the release transaction, and after the new attempt's reservation, then restart and completion.
- `cutoverRehearsal.test.ts` also runs **another attempt after the abandon** with the real old build:
  - a fresh capture carries what the old build wrote after resuming;
  - release, import, fence, route, then convert over the abandoned conversion;
  - the replayed first resume is final;
  - activation; the old build refuses again; nothing is undone afterwards.
- `packages/core/test/managedStateMigration.test.ts`: `0008-abandoned-import-release` carries every registration row, and the schema enforces the release rules.
- `packages/api/test/cutoverInterruptions.test.ts` (with `cutoverKillChild.ts`): a real SIGKILL at every fence and conversion boundary. It runs the real old build and the compatible CLI against each interrupted state, then reruns to completion, as described above.
- `packages/core/test/handoverFence.test.ts`, `packages/daemon/test/handoverConversion.test.ts`, `app/src/handover/legacyCapture.test.ts`, and the bridge and persistence unit tests.

Run records, artifact hashes and the acceptance mapping are kept with the builder evidence, not in this file.

## Gates still open

- **Mac, PENDING:**
  - `rustfmt --check` on `remote_graph.rs`;
  - the Tauri build;
  - the app suite under Node;
  - the packaged `.app`:
    - the old window flushes drafts at Cmd-Q;
    - the retired daemon is never elected by the chassis;
    - direct routing after activation.
- **Visual-only checks:** SKIPPED, not passed. That includes the quit banner during a handover flush.
- **Real hosted connector, credential store, publication target and the live pilot itself:** not run. The live pilot needs Nicholas's explicit operational approval.
