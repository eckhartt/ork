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
