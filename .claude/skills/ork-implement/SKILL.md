---
name: ork-implement
description: Work one ork build ticket end to end from its ref alone — check it is takeable, claim it, brief yourself from the graph, build the slice, and leave the record behind. Use when a session is handed a build ticket to implement, or told to take the next one off the frontier.
---

# ork-implement

You are a worker session and you were handed a **ref**. That ref names one build
ticket — a `feature` node, one tracer bullet through every layer — and
everything you need to build it is on the graph behind it.

**Nobody assembled a package for you.** No prompt carries the spec, the
decisions under it, or what the last session learned; those are nodes, and
reading them is the first half of this job. A session that starts editing files
from the ticket title alone is guessing at a design somebody already settled.

## The ref is the ticket

```sh
ork show <ref> --body
```

One ref, one ticket, one session. Check what you were actually given:

- A **`feature`** — a build ticket. This skill.
- A **`decision`** — a planning question, not work: it settles into a ruling,
  not a diff, and `ork-interview` is how. Say so and stop.
- Anything else — a `group` is scope, not a slice. Report what it really is;
  if the intent was "take the next one", `ork frontier <ref>` names the tickets
  under it and you come back here holding one of those.

## Is it yours to take?

**Before you touch anything.** Four conditions, and all four hold or you do not
start. One command answers all of them:

```sh
ork show <ticket> --json      # status, blocked, meta.claimed, archived
```

- **`todo`** — the todo-category status. `active` means a session is on it
  right now; `done` means it is already built.
- **Unblocked** — `blocked: false`. A blocker is a ticket still in play with a
  `blocks` edge into this one.
- **Unclaimed** — no `claimed` key under `meta`.
- **Unarchived** — `archived: false`.

These are exactly the four `ork frontier` computes, so a ticket you just took
off `ork frontier <build group>` passes all four — and one handed to you by name
may not.

**If any of them fails, stop and report which, and what it means.** The refusal
is the deliverable in that case; a session that pushed on anyway has produced
work nobody can merge.

```sh
ork frontier <parent> --blocked    # what is waiting, and on what — by name
```

- **Claimed** — name who holds it. **Never take a claim that is not yours**, and
  never clear one to make room. That key is the only protection another session
  has against you, and two sessions inside one slice is the exact failure it
  exists to prevent. If you believe a claim is stale, say so and let a human
  break it.
- **Blocked** — name the blockers by title and short id. The blocker is work
  that has to land first; building past it is building against a design that has
  not happened yet.
- **Already `active` or `done`** — say which, and stop.
- **Archived** — somebody put it away on purpose. Un-archiving is not your call.

## Claim it first

```sh
ork meta <ticket> claimed=<your name>
ork status <ticket> active
```

**The `claimed` key is the claim.** The frontier tests that key and nothing
else, so the ticket is yours the moment it is set and stays yours until it is
cleared. Moving the status is the courtesy half: it tells a human reading the
listing that somebody is on it. Neither substitutes for the other.

Claim **before** the reading, not after. Reading is the expensive part, and a
ticket claimed at the end of it is a ticket two sessions may both have read.

## Tether your session

Beside the claim, if you are running under atc — `$ATC_SESSION_ID` is in your
environment — declare which node your session is on:

```sh
ork tether <ticket>
```

The tether is machine-local daemon state, never part of the graph: it is what
lets the ork app raise this ticket's tab when the user attaches to your
session, and show your session's live state on the node. It is not the claim
and substitutes for nothing above.

Two failure rules, and only two:

- **`ORK_TETHERED`** — this session already holds a tether to a *different*
  node. **Stop and report.** You are inside a session that already owns other
  work — most likely a subagent that inherited its parent's
  `$ATC_SESSION_ID` — and re-pointing that tether would corrupt the fleet
  view. The error names the node currently held and the `--retether` escape;
  using that escape is a deliberate human or orchestrator call, not yours.
- **Any other failure** (`ORK_SERVICE_STARTING`, `ORK_NO_ATC`,
  `ORK_NO_ATC_SESSION`, `ORK_ATC_TIMEOUT`, `ORK_BUILD_MISMATCH`,
  anything else) — log it and proceed untethered. **No retry loop.** The work
  still lands on the graph; only tab-follow is lost. `ORK_BUILD_MISMATCH`
  means the running daemon is a different build from this `ork`: report it
  to the owner in your close-out and do not invent an explanation involving
  wrappers, guards or worktrees — the message already names both builds and
  the way out.

Tethering the ticket you already hold is a no-op success, so a restarted
session runs the same step again safely.

## Brief yourself from the graph

Read these in order — each one is the context the next is read against.

1. **The ticket body, whole.** What to build, and the acceptance criteria that
   define finished. That is the contract; everything below it is the why.
2. **The spec.** The ticket's `implements` edge names it:
   ```sh
   ork show <ticket> --json           # its edges — the implements target is the spec
   ork show <spec> --body             # the whole document, not the excerpt
   ```
   Read it **whole**. It is the agreed design this ticket cuts one slice
   through, and its Implementation and Testing Decisions are rulings, not
   suggestions. Do not edit it: it is a finished record (`filed`), and other
   agents are building from that exact text right now.
3. **What each blocker learned.** A blocker is a ticket with a `blocks` edge
   *into* this one, so the blockers are the sources of the incoming edges:
   ```sh
   ork backlinks <ticket>             # every node pointing at this one, and how
   ork ls <blocker> --hidden          # its session records — hidden by default
   ork show <session> --body          # what that lane actually learned
   ```
   A close-out is written for exactly this moment: decisions with their why,
   what moved with pointers, the questions the last session could not close.
   That the blocker finished is why you are takeable; what it *learned* lives
   only here.
4. **The domain glossary**, so your names are the same names:
   ```sh
   ork search "domain glossary" --type doc
   ```

Only then the code. Reading the repo before reading the ticket is how a session
ends up re-deciding something the spec already ruled on.

## Build one slice

**One ticket per session.** A session that builds three has planned the second
and third against a spec it stopped re-reading after the first. What a build
ticket is — a narrow, complete path through every layer, demoable on its own —
is `ork-tickets`, and the tracer-bullet discipline lives there; do not restate
it, build to it.

Work the ticket you were given and nothing else. Something the slice needs that
the ticket does not cover is a finding for the close-out, not a reason to widen
the slice quietly — the breakdown was approved at that granularity.

If you cannot finish, **release it** rather than sit on it:

```sh
ork meta <ticket> claimed=          # the empty value deletes the key
ork status <ticket> todo
ork untether <ticket>               # if you tethered — idempotent, safe blind
```

Then close out anyway. A released ticket with a close-out behind it is a head
start for the next session; a released ticket with nothing behind it is the same
ticket, minus your budget.

## Finish

Tick every acceptance criterion in the body. **Read it back before you write
it** — `--stdin` replaces the whole body, so a write composed from memory
silently deletes whatever you did not remember:

```sh
ork body <ticket>                      # read it whole, first
ork body <ticket> --stdin              # the same document, criteria ticked off
```

A criterion you cannot tick is not finished. Either it is done and the box is
checked, or it is not and this ticket is not `done` yet — an unticked box
under a closed ticket is a claim the next reader has no way to check.

```sh
ork bind <ticket> --pr 142 --branch feat/x
ork status <ticket> done
```

If you tethered, release the tether here, beside the claim you are done with:

```sh
ork untether <ticket>
```

It is idempotent and needs no atc connection, so run it even when the tether
may already be gone. A finished worker that stays alive without untethering
leaves an idle presence dot on the ticket for as long as the session lives.

Then the close-out, which is the other half of what you were sent to produce.
`ork prompt close.md` prints the shape; fill every section as a markdown
document — it renders in the app's panel, and the next session reads it cold:

```sh
ork session close --node <ticket> --stdin <<'EOF'
## What changed
- ...
## Decisions made
- ...
## Open questions
- ...
## Links
- Commits: ...
EOF
```

Write it for the session that comes after you, not as a recap of yours. You read
your blockers' close-outs to start this ticket; yours is what somebody reads to
start the next one.

## The ork facts this workflow assumes

- A ref is a full ULID, a unique id prefix, or a slug fragment. Every command
  takes `--json`; failures exit 1.
- Refer to nodes by title and short id in anything a human reads — "Stream the
  executor's output (`01kz9v2q3r`)" — never a bare ULID.
- `ork meta <ref> <key>=` with an empty value deletes the key. That is how a
  claim is released, and clearing the key is the whole of releasing it.
- `ork body <ref> --stdin` **replaces** the body. Read it first.
- Bodies render as markdown in the app's panel. Write documents — headings,
  lists, blank lines — never terminal-compressed one-liners.
- Derived states are never stored: `blocked` comes from incoming `blocks`
  edges and the frontier is computed from status, blockers, claims and the
  archived flag.
- Session records are hidden from default listings, so `ork ls <ref> --hidden`
  is how you read what earlier sessions left behind.
- There is no delete. `ork archive <ref>` is the only removal, and
  `ork restore <ref>` reverses it.
