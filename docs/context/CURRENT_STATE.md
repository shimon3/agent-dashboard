# Current Project State

> Last updated: 2026-09-22, by an AI agent session, based on `git status`, `git log`, direct inspection of the source tree, and the full transcript of a multi-round SEC-P0.7C review/fix/diagnostic session conducted the same day. If this file is older than the latest commit on `master` **or** than the working-tree diff described below, re-verify against the actual repository before trusting it.

## Current checkpoint

**Product checkpoint (committed):**
`3f09a5b` — `docs: document SEC-P0.6 persisted-state and worktree trust validation`, on `master`, in sync with `origin/master`. No commit has been made since — every change described below is **uncommitted, in the working tree**.

**Working tree (uncommitted, substantial):** SEC-P0.7 — process-tree ownership on Windows, execution-lifecycle state machine, Electron shutdown coordination, and (2026-09-22 session) the web/CLI shutdown gap fix + a test-infrastructure fix. Not yet committed, not yet fully validated (see "Next exact step" below — one open item blocks final sign-off).

**SEC-P0.7 intermediate status:** this is an intermediate checkpoint, not SEC-P0.7 closure.

**VERIFIED:**
- Condition #1 — SIGINT/SIGTERM shutdown policy.
- Condition #2 — real-process validation and `npm test` x3.
- Blocker #1 HIGH — atomic Windows Job Object launch.
- Blocker #2 HIGH — ambiguous-spawn ownership retention and reconciliation.

**OPEN:**
- Blocker #3 MEDIUM — DESIGN READY; implementation pending.
- Blocker #4 MEDIUM — pending.

**NOT DONE:**
- final global SEC-P0.7 review;
- final full validation;
- clean rebuild;
- packaged EXE smoke test;
- SEC-P0.7 closure.

**Blocker #1 invariant:** `CreateProcessW(CREATE_SUSPENDED)` → `PROC_THREAD_ATTRIBUTE_JOB_LIST` → `IsProcessInJob` → `ResumeThread` → `spawned`.

**Blocker #2 invariant:** ambiguous spawn → ownership retained → provider locked → bounded reconciliation → release only after `not_started` or `terminated_verified`; `ownership_lost` remains fail-closed.

**Blocker #3 is not implemented:** its status is DESIGN READY / implementation pending.

## 2026-09-22 session — SEC-P0.7 (process-tree ownership, shutdown, test infra)

This session ran an **independent adversarial security review** of the uncommitted SEC-P0.7 work, then iteratively fixed and re-validated what it found, entirely read-only-diagnose-then-minimally-fix, never committing. Full detail below; short version: the ownership/security model itself is sound and was never found to violate its own invariants — everything found and fixed was test-infrastructure/harness-cleanup, not product logic.

### What SEC-P0.7 is (uncommitted new/changed files)

- **New modules**: `orchestrator/processTree.js` (~1021 lines) — Windows Job-Object-based process-tree ownership, one PowerShell harness per tracked execution, `TerminateJobObject` as the only termination primitive (never taskkill-by-name/PID, never a broad process enumeration). `orchestrator/executionOwnership.js` (~350 lines) — the single state machine (`starting → running → stopping → stop_unconfirmed | ownership_lost | terminated`) shared by `server.js` and every test (no hand-mirrored test double). `orchestrator/shutdownCoordinator.js` (~160 lines) — extracted, independently-testable Electron shutdown sequence (verified Stop-All, bounded by `deadlineMs`, then close server, then quit), wired into `main.js`'s `before-quit`.
- **New tests**: `test/processTree.test.js`, `test/processTreeServerIntegration.test.js`, `test/stopAllShutdown.test.js`, plus (this session) `test/webShutdownSignals.test.js`.
- **Modified**: `main.js`, `server.js`, `orchestrator/dispatcher.js`, `orchestrator/teamService.js`, `public/app.js`, `public/i18n.js`, `test/teamService*.test.js`, and (this session) `package.json`.

### Round 1 — independent read-only review

Verdict: **PASS WITH CONDITIONS**. Line-by-line reading of the full ownership chain (process creation → ownership registration → Job Object → stop → confirmed termination → ownership release → Electron shutdown) found **no violation** of any requested invariant (no bystander ever killed, no cross-provider kill, `ownership_lost` fail-closed, timeout never wrongly releases ownership, retry-safe, no double-kill on concurrent stop, Electron never quits prematurely). Two conditions kept it from a clean PASS:
1. **No verified shutdown path in web/CLI mode** (`npm start`/`node server.js`) — `shutdownCoordinator` was wired only into Electron's `before-quit`; `server.js` had no `SIGINT`/`SIGTERM` handling at all, so a Ctrl+C in that mode never ran Stop-All.
2. **No confirmed `npm test` result** — both the targeted SEC-P0.7 tests and the full suite failed to complete within the review's time budget (background-run/contention issues), so nothing could be asserted as passing.

### Round 2 — condition #1 fix

**Implemented in `server.js` only** (+298/-63 lines diff, ~50 net for this fix): `wireWebShutdownSignals()` (idempotent, module-level guard flag) builds a `createShutdownCoordinator({...})` — the *same* mechanism as `main.js`, not a second implementation — and registers `process.on("SIGINT"/"SIGTERM")`, each calling `handleBeforeQuit()`. Gated by `if (require.main === module)` so it only activates when `server.js` is the direct entry point (`node server.js`/`npm start`); under Electron, `require.main` stays `main.js`, so this block never runs — no duplicate shutdown path possible. `orchestrator/shutdownCoordinator.js` itself needed **no changes** — its existing API was already generic enough (the `event` param to `handleBeforeQuit` is optional).

**New test** `test/webShutdownSignals.test.js` (5/5 pass): SIGINT, SIGTERM, double-SIGINT (reentrancy), SIGINT+SIGTERM burst, and a structural check for the `require.main === module` guard. (Windows quirk discovered and documented in the test: a real OS signal sent from an external process isn't reliably catchable by `process.on(...)` on this platform — the test instead does `process.emit("SIGINT"/"SIGTERM")` in a child that actually `require()`'d `server.js`, exercising the identical code path a real signal would.)

Condition #1: **fixed and verified** (5/5 new tests, plus the 3 pre-existing SEC-P0.7 targeted files at 57/58 pass + 1 non-Windows skip, all run in isolation).

### Round 3 — condition #2 diagnostic (root cause)

`npm test` (default concurrency) hung reproducibly (3/3 attempts across this session) always at the same neighborhood: right after `processTree.test.js` finishes, transitioning into the next real-process-heavy file. **Minimal reproducer found**: any combination of ≤3 real-process files never hangs; a 6-file combination (`processTree.test.js` + `processTreeServerIntegration.test.js` + `stopAllShutdown.test.js` + `worktreeService.test.js` + `teamServiceWorktree.test.js` + `teamServiceIntegration.test.js`) hangs reproducibly and quickly. **`node --test --test-concurrency=1` across all 31 files never hangs** — full run, 654 tests, 651 pass / 1 fail (`teamServiceIntegration.test.js:302`, an unrelated pre-existing timing flake, see [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md)) / 2 skip, in ~8m50s.

**Root cause (high confidence, code-line not pinpointed)**: contention between multiple real PowerShell/Job-Object harnesses running concurrently, each in its own `node --test` per-file worker process. `orchestrator/processTree.js` itself was read line-by-line and confirmed to have explicit bounded timeouts everywhere in its protocol (`sendCommandRaw`: 10s spawn, 5s default stop) — **the missing timeout is not in production code**, it's somewhere in test-file teardown or the Node test-runner's own inter-worker scheduling under load, not isolated to an exact line. Flagged for the record, not established as fact: since this is the *same* code as production, a production configuration running 6+ concurrent real harnesses (well above the default dispatcher limit of 1-per-provider = 2 max) could theoretically hit a related phenomenon — not observed, not tested, a reasoned extrapolation only.

Verdict: **ROOT CAUSE IDENTIFIED**.

### Round 4 — test-infrastructure fix

`package.json`'s `test` script split into two explicit, disjoint file lists (verified programmatically: 24 + 7 = all 31 files on disk, zero overlap) — no negative glob, to avoid accidentally re-including a real-process file in the parallel run:
```
"test": "npm run test:ordinary && npm run test:real-process",
"test:ordinary": "node --test <24 files>",
"test:real-process": "node --test --test-concurrency=1 <7 files>"
```
The 7 real-process files: `processTree.test.js`, `processTreeServerIntegration.test.js`, `stopAllShutdown.test.js` (confirmed by grep for the PowerShell/Job-Object harness pattern — the only 3 files that actually use it), plus `webShutdownSignals.test.js` (included by prudence — does a real `spawn()`, negligible cost to serialize), plus the 3 heavy real-Git files already named in `KNOWN_ISSUES.md` ISSUE-002 (`worktreeService.test.js`, `teamServiceWorktree.test.js`, `teamServiceIntegration.test.js`).
`--test-timeout` was verified to exist and work on the installed Node v24.12.0, but was deliberately **not added** in this round — out of the strict scope requested, available later if wanted.

Validation A (`test:ordinary` alone): 486/487 pass, 1 skip, 0 fail, ~54s, 0 residual process. Validation B (`test:real-process` alone): 166/167 pass, 1 skip, 0 fail, ~6.4min, **no hang** — but 14 orphan `PING.exe` left behind despite a clean exit 0. `npm test` run 1/3 then failed inside `test:ordinary` itself at `test/gitAttributeGuard.test.js:331` (expected `UNSUPPORTED_EXECUTABLE_ATTRIBUTE`, got `NOT_GIT_REPOSITORY`) — the `&&` chain correctly short-circuited (`test:real-process` never launched, proving the aggregate exit code is real, not a false pass). Stopped per instruction after this first failure — no retry, no fix attempted in this round.

Verdict: **TEST INFRA FIX NOT VERIFIED** (mechanically correct — no duplicate/omitted file, no hang in either half — but the mandatory 3×-green `npm test` validation could not be completed).

### Round 5 — final-blockers diagnostic (read-only)

**Blocker A (`gitAttributeGuard.test.js:331`)**: run in isolation 5/5 times (all pass), then `test:ordinary` 3/3 times (all pass, 0 fail). **Not reproduced** — classified as an isolated incident on that one machine-state, not a stable bug; no fix proposed or needed absent a reproduction. Left completely untouched, as instructed.

**Blocker B (14 orphan `PING.exe` from `test:real-process`)**: the 7 real-process files run one at a time, with a PING.exe baseline captured before each. Only the 3 harness files leave residuals: `processTree.test.js` (2), `processTreeServerIntegration.test.js` (5), `stopAllShutdown.test.js` (5) — the other 4 files leave zero. **Exact mechanism identified**: ~8 deliberate "bystander" test fixtures do `spawn(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"])` and later `process.kill(bystander.pid, "SIGTERM")` — but `bystander.pid` is `cmd.exe`'s PID, and Windows has no automatic parent→child termination cascade, so the real `ping.exe` (cmd's child) survives orphaned even though `cmd.exe` dies. **Classified as a test-fixture cleanup bug, not a Job-Object ownership violation** — no case was found where `stopTracked`/`executionOwnership.stopExecution` positively reported a process as terminated and it later turned out to still be alive; the only related finding is `FIX1-D` (a test that deliberately kills the tracked harness itself to simulate `HARNESS_LOST`), where the product already, correctly, reports failure (`ok:false`, fail-closed) rather than a false success — known/accepted behavior, not a new issue.

Verdict: **FINAL BLOCKERS IDENTIFIED**.

### Round 6 — bystander-cleanup fix (in progress, one open item)

Fixed 13 of the (on closer count) 14 relevant sites across the 3 harness test files, product code untouched, no assertion changed, no test skipped:
- **8 bystander spawns** → changed from `spawn(CMD_EXE, ["/c","ping -t..."])` to a direct `spawn("ping", ["-t","127.0.0.1"])`, verified case-by-case that no assertion depended on the `cmd.exe` layer — the kept `process.kill(bystander.pid, "SIGTERM")` now correctly targets the real `ping.exe`.
- **5 post-`HARNESS_LOST` cleanups** → left spawning through `cmd.exe` (deliberately — they go through the real product API, `processTree.spawnTracked`, and changing their invocation shape would have altered what the API under test actually receives) but given a new local helper `killTreeByPid(pid)` (`taskkill /PID <pid> /T /F` — a specific-PID subtree kill, never by name) instead of the non-cascading `process.kill`.

**Validation so far**: `processTree.test.js` alone — clean, 0 residual. `processTreeServerIntegration.test.js` alone — all 20 tests pass, but **1 new residual `PING.exe`** was found, traced to a **14th, previously-uncovered site**: test **21** ("la référence partagée `activeExecutions` reste peuplée pendant la réconciliation post-sortie-racine") has no bystander/cleanup pattern at all — unlike test 4 (which explicitly waits for `reconciled === true` and `verifyTerminated().ok === true`), test 21 checks `activeExecutions` right after the tracked root process exits, without waiting for the product's own background reconciliation to actually finish killing the detached descendant first. The file most likely ends before that reconciliation completes, leaving `ping.exe` orphaned. **This is not a flaw in the 13-site fix** (those are all clean) but a distinct, newly-found gap.

**Stopped immediately per instruction, as soon as this residual was detected** — no further files run (`stopAllShutdown.test.js`, the A/B group validation, and the mandatory 3×`npm test` sequence were **not** executed this round). Verdict: **CONDITION #2 NOT VERIFIED**.

## Next exact step

**Blocking open item**: decide how to fix test 21 in `test/processTreeServerIntegration.test.js` — most likely an explicit wait for reconciliation to complete before the file ends (mirroring test 4's pattern), but this changes the test's timing, not just its cleanup, so it was deliberately left for an explicit decision rather than applied unilaterally. Once resolved:
1. Re-run `test/processTreeServerIntegration.test.js` and `test/stopAllShutdown.test.js` individually, confirm 0 residual processes.
2. Re-run `npm run test:ordinary` + `npm run test:real-process` (both must be 0 fail).
3. Run `npm test` 3 consecutive times, each fully green with 0 new residual processes — this is what actually clears condition #2.
4. Only after that: consider SEC-P0.7 ready for the broader/global validation pass, update `ARCHITECTURE.md`/`SECURITY.md` for the new modules, and only then consider committing. **None of steps 1-4 above have been done yet** — do not assume SEC-P0.7 is done from this file's earlier sections alone; they document diagnosis and partial fixes, not a green final state.

**P1.5D remains explicitly not started**, unrelated to SEC-P0.7, on standing instruction from prior sessions ("NE COMMENCE PAS P1.5D") — this hasn't changed.

## Everything below this line is prior (2026-09-15) P1.5 context — still accurate for that milestone, unrelated to the SEC-P0.7 work above

## Completed (P1.5, pre-existing)

- Classic Orchestration (master/slave), chat, token usage tracking — pre-existing, unrelated to P1.5, unchanged throughout.
- Team mode core: dynamic agent proposals, task graph, dispatcher, QA Guard 1 (verdict/checks consistency) and QA Guard 2 (acceptance-criteria coverage), provider failover (P1.4), remediation cycles (P1.1/P1.2).
- Git worktree isolation for every mutating Team task (P1.5A/B).
- Controlled, automatic Git integration of validated Team task results into the main branch (P1.5C1/C2), including dependency chains, a per-project integration lock, conflict handling, and remediation-ownership correctness (`integrationOwnerTaskId`) — see [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) ISSUE-001 (closed) for the design bug this fixed.
- 430+ automated tests as of P1.5C2 (now more, with SEC-P0.x/P1.x and this session's additions).

## Decisions already made (P1.5)

See [`DECISIONS.md`](./DECISIONS.md) for the full list. Headlines: 1 mutating Team task = 1 Git worktree = 1 branch; no destructive Git operation is ever automated; a worktree is never deleted automatically; a remediation task never becomes an independent Git integration unit; integration is serialized per `projectId`.

## Do not change

Without re-reading the corresponding tests and audit history first:

- `orchestrator/worktreeService.js`'s command construction — every Git call is `spawn("git", [...array...], { shell: false })`, never a concatenated string.
- The branch-name / worktree-path derivation — built exclusively from server-generated UUIDs, never LLM-produced text.
- `taskManager.TRANSITIONS` / `INTEGRATION_STATUSES` — intentionally separate state machines.
- The QA-gating logic in `teamService.js::canIntegrateTask`/`hasPendingIntegration` — must stay based on `findLatestIntegrationUnitMember`.
- **(New, SEC-P0.7)** `orchestrator/processTree.js`'s termination primitive — `TerminateJobObject` on the handle of the specific tracked job is the *only* kill mechanism; PIDs are used only to verify state, never to choose a kill target. `orchestrator/executionOwnership.js`'s state machine — `ownership_lost` is terminal and fail-closed by design, never silently recovered.
