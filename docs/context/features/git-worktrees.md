# Git Worktrees & Controlled Integration

## Purpose

Isoler chaque tâche mutative du mode Équipe dans son propre worktree Git (pour qu'aucun agent concurrent ne modifie le même arbre de travail), puis intégrer automatiquement — mais uniquement après validation — le résultat vers le dépôt principal, sans jamais exécuter une opération Git destructive.

## User-visible behavior

Invisible en fonctionnement normal : une tâche `create`/`modify` s'exécute dans un dossier isolé (pas le dossier de projet affiché à l'utilisateur), et son résultat apparaît dans le dépôt principal seulement une fois validé. En cas de problème (conflit, dépôt principal modifié en parallèle, commit inattendu fait par un agent), le run passe `needs_human_review` (voir [`features/human-review.md`](./human-review.md)) — jamais une réparation automatique silencieuse.

## Current status

**Implemented** (phases P1.5A → P1.5C2, voir [`CURRENT_STATE.md`](../CURRENT_STATE.md)). P1.5D (recovery intelligent au redémarrage, nettoyage automatique) **not implemented**.

## Source files

- `orchestrator/worktreeService.js` — toutes les primitives Git (726 lignes). Ne connaît ni Claude ni Codex ni `teamService`.
- `orchestrator/teamService.js` — câblage : `prepareTaskWorktree`, `prepareAndDispatchTask`, `resolveVerificationWorktreeSource`, `attemptIntegrations` et tout le moteur d'intégration.
- `orchestrator/taskManager.js` — champs `worktreePath`/`branchName`/`baseCommit`/`worktreeStatus`, `integrationStatus`/`integratedCommit`/`integrationStartedAt`/`integratedAt`/`integrationError`/`integrationOwnerTaskId`, `reconcileAfterRestart`/`reconcileIntegrationAfterRestart`.

## Main functions/classes

### `worktreeService.js` (primitives pures, aucune politique)

- `createWorktree({projectDir, projectId, runId, taskId, worktreesRoot})` — refuse si le dépôt principal n'est pas propre, HEAD détaché, ou un merge/rebase est en cours (jamais de stash/commit/reset automatique pour "arranger" ça).
- `checkSupport(projectDir)` — même logique de refus, version légère (pour griser un bouton côté appelant).
- `inspectRepository` / `inspectWorktree` / `listWorktrees` — lecture seule, jamais de décision.
- `removeWorktree` — trois gardes (confinement, worktree réellement enregistré par Git, `git worktree remove` jamais `--force`) — **jamais appelée par `teamService.js`**, voir [`DECISIONS.md`](../DECISIONS.md).
- `buildWorktreePath` / `isPathContained` — chemins construits uniquement depuis des UUID validés, confinement vérifié textuellement ET via `realpathSync` (protection contre un lien symbolique/jonction Windows introduit après coup).
- `inspectTaskWorktreeGitState({projectDir, worktreePath, branchName, baseCommit, worktreesRoot})` — état Git réel d'un worktree de tâche, lecture seule. Détecte `AGENT_CREATED_COMMITS` (un commit déjà présent entre `baseCommit` et `HEAD`, signe qu'un agent a committé lui-même dans son worktree — jamais réécrit/intégré automatiquement).
- `commitWorktreeChanges({..., taskId})` — revalide intégralement via `inspectTaskWorktreeGitState`, puis `git add -A` + `git commit -m "Agent Dashboard task <shortId>"`. `noChanges:true` si rien à committer (jamais de commit vide). Message de commit construit uniquement depuis `shortId(taskId)`, jamais un texte LLM.
- `inspectMainIntegrationState({projectDir, expectedBranch})` — revalidation du dépôt principal juste avant un cherry-pick. `HEAD != baseCommit` de la tâche n'est **pas** une erreur (une autre tâche a pu être intégrée entre-temps).
- `cherryPickIntoMain({projectDir, commitSha, expectedBranch})` — exige un SHA-1 complet (40 hex) vérifié existant (`git cat-file -e`) avant toute mutation ; jamais un texte libre, un nom de branche, ou une révision relative. Utilise `-x` (trace "cherry picked from commit ...").
- `abortCherryPick({projectDir})` — seul mécanisme de récupération après conflit ; vérifie ensuite, via de vraies commandes Git, que le dépôt est réellement revenu à son état propre.

### `teamService.js` (politique, câblage)

- `prepareAndDispatchTask` — pour une tâche mutative : crée ou revalide son worktree ; refuse (`dependency_awaiting_integration`) si une dépendance directe mutative isolée n'est pas encore `integrationStatus: "integrated"`. Pour une tâche `verify`/`command` : **emprunte** (jamais ne possède) le worktree de son unique dépendance mutative directe isolée (`resolveVerificationWorktreeSource`) ; ambiguë (plusieurs dépendances mutatives distinctes) → bloquée, jamais une supposition.
- `canIntegrateTask(run, task)` — candidate seulement si : `completed`, mutative, worktree réellement isolé, `worktreeStatus:"ready"`, `integrationStatus` pas déjà terminal/en cours, **et** — c'est la tâche elle-même (`!task.integrationOwnerTaskId`) — pas de correction reposant sur son worktree.
- `findLatestIntegrationUnitMember` / `resolveIntegrationOwner` — voir "Remédiation et ownership" ci-dessous.
- `attemptIntegrations(runId)` → `withIntegrationLock(projectId, ...)` → `runIntegrationBatch` → `integrateOneTask` : `commitWorktreeChanges` → (si `AGENT_CREATED_COMMITS` → `needs_human_review`) → (si `noChanges` → `integrated` en no-op, aucun commit vide) → `inspectMainIntegrationState` → `cherryPickIntoMain` → (si conflit → `abortCherryPick` vérifié → `needs_human_review`) → `integrationStatus:"integrated"` + `unblockIntegrationDependents`.
- `unblockIntegrationDependents(run)` — transitionne `blocked`→`pending` toute tâche bloquée précisément pour `dependency_awaiting_integration` dont **toutes** les dépendances mutatives isolées sont désormais intégrées.
- `hasPendingIntegration(run, task)` — utilisée par `maybeFinishRun` pour ne jamais conclure un run tant qu'une intégration légitime peut encore progresser.

## API/endpoints

Aucune route HTTP dédiée — entièrement interne à l'exécution d'un run Équipe.

## Persistence

Les champs `worktreePath`/`branchName`/`baseCommit`/`worktreeStatus`/`integrationStatus`/`integratedCommit`/`integrationStartedAt`/`integratedAt`/`integrationError`/`integrationOwnerTaskId` font partie de chaque tâche persistée (`~/.agent-dashboard/orchestrator-state.json`). Les worktrees eux-mêmes vivent sous `~/.agent-dashboard/worktrees/<projectId>/<runShort>/<taskShort>/` (jamais dans le dossier de projet).

## Security constraints

Voir [`SECURITY.md`](../SECURITY.md) et [`DECISIONS.md`](../DECISIONS.md) : aucune commande shell construite par concaténation, aucun nom de branche/chemin dérivé d'un texte LLM, aucune opération Git destructive automatisée (`reset --hard`/`clean -fd`/`stash`/`merge`/`rebase` implicite).

## Important invariants

- **1 tâche mutative = 1 worktree = 1 branche** (voir [`DECISIONS.md`](../DECISIONS.md)).
- **Aucun commit n'est créé dans un worktree avant le moment de l'intégration** — c'est cet invariant qui garantit qu'un commit d'intégration capture toujours l'état **complet et cumulé** (`git add -A`), changement initial + toutes les corrections successives d'une éventuelle remédiation, jamais un sous-ensemble.
- **Machine d'état d'intégration, strictement parallèle à `task.status`** (jamais fusionnée) : `none → awaiting_integration → integrating → integrated`, `integrating → conflict|failed`, tout état actif `→ interrupted` au redémarrage.
- **Un run n'intègre jamais une tâche non `completed`** — `canIntegrateTask` exige `task.status === "completed"` avant tout autre critère ; aucun chemin de code n'appelle `cherryPickIntoMain` en dehors de `integrateOneTask`, lui-même appelé uniquement pour un candidat retrouvé **frais** sous verrou (jamais un instantané périmé).
- **Verrou d'intégration par `projectId`** (pas par run/tâche/provider) — deux tâches qui terminent simultanément ne cherry-picks jamais concurremment (voir [`DECISIONS.md`](../DECISIONS.md)).
- **STOP ALL n'interrompt jamais une intégration déjà en vol** — aucun code n'associe l'intégration au dispatcher claude/codex ni à `currentChild` ; une tâche déjà `completed` est terminale pour `forceFail`, donc structurellement protégée. Vérifié par test dédié.

## Remédiation et ownership (P1.5C2-R)

Quand une QA échoue avec des `issues`, une tâche de correction réutilise le worktree de la tâche mutative originale (`findIntegrationOwnerForFiles`, résolution fail-closed : si les fichiers à corriger touchent plusieurs worktrees réellement distincts → `needs_human_review`, aucun choix arbitraire). La tâche de correction reçoit `integrationOwnerTaskId` pointant vers la racine — **jamais vers une correction intermédiaire précédente**, la chaîne reste toujours plate même après plusieurs cycles de remédiation.

- Seule la racine (`integrationOwnerTaskId` absent) porte `integrationStatus`/`integratedCommit` — une tâche de correction garde `integrationStatus:"none"` pour toute sa vie.
- Le gating QA de la racine suit `findLatestIntegrationUnitMember` : le membre le plus récent de l'unité (racine, ou dernière correction) — jamais la QA originale seule (qui reste honnêtement `"failed"` pour toujours), jamais non plus n'importe quelle QA `"completed"` trouvée quelque part.
- `resolveIntegrationOwner` revalide intégralement à chaque lecture (propriétaire introuvable, d'un autre run, non mutatif, worktree divergent, cycle A→R→A — borné à 8 sauts) plutôt que de faire confiance aveuglément au champ persisté.

Voir [`CURRENT_STATE.md`](../CURRENT_STATE.md) → "Important discoveries" pour le récit complet du bug découvert et corrigé, et [`KNOWN_ISSUES.md`](../KNOWN_ISSUES.md) ISSUE-001 (closed).

## Tests

`test/worktreeService.test.js` (66 tests, primitives pures contre de vrais dépôts Git temporaires), `test/teamServiceWorktree.test.js` (16 tests, isolation câblée dans `teamService`), `test/teamServiceIntegration.test.js` (21 tests, intégration complète : QA gating, A→B, A+B→C, deux tâches indépendantes sérialisées, dirty main, `AGENT_CREATED_COMMITS`, conflit réel avec abort vérifié, retry/failover avant intégration, remédiation simple/double/ambiguë, persistance au redémarrage). Aucun appel Claude/Codex réel dans aucun de ces fichiers.

## Known limitations

Voir [`KNOWN_ISSUES.md`](../KNOWN_ISSUES.md) et [`ROADMAP.md`](../ROADMAP.md) (`NEXT`) : pas de nettoyage automatique des worktrees intégrés ; restart toujours conservateur (jamais de vérification Git réelle post-crash pour distinguer un cherry-pick réellement abouti d'un échec) ; pas d'`expectedBranch` suivi explicitement.

## Related features

[`features/team-orchestration.md`](./team-orchestration.md), [`features/human-review.md`](./human-review.md).

## Future work

Voir [`ROADMAP.md`](../ROADMAP.md) → `NEXT` (P1.5D, non commencé, non agréé).
