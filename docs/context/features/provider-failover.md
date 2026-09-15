# Provider Failover

## Purpose

Basculer automatiquement une tâche Équipe de Claude vers Codex (ou l'inverse) quand un **incident structurel** du provider (spawn impossible, authentification perdue) survient — jamais sur un simple échec de contenu.

## User-visible behavior

Invisible en fonctionnement normal : une tâche qui échoue techniquement (ex. jeton expiré) bascule silencieusement sur l'autre provider et reprend, plutôt que d'échouer visiblement. Journalisé (`provider_failover` dans les décisions/rapports), visible dans [`features/reports.md`](./reports.md).

## Current status

**Implemented** (P1.4).

## Source files

`orchestrator/teamService.js` (`classifyProviderIncident`, `attemptProviderFailover`).

## Main functions/classes

- `classifyProviderIncident(agent, res)` — classification **structurelle**, jamais un mot-clé sur du texte libre : `res.code === -1` (échec de spawn, vient de `runOnce` lui-même) → `"provider_unavailable"` ; sinon, sonde d'authentification **fraîche** (`force=true`) → `"auth_error"` si déconnecté ; tout le reste → `null` (aucun failover — un `unknown` ne déclenche jamais de bascule automatique).
- `attemptProviderFailover(run, task, agent, res)` — si un incident est classifié : vérifie `task.failoverCount < 1` (une seule bascule automatique par tâche à vie, tant qu'il n'existe que deux providers — sinon on reviendrait au point de départ, une boucle A→B→A) et la compatibilité rôle/provider cible, sonde la cible **fraîche**, puis re-vérifie que `task.status === "working"` et le run toujours actif juste avant de muter (STOP ALL ou un redémarrage a pu s'intercaler pendant l'attente asynchrone).

## API/endpoints

Aucune route dédiée — interne à `executeTask`.

## Persistence

`task.failoverCount`, `task.initialProvider` (copie figée du provider au moment de la création, jamais modifiée ensuite), `task.usageByProvider` (usage réparti par provider même après bascule) — tous persistés avec la tâche.

## Security constraints

Aucune spécifique — réutilise les mêmes contrôles d'authentification (`checkClaudeAuth`/`checkCodexAuth`) que le reste de l'app.

## Important invariants

- Direct `working → pending` (jamais via `"failed"`) — un incident technique ne produit jamais un `task_failed` artificiel dans le journal.
- `failoverCount`/`reviewCount` ne sont **jamais** remis à zéro par `retryTask()`/`resumeRun()` — la limite est à vie pour la tâche, pas par cycle de reprise manuelle (sinon un humain pourrait la contourner en cliquant "Reprendre" plusieurs fois).
- Le worktree Git d'une tâche (voir [`features/git-worktrees.md`](./git-worktrees.md)) est **toujours réutilisé** après bascule — jamais un second worktree créé.
- Si aucune bascule n'est possible (limite atteinte, provider incompatible, ou cible elle-même indisponible) : `"blocked"`, jamais `"failed"` — même sémantique que le reste du code pour une cause externe/récupérable.

## Tests

`test/teamService.test.js` (section P1.4, ~10 tests), `test/teamServiceWorktree.test.js` (bascule + même worktree, vrai Git), `test/teamServiceIntegration.test.js` (bascule pendant une remédiation → même owner d'intégration).

## Known limitations

Une seule bascule automatique par tâche (limite structurelle tant qu'il n'existe que deux providers). `quota_exceeded` n'est **pas** détecté automatiquement (aucun motif vérifié sur une vraie sortie CLI à ce jour) — un code non-zéro qui n'est ni un incident de spawn ni une auth non confirmée reste `"unknown"`, jamais de failover.

## Related features

[`features/team-orchestration.md`](./team-orchestration.md), [`features/agents.md`](./agents.md), [`features/git-worktrees.md`](./git-worktrees.md).

## Future work

Aucune piste actée. Un [`future/ideas.md`](../future/ideas.md) → Provider Registry pourrait, à terme, changer la contrainte "au plus deux providers" qui motive la limite actuelle d'une seule bascule.
