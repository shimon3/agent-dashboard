# History

## Purpose

Historique en lecture seule des runs Équipe **terminés/interrompus** du projet actif, du plus récent au plus ancien.

## User-visible behavior

Liste des runs (`GET /api/team/history`), clic sur une ligne → détail complet (`GET /api/team/history/:runId`).

## Current status

**Implemented.**

## Source files

`orchestrator/teamService.js` (`getHistory`, `getRunDetail`, `runSummary`, `runDuration`).

## Main functions/classes

- `getHistory()` — filtre `state.runs` sur `TERMINAL_RUN_STATUSES = ["done","failed","stopped","needs_human_review"]` et le `projectId` courant, trié par `completedAt` décroissant.
- `getRunDetail(runId)` — même garde de terminalité + projet, sinon `RUN_NOT_FOUND` (jamais de fuite d'un run actif ou d'un autre projet).
- `runDuration(run)` — `null` si `startedAt`/`completedAt` absent (vieux run), jamais une valeur calculée à tort.

## API/endpoints

`GET /api/team/history`, `GET /api/team/history/:runId` — voir [`features/team-orchestration.md`](./team-orchestration.md).

## Persistence

Fait partie de `~/.agent-dashboard/orchestrator-state.json` — survit à un redémarrage (`runs`/`tasks`/`agents`/`decisions`).

## Security constraints

Isolation stricte par `projectId` — un `runId` valide d'un autre projet renvoie exactement le même `RUN_NOT_FOUND` qu'un id inconnu.

## Important invariants

- Un run `"planning"`/`"executing"` n'apparaît **jamais** dans l'historique — même code d'erreur qu'un run absent si on tente d'y accéder directement.
- Lecture strictement sans mutation — relire l'historique plusieurs fois laisse tout inchangé (vérifié par test).

## Tests

Sections dédiées dans `test/teamService.test.js` (`getHistory`/`getRunDetail`, ~10 tests).

## Known limitations

Aucune connue.

## Related features

[`features/team-orchestration.md`](./team-orchestration.md), [`features/reports.md`](./reports.md) (Reports réutilise `getHistory`/`getRunDetail` comme unique source).

## Future work

Aucune piste actée. Contraste noté dans [`ROADMAP.md`](../ROADMAP.md) : Classic Orchestration n'a **pas** cet historique persistant (idée `LATER`).
