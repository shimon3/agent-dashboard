# Current Project State

> Last updated: 2026-09-15, by an AI agent session, based on `git status`, `git log`, `git diff`, and direct inspection of the source tree at that commit. If this file is older than the latest commit on `master`, re-verify against the actual repository before trusting it.

## Current checkpoint

This file distinguishes two things that are easy to conflate: the state of the **product code** (the last commit that actually changed `orchestrator/*`, `server.js`, `public/*`, or `test/*`), and the state of **this documentation** (which, once it exists on disk but before it is committed, makes `git status` report a non-clean working tree even though the product code itself hasn't changed since its own last commit).

**Product checkpoint:**
`64704f2e6a266da16d9ad8ef8203619129fd6f13` — `feat(worktrees): integrate validated team tasks`, on `master`, in sync with `origin/master`. This is the last commit touching product code. The working tree **was** clean at that commit — no product file has been modified since.

**Product tests:**
430/430 (`npm test` → `node --test test/*.test.js`), verified passing at commit `64704f2`.

**P1.5C2-R:**
completed — the remediation-ownership fix (`integrationOwnerTaskId`, see "Important discoveries" below) is part of commit `64704f2` itself, not a separate pending change.

**Documentation:**
currently being added (`docs/context/`, this file included). As long as it is not committed, `git status` will show it as untracked (`?? docs/`) — this does **not** mean the product checkpoint above is dirty; it means documentation work is layered on top of an otherwise clean product checkpoint. Once committed, this distinction collapses (both product and docs are part of the same clean history again) — re-read this section after that point rather than trusting the wording above.

**Next product milestone:**
P1.5D — not started, not agreed (see "Next exact step" below and `ROADMAP.md`).

**Always verify fresh, never trust this file blindly:**
```
git rev-parse HEAD          # compare to the Product checkpoint above
git status --short          # "?? docs/" alone is consistent with this file; anything else under orchestrator/, server.js, public/, or test/ means product code has moved since this file was last updated
npm test                    # re-confirm 430/430 (or whatever the current total is)
```

## Current milestone

**P1.5 — Git isolation and controlled integration for Team mode**, delivered in sub-phases:

| Phase | Commit | What it added |
|---|---|---|
| P1.5A | `52b4ba3` | Worktree foundation primitives (`orchestrator/worktreeService.js`): create/inspect/remove a worktree, path containment, branch naming from UUIDs only. |
| P1.5B | `4619424` | Wires worktree creation into `teamService` task execution: 1 mutating task = 1 worktree = 1 branch; QA borrows the worktree of the mutative task it verifies; dependent mutative tasks block until integration. |
| P1.5C1 | `23a3327` | Controlled Git integration primitives in `worktreeService.js`: `inspectTaskWorktreeGitState`, `commitWorktreeChanges`, `inspectMainIntegrationState`, `cherryPickIntoMain`, `abortCherryPick`. Pure primitives — nothing wired to `teamService` yet. |
| P1.5C2 | `64704f2` | Wires those primitives into `teamService`: `attemptIntegrations`, `canIntegrateTask`, a per-project integration lock, automatic unblocking of dependent tasks once a mutative task is integrated, and **remediation ownership** (`integrationOwnerTaskId`) so a QA-driven correction never becomes a second, independent Git integration for the same worktree. |

**P1.5D is not started.** See "Next exact step" below.

## Completed

- Classic Orchestration (master/slave), chat, token usage tracking — pre-existing, unrelated to P1.5, unchanged throughout.
- Team mode core: dynamic agent proposals, task graph, dispatcher, QA Guard 1 (verdict/checks consistency) and QA Guard 2 (acceptance-criteria coverage), provider failover (P1.4), remediation cycles (P1.1/P1.2).
- Git worktree isolation for every mutating Team task (P1.5A/B).
- Controlled, automatic Git integration of validated Team task results into the main branch, including:
  - single-task integration (no QA) and QA-gated integration,
  - dependency chains (A→B, A+B→C) that wait for real integration, not just task completion,
  - a per-project integration lock preventing concurrent cherry-picks,
  - conflict handling (`git cherry-pick --abort`, verified restore),
  - `AGENT_CREATED_COMMITS` / dirty-main detection → `needs_human_review`, never a silent/destructive recovery,
  - remediation (QA-fail → correction task) correctly reusing the *same* worktree and resolving to a single logical integration owner, including across multiple remediation cycles and provider failover/retry of a correction task,
  - conservative restart handling: a task frozen in `integrating` at process start is marked `interrupted` and escalated, never silently resumed.
- 430 automated tests (`test/*.test.js`), including two dedicated real-Git test files (`teamServiceWorktree.test.js`, `teamServiceIntegration.test.js`) that exercise real temporary Git repositories, not mocks.

## In progress

Nothing is currently mid-implementation in the working tree — it is clean. The active thread of work at the time of writing is **this documentation effort** (`docs/context/`), which is documentation-only and does not touch product code.

## Current problem

No known blocking bug in the committed code at this checkpoint. Two things worth flagging for whoever resumes:

1. **Test suite flakiness under full-suite load.** `npm test` runs 430 tests, many of which spawn real `git` subprocesses (hundreds across the suite). In isolation every test is reliable; under a full run, occasional timeouts were observed on timing-sensitive assertions and on one concurrency test, apparently caused by system-level contention (see [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md)). Re-running `npm test` resolved it every time it happened during P1.5C2 development. This is a test-infrastructure issue, not a logic bug — verified by running the same failing test in isolation multiple times with no failures.
2. **A real design bug was found and fixed during P1.5C2**, not one that is still open — see "Important discoveries" below. It is documented here so a future session understands *why* `integrationOwnerTaskId` exists, rather than treating it as unnecessary complexity.

## Important discoveries

### Remediation could silently leave a task's integration status permanently wrong

Discovered while hardening P1.5C2 (before the `integrationOwnerTaskId` fix landed in the same commit `64704f2`): when a mutative task `A` failed QA and a remediation task `R` was created to fix it (reusing `A`'s worktree, per P1.5C2's original design), the Git integration primitives correctly cherry-picked the combined `A + R` state into `main`. But **`R`**, not `A`, was the task object that ended up marked `integrationStatus: "integrated"`. `A` itself stayed `awaiting_integration` forever, because its *own* QA (the one that failed) never becomes `completed`.

Any downstream task that depended on `A` (as originally planned — remediation tasks never appear in the plan's dependency graph) checked `A.integrationStatus`, saw it was never `"integrated"`, and stayed blocked forever with no escalation, even though `A`'s corrected content had genuinely reached `main`. Worse, the run never reached `needs_human_review` either — it just hung in `"executing"` silently, because the "dependency still awaiting integration" block was deliberately treated as transient, not a failure.

**Fix (already committed, part of `64704f2`):** an explicit, persisted `integrationOwnerTaskId` field. A remediation task always resolves and points to the true integration root (walking through prior remediation cycles if needed, with cycle/cross-run/worktree-mismatch protection — see `orchestrator/teamService.js::resolveIntegrationOwner`). Only the root ever carries `integrationStatus`; a correction task's own `integrationStatus` stays `"none"` forever. QA gating for the root now follows the *most recent* member of the integration unit (`findLatestIntegrationUnitMember`), so a stale, permanently-`failed` original QA never blocks an integration that a later remediation cycle actually validated — while a QA that is still pending, or genuinely never passes, still blocks correctly.

See [`features/git-worktrees.md`](./features/git-worktrees.md) and [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) (closed entry) for the full mechanism, and [`DECISIONS.md`](./DECISIONS.md) for the ownership model as an accepted decision.

## Decisions already made

See [`DECISIONS.md`](./DECISIONS.md) for the full list with rationale. Headlines most relevant to picking this work back up:

- 1 mutating Team task = 1 Git worktree = 1 branch.
- No destructive Git operation is ever automated: no `reset --hard`, `clean -fd`, `stash`, automatic `merge`/`rebase`. The only recovery primitive is a verified `cherry-pick --abort`.
- A worktree is never deleted automatically, on any error path (STOP ALL, restart, integration failure, conflict).
- A remediation task never becomes an independent Git integration unit — see the discovery above.
- Integration is serialized per `projectId` (not per run/task/provider), via a promise-chain lock.
- A run must not conclude (`done`/`failed`) while a legitimate, still-possible integration is pending — `maybeFinishRun` explicitly waits for it.

## Do not change

Without re-reading the corresponding tests and audit history first:

- `orchestrator/worktreeService.js`'s command construction — every Git call is `spawn("git", [...array...], { shell: false })`, never a concatenated string, never `shell: true`. This is a deliberate injection-safety invariant, not a style choice.
- The branch-name / worktree-path derivation — built exclusively from server-generated UUIDs (`runId`/`taskId`), never from LLM-produced text (goal, task title, prompt). See the comments at the top of `worktreeService.js`.
- `taskManager.TRANSITIONS` (the task status state machine) and `INTEGRATION_STATUSES` (the parallel integration-status state machine) — the two are intentionally kept separate; do not fold integration status into `task.status`, and do not let `task.status` drive integration decisions directly.
- The QA-gating logic in `teamService.js::canIntegrateTask` / `hasPendingIntegration` — both must stay based on `findLatestIntegrationUnitMember`, not on the task's own direct QA alone (see "Important discoveries" above for why).

## Next exact step

P1.5D was **explicitly not started** by instruction of the last several sessions ("NE COMMENCE PAS P1.5D"). Based on the limitations noted in the P1.5C2 final report, P1.5D's likely scope (not yet designed, not yet agreed) includes:

- Smarter restart recovery: today, a task frozen in `integrating` at server start is marked `interrupted` and the run is escalated to `needs_human_review` — always conservative, never a guess. P1.5D could add a real Git-state inspection at restart to distinguish "cherry-pick actually completed before the crash" from "never happened", instead of always assuming the worst.
- Tracking an explicit `expectedBranch` for a run's target integration branch (today `inspectMainIntegrationState`/`cherryPickIntoMain` are called without one, so a "wrong branch" main-repo state is not distinguished from other dirty/detached states — it still safely blocks, just without a specific code for it).
- Automatic cleanup of worktrees/branches for tasks that have been fully integrated (today nothing is ever deleted automatically — worktrees accumulate under `~/.agent-dashboard/worktrees/`).

**Do not begin any of this without explicit instruction** — it is speculative based on prior audit notes, not an agreed plan.

## Files currently involved

Everything under P1.5 lives in:

- `orchestrator/worktreeService.js` — Git primitives (worktree lifecycle + controlled integration).
- `orchestrator/teamService.js` — wiring: task execution, QA, remediation, dependency gating, `attemptIntegrations` and the integration engine.
- `orchestrator/taskManager.js` — task state machine, `integrationStatus`/`integrationOwnerTaskId` fields, restart reconciliation.
- `test/worktreeService.test.js`, `test/teamServiceWorktree.test.js`, `test/teamServiceIntegration.test.js` — real-Git test coverage for the above.

No other product file (`server.js`, `public/*`, `main.js`, `preload.js`) was touched by P1.5A–C2; see [`ARCHITECTURE.md`](./ARCHITECTURE.md) for how this layer fits into the rest of the app.
