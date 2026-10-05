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

## Gates that remain open

This artifact and its disposable lifecycle evidence are a **limited service demonstration**. They are not production readiness, pilot approval or permission to expose hosted ingress.

**Before any real hosted exposure**, each item below must be closed, or must receive explicit accepted target-client evidence:

- per-client OAuth rate buckets (per-source only behind a trustworthy client address);
- protected pruning of expired OAuth sessions, codes and tokens, with OAuth row-count and transaction-p95 metrics;
- the PKCE-mismatch `401 invalid_request` either mapped to RFC `400 invalid_grant`, or proven tolerated by the actual target client;
- documentation of what a refresh-token replay does: it revokes every refresh token the client holds across its grants, and each grant then needs re-approval;
- documentation that a crash between the provider's multi-write rotation or exchange steps requires a new owner approval.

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
