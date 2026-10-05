# @ork/api — the centralized Ork API server

The headless graph service from *Centralized Ork API/server v1 — spec* (`01M44SZ5ZZ`). This package holds the server modules. The shared primitives and client contracts stay in `@ork/core`:

| Here (`@ork/api`) | In core |
| --- | --- |
| Named keys and audit (`credentials.ts`) | `@ork/core/remote`: the single RemoteContract (envelopes, capabilities, `parseGraphList`) |
| Final authorization gate (`gate.ts`) | `@ork/core/managed-state`: bootstrap, protected metadata, migration ledger and maintenance |
| Request-time authorization and discovery (`access.ts`) | `@ork/core/service-admin`: the administrator socket protocol and the client the `ork` CLI uses |
| Kernel peer check (`peer.ts`) and the private administrator socket (`adminIpc.ts`) | |
| GraphService dispatch (`graphService.ts`), the per-graph GraphAuthority lane (`authority.ts`) and the operation journal (`journal.ts`) | |
| HTTP ingress (`http.ts`) and service composition (`service.ts`) | |
| Stopped-service maintenance CLI (`main.ts`, `ork-api`) | |

Core never imports this package, and clients never need it.

What this package serves today: authenticated `GET /v1/capabilities` and `GET /v1/graphs`; the graph reads `resolve` and `body`; the writes `create` and conditional `setBody`; the `sync` catch-up request; and receipt lookup, `GET /v1/graphs/{graphId}/operations/{operationId}`. Every other catalogue graph operation answers `ORK_CAPABILITY_UNSUPPORTED` and is not dispatched. Streams, OAuth/MCP, the remaining operations and marker reconciliation at restart are later slices.

## Graph edits and receipts

- **Reads** answer from the graph's last immutable committed snapshot, labelled with the service, graph, generation and the revision it is. A read never touches the worktree, so it never returns a partially written file. A stale `expectGeneration` refuses with the current one.
- **Every write** names `expectGeneration` and a client `operationId` (16–128 of `A-Za-z0-9_-`); `setBody` also names `expectBodyVersion`. A missing one refuses before anything is reserved.
- **Reservation** is durable before the write is queued: the journal row holds actor, credential, the canonical request digest, the request generation and, for `create`, the node ID the commit will use. The same actor, digest and ID returns the existing outcome; anything else under that ID refuses `ORK_OPERATION_ID_REUSED`. Rotation keeps the actor. Any currently authorized reader can look a receipt up; that never lets them resubmit it.
- **One lane per graph.** Generation and preconditions are checked against the lane-current snapshot, then rechecked with the credential, tier and graph availability inside the authorization gate. There, the starting revision is captured and the operation recorded as committing. Exactly one mutation follows, through the store's `server*` seam, with the operation marker in the content commit.
- **Finalization** puts the receipt, its audit, the accepted head, the publication target and the recovery-needed sequence in one protected transaction. A no-op or rejection makes no commit and still finalizes its receipt, audit and recovery sequence.
- **Uncertainty closes write admission.** An uncertain store outcome, or a commit or no-op whose finalization did not commit, answers `ORK_RECOVERY_REQUIRED` with an `unknown` receipt. Writes stay closed until restart reconciliation (below) establishes an outcome. Nothing is retried, and no fresh ID is minted.
- **Delivery rechecks access.** A body, receipt or write answer is delivered only if the key and graph are still valid at that moment. A write that already crossed its cutoff stays committed and keeps its receipt.

## Restart reconciliation

Start reconciles before it admits anything (`recovery.ts`). It runs after ownership is taken and the metadata matches its witness, and before any graph authority, service or listener exists. It visits every operation that is `reserved`, `committing` or held `unknown`, reading the graph's history only through its supervised Git seam:

| Found | Outcome |
| --- | --- |
| Exactly one commit after the operation's base carries its marker. The marker matches actor, generation, digest, operation, parent, reserved and affected IDs, and one file. The worktree is clean. | `committed`. Receipt, audit, accepted head, publication target and recovery-needed sequence are reconstructed in one protected transaction. The audit notes `recovered`. |
| It never crossed the committing transition, no commit carries its marker, and it is of the current generation. | `rejected`, receipt `errorCode: ORK_INTERRUPTED`. |
| It crossed, no commit carries its marker, and branch, accepted head and recorded base are one revision with a clean, attached worktree. | `rejected`, `ORK_INTERRUPTED`. |
| Anything else: two markers, a disagreeing marker, missing or merged history, dirt, a detached worktree, a ref moved by something else, unreadable committed bytes, or an older generation. | Held `unknown` under its original ID, audited once. The graph stays `needs-recovery` with every file and ref preserved. |

- **All or nothing.** A reconciliation that fails records nothing; the next start tries again from the same evidence. If the metadata does not match its witness, start stops in maintenance and repairs no receipt. A leading unconfirmed witness is re-established by `reenrollValidated`. Anything else needs a verified restore.
- **Restores.** After a restore, an unresolved operation from an older generation is never rejected, because the restored history cannot prove it did not commit later. It stays `unknown`. The new generation fences it, so it does not close the restored graph's writes. A receipt missing after a restore answers `ORK_OPERATION_NOT_FOUND`, which is not proof the operation never ran.
- **Tombstones.** Journal rows are never deleted or rewritten. The same ID keeps answering its recorded outcome after any number of restarts.

## Publication and `sync`

Accepted graph history publishes automatically to the registration's configured graph ref (`publication.ts`). The server stays the authority; GitHub is a mirror.

- **Durable targets.** Each commit's finalization, each marker-recovered commit and each `sync` set the graph's publication target in the same protected transaction as its receipt. The worker works until the verified published revision reaches the target. Start scans every target after reconciliation, so a lost wake, timer or crash leaves nothing undone.
- **Cadence.** A new edit's push waits at most five seconds to coalesce with later edits. A failed attempt retries after 5 s, 10 s, 20 s, and so on up to 5 min; the retry time is durable. `sync` runs it at once.
- **`sync`** is a read/write operation and takes only `revision`, which must be the accepted head or one of its ancestors. It commits its receipt, audit, target and recovery-needed sequence together, with `changed: false`. Its answer gives `acceptedRevision`, `scheduledTarget` and the publisher's current `publication` status. That status is never upload success, and `upToDate` is true only when the verified published revision is the accepted one.
- **One attempt.** The attempt pins the target, then:
  1. gets fresh App evidence and a short-lived connector credential;
  2. runs `ls-remote` on the configured ref;
  3. pushes `target:ref` only when the ref is absent or holds an ancestor of the target that this server already has;
  4. inspects the ref again to verify it.

  Only then does `publishedRevision` become the pinned target. Edits made meanwhile stay pending.
- **Divergence pauses.** Any other remote head pauses that graph's publication, durably, with the remote head recorded: history the server lacks, a rewrite, or a race that leaves one of those. The service never fetches, pulls, rebases, adopts or forces. An administrator reconciles by hand and then calls `Publisher.resume`, which is audited. The next attempt inspects afresh.
- **Availability.** A provider timeout, rate limit, outage or transport failure only degrades publication; graph reads and writes go on. A negative App answer, or an authentication failure at the remote, is handed to the registry's authoritative check. Only that check can suspend the graph. A suspended graph's publication stays blocked, with its obligation kept, until an explicit reconnect.
- **Constrained Git.** Core's `ManagedGraph.publication` builds both invocations from trusted configuration: production `https` to one host, or `file` fixture remotes under one root. The configured ref and the stable repository's current name complete each invocation. No caller URL, remote, refspec, `+`, force, mirror or delete is possible. The credential reaches the child only through its environment, never its arguments or a URL. The generic managed allowlist still refuses every transport verb.

Not in this slice: recovery checkpoints and their status (`publicationStatus` is not advertised); the production GitHub App credential adapter; an administrator IPC command for resume.

## Initial history import (inactive staging)

An existing local graph's complete history is copied into inactive server staging and verified there. Completing this activates nothing: the original local authority stays the graph's authority until a separately approved cutover fences it.

**1. Capture, on the source machine** (`@ork/core/history-import`, `captureHistory`). The source must be stopped:

- Capture takes the legacy repository lock and holds it throughout. A running writer, or a Git child one left behind, pauses it (`writer-active`).
- A maintenance fence or an interrupted Git lock on the data branch also pauses it.
- The data worktree must equal the committed head byte for byte. Any modified, unknown or ignored graph file pauses it (`dirty-graph`).
- Dirty application source and GUI drafts never block capture; neither is inspected.

**No Git process runs in the source repository.** Its configuration, includes, hooks, fsmonitor, `info/attributes`, filters, grafts and replace refs therefore never apply. Capture reads the source like this:

- Refs, worktree files and locks are read as plain files.
- Objects are read by Git in a private scratch repository, through `GIT_ALTERNATE_OBJECT_DIRECTORIES`.

Capture compares the local data branch with the GitHub remote's tracking ref, as last fetched; capture never contacts GitHub. The local branch is the intended source. If GitHub has commits the local branch lacks, capture pauses (`remote-not-contained`).

A tracking ref can be stale, so the server checks GitHub again. It reads the live GitHub graph refs through the connector, by stable repository ID (`graphRef`). Those refs are the captured branch's name on GitHub and the configured publication ref. It reads them twice:

- before anything is reserved or staged (a resume checks before touching storage);
- again just before verification is recorded.

Each ref must be absent, or a commit of the captured data-branch history (`dataBranchCommits` in the manifest). Otherwise the import refuses:

- A ref holding something else refuses `ORK_IMPORT_PAUSED` with reason `remote-not-contained`.
- An unreadable ref refuses `ORK_UNAVAILABLE` with reason `remote-unverified`; it is never taken as absent.

Staging and the source are kept. The remedy is to reconcile the commit into the local branch and capture again.

The scratch repository also disables `core.commitGraph`, `core.multiPackIndex` and `pack.useBitmaps`, so the source's auxiliary indexes are never trusted.

Only a format-3 graph is captured. Claims are kept as committed; the format-3 conversion, which clears claims, is never involved.

The output is a capture directory with two files:

- `history.bundle` holds exactly the graph-history refs: the data branch, plus `refs/ork/**` and `refs/ork-recovery/**` refs on its roots. It carries every reachable object, so no alternates file is needed.
- `manifest.json` is canonical JSON. It records:
  - the ref map, and the local versus GitHub relation;
  - the commit and object inventory, as counts and digests, plus the sorted list of data-branch commit IDs;
  - the format stamp and the head;
  - each artifact's path, mode, blob, size and SHA-256;
  - node IDs, parents, edges and claims (the token by hash only);
  - artifact kinds: config, prompts, assets and layout;
  - the loader problems observed at capture.

**2. Stage and verify, on the server** (`GraphRegistry.importHistory`, owner-only).

- `{ repository, capture }` reserves a `local-history` registration and an import ID, and binds the import ID to the manifest's digest. All of this happens in one protected transaction, together with the duplicate check.
- Any already-registered repository refuses `ORK_DUPLICATE_REGISTRATION`, whatever its lifecycle or access state.

Staging then runs these steps:

1. The bundle is copied, owner-only, to `graphs/<graphId>/imports/<importId>.bundle` and kept there.
2. Its objects come in through the graph's own supervised import capability (`ManagedGraph.importHistory`). This is a closed set of fixed invocations; the generic allowlist stays closed.
3. Each captured ref is *created* under `refs/ork/import/<importId>/…` and is never moved.
4. The data branch is created at the captured head.

Then comes the **documented server-format conversion**: exactly one new commit on the captured head. Its parent is the captured head. It changes only `manifest.json`, from the format-3 stamp to `{"format":4,"requires":["server-authority"],"authority":{serviceId,graphId}}`, and carries the message `ork import: server-format conversion (format 3 -> 4)` with `Ork-Import` and `Ork-Imported-Head` trailers. That commit is the activation candidate.

The candidate is enrolled as a format-4 store, and the registration stays `staging`.

Verification compares everything with the manifest exactly:

- `fsck --full`;
- the ref map;
- the commit and object digests;
- every artifact;
- node IDs, links and claims;
- the core loader's problems, through a real server-authority store;
- the candidate's shape.

Any difference refuses `ORK_IMPORT_MISMATCH` with a reason slug. The registration becomes `needs-recovery` with that reason, and every file is kept.

**Smoke test.** A disposable derivative is a separate, never-enrolled managed repository built from the same retained bundle. It is read and edited (a body edit and a create), then discarded. The candidate is then verified again and must be identical.

Success sets the registration to `verified`. It stays inactive: it is not served, not published, and `activate` refuses it with `ORK_CAPABILITY_UNSUPPORTED`.

**Resume.** An interrupted import keeps its reservation, its binding and everything on disk, and is resumed with `{ importId, capture }`:

- With the same capture, every step revalidates what was left: the retained bundle hash, the existing import refs, and a documented conversion that was written but not committed. Staging then finishes.
- A different capture (any other manifest digest) refuses `manifest-mismatch` and changes nothing.
- A new-graph reservation never becomes an import. A verified, active or suspended registration does not resume. `reconnect` never touches storage.

Not in this slice:

- an administrator IPC command for `importHistory`;
- live pilot capture;
- activation or cutover of imported history: fencing the former writer, routing, a fresh generation, retiring the daemon;
- transporting a capture from the laptop to the server.

## Paths must be canonical

The service home and the protected host state are recorded at initialization as resolved absolute paths. Every later command must name them the same way:

- **Absolute, and reached without a symlink.** The path must equal its `realpath`. A root reached through a symlink, or containing one, is refused with `ORK_MANAGED_ROOT`.
- **Owner-only and owned by the service user.** Both directories are mode `0700`, and neither may be inside the other.
- **Exactly the enrolled paths.** Start compares the given paths with the enrollment record. A home or database that was moved, copied or replaced is not adopted, even if its stat values match. A deliberate move goes through stopped-service maintenance (`reenrollValidated`). A copy goes through a verified restore.

The administrator socket is `<host state>/admin.sock` (mode `0600`). Because the service holds the host-state lock while it runs, a socket left at that path by a killed run can only be the service's own, so start replaces it. Start refuses anything else found at that path.

## Named keys

- **Administration.** Keys are administered only through the private socket, by a peer whose kernel-reported UID is the configured service administrator: `ork admin keys issue|list|revoke|rotate --host-state <dir>`. The audit actor is that checked identity.
- **Tiers.** A key is `read` or `read-write` over every current and future registered graph. No key is administration.
- **The secret.** It is `ork1.<credentialId>.<256-bit base64url secret>`, printed once by `issue` or `rotate`. Only its SHA-256 is stored, and a revoked key's hash is cleared. Keys never expire; a key is valid until revoked.
- **Rotation.** Rotation keeps the principal (actor ID) and revokes the old key in the same transaction. `--tier read` narrows. Broadening refuses.
- **Names are unique for all time.** A key's name is its principal's label, and it stays reserved after revocation. History and audit therefore never show two principals under one name. To give access again under a revoked key's name, issue a key with a new name. To keep the same principal, rotate it while its current key is still unrevoked.
- **Restore.** A verified restore revokes every key; the administrator issues new ones.

## Maintenance migration

Ordinary start never migrates. A home whose metadata ledger is behind this build (for example, one initialized before `0002-named-keys-audit`) reports `maintenance`. With the service stopped:

```sh
ork-api maintenance inspect --home <home> --host-state <host-state> --json
ork-api maintenance migrate --home <home> --host-state <host-state> \
  --expect-incarnation <i> --expect-sequence <n> --expect-digest <d> \
  [--backup-dir <private dir> | --backup-file <new path in a private dir>]
```

`migrate` does the following:

1. Takes both ownership locks.
2. Refuses unless the witness vouches for the inspected state, and that state is exactly what you named.
3. Writes a consistent backup. It is one read snapshot through SQLite's serializer, with WAL content included, written as a standalone file. The file is created exclusively and owner-only (`O_CREAT|O_EXCL|O_NOFOLLOW`, mode 0600), so it never depends on the umask, never needs a chmod and never overwrites anything. It is fsynced with its directory, then read back and verified to hold the named state. An existing file or symlink at the backup path refuses before any change.
4. Applies the missing migrations in one witness-protected transaction.

The database incarnation, graph generations and credentials are preserved.

If a crash or failed commit leaves the witness one unconfirmed migration ahead, start refuses and `migrate` can be run again. A newer, foreign or unvouched database needs a verified restore, never a migration.

Backups contain credential hashes. Keep them in private storage, never in an export. Bringing one back is a verified restore, which issues a new incarnation and revokes every key.
