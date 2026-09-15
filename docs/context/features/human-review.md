# Human Review

## Purpose

Point de sortie unique pour tout cas où l'orchestrateur ne peut pas continuer seul en toute confiance — jamais une transition silencieuse, toujours une raison explicite journalisée.

## User-visible behavior

Un bandeau apparaît dans le Run Panel quand `run.status === "needs_human_review"`, avec la raison réelle (extraite du dernier événement `run_needs_human_review`) et la liste des tâches bloquées. Deux actions possibles : **Reprendre** (relance tout le run) ou reprendre une tâche précise (bouton "Reprendre" sur sa carte, Task Board).

## Current status

**Implemented.**

## Source files

`orchestrator/teamService.js` (`escalateToHumanReview`, `resumeRun`, `retryTask`).

## Main functions/classes

- `escalateToHumanReview(run, reason)` — idempotent (no-op sur un run déjà terminal/arrêté), toujours accompagnée d'une raison journalisée comme décision **et** comme événement (`run_needs_human_review`).
- `resumeRun({requestId})` — remet en `"pending"` toute tâche `"blocked"` du run le plus récent en `needs_human_review` du projet courant, réactive les agents `"stopped"`, repasse le run `"executing"`.
- `retryTask({taskId, requestId})` — plus ciblé : reprend **une seule** tâche `"failed"`/`"blocked"`, quel que soit l'état du run (`executing`, `needs_human_review`, ou `failed`) ; réinitialise `result`/`startedAt`/`completedAt` mais **jamais** `failoverCount`, `usage`, ni les champs de worktree (retry = même worktree, voir [`features/git-worktrees.md`](./git-worktrees.md)).

## API/endpoints

`POST /api/team/resume`, `POST /api/team/task/retry` — voir [`features/team-orchestration.md`](./team-orchestration.md).

## Persistence

`run.status`, l'événement `run_needs_human_review` (avec sa raison), font partie de l'état persisté normal.

## Security constraints

Aucune spécifique — ce sont des transitions d'état, pas de nouvelle exécution non contrôlée.

## Important invariants

- **Quand `escalateToHumanReview` est appelée, aucune réparation automatique supplémentaire n'est tentée** — c'est une caractéristique, pas un manque : voir [`DECISIONS.md`](../DECISIONS.md) (aucune opération Git destructive automatisée).
- Déclencheurs réels identifiés dans le code : plafond de cycles de remédiation atteint sans QA `"passed"` ; périmètre de correction non résoluble (fichier sans propriétaire connu) ; ordre de correction ambigu (cycle owner/follower) ; une ou plusieurs tâches `"blocked"` définitivement (hors `dependency_awaiting_integration`, traité comme transitoire — voir [`features/git-worktrees.md`](./git-worktrees.md)) ; toute tâche `"pending"` dont une dépendance a échoué définitivement ; échec d'intégration Git (worktree invalide, `AGENT_CREATED_COMMITS`, dépôt principal incompatible, conflit de cherry-pick, échec critique d'un `abort`).
- `resumeRun` ne sort **que** les tâches `"blocked"` de leur état — jamais une tâche déjà `"failed"` (transition non autorisée par `taskManager.TRANSITIONS`, elle exige un `retryTask` explicite).
- Reprendre une tâche en amont d'une dépendance ne fait **jamais** démarrer prématurément la tâche qui en dépend — le graphe de dépendances reste la seule source de vérité.

## Tests

Sections dédiées dans `test/teamService.test.js` (`resumeRun`, `retryTask`), `test/teamServiceWorktree.test.js` (retry + même worktree, vrai Git), `test/teamServiceIntegration.test.js` (échecs d'intégration → `needs_human_review`, downstream toujours bloqué).

## Known limitations

Aucune connue au-delà de celles déjà notées dans [`features/git-worktrees.md`](./git-worktrees.md) pour les échecs d'origine Git.

## Related features

[`features/team-orchestration.md`](./team-orchestration.md), [`features/git-worktrees.md`](./git-worktrees.md), [`features/provider-failover.md`](./provider-failover.md).

## Future work

Aucune piste actée.
