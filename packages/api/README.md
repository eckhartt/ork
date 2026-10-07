# @ork/api — the centralized Ork API server

The headless graph service from *Centralized Ork API/server v1 — spec* (`01M44SZ5ZZ`). This package holds the server modules. The shared primitives and client contracts stay in `@ork/core`:

| Here (`@ork/api`) | In core |
| --- | --- |
| Named keys and audit (`credentials.ts`) | `@ork/core/remote`: the single RemoteContract (envelopes, capabilities, `parseGraphList`) |
| Final authorization gate (`gate.ts`) | `@ork/core/managed-state`: bootstrap, protected metadata, migration ledger and maintenance |
| Request-time authorization and discovery (`access.ts`) | `@ork/core/service-admin`: the administrator socket protocol and the client the `ork` CLI uses |
| Kernel peer check (`peer.ts`) and the private administrator socket (`adminIpc.ts`) | |
| GraphService dispatch (`graphService.ts`), the per-graph GraphAuthority lane (`authority.ts`) and the operation journal (`journal.ts`) | |
| HTTP ingress (`http.ts`), the shared refusal mapping (`refusal.ts`) and service composition (`service.ts`) | |
| MCP adapter over the pinned SDK's streamable-HTTP transport (`mcp.ts`) | |
| The supervised process: configuration, health and readiness (`serve.ts`, `health.ts`) | |
| The `ork-api` CLI: `serve`, `config check`, `artifact verify` and stopped-service maintenance (`main.ts`) | |

Core never imports this package, and clients never need it.

What this package serves today: authenticated `GET /v1/capabilities` and `GET /v1/graphs`; the graph reads `info`, `snapshot`, `resolve`, `body`, `search`, `list`, `frontier`, `backlinks`, `export`, `nodeHistory`, `activityLog`, `readPrompt`, `readLayout` and `readAsset` (see [Graph reads](#graph-reads)); the writes `create` and conditional `setBody`; the structural edits `setTitle`, `setStatus`, `setParent`, `retype`, `addEdge`, `removeEdge`, `setBindings`, `setMeta`, `archive` and `restore` (see [Structural edits](#structural-edits)); the claim/closeout and taxonomy/layout writes; the `sync` catch-up request; and receipt lookup, `GET /v1/graphs/{graphId}/operations/{operationId}`. `context` is deferred beyond v1 by owner ruling: it has no definition. It, like every other unserved catalogue graph operation, answers `ORK_CAPABILITY_UNSUPPORTED` and is not dispatched. The same operations are MCP tools, served by the service only behind its OAuth connector (below). Streams and the remaining operations are later slices.

## MCP

`startMcpIngress` serves the same GraphService operations as MCP tools at `/mcp`, through `@modelcontextprotocol/sdk` pinned at exactly `1.32.1`. The SDK handles initialization, version negotiation, the protocol-version header, `tools/list`, `tools/call` and notifications. The adapter itself never parses MCP.

- **Tools.** Each tool is an advertised operation that GraphService serves, named `ork_<snake_case>`: `ork_capabilities`, `ork_list_graphs`, `ork_operation_status`, `ork_info`, `ork_snapshot`, `ork_resolve`, `ork_body`, `ork_search`, `ork_list`, `ork_frontier`, `ork_backlinks`, `ork_export`, `ork_node_history`, `ork_activity_log`, `ork_read_prompt`, `ork_read_layout`, `ork_read_asset`, `ork_create`, `ork_set_body` and `ork_sync`. Input schemas are RemoteContract's `mcpToolFields` rendered as closed JSON Schemas. `graphId` is a required argument for graph tools and for receipt lookup, and the adapter removes it before GraphService validates the request and computes its digest. As a result, an operation ID crosses between HTTP and MCP with the same digest. Every tool's output schema is the contract envelope. Any other tool name is a JSON-RPC `-32602` error, raised before anything is dispatched. There is no daemon RPC tool, administrator tool, file or URL tool, process tool or ATC tool.
- **Answers.** The adapter returns the strict contract envelope as `structuredContent` and as its JSON text. A service refusal is a tool error (`isError`) with the same code, message and details HTTP sends, because both adapters use `refusal.ts`. Authentication, Host/Origin, size and admission failures stay transport errors: an HTTP status with a JSON-RPC error body whose `data.code` is the service code, plus `WWW-Authenticate` on 401.
- **Transport.** The transport is stateless and answers in JSON. Each request authenticates on its own and gets a fresh SDK server, and no `Mcp-Session-Id` is issued. `GET` and `DELETE` answer 405. A notification is accepted with 202 and never runs anything, even when it has the shape of a `tools/call`. The adapter refuses JSON-RPC batches before the SDK sees them.
- **Principal.** A `PrincipalCarrier` authenticates each request, and the shared authorizer then confirms that principal against current credential state. Each call then checks the operation's tier and the graph's availability, and checks access again just before delivery, as HTTP does. `namedKeyCarrier` is for loopback and disposable use: it can never serve an external host. The service mounts MCP only through the OAuth connector, with the OAuth carrier.
- **Admission.** One `AdmissionController` per service bounds requests in flight service-wide and per principal across HTTP and MCP together.
- **Output schemas** derive from RemoteContract's exported `ENVELOPE_FIELDS` and `RECEIPT_FIELDS`, narrowed only to this build's contract version and error codes.
- **Logs.** One record is written per request: route template, a fixed JSON-RPC method label, the tool name only when it is a listed tool, the service code, the credential ID and the duration. Records never contain a body, argument, header, token or SDK error text.

## OAuth connector

Ork's own OAuth authorization server and the MCP resource it protects (`oauth.ts`, `providerStore.ts`, `connector.ts`; ticket `01M44WQYCK`). The provider is the pinned `better-auth` 1.7.7 OAuth 2.1 provider (`@better-auth/oauth-provider` 1.7.7), the library family of the approved ATC delivery pattern. It runs over Ork's protected OAuth state, with Ork's request-bound owner approval, Ork grants and the Ork cutoff around it. Nothing is shared with ATC or GitHub: no client, token, database, scope or secret of theirs is read or reused.

Configured by `ApiServiceOptions.connector`:

- an issuer: an external HTTPS origin, or for development only an `http://` loopback origin with a port;
- the resource `<issuer>/mcp`.

The connector listens on loopback, behind the tunnel, only when that configuration validates **and** the protected OAuth state is admitted. `connectorStatus()` reports `not-configured`, `unavailable` (with a reason) or `serving`; `hosted` is true only while serving with an external HTTPS issuer.

| Route | |
| --- | --- |
| `GET /.well-known/oauth-authorization-server`, `GET /.well-known/oauth-protected-resource[/mcp]` | RFC 8414 / RFC 9728 metadata for exactly the routes below. There is no registration, introspection or revocation endpoint. |
| `GET /oauth2/authorize` | Ork checks the request first: exact client and redirect, resource, scopes, S256 PKCE and the pending bounds. It then goes to the provider, which redirects to the login page with its signed request. |
| `GET /oauth/login`, `POST /oauth/login` | The signed request becomes a pending request. The owner's approval code signs the browser in to that request alone. |
| `POST /oauth/consent` | Read, read/write (if requested) or deny. The choice goes to the provider's consent, which returns the client redirect with the code. |
| `POST /oauth2/token` | The provider's code exchange and refresh rotation, behind Ork's grant check. |
| `/mcp` | The MCP adapter with the OAuth carrier. |

Nothing else of the provider is reachable: consent, continue, registration, client and consent management, introspection, revocation, user info, administrative and session routes all answer 404. A forwarded request carries no cookie, authorization header or in-process key.

- **Provider settings.**
  - Dynamic and unauthenticated registration are off.
  - The JWT plugin is disabled, so tokens are opaque (256 random bits).
  - Codes and tokens are stored only as SHA-256 hashes (`storeTokens.hash`).
  - `refreshTokenReuseInterval: 0`.
  - Redirects must match exactly, with no loopback port leeway.
  - Each client is bound to the resource (`enforcePerClientResources`).
  - Lifetimes: access one hour, codes and signed requests ten minutes, refresh tokens thirty days from issue (so from each rotation).
  - The provider's signing secret is random per process: a restart invalidates every pending request and approval.
- **Storage** (`providerStore.ts`) is a better-auth adapter over the protected OAuth database. Each provider row is one canonical JSON document in `provider_record`, and each provider write is one protected transaction. A mutation that would match nothing never opens a transaction, so unknown codes or tokens cost reads only. Session values are hashed too.
- **Clients** are registered only by the administrator (`ork admin oauth clients register <name> --redirect <uri>…`). Registration goes through the provider's server-only administrative call. Each client is public and PKCE-only, and gets a stable Ork actor in the same protected transaction.
- **Approval.** The owner lists pending requests (`ork admin oauth pending`: request ID, client, full redirect, resource, scopes, expiry) and approves one (`ork admin oauth approve <requestId>`).
  - Approving prints a single-use approval code for that request only. The code is held only as a hash in memory, and is never logged or stored.
  - Mismatch, replay, denial, five wrong codes, expiry and restart all refuse.
  - At most 32 requests are pending at once, and at most 4 per client.
- **Grants.** The provider's consent row carries the new Ork grant's ID as its reference. The Ork grant (client, actor, tier, scopes, issuer, resource, request) is written in that same protected transaction, before any code exists.
  - `ork:read` is read; `ork:read ork:write` is read/write; `offline_access` asks for refresh tokens. Write without read is refused.
  - A token is created only under a live grant: this is checked inside the transaction that creates it, and again before the token endpoint forwards.
- **Replay.** A replayed code revokes what it issued. A replayed refresh token is refused and the provider deletes the client's refresh family, with zero grace.
- **The cutoff.** Every MCP request, every delivery and every write's final committing transition check the carrier and the grant.
  - The carrier is the access token's stored hash: unexpired, for this resource.
  - The grant must be unrevoked, from an unrevoked client, with the same tier, actor, issuer and resource.
  - `ork admin oauth grants revoke <grantId>` (or `clients revoke`) is one protected transaction inside the authorization gate. A write queued behind it is rejected with no graph write. One that crossed its committing transition first finishes and is audited, but is not delivered.
  - The provider's tokens are deleted afterwards; the cutoff never depends on that.
- **Bounds.** Every OAuth route is admitted through the shared admission controller and a service-wide fixed window: token endpoint 60/min, browser routes 60/min by default. Beyond that it answers `429` with `Retry-After`. The provider's own IP-keyed limiter is off, because behind the tunnel every caller has one address.
- **Protected OAuth state.** `oauth.db` in the home, with its own witness, incarnation, sequence and ledger (`0001-oauth-state`). It is bound to the service ID and the service database's incarnation.
  - A witness or database failure closes OAuth admission: carriers answer 503 and OAuth administration refuses, while named keys and graphs carry on.
  - Recovery is `ork-api maintenance oauth inspect`, then one of:
    - `oauth reenroll --expect-…` when the witness vouches for the state (it leads by one never-acknowledged transaction, or the file observation drifted). Clients and grants are kept.
    - `oauth replace --reason …` for a mismatch or after a verified restore of the service database. It sets the old files aside, never deleting them, and starts a fresh empty state, so connectors are registered and approved again.
  - `oauth init` creates the state the first time.
- **Audit.** Outcomes are audited in the OAuth state in the same transaction, and copied into the service audit trail with its recovery obligation through a durable outbox: a watermark plus an idempotent copy keyed by OAuth audit position. A copy that failed completes exactly once on a later pass. No token, code or hash enters a recovery export.
- **Audience.** An OAuth access token never authenticates the HTTP v1 API, and a named key never authenticates the connector.

## Graph reads

Every read answers one committed revision and names it, with the service, graph and current generation (`reads.ts`). Reads run while a write is in the lane and never see it.

- **Graph facts** come from the authority's immutable committed snapshot. **Recency** (`lastActivity`, which `since` filters on) is one `git log` pass at that revision. A pass that fails refuses the read rather than answering without recency.
- **`info`** is the configuration, its `configVersion` (`object-v1` over the configuration as delivered) and the graph-relative artifact descriptors: `prompts` by name, `layouts` by canvas ID, `assets` by asset ID, and an `unaddressable` count of files under those directories that no read can name. It names the generation of a graph with no node, so a first root create can observe it rather than guess.
- **`snapshot`** is every node and every loader problem, each node exactly as a local `GraphSnapshot` holds it plus its version tokens. **`export`** is `format`, `config`, every node with its body, and every problem; the local document's `branch`, `repoRoot` and `dataDir` name a checkout and have no remote counterpart.
- **`list`** is `ork ls --json` exactly: `{ nodes, hidden, problems }` from the shared adapter's walk, with the default visibility gates, root anchoring and the hidden count. The hidden count's comparison walk anchors on a named root that fails the explicit filters, as the shown walk does (owner ruling; the CLI moved with it).
- **`search`, `frontier`, `backlinks`** are the shared adapter's answers. `frontier` takes `blocked` (default false), the complement `ork frontier --blocked` prints: open nodes that are blocked, with their blockers. All three are built by the same `@ork/core/remote` result builders `ork search/frontier/backlinks --json` print with. Refs resolve as `store.resolve` does.
- **`nodeHistory`, `activityLog`** pages are newest first, `{ hash, timestamp, subject }` per commit (full commit ID, strict-ISO author date, subject line; no author name or e-mail), 50 by default and 500 at most. A page with more after it carries `nextCursor`. A cursor pins the first page's revision, the operation, the node and the generation: later commits never drift into later pages, a cursor of another node, operation or generation refuses, and its revision must be in the graph's accepted history.
- **Artifacts** are found in the revision's own tree and read by a grammar-checked name: prompt names, canvas IDs, and asset IDs that are the asset's file name directly under `assets/` (`[A-Za-z0-9._-]{1,128}`, never starting with a dot, so `.`, `..` and hidden files are not names). Every artifact read looks its name up in the revision's inventory — the same one `info` lists — and nowhere else. Their bytes are served only if their Git blob ID is the one that tree names. Symlinks are never followed, and an artifact over the 16 MiB response limit answers `ORK_LIMIT` (413), never a truncation. A missing layout is `null` with the absent version, as the store answers. A committed layout that is not JSON is also `null`, with a `problem`. Assets are base64 with their byte count.

## Graph edits and receipts

- **Reads** answer from the graph's last immutable committed snapshot, labelled with the service, graph, generation and the revision it is. A read never touches the worktree, so it never returns a partially written file. A stale `expectGeneration` refuses with the current one.
- **Every write** names `expectGeneration` and a client `operationId` (16–128 of `A-Za-z0-9_-`); `setBody` also names `expectBodyVersion`, and structural edits name the object-v1 version of what they replace. A missing one refuses before anything is reserved, and so does a generation that is not the current one (`ORK_STALE_GENERATION`, no receipt). An existing ID still answers its recorded outcome.
- **Reservation** is durable before the write is queued: the journal row holds actor, credential, the canonical request digest, the request generation and, for `create`, the node ID the commit will use. The same actor, digest and ID returns the existing outcome; anything else under that ID refuses `ORK_OPERATION_ID_REUSED`. Rotation keeps the actor. Any currently authorized reader can look a receipt up; that never lets them resubmit it.
- **One lane per graph.** Generation and preconditions are checked against the lane-current snapshot, then rechecked with the credential, tier and graph availability inside the authorization gate. There, the starting revision is captured and the operation recorded as committing. Exactly one mutation follows, through the store's `server*` seam, with the operation marker in the content commit.
- **Finalization** puts the receipt, its audit, the accepted head, the publication target and the recovery-needed sequence in one protected transaction. A no-op or rejection makes no commit and still finalizes its receipt, audit and recovery sequence.
- **Uncertainty closes write admission.** An uncertain store outcome, or a commit or no-op whose finalization did not commit, answers `ORK_RECOVERY_REQUIRED` with an `unknown` receipt. Writes stay closed until restart reconciliation (below) establishes an outcome. Nothing is retried, and no fresh ID is minted.
- **Delivery rechecks access.** A body, receipt or write answer is delivered only if the key and graph are still valid at that moment. A write that already crossed its cutoff stays committed and keeps its receipt.

## Structural edits

Each structural edit names the `object-v1` version of exactly the semantic object it replaces — the token reads already carry in `versions` — and nothing else, so unrelated edits to one node stay independent:

| Operation | Compares | Changes |
| --- | --- | --- |
| `setTitle` | `title` | the title |
| `setStatus` | `statusType` | the status |
| `retype` | `statusType` and the whole non-body `frontmatter` | the type, and the status by category |
| `setParent` | `parent` | the parent, or none (`null`) |
| `addEdge`, `removeEdge` | that `(edgeType, to)` tuple's membership | that tuple |
| `setMeta`, `setBindings` | every touched key in `expectVersions`, all or none | the touched keys; `null` deletes only that key |
| `archive`, `restore` | `archived` | the archived flag; never the status |

- **Where it is compared.** In the lane against the committed snapshot, again inside the authorization gate, and again by the store (`serverEditNode`) inside its queued mutation. A moved slot refuses `ORK_OBJECT_CONFLICT` (409) with a rejected receipt; its details name every moved slot with its expected and current version, never a value. A key or tuple a node does not carry has the absent version.
- **The graph's own rules still hold**, through the store's shared `preparePatch`: the live configuration's statuses, types, edge types and bindings; parent and edge targets inside this graph only (another graph's node is `ORK_NOT_FOUND`); cycles (`ORK_CYCLE`); frozen nodes refuse every edit but `archive`/`restore`; app-authored records refuse `setTitle` and `retype`, and nothing is retyped into one (`ORK_FROZEN`); `claimed`/`claimToken` never appear in a patch, and an unrelated edit leaves a held claim intact.
- **No-ops.** An edit that leaves the node saying what it already said — the same title, an edge already present under its present version, a delete of an absent key — makes no commit and finalizes a `committed`, `changed: false` receipt.
- **Bodies.** A structural edit never moves `bodyVersion`; a body save prepared before it still lands, unless the node's new status has frozen it.
- **Commits and recovery.** Each edit is one commit of the node's one file carrying its marker, under the local path's subject (`node: retitle <id>`, `node: meta <id>`, …). Its result descriptor is `{ nodeId, bodyVersion }`, the shape restart reconciliation reconstructs from the committed file, so a recovered answer equals a live one.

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
- **Divergence pauses.** Any other remote head pauses that graph's publication, durably, with the remote head recorded: history the server lacks, a rewrite, or a race that leaves one of those. The service never fetches, pulls, rebases, adopts or forces. An administrator reconciles by hand and then resumes it over the private socket (`ork admin publication resume <graphId>`, `Publisher.resume`), which is audited with the checked OS identity. The next attempt inspects afresh.
- **Bounded.** A whole attempt has one deadline (`attemptDeadlineMs`, default two minutes): evidence, inspections, push and verification. At the deadline the connector call is abandoned, and the Git child is stopped with SIGTERM to its own process group, under the runner that keeps supervising and reaping it. The attempt is then a durable `deadline` failure on the ordinary backoff. `stop()` cancels a running attempt the same way but records nothing; the durable target resumes at the next start. A remote that trickles bytes can no longer hold a lane or the service's stop.
- **Availability.** A provider timeout, rate limit, outage or transport failure only degrades publication; graph reads and writes go on. A negative App answer, or an authentication failure at the remote, is handed to the registry's authoritative check. Only that check can suspend the graph. A suspended graph's publication stays blocked, with its obligation kept, until an explicit reconnect.
- **Constrained Git.** Core's `ManagedGraph.publication` builds both invocations from trusted configuration: production `https` to one host, or `file` fixture remotes under one root. The configured ref and the stable repository's current name complete each invocation. No caller URL, remote, refspec, `+`, force, mirror or delete is possible. The credential reaches the child only through its environment, never its arguments or a URL. The generic managed allowlist still refuses every transport verb.

- **Production credentials.** `GitHubAppConnector` is also the production `PublicationCredentialSource`. Each attempt gets fresh evidence and an installation token for the stable repository, and only a contents-write grant counts. `serve` builds it from the configured owner-only App key file.

Not in this slice: read-only clients' publication status (`publicationStatus` is not advertised).

## Recovery checkpoints

A recovery checkpoint pairs a pinned graph revision with a private, versioned, non-secret export of the service metadata about that graph (`checkpoint.ts`, service migration `0007-recovery-checkpoints`). It goes to the registration's private recovery repository and ref, over the publication transport and connector credentials. Registration stores the App installation the recovery repository was resolved through (`recovery_installation_id`; it may differ from the graph repository's), and every upload asks for access through that installation. Acceptance, publication and recoverability stay three separate facts.

- **Durable obligations.** Every transaction that changes something a checkpoint includes advances the graph's `recovery_sequence.needed` in that same transaction. That covers each finalization (commit, no-op, rejection, held unknown, marker recovery) whatever the operation, `sync`, registration and lifecycle, suspension and reconnect, import provenance, publication resume, and key and OAuth audit outcomes (service-wide changes advance every graph). The worker compares `needed` with `covered`. Its own bookkeeping (`graph_checkpoint`: in-flight ID, failures, retry time, last recoverable checkpoint) advances nothing, so a finished checkpoint never schedules another.
- **Cadence.** One coalesced pass at a time. A commit wakes it after at most thirty seconds; `sync` wakes it at once. Failures back off per graph from five seconds to five minutes. Start scans after reconciliation and resumes in-flight parts and outstanding sequences. A durable scan every thirty seconds catches metadata-only changes and lost wakes.
- **Barrier and capture.** Each eligible graph's write lane is held (`GraphAuthority.hold`): queued writes drain and new ones wait. Eligible means a configured recovery target, lifecycle active (connected or suspended), work outstanding, nothing in flight and not backing off. One protected metadata transaction then rechecks each graph: no committing or unknown operation, write admission open, graph ready. That transaction is serialized with every registration, credential and finalization transaction. It captures the accepted head and `needed`, writes the export file and records the immutable checkpoint, its parts and each in-flight checkpoint. Then the lanes are released.
- **Upload, then manifest, then covered.** Per part, independently: a create-only local pin of the revision (`refs/ork-recovery/checkpoints/<id>/graph`). Then export and manifest commits dated at the checkpoint. Then an atomic push of the immutable `refs/ork-recovery/checkpoints/<id>/<graph>/graph|export` refs, verified on the remote. Only then is the final manifest pushed (its immutable ref and a fast-forward of the recovery branch from this graph's previous manifest) and verified. Every remote update carries a lease that core builds from the validated ref: `--force-with-lease=<ref>:` (must be absent) for an immutable ref, and `<branch>:<observed>` for the recovery branch. A ref a racer wrote between inspection and push is therefore refused, never moved. It names every ref, object, hash and size. Completion moves `covered` to the captured sequence, and each graph's last recoverable checkpoint, last, in one transaction. Edits after capture stay pending.
- **Privacy at every upload.** Access evidence carries the provider's current visibility. A recovery repository that is no longer private (made public, or transferred somewhere public) receives nothing: the graph is `blocked` with the durable reason `recovery-target-not-private`, its obligation is kept, and the check repeats on the backoff schedule. Uploads resume only after a positive private answer. A window of seconds between that check and the push remains.
- **Failures keep obligations.** A failed or partial upload, a failed completion, a divergent recovery branch or a conflicting immutable ref keeps the part in flight, the previous checkpoint current and the obligation pending. Nothing remote is overwritten or forced. A restart resumes the pinned part (its export is checked against its recorded hash) and never captures newer content under its ID. A part whose pinned export is lost is abandoned with its reason, and a new capture covers the obligation. One graph's failure never blocks or clears another's.
- **Export.** It holds the graph's registration and GitHub identity, access state, enrollment (the generation only as provenance), non-secret publication and recovery configuration, import provenance, registration history, terminal receipts and tombstones, checkpoint history and audit. It also holds service-wide principals, credential records without hashes, and audit outcomes that name no graph. It never holds another graph's rows, a key hash (checked before writing), OAuth state (its database is never read), App secrets, stream tickets, drafts, caches or presence. Graph claim tokens are graph data and travel in the pinned graph history.
- **Status.** `Checkpointer.status` reports needed and covered sequences, any in-flight checkpoint, failures and the last recoverable checkpoint. It appears in the `sync` answer beside `publication` and in `ork admin service status` as `checkpoints`. The `publicationStatus` capability stays unadvertised. Checkpoint history is immutable and never deleted (triggers).
- **Not in this slice:** retention and a read-only status read. Restore is the administrator procedure below.

## Restore from a recovery checkpoint

`restore.ts` and the stopped-service commands `ork-api maintenance fence` and `maintenance restore select|stage|activate` (ticket `01M44WRRXV`) bring a service's private recovery checkpoints back into a fresh home. This is the ordinary manual procedure. The operator's runbook is in `deploy/README.md`.

It is not rollback software, not failover and not a restore API. No graph operation, data key or OAuth carrier reaches it.

- **Fence.** `fenceService` (core) takes both ownership locks of the former service. It reads each graph's checkpoint coverage from metadata its witness vouches for, and writes `fence.json` into the former host state. After that:
  - start refuses `ORK_SERVICE_FENCED`, and so does every maintenance command except `inspect`;
  - a `planned` fence refuses unless every graph's accepted history and included metadata are in its last recoverable checkpoint.
- **Select.** This step runs in a private empty workspace, never the target home. Through the graph's supervised restore capability (`ManagedGraph.restore`), it fetches the recovery branch and one checkpoint's three immutable refs into create-only `refs/ork/restore/…`, with `fetch.fsckObjects`, no `+`, no wildcard and no tags. It then verifies:
  - the manifest and export commit trees;
  - the export blob ID, SHA-256 and size;
  - the export schema and the service's migration ledger, which must be a prefix of this build's;
  - every identity;
  - that no credential field beyond restorable history is present;
  - `fsck --full`;
  - the format-4 authority, the loader, and the history and content inventories.

  `selection.json` and the verified exports stay in the workspace.
- **Stage.** `initializeRestoredService` (core) initializes two empty roots under the original service ID with a new incarnation. In that first transaction it loads:
  - registrations, held `needs-recovery: restore-staged: <restore ID>`;
  - access, registration history and import provenance;
  - terminal receipts and tombstones;
  - publication configuration, with the restored revision as target;
  - the restored checkpoint, as the last recoverable one, so the next checkpoint fast-forwards the recovery branch;
  - recovery sequences;
  - principals;
  - credentials, revoked and without hashes;
  - audit, at its original positions.

  Each graph is then fetched again, proved identical to the selection and enrolled with a fresh generation. No OAuth state is created.
- **Activate.** This step needs evidence about the former service: its fence record, or a declaration that it is lost. A planned fence must cover exactly the restored checkpoints; a catastrophic recovery must pass `acceptLoss`, and its report states the loss boundary per graph. Every start-time check runs again. Then `renewGenerations` activates all graphs in one protected transaction, with registration events, a `service.restore` audit per graph, the recovery obligation, and a `restore-activated` maintenance record.

- **Merging graphs' exports.** Graphs checkpoint independently, so their exports can be from different times. Service-wide facts are merged oldest to newest:
  - the newest view of a principal wins;
  - a revocation is never undone;
  - audit rows, and a credential's actor, tier, issue time and predecessor, cannot change: any disagreement refuses `export-conflict`, as does one label claimed by two principals;
  - an export field this build does not know refuses (`unknown-field`) rather than being dropped.

After activation, old keys and grants never work again. Included receipts answer as they did.

An operation after the checkpoint answers `ORK_OPERATION_NOT_FOUND`, with `details.outcome: "unknown"` and the restore's provenance. A write naming any other generation refuses `ORK_STALE_GENERATION` before anything is reserved. As a result, an identical retry of a lost operation leaves its ID unknown and never records a false `rejected`. The CLI's `op retry` keeps the record unknown, and `op status` reports unknown.

## Serving, health and packaging

`ork-api serve --config <file>` runs the service as a supervised process (`serve.ts`); `deploy/README.md` is the operator's guide that ships in the artifact.

- **Configuration.** One strict, owner-controlled JSON file. It names the home, the host state, Git by absolute path, the identity and the loopback listeners. It can also name the connector, the GitHub App (by the location of an owner-only key file) and HTTPS publication to one host. The `file` fixture transport cannot be configured, and the runner is always the artifact's own.
- **Liveness is not readiness** (`health.ts`). A separate loopback listener answers:
  - `GET /livez`: 200 while the process runs;
  - `GET /readyz`: 200 only with ownership, admitted metadata, a working runner and every graph admitted with writes open.

  Otherwise it answers 503 with a state (`maintenance`, `held-by-survivors`, `needs-recovery`, `stopping`) and safe codes only. Each start has a new random `epoch`; an ordinary restart keeps every graph's generation.
- **Start never initializes, migrates or adopts.** A start that is not admitted leaves the process alive, not ready and holding nothing. Held by survivors, it retries on a bounded backoff and never takes over. Anything else waits for an operator.
- **Stop** (SIGTERM). The steps, in order:
  1. Readiness drops.
  2. Publication is cancelled.
  3. Write admission closes, and committing writes settle.
  4. The listeners and the socket close.
  5. Every runner and Git descendant drains.
  6. Ownership is released.
  7. The health listener closes last.
- **Owner commands.** `ork admin service status` returns readiness, the epoch, the artifact, runtime and Git identities, and the full diagnosis. `ork admin publication status|resume <graphId>` reports and resumes a graph's publication.
- **Packaging.** `bun scripts/package-headless.mjs --out <dir>` builds one artifact directory:
  - `ork-build.json`;
  - `artifact-manifest.json`, which records the source, the locked Bun, the Rust toolchain, both lockfiles, the bundled dependency closure and every file's hash;
  - `api/ork-api.mjs`;
  - `host/ork-service-host`, built from `native/service-host` without Tauri or WebKit;
  - the `deploy/` examples.

  The build is reproducible: its ID is derived from those inputs, and native paths are remapped. `ork-api artifact verify` re-hashes an installed copy. Before every start attempt, `serve` refuses any of these:

  - a Bun other than the locked one, or a platform other than Linux, even from a checkout (`ORK_RUNTIME_UNSUPPORTED`);
  - a missing runner (`ORK_RUNNER_UNAVAILABLE`);
  - a runner that is not the artifact's own `host/ork-service-host` with its manifest hash (`ORK_ARTIFACT_MISMATCH`).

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

The administrator socket serves it as `graphs.importHistory` (`ork admin graphs import-history`); transporting the capture to the server is an operator copy.

## Stopped-service cutover

`deploy/CUTOVER.md` is the pilot runbook (ticket `01M44WRXYP`, specification §8, §10). The server half is three registry operations, all served only on the administrator socket:

- **`activateImported`** (`graphs.activateImport`, `ork admin graphs activate-import`). It activates a verified local-history import against the laptop's fence record. It refuses, changing nothing, unless all of these hold:
  - the capture is the one the import is bound to (by digest);
  - the fence names this service, graph and import, moved the laptop off exactly the captured head, and carries exactly the documented format-4 manifest;
  - the live GitHub refs still hold nothing the capture lacks;
  - App access is positively granted;
  - the store checks at the verified candidate head.

  One protected transaction (`renewGeneration`) then records the active lifecycle, the fresh generation, the `activated` event with the fence and GitHub evidence, its audit and recovery obligation. The ordinary `activate` still refuses imported history.
- **`abandonImport`** (`graphs.abandonImport`, `ork admin graphs abandon-import`). It is accepted only before activation, and refuses an active graph with `ORK_HANDOVER_ACTIVE`. It ends the import for good as `needs-recovery: handover-abandoned`, which neither activation nor an import resume accepts. Its answer is the proof the laptop's `ork handover resume-original` requires.
- **`releaseAbandoned`** (`graphs.releaseAbandoned`, `ork admin graphs release-abandoned`). This is the maintenance before another attempt for the same repository.
  - It releases only an abandoned, never-activated import. It refuses an active graph with `ORK_HANDOVER_ACTIVE`, and anything not abandoned with `ORK_HANDOVER_NOT_ABANDONED`.
  - One audited protected transaction; a repeat answers the same release.
  - The released registration stays abandoned for ever and keeps its graph ID, history and files. It no longer holds its repository for `importHistory`, so a new import may reserve it under a new graph and import ID; that reservation's event names the attempts it follows. An ordinary `register` still refuses the repository as a duplicate.
  - Migration `0008-abandoned-import-release` makes the rule the schema's: one unreleased registration per repository; a released row is only that abandoned import; a release is never undone.

The laptop half is `@ork/core/handover` and `ork handover …`:
- the old window's durable draft flush;
- capture;
- the fence on the former local copy;
- explicit routing to the still-staging graph;
- the one-time device-state conversion from the stopped daemon;
- whole-daemon retirement (`daemon-retired.json`, refused by `OrkDaemon.start` and the CLI's election);
- the pre-activation `resume-original`.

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
