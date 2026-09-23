# Current Project State

> Last updated: 2026-09-23, by an AI agent session, based on `git status`, `git log`, direct inspection of the source tree, the full transcript of the SEC-P0.7 Blocker #3/#4 implementation, the Windows `.cmd/.bat` Codex prompt-injection discovery/fix, the final global review + full validation sessions, and a real packaged-EXE smoke test, all conducted the same day. If this file is older than the latest commit on `master` **or** than the working-tree diff described below, re-verify against the actual repository before trusting it.

## Current checkpoint

**Product checkpoint (committed):**
`89022bc80e3f3a4c6eaa831ba53355eac0bcf566` — `security: complete SEC-P0.7 process ownership hardening`, on `master`, in sync with `origin/master`. Supersedes the prior checkpoint `e8e1b5c8e3b4a9ebeedc6aa2bb5877d224967dc6` ("checkpoint SEC-P0.7 blockers 1-2"). This commit contains Blocker #3, Blocker #4, the Windows `.cmd/.bat` Codex prompt-injection fix, and the standard `npm test` gate update — see the "2026-09-23 session" section below for the full implementation/review/validation narrative.

# SEC-P0.7 CLOSED

**All four blockers, both conditions, the CRITICAL Windows `.cmd/.bat` fix, and a real packaged-EXE smoke test are independently verified. Nothing remains open in SEC-P0.7's own scope.**

**VERIFIED:**
- Condition #1 — SIGINT/SIGTERM shutdown policy (web/CLI), parity with Electron `before-quit`.
- Condition #2 — real-process validation and `npm test` ×3, all green, zero attributable process residue. This **supersedes** any earlier narrative in this file or in `KNOWN_ISSUES.md` claiming Condition #2 was blocked by the `test/processTreeServerIntegration.test.js` test-21 residue — that residue does not reproduce against the current code (verified directly, not by assumption).
- Blocker #1 HIGH — atomic Windows Job Object launch.
- Blocker #2 HIGH — ambiguous-spawn ownership retention and reconciliation.
- Blocker #3 MEDIUM — terminal resource release / bounded safe-tombstone retention.
- Blocker #4 MEDIUM — unexpected pre-dispatch exception recovery (`prepareAndDispatchTask` boundary).
- **Windows `.cmd`/`.bat` Codex prompt-injection (CRITICAL, found during the final global review): CLOSED.** Raw Codex prompt content never reaches argv/cmd.exe program text — delivered via a temporary UTF-8 stdin source (`stdinFilePath`) opened directly as the tracked child's `hStdInput`. See "Windows CMD/BAT Codex prompt-injection fix" below for the full chain and evidence.
- Final global SEC-P0.7 security re-review: PASS.
- Final full validation (`npm test` ×3 then ×1 more after the gate update): PASS.
- **Clean rebuild + packaged-EXE smoke test (2026-09-23, real launch, real Claude/Codex invocations): PASS** — see "Packaged-EXE smoke test" below for the full evidence.

**Remaining (outside SEC-P0.7's own scope — no security/correctness work, nothing blocking):** none. SEC-P0.7 is closed. Any future work here would be a new, separately-scoped effort (e.g. code-signing the executable, further UX polish), not a continuation of SEC-P0.7.

**Blocker #1 invariant:** `CreateProcessW(CREATE_SUSPENDED)` → `PROC_THREAD_ATTRIBUTE_JOB_LIST` → `IsProcessInJob` → `ResumeThread` → `spawned`.

**Blocker #2 invariant:** ambiguous spawn → ownership retained → provider locked → bounded reconciliation → release only after `not_started` or `terminated_verified`; `ownership_lost` remains fail-closed.

**Blocker #3 invariant:** SAFE terminal convergence (`state === "stopped"` only) → heavy resources released (callbacks/streams/harness handles nulled, idempotently) → lightweight tombstone retained → bounded lazy eviction (cardinality/TTL, default 200 / 15 min) triggered only at the moment a new tombstone is created. `ownership_lost` and every ambiguous state are structurally exempt from eviction — heavy references may be released once death is confirmed, but the record itself, and the fail-closed provider lock it represents, are never auto-forgotten.

**Blocker #4 invariant:** an unexpected exception at the `prepareAndDispatchTask` boundary (before dispatch) now converges through the same shared recovery (`recoverFromUnexpectedTaskException`) already used for a raw exception escaping `executeTask` — `taskManager.forceFail` idempotently no-ops if the task was already terminalized by a concurrent cancellation (`clearQueue`/`stopRun`/Stop All), otherwise it forces the task/run/agent to converge instead of leaving `ready`/`executing` stuck forever.

**Windows CMD/BAT Codex prompt-injection invariant:** untrusted Codex prompt content must never become cmd.exe program text. `server.js:AGENT_COMMANDS.codex` emits only the literal argv marker `"-"`; the real prompt is written to a temp file and delivered as the tracked child's `hStdInput` via `stdinFilePath` (`processTree.js` → `windowsJobLauncher.cs:CreateFileW`), never concatenated into `BuildCommand`'s output. A fail-closed guard (`AssertSafeForCmdWrapping`) additionally rejects any `.cmd`/`.bat` launch whose resolved command or arguments still contain a cmd.exe metacharacter (`&|^%<>` or CR/LF), as defense-in-depth for any other argument that might reach that path in the future.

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

**Stopped immediately per instruction, as soon as this residual was detected** — no further files run (`stopAllShutdown.test.js`, the A/B group validation, and the mandatory 3×`npm test` sequence were **not** executed this round). Verdict at the time: **CONDITION #2 NOT VERIFIED**.

**Superseded 2026-09-23 (see below)**: the test-21 fix described as "blocking, not yet applied" in this round's own text was in fact completed and is present in the version of `test/processTreeServerIntegration.test.js` committed at `e8e1b5c8` (confirmed by direct source reading, not assumption — the test contains the exact `waitUntil(() => ctrl.getExecution("claude") === null, ...)` + `finally { terminateExactFixture(...) }` pattern this round describes as the needed fix). This round's own narrative was simply never updated after that commit. Condition #2 has since been formally re-verified (3×`npm test`, see "2026-09-23 session" below) — **do not read this round's "NOT VERIFIED" verdict as the current state.**

## 2026-09-23 session — SEC-P0.7 Blocker #3/#4, Windows CMD/BAT Codex prompt-injection fix, final reviews, final validation

Continuation of the same uncommitted SEC-P0.7 working tree (still based on `e8e1b5c8`). Conducted, in order: Blocker #3 implementation, Blocker #4 implementation, a from-scratch adversarial final global security review (found one CRITICAL issue), the CRITICAL fix's design + implementation, an independent post-fix review, a second full final global review, and finally the full `npm test` ×3 validation. Every step below re-read the actual current code rather than trusting the previous step's own report.

### Blocker #3 — terminal resource release / tombstone retention (`orchestrator/processTree.js`)

SAFE terminal convergence (`applyConfirmedTermination`, `state === "stopped"` only — never `ownership_lost`, never an ambiguous state) now: settles any still-pending protocol resolvers immediately (`rejectStalePending`, no timer left to expire uselessly), releases heavy references idempotently (`releaseHeavyResources` — nulls `onStdout`/`onStderr`/`onExit`/`rl`/`harnessProcess`, clears `stderrTail`/`spawnReconcilePromise`), then applies a bounded lazy-eviction policy over the remaining lightweight tombstone (`pruneSafeTombstones` — default `maxCount: 200`, `ttlMs: 15min`, triggered only at the exact moment a new SAFE tombstone is created, never a background timer). `ownership_lost` records are structurally exempt from eviction (`pruneSafeTombstones` only ever inspects `state === "stopped"` records) — heavy references may still be released once harness death is confirmed, but the record and the fail-closed provider lock it represents are never auto-forgotten. A latent race was found and fixed in passing: `reconcileSpawn`'s loop could misread a concurrent `applyConfirmedTermination`'s `harnessProcess = null` as `HARNESS_LOST`, producing a false `ownership_lost` for an already-safely-terminated tree — guarded with an explicit `TERMINAL_STATES` check at the top of the loop.

New test file `test/processTreeRetention.test.js` (9 tests, real Windows processes): bounded growth across many executions, heavy-reference release verified via TEST-ONLY introspection (`__getRecordDebugForTests`/`__getRetentionSnapshotForTests`/`__setRetentionLimitsForTests`, never used by production code), late-event/no-resurrection, repeated Stop/verifyTerminated on a retained tombstone, forced eviction preserving active/ambiguous/`ownership_lost` records, `ownership_lost` surviving churn while the provider stays locked, and a concurrent-reconciliation race test proving the `reconcileSpawn` fix. Validated: 10 clean runs of this file, 5 of `processTree.test.js`, 5 of `executionOwnership.test.js`, 3 of `processTreeServerIntegration.test.js`, 3 of `stopAllShutdown.test.js` — zero failures, zero residue throughout.

### Blocker #4 — unexpected pre-dispatch exception recovery (`orchestrator/teamService.js`)

Root cause: `scheduleReadyTasks`'s `.catch()` on `prepareAndDispatchTask(...)` only `logDebug`'d a rejection — assumed (per its own comment) that this could only come from `clearQueue`/Stop All, but a genuinely unguarded `fs.mkdirSync` in `worktreeService.js:createWorktree`/`ensureRoot` (no `try/catch`) could throw a raw exception there too, leaving the task `ready` and the run `executing` forever. Fix: a new shared `recoverFromUnexpectedTaskException(run, task, agent, err, stage)`, reusing the exact recovery contract already proven for a raw exception escaping `executeTask` (SEC-P0.7C) — `taskManager.forceFail` idempotently no-ops if a concurrent cancellation (`clearQueue`/`stopRun`/Stop All) already terminalized the task (never overwrites the cancellation's own reason), otherwise forces task/agent/worktree-metadata convergence and re-triggers `scheduleReadyTasks`/`maybeFinishRun`/`attemptIntegrations`. Both the pre-dispatch and executeTask-escape catch sites now call this one function — no duplicated/competing recovery model.

8 new tests added to `test/teamService.test.js` (fully mocked, no real process): raw preparation exception, concrete `fs.mkdirSync`-style worktree exception, a Stop-All-during-preparation race (proves the cancellation reason is never overwritten by a later-arriving exception), an already-terminal race via a different entry point (`stopRun`), sibling-task isolation, last-active-task run convergence, subsequent-run scheduler usability, and a check that recovery never triggers integration/cherry-pick. Validated: 10 clean runs of the targeted group, 5 of the full `teamService.test.js`, 3 of `teamServiceIntegration.test.js` — zero failures. One pre-existing, unrelated test-only flake was found and diagnosed (not fixed, out of scope) in `test/teamServiceWorktree.test.js` — see `KNOWN_ISSUES.md`.

### Final global security review round 1 — CRITICAL finding

An adversarial, from-scratch review of the complete SEC-P0.7 state (all four blockers, termination authority, shutdown, SEC-P0.6 regression, integration safety, test quality) found the four blockers themselves sound, but surfaced one new, unrelated **CRITICAL** issue in the underlying launch mechanism: `orchestrator/windowsJobLauncher.cs:BuildCommand`, when the resolved executable is a `.cmd`/`.bat` file (confirmed empirically: `codex`/`claude` resolve to `codex.cmd`/`claude.cmd` on this machine, no `.exe` shim exists), wraps the invocation through an intermediate `cmd.exe /d /s /c "..."` — and `server.js`'s Codex prompt handling placed the **raw, untrusted prompt content directly in argv** (`AGENT_COMMANDS.codex`), reachable from both chat (`/api/chat`, raw HTTP body) and Team mode (LLM-generated task prompts, via the same shared `runOnce`). `cmd.exe` re-interprets `&`/`|`/`^`/`%`/`<`/`>`/CR-LF independently of argv-quote boundaries — a genuine, reachable OS command-injection primitive, verifiable by static tracing alone (no exploit executed).

### Windows CMD/BAT Codex prompt-injection fix

Design chosen (evaluated and rejected: universal cmd.exe escaping alone — known-fragile for `%`/delayed-expansion `!`, not a structural fix; a direct-executable bypass — too fragile/npm-shim-version-dependent): **Codex's own documented CLI contract** (`codex exec --help`/`codex exec resume --help`, verified locally, no network) — the positional `[PROMPT]` argument, when given the literal marker `"-"`, reads the prompt from stdin instead, before any agentic/sandboxed tool use begins.

Chain implemented: `server.js:AGENT_COMMANDS.codex` now always emits `"-"` (its prompt parameter is unused) for both fresh (`codex exec ...`) and resume (`codex exec resume --last ...`) forms → `runOnce` writes the real prompt to the same kind of temp file Claude already uses, but passes its path as a new `stdinFilePath` option → `executionOwnership.startExecution` forwards it unchanged (pure plumbing, no state-machine change) → `processTree.spawnTracked` validates it must be an absolute path and threads it through the existing JSON spawn-request protocol → `orchestrator/windowsJobLauncher.cs:PTTrackedProcess.Start` gained one new optional parameter: when present, it opens the file via `CreateFileW` *before* `CreateProcessW` and uses that handle as `hStdInput` in place of the (now-skipped) stdin pipe — taking the exact same single slot in `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`'s inherited-handle list, never an additional one. The atomic `CreateProcessW(CREATE_SUSPENDED)` → `PROC_THREAD_ATTRIBUTE_JOB_LIST` → `IsProcessInJob` → `ResumeThread` sequence (Blocker #1) is untouched — the new logic only decides which handle becomes `hStdInput`, before that sequence runs.

As defense-in-depth for the generic launcher boundary (deliberately **not** relied upon for Codex's own safety, since the prompt never reaches argv at all): a new `AssertSafeForCmdWrapping` check in `BuildCommand` rejects (fail-closed, never attempts escaping) any `.cmd`/`.bat` launch whose resolved command or any argument still contains `&|^%<>` or CR/LF.

New test file `test/windowsCmdLaunchSafety.test.js` (8 tests, real Windows processes, no exploit ever executed): dangerous content + Unicode delivered byte-for-byte via stdin and verified never to reach argv; a real `.cmd` target with a dangerous argument proven to never execute (via an externally observable marker file); a real npm-shim-shaped `.cmd` proven to still correctly forward safe arguments (spaces/quotes/Unicode) after the fix; direct `.exe` targets proven unaffected by the guard; missing/non-absolute `stdinFilePath` proven to fail safely before any process is created; a ~155,000-character prompt proven to arrive intact via stdin. An independent post-fix review additionally empirically probed all 14 candidate cmd.exe-relevant characters individually against the real guard (8 rejected, 6 allowed-and-analyzed-safe) and inspected the actual installed `codex.cmd` npm shim content directly.

Two independent security reviews after the fix (a targeted post-fix review, then a second full final global review) both returned PASS, finding no exploitable bypass and no regression to Blockers #1–#4, SEC-P0.6, or termination authority.

### Final full validation

`test/windowsCmdLaunchSafety.test.js` was added to `package.json`'s `test:real-process` script (the only production-adjacent change made purely for standard-gate coverage, `--test-concurrency=1` preserved). `npm test` was then run **four times total** this session: three times against the pre-existing gate (684 tests: 495 ordinary + 189 real-process; 682 pass, 0 fail, 2 documented intentional platform skips, each run), then once more after adding the new suite to confirm the updated gate (692 tests: 495 + 197 — the count increased by exactly the 8 newly-included tests; 690 pass, 0 fail, same 2 skips). All four runs: exit code 0, zero attributable process residue (verified by exact PID/parent/creation-time comparison against a captured baseline, not just process-name counts — the only "new" processes found after any run were the residue-check command's own transient `powershell.exe`/`conhost.exe` pair, already gone by the next check).

Verdict: **CONDITION #2 FINAL VALIDATION VERIFIED. SEC-P0.7 FINAL GLOBAL RE-REVIEW PASS. SEC-P0.7 FINAL FULL VALIDATION PASS.**

### Final commit + push

The working tree described above was staged (exactly the 12 approved SEC-P0.7 files — production code, new tests, and docs — never `backups/`, `*.bak-secp06-*`, or `package-lock.json`), verified staged-diff-first (not by filename alone: Blocker #1's atomic Job-attachment ordering, Blocker #2's fail-closed reconciliation, Blocker #3's tombstone retention, Blocker #4's recovery function, and the absence of the Codex prompt from argv were all grepped directly out of the staged blobs before committing), committed as `89022bc80e3f3a4c6eaa831ba53355eac0bcf566` ("security: complete SEC-P0.7 process ownership hardening"), and pushed to `origin/master` with a normal (non-force) push. Local `HEAD` and `origin/master` confirmed identical after push.

### Packaged-EXE smoke test

Performed from commit `89022bc8` (clean rebuild — the stale, pre-SEC-P0.7 `dist/AgentDashboard-win32-x64/` output, gitignored, was removed first): `npm run package:win` (the project's own documented `electron-packager` command, unmodified), exit 0, ~4s. Packaged source freshness verified directly (not by timestamp): `orchestrator/windowsJobLauncher.cs`, `orchestrator/processTree.js`, `orchestrator/executionOwnership.js` diffed byte-identical against the committed `HEAD` blobs; `server.js` confirmed content-identical (a pre-existing, benign CRLF-vs-LF line-ending difference between the working-tree file and the git blob, unrelated to packaging) and confirmed to contain the `stdinFilePath`/`AGENT_COMMANDS.codex` fix.

Real launch, real Claude/Codex invocations (no automation — driven manually by the human operator in the actual packaged window, since no GUI-automation tool exists for a native Electron window in this environment):
- Launch: `AgentDashboard.exe` started (4 Electron sub-processes, standard for that runtime), port 4173 bound with no `EADDRINUSE`, main window opened with a real title — **screenshot-verified** to show the actual dashboard (providers already shown connected, project path loaded, no blank/white screen, no pairing screen shown inside the official window).
- Claude smoke (`Réponds uniquement: CLAUDE_OK`): PASS.
- Codex smoke (`Réponds uniquement: CODEX_OK`): PASS — the new stdin prompt-transport path (the exact subject of the CRITICAL fix) confirmed working end-to-end inside the real packaged build, not just under `node --test`.
- Active-shutdown test: the operator closed the application via the window's X button **while Codex was still actively executing** a tracked request. A snapshot taken immediately after showed the 4 `AgentDashboard.exe` processes still alive (expected — the shutdown coordinator's verified Stop-All is bounded by an explicit deadline, ~5s, plus a server-close fallback, ~2s, so full convergence is not instantaneous). A follow-up snapshot ~10 minutes later, and a precise PID/parent/creation-time comparison against the original pre-launch baseline, found **zero** `AgentDashboard.exe`/`node.exe`/`codex.exe`/harness (`powershell.exe`/`cmd.exe`/`ping.exe`) residue — the only "new" entries at any point were the residue-check commands' own transient `powershell.exe`/`conhost.exe` pairs, themselves gone by the next check. Pre-existing unrelated processes (a separate interactive `claude.exe` session, an unrelated Chrome-native-host `cmd.exe`, long-standing `conhost.exe` windows) were correctly left untouched throughout.

Verdict: **SEC-P0.7 PACKAGED EXE SMOKE PASS.**

## Next exact step

All SEC-P0.7 implementation, review, validation, commit/push, and packaged-EXE smoke testing are complete. Nothing remains open in SEC-P0.7's own scope.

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
- **(New, SEC-P0.7)** `orchestrator/processTree.js`'s safe-tombstone eviction (`pruneSafeTombstones`) — must only ever consider `state === "stopped"` records; `ownership_lost`/ambiguous records are never auto-evicted, by design.
- **(New, SEC-P0.7)** `server.js:AGENT_COMMANDS.codex` — must never place prompt content in argv; the prompt travels only via the `stdinFilePath` mechanism (`processTree.js` → `windowsJobLauncher.cs:CreateFileW`/`hStdInput`), never through `BuildCommand`/cmd.exe program text.
