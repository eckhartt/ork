# Operating the headless Ork API service

This is the operator's guide that ships with the headless artifact (`examples/` in the artifact directory). It covers the service from *Centralized Ork API/server v1 — spec* (`01M44SZ5ZZ`) §9 and §12. Everything here is an example to inspect and adapt.

**Nothing in this directory is installed by building or testing the artifact.** Each of these is a separate operator action that needs explicit authorization:

- installing the unit, enabling it or starting it;
- creating the service home;
- issuing keys or registering OAuth clients;
- provisioning a GitHub App key;
- adding tunnel or DNS routes.

This artifact is not production-ready and carries no pilot approval: see [Gates that remain open](#gates-that-remain-open).

## What the artifact is

One directory per build, named by its build ID:

| Path | |
| --- | --- |
| `ork-build.json` | Build identity: ID, source revision, digest and time. The same document is injected into the bundle. |
| `artifact-manifest.json` | Source, runtime, toolchains, both lockfiles, the bundled dependency closure, and every file's SHA-256, size and mode. |
| `api/ork-api.mjs` | The service: HTTP v1, MCP and OAuth, plus its maintenance CLI. |
| `host/ork-service-host` | The native supervised Git runner, with no Tauri or WebKit dependency. |
| `examples/` | This guide, `ork-api.service`, `ork-api.config.example.json` and `cloudflared-ingress.example.yml`. |

Prerequisites on the server:

- **Bun.** The exact version recorded in `artifact-manifest.json` (`runtime.bun`), at an absolute path. `serve` refuses any other version and reports `ORK_RUNTIME_UNSUPPORTED`.
- **Git 2.42 or newer,** by absolute path in the configuration. It is needed for orphan worktrees. An older Git refuses at start with `ORK_GIT_UNSUPPORTED`. On the HTPC this is `/usr/local/bin/git` 2.56; `/usr/bin/git` 2.34 is too old.
  - Git is a prerequisite you maintain, not something the artifact installs. Upgrade it separately, then confirm with `config check` and a start in a disposable home before switching the service.
- **Linux with `/proc`.** It is used for lock-holder identity, survivor reporting and child cancellation.

The server needs **no** source checkout, `node_modules`, desktop crate, Tauri or WebKit.

Check an installed artifact:

```sh
bun /opt/ork-api/<build>/api/ork-api.mjs artifact verify          # every file against the manifest
bun /opt/ork-api/<build>/api/ork-api.mjs config check --config …  # configuration, runtime, runner; starts nothing
```

The runner is never configured. Each artifact uses its own `host/ork-service-host`, found through its own build manifest and never through PATH. Before every start attempt, `serve` re-hashes that runner against `artifact-manifest.json`:

- a missing or non-executable runner refuses with `ORK_RUNNER_UNAVAILABLE`;
- a runner from another build, for example after a mixed or half-copied upgrade, refuses with `ORK_ARTIFACT_MISMATCH`.

In both cases the service is not ready, takes no lock and runs no Git. `serve` also refuses any platform but Linux, from a checkout as well as from a package.

## Configuration

See `ork-api.config.example.json`. Unknown keys refuse.

- **Paths.** Every path must be canonical and absolute.
- **Listeners.** All three are loopback only, on distinct ports: `http` is the v1 API, `connector` is OAuth plus `/mcp`, and `health` is liveness and readiness.
- **The configuration file.** Its owner must be the service user, and it must not be writable by group or others.
- **The GitHub App key.** `github.privateKeyFile` names an owner-only (`0600`) PEM file that the operator provisions. The service checks the file's owner, mode and that it is not a symlink. It reads the key only into the GitHub connector, which uses it for App JWTs and short-lived installation tokens.
  - The key, and every token, never appears in SQLite, logs, exports, status or `config check`.
  - Publication gets a fresh installation token per attempt, through its child's environment only.
- **Publication.** It is HTTPS to one configured host. The `file` fixture transport cannot be configured.
  - `attemptDeadlineSeconds` (default 120) bounds a whole publication attempt: evidence, inspection, push and verification. At the deadline the Git child is stopped under its runner, and the attempt becomes a durable `deadline` failure on the ordinary backoff.

## First-time setup (authorized operator action)

```sh
install -d -m 0700 ~/.local/state/ork-server/home ~/.local/state/ork-server/host
bun …/api/ork-api.mjs maintenance init --home ~/.local/state/ork-server/home --host-state ~/.local/state/ork-server/host
bun …/api/ork-api.mjs maintenance oauth init --home … --host-state …   # only if the connector is configured
```

An ordinary start never initializes, migrates or adopts.

## Running

`ork-api serve --config <file>` first opens the health listener, then starts the service once.

- `GET /livez` answers 200 while the process runs.
- `GET /readyz` answers 200 only when the service is **ready**: it holds ownership, its metadata is admitted against its witness, the runner works, and every enrolled graph is admitted with writes open. Otherwise it answers 503 with a state and safe reason codes. It never includes a message, path, graph ID or generation.

| State | Typical codes | What to do |
| --- | --- | --- |
| `maintenance` | `ORK_NOT_INITIALIZED`, `ORK_SCHEMA_NEWER`, `ORK_RECOVERY_REQUIRED` (witness or state mismatch), `ORK_RUNNER_UNAVAILABLE`, `ORK_ARTIFACT_MISMATCH` (the runner is not this artifact's own, by hash), `ORK_RUNTIME_UNSUPPORTED` (another Bun, or not Linux), `ORK_GIT_UNSUPPORTED` | Stop the service and inspect (below). It never repairs itself. |
| `held-by-survivors` | `ORK_SERVICE_HELD`, `ORK_HOST_STATE_HELD`, `ORK_REPO_HELD` | A previous process, runner or Git descendant still holds ownership. The process retries on a bounded backoff (`heldRetry`) and starts when the last holder exits. It never takes over. |
| `needs-recovery` | `ORK_RECOVERY_REQUIRED`, `ORK_GRAPH_FORMAT_UNSUPPORTED` | A graph is not admitted, or its writes closed on an uncertain outcome. Other graphs keep serving. Restart reconciliation, or graph maintenance, resolves it. |
| `stopping` | `ORK_UNAVAILABLE` | A drain is in progress. |

- **Epoch.** Every start has a new random **epoch**, reported by health and `service.status`. An ordinary restart changes the epoch and never a graph's authority generation.
- **Full status** goes to the owner only, over the private socket. It includes the diagnosis, holders, generations, accepted heads, publication state, artifact and runtime identities, and the Git version:

  ```sh
  ork admin service status --host-state ~/.local/state/ork-server/host [--json]
  ```

## Stopping and draining

SIGTERM (`systemctl stop`) takes the service through these steps, in order:

1. Marks it not ready.
2. Cancels any publication attempt. It records nothing; the durable target resumes at the next start.
3. Closes write admission and settles every queued and committing write. A write that crossed its commit transition finishes and is audited.
4. Closes the listeners and the administrator socket.
5. Waits for every supervised Git child and descendant.
6. Only then releases ownership.

The unit uses `KillMode=mixed`, so SIGTERM reaches the service process alone. If the drain overruns `TimeoutStopSec`, systemd kills what remains. Any surviving Git writer then keeps ownership until it exits, and the next start waits in `held-by-survivors`. cgroup cleanup is never the ownership proof.

## Upgrading (authorized operator action)

An upgrade never runs two writers. It never downgrades metadata or migrates automatically.

1. Install the new artifact beside the old one (`/opt/ork-api/<new build>`), then run `artifact verify` and `config check` with the new artifact.
2. `systemctl stop ork-api`. Wait until it has drained, which happens when `systemctl` returns.
3. `ork-api maintenance inspect --home … --host-state …` with the **new** artifact.
   - If its ledger reports missing migrations, run `ork-api maintenance migrate --expect-incarnation … --expect-sequence … --expect-digest … [--backup-dir <private dir>]` with the values inspection printed.
   - Migrate takes ownership and writes an exclusive, owner-only, fsynced and read-back-verified standalone backup first. It applies only the missing migrations, through the witness protocol.
   - Backups are never deleted automatically. Keep them in private storage and remove old ones deliberately. An incomplete backup refuses the migration.
4. Point `/opt/ork-api/current` at the new artifact and start.
5. If the old service had not drained when the new one starts, the new one reports `held-by-survivors` and waits. It never adopts.

**Going back.** An older artifact refuses a newer schema (`ORK_SCHEMA_NEWER`) or graph format. Going back means running an artifact at least as new as the metadata, or a deliberate, verified restore. A downgrade is never possible.

## Maintenance and recovery

All of these run with the service stopped, and every command takes ownership first.

- **`maintenance inspect`** classifies the metadata against its witness and changes nothing.
- **Witness leads the database.** This happens after a kill between the witness write and the SQLite commit. Inspect first, then use the exact-state re-enrollment or verified restore the classification permits. Never refresh a witness to whatever was found.
- **OAuth state.**
  - `maintenance oauth inspect` changes nothing.
  - `oauth reenroll --expect-…` applies when the witness vouches for the state. Clients and grants are kept.
  - `oauth replace --reason …` is for a mismatch or a restored service database. It sets the old files aside, never deleting them. Connectors must then be registered and approved again.
- **Publication paused on divergence.** The remote is ahead, divergent or unexpected. Reconcile it by hand, then:

  ```sh
  ork admin publication status <graphId> --host-state …
  ork admin publication resume <graphId> --host-state …   # audited; the next attempt inspects afresh
  ```

  Resume adopts nothing. If the remote is still not a fast-forward of the accepted history, publication pauses again.

## When a connector must be approved again

Two known, fail-closed behaviors of the running connector can end a client's refresh. The client's next token request then answers `invalid_grant`, and the client must authorize again: you approve the new request (`ork admin oauth pending`, then `ork admin oauth approve <requestId>`) and consent. This is expected; it is not a fault and needs no maintenance.

- **A replayed refresh token.** A refresh token rotates on every use, and the old one is dead at once: there is no grace period.
  - If a rotated refresh token is presented again, the token endpoint refuses it as a replay. The cause can be a client retrying with a stale copy, a restored client backup, or a stolen copy.
  - The replay deletes **every refresh token that client holds, across all its grants**, together with the access tokens issued from them. Every Ork grant belongs to the one owner, so the provider's token family is the whole client.
  - The Ork grants themselves are not revoked. Each re-authorization creates a new grant, and the old one stays listed as current with no live token. Revoke it (`ork admin oauth grants revoke <grantId>`) if you want the list to match.
- **A crash during a code exchange or a refresh rotation.** The provider makes each of these in several steps, each its own protected transaction. Nothing half-written is ever admitted, but a crash or power loss between steps loses the work:
  - between consuming the code and creating the tokens, the code is spent and no token exists;
  - between retiring the old refresh token and creating the new one, the client holds no live refresh token.

  The rows such a crash leaves behind are refused like any other, and are not pruned (see the gates below). A crash *inside* one protected transaction is different: the witness reports it at the next start (`maintenance oauth inspect`, above).

## Restoring from a recovery checkpoint (authorized operator action)

This is the ordinary manual procedure that replaces a lost or retired service with a fresh home restored from its private GitHub recovery checkpoints. It is not rollback software. There is no automatic failover, no reverse-handover product, and no restore API reachable by a data key or connector. Every step runs with no service running against its roots. Nothing is deleted: a refused step keeps what it fetched or built for inspection.

Record the time each step takes. There is no recovery-time promise.

1. **Planned recovery: capture everything first.** While the former service is still healthy, request `ork sync` for each graph. Then watch `ork admin service status` until each graph's `checkpoints` state is `covered` and its last recoverable revision is the accepted head. Then stop the service.
   *Catastrophic recovery:* skip this step. Anything accepted after each graph's last successful checkpoint is lost, and step 6 makes you say so.
2. **Fence the former service.** If its home is reachable:

   ```sh
   ork-api maintenance fence --home <former home> --host-state <former host state> \
     --mode planned|catastrophic --reason "<why>" --out <path for the fence record>
   ```

   The fence takes both ownership locks, so it refuses while the service or a surviving Git child still runs. It records how much of each graph its last checkpoint covers, and writes `fence.json` into the former host state.
   - A fenced service never starts again (`ORK_SERVICE_FENCED`), and every maintenance command except `inspect` refuses it.
   - `planned` refuses, fencing nothing, unless every graph is covered.
   - The fence is honoured by this build and later ones. An **older artifact** reinstalled on the former home would not read it. So also retire the former service:
     - disable and remove its systemd unit;
     - remove or quarantine its artifact directory;
     - remove its tunnel route.

     Like any same-user deletion of these files, removing the fence record deliberately is outside the exclusion boundary.
   - If the former host is gone, there is nothing to fence: declare it lost in step 6.
3. **Prepare the new service.** Write its configuration with fresh, empty, owner-only home and host-state directories. Use the same App and HTTPS publication host the checkpoints were uploaded with.
4. **Select and verify** the last complete checkpoint of each graph, in a private empty workspace outside the home:

   ```sh
   ork-api maintenance restore select --config <new config> --workspace <empty dir> \
     --source <recovery repository ID>:<installation ID>:refs/heads/<recovery ref> [--source …] \
     [--expect-service <service ID>]
   ```

   Each recovery branch's head names its last complete checkpoint; `…@<checkpoint ID>` names an earlier one on the same branch. The command fetches that checkpoint's immutable refs through the supervised runner and verifies all of the following:
   - every ref the manifest names, and the exact trees of its commits;
   - the export's blob ID, SHA-256 and size;
   - the export schema and migration ledger, which must be ones this build knows;
   - the identities in the export against the manifest;
   - `fsck --full` of the graph history;
   - the format-4 manifest naming the same service and graph, and the core loader.

   Anything missing, unexpected or incompatible refuses with a reason. `<workspace>/selection.json` is the verified manifest of this restore. Keep it.
5. **Stage** into the new home:

   ```sh
   ork-api maintenance restore stage --config <new config> --workspace <dir> --report <new file>
   ```

   - The service keeps its original service ID and graph IDs, with a new database incarnation.
   - Registrations, access and suspension, registration history, import provenance, terminal receipts and tombstones, publication configuration, principals and audit are restored.
   - Every credential record is restored revoked and without its hash. No OAuth state exists.
   - Each graph is fetched again, proved identical to the selection, and enrolled with a fresh generation.
   - Every graph stays `needs-recovery` (`restore-staged`): not served, published or checkpointed.
   - A graph that fails stays inactive with its files. Start again into fresh directories; a stage never adopts a home it already wrote.
6. **Activate:**

   ```sh
   ork-api maintenance restore activate --config <new config> --fence <fence record> --report <new file>
   ork-api maintenance restore activate --config <new config> --fence <fence record> --accept-loss --report <new file>
   ork-api maintenance restore activate --config <new config> --former-lost "<why>" --accept-loss --report <new file>
   ```

   Use the first form for a planned fence, the second for a catastrophic fence, and the third when the former host is gone.
   - Without evidence about the former service, activation refuses and the restore stays inactive.
   - A planned fence must prove that each graph's last checkpoint is the one restored.
   - A catastrophic recovery must name `--accept-loss`. The report then states, graph by graph, what is lost or unknown after the checkpoint.
   - Every start-time check runs again. All graphs then become active together, each with another fresh generation, in one protected transaction.
7. **Re-authenticate and reconnect:**
   - Start the service.
   - Issue new keys with `ork admin keys issue`. Old keys refuse `ORK_UNAUTHENTICATED`.
   - With the service stopped, initialize a fresh OAuth state (`maintenance oauth init`). Then register connector clients and approve consent again.
   - Clients keep their endpoint profiles, because the service ID is unchanged. Rebind each credential reference, then refresh snapshots.
   - An uncertain save is settled by its original receipt. A receipt the checkpoint held answers as before.
   - A save after the checkpoint answers `ORK_OPERATION_NOT_FOUND`, which does not prove it never ran. The draft is held with its text and is never resent.
   - Any request naming the former generation refuses `ORK_STALE_GENERATION` **before anything is reserved**. So an identical retry of a lost operation never becomes a definite rejection: its ID stays unknown.
   - On a restored graph, a missing receipt says so machine-readably: `ORK_OPERATION_NOT_FOUND` with `details: { outcome: "unknown", restored: { restoreId, checkpointId, restoredAt, mode, acceptedAfterCheckpoint } }`. `ork remote op status` reports it as unknown (exit 3) and keeps the record.
   - Publication that the former service made after the checkpoint is never overwritten. It pauses for the divergence procedure above.

The fixture evidence for this procedure uses disposable homes and local bare repositories. It is not a live restore. Restoring real data, a real recovery installation, and real fencing of a production host are separate authorized actions.

## Moving an existing laptop graph here

`CUTOVER.md` beside this file is the pilot runbook for the stopped-service handover. It covers:
- the laptop's draft flush, capture, fence, routing and device-state conversion;
- the server's import, activation and pre-activation abandon;
- where an interruption leaves each side, and the recovery procedures.

Running it on a real graph needs Nicholas's explicit operational approval.

## Gates that remain open

This artifact and its disposable lifecycle evidence are a **limited service demonstration**. They are not production readiness, pilot approval or permission to expose hosted ingress.

**Before any real hosted exposure**, each item below must be closed, or must receive explicit accepted target-client evidence:

- per-client OAuth rate buckets (per-source only behind a trustworthy client address);
- protected pruning of expired OAuth sessions, codes and tokens, with OAuth row-count and transaction-p95 metrics;
- the PKCE-mismatch `401 invalid_request` either mapped to RFC `400 invalid_grant`, or proven tolerated by the actual target client;
- documentation of what a refresh-token replay does: it revokes every refresh token the client holds across its grants, and each grant then needs re-approval;
- documentation that a crash between the provider's multi-write rotation or exchange steps requires a new owner approval.

**Single-user v1 scope: candidate risk acceptance, filing pending.**
- **Accepted:** on 2026-10-07 the owner, Nicholas Birkbeck, accepted these five items as risks in the single-user v1 scope ("I think I'd rather accept the risk in v1, we are the only user").
- **The record:** the candidate text is `release-evidence/candidate-amendments/hosted-oauth-single-user-v1.md`.
- **Documentation:** the last two items are now documented in [When a connector must be approved again](#when-a-connector-must-be-approved-again).
- **Until the record is filed:** the coordinator files it canonically. Until then, this list stands as written.
- **Not covered by it:**
  - the hosted connector run below, including whether Xoji is compatible;
  - the hosted authentication, access-control and revocation negatives;
  - any ingress, credential or installation approval.

**Before any pilot:**

- run the real hosted connector end to end (discovery, client registration, approval and consent, Xoji tool discovery, read and edit) and its negative cases;
- prove a live-safe GitHub publication target;
- prove the packaged GUI's visual and restart behavior;
- obtain Nicholas's explicit operational approval.

The production App credential source and owner-only audited publication resume are wired in this artifact, but they have been exercised only with fixtures.

**Performance triggers.** Plan incremental digest and marker-scan work when any of these occurs:

- retained operations or OAuth rows approach 5000;
- p95 protected-metadata transaction latency exceeds 250 ms;
- a verified restore leaves an older-generation operation unknown.

No witness redesign is planned before then.

**No installation has been done.** No systemd unit, tunnel route, DNS record, App, OAuth client, key or live graph was created or changed in producing this artifact.
