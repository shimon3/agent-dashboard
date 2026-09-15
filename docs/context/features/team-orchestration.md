# Team Orchestration (mode Équipe)

## Purpose

Décomposer un objectif en un graphe de tâches assignées dynamiquement à une équipe d'agents (1 à `maxAgents`, proposée par un LLM planificateur), les exécuter en respectant les dépendances, valider chaque résultat par QA, corriger automatiquement les échecs (remédiation), et intégrer le résultat validé dans le dépôt Git principal (voir [`features/git-worktrees.md`](./git-worktrees.md)).

## User-visible behavior

1. L'utilisateur écrit un objectif (ou part d'un template, voir [`features/templates.md`](./templates.md)), choisit le provider planificateur (Claude/Codex) → `POST /api/team/analyze` produit une **proposition** (agents + tâches), sans rien lancer.
2. L'utilisateur peut éditer la proposition (retirer un agent, changer son rôle/provider) avant de lancer.
3. `POST /api/team/start` lance réellement l'équipe : agents créés, tâches créées, dispatch des tâches dont toutes les dépendances sont satisfaites.
4. Le Task Board affiche l'avancement en temps réel (voir [`ui/team-view.md`](../ui/team-view.md)).
5. Une tâche `verify`/`command` (QA) juge le résultat via un verdict structuré (`passed`/`failed`/`blocked`), jamais le seul code de sortie.
6. Un échec de QA avec des `issues` précises déclenche une remédiation automatique (correction + re-vérification), jusqu'à `maxRemediationCycles` (2 par défaut).
7. Une tâche mutative validée est intégrée automatiquement dans le dépôt principal (voir [`features/git-worktrees.md`](./git-worktrees.md)) — les tâches qui en dépendent attendent cette intégration réelle, pas seulement l'achèvement de la tâche.
8. Un run bloqué de façon définitive passe `needs_human_review` (voir [`features/human-review.md`](./human-review.md)).

## Current status

**Implemented.** Cœur du produit, activement développé (phases P1.1 → P1.5C2, voir [`CURRENT_STATE.md`](../CURRENT_STATE.md)).

## Source files

- `orchestrator/teamService.js` (2000+ lignes) — module central.
- `orchestrator/taskManager.js` — machine à états des tâches, pure.
- `orchestrator/dispatcher.js` — ordonnancement par provider.
- `orchestrator/fileLocks.js` — réservation de fichiers entre tâches concurrentes.
- `orchestrator/decisions.js` — journal d'événements append-only.
- `orchestrator/persistence.js` — persistance JSON atomique.
- `orchestrator/planValidator.js` — validation stricte de toute donnée issue d'un LLM.

## Main functions/classes

- `createTeamService(deps)` — factory, toutes les dépendances externes injectées (voir [`ARCHITECTURE.md`](../ARCHITECTURE.md)).
- `analyze()` / `editProposal()` / `start()` — cycle de vie d'une proposition.
- `scheduleReadyTasks(runId)` → `prepareAndDispatchTask(run, task, agent)` → `executeTask(run, task, agent)` — pipeline d'exécution d'une tâche.
- `executeTask` : boucle de tentatives pour une tâche mutative (empreinte de fichier avant/après, jamais la seule parole de l'agent — voir "Important invariants"), classification du résultat (QA Guard 1/2 pour les tâches verify/command).
- `attemptRemediation(run, qaTask, qaAgent, issues)` — crée les tâches de correction + re-vérification.
- `maybeFinishRun(runId)` — décide si un run peut conclure, attend les intégrations en cours (voir [`features/git-worktrees.md`](./git-worktrees.md)).
- `attemptProviderFailover` — voir [`features/provider-failover.md`](./provider-failover.md).
- `attemptIntegrations` / `canIntegrateTask` — voir [`features/git-worktrees.md`](./git-worktrees.md).

## API/endpoints

Toutes dans `server.js`, préfixées `/api/team/*` (+ `/api/agent/request`, `/api/stop-all`) :

| Route | Rôle |
|---|---|
| `POST /api/team/analyze` | produit une proposition, ne lance rien |
| `GET /api/team/config` | rôles/providers canoniques pour l'UI |
| `POST /api/team/proposal/edit` | modifie une proposition avant lancement |
| `POST /api/team/start` | lance réellement l'équipe |
| `GET /api/team/state` | état live du run actif |
| `GET /api/team/history` / `GET /api/team/history/:runId` | historique (voir [`features/history.md`](./history.md)) |
| `POST /api/team/stop` | arrête le run Équipe courant uniquement |
| `POST /api/team/resume` | reprise depuis `needs_human_review` (voir [`features/human-review.md`](./human-review.md)) |
| `POST /api/team/task/retry` | retry ciblé d'une tâche `failed`/`blocked` |
| `POST /api/agent/request` | création d'un sous-agent (déclenchée par le serveur, jamais directement par un agent) |
| `POST /api/stop-all` | arrêt global (chat + classic + Équipe + dispatcher) |

Erreurs : `err.apiCode` structuré (voir `TEAM_ERROR_STATUS` dans `server.js`), jamais de stack trace exposée.

## Persistence

`~/.agent-dashboard/orchestrator-state.json` (agents/tâches/runs/décisions), écriture atomique. Rechargé et reconcilié au démarrage (`teamService.init()`) : toute tâche restée `working`/`review` d'un serveur précédent est forcée `failed`+`interrupted` (aucun processus CLI n'est plus réellement vivant), et toute intégration restée `integrating` est marquée `interrupted` (voir [`features/git-worktrees.md`](./git-worktrees.md)).

## Security constraints

- Aucune donnée venue d'un plan LLM n'est utilisée telle quelle : `planValidator.js` valide strictement enums, chemins de fichiers (anti path-traversal), dépendances (ids réels, sans cycle), plafond d'agents.
- Permissions calculées depuis le rôle (`agentModel.ROLE_PERMISSIONS`), jamais depuis une liste proposée par le LLM sans filtrage.
- Un sous-agent (`requestAgent`) ne peut jamais être créé par un agent directement — seul le serveur, après détection d'un signal structuré dans la sortie, recalcule tout (rôle, permissions, profondeur, plafond) avant de créer.

## Important invariants

- **Une tâche mutative (`create`/`modify`) n'est jamais considérée réussie sur la seule parole de l'agent** — une empreinte de fichier (hash SHA-1, repli mtime/taille) est comparée avant/après ; un code de sortie 0 sans changement réel détecté déclenche un rappel explicite puis, si ça persiste, un échec (`failed`) ou un blocage (`blocked` si l'agent n'avait pas les permissions d'écriture nécessaires).
- **Un verdict de tâche `verify`/`command` doit être un bloc JSON structuré** (`taskResult`), jamais déduit du texte libre ni du seul code de sortie — voir [`DECISIONS.md`](../DECISIONS.md).
- **QA Guard 1** : un verdict `"passed"` incohérent avec ses propres `checks` (un check `passed:false`) est rejeté par le serveur.
- **QA Guard 2** : un verdict `"passed"` qui ne couvre pas tous les `acceptanceCriteria` posés par le planificateur (jamais choisis par le QA lui-même) est rejeté.
- Un run ne peut jamais conclure `done` avec une tâche `failed` **sauf** si celle-ci a été honnêtement remplacée par une remédiation réussie (`result.supersededByRemediation`).
- `MAX_TASK_ATTEMPTS = 2` pour une tâche mutative sans changement réel détecté — pas une boucle infinie.
- `failoverCount`/`reviewCount` ne sont jamais remis à zéro par un retry manuel — les limites sont à vie pour la tâche.

## Tests

`test/teamService.test.js` (146 tests, faux `worktreeService` rapide — se concentre sur la logique P0-P1.4), `test/teamServiceWorktree.test.js` (16 tests, vrai Git), `test/teamServiceIntegration.test.js` (21 tests, vrai Git), `test/taskManager.test.js`, `test/dispatcher.test.js`, `test/fileLocks.test.js`, `test/decisions.test.js`, `test/planValidator.test.js`.

## Known limitations

Voir [`KNOWN_ISSUES.md`](../KNOWN_ISSUES.md) : suite de tests occasionnellement lente sous forte charge (sans rapport avec la production) ; `sessionIds.js` construit mais non câblé (pas de reprise de session par agent, seulement par dossier de projet).

## Related features

[`features/agents.md`](./agents.md), [`features/git-worktrees.md`](./git-worktrees.md), [`features/provider-failover.md`](./provider-failover.md), [`features/human-review.md`](./human-review.md), [`features/templates.md`](./templates.md), [`features/reports.md`](./reports.md), [`features/history.md`](./history.md).

## Future work

Voir [`ROADMAP.md`](../ROADMAP.md) (P1.5D — recovery intelligent au redémarrage, `expectedBranch`, nettoyage automatique des worktrees). [`future/github-integration.md`](../future/github-integration.md) est hors périmètre du mode Équipe actuel.
