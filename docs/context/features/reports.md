# Reports (V1)

## Purpose

Couche de lecture seule au-dessus de `teamService.getHistory()`/`getRunDetail()`, qui normalise les données déjà persistées en un DTO stable pour l'API/l'UI — sans jamais transformer une donnée absente en valeur inventée.

## User-visible behavior

Grille de cartes (un run terminé = un report). Le détail affiche 6 sections : résumé, équipe (agents + bascules provider), tâches, QA, bascules provider, usage. **Tout champ manquant affiche explicitement "Non disponible"**, jamais une valeur substituée (ex. `0` là où l'information n'a simplement jamais été mesurée).

## Current status

**Implemented (V1).**

## Source files

`orchestrator/reportService.js`, `public/app.js` (rendu des 6 sections).

## Main functions/classes

- `createReportService({teamService})` → `listReports()` / `getReport(runId)`.
- `buildReportDTO(detail)` — compose le DTO complet depuis la forme exacte de `teamService.getRunDetail()`, aucune autre source de données.
- `buildUsageSection` — distingue explicitement `available:false, tokens:null` (provider impliqué mais tracking non fiable) de `available:true, tokens:0` (provider jamais impliqué — prouvé, pas supposé).
- `buildQaSection` — distingue `checks:null` (jamais exécuté / pas de verdict capturé) de `checks:[]` (verdict capturé mais sans check structuré rapporté) — les deux ne s'affichent jamais pareil.
- `timelineMayBeIncomplete` — preuve directe (jamais une supposition) que le journal global (plafonné à `decisions.MAX_EVENTS`) a évincé le début de ce run précis, via l'absence de l'événement `agent_created` qui est toujours journalisé au démarrage.

## API/endpoints

`GET /api/reports`, `GET /api/reports/:runId` — mêmes garanties que `/api/team/history*` : runs terminés uniquement, strictement scopés au projet actif, `RUN_NOT_FOUND` (404) pour un run actif/d'un autre projet/inconnu — jamais de fuite cross-projet, jamais de données live exposées.

## Persistence

**Aucune nouvelle** — lecture seule au-dessus de l'état déjà persisté par `teamService`/`persistence.js`.

## Security constraints

Isolation stricte par projet, héritée de `teamService.getRunDetail`.

## Important invariants

- Un Report = un run **terminal** existant uniquement — jamais un run actif.
- Aucune règle métier dupliquée : ce module ne fait que lire des objets déjà validés par `teamService`/`taskManager`/`decisions`.

## Tests

`test/reportService.test.js` (17 tests).

## Known limitations

Aucune connue au-delà de `timelineMayBeIncomplete` (le journal global est borné, un très ancien run très actif peut perdre le début de sa timeline — détecté et signalé, jamais masqué).

## Related features

[`features/team-orchestration.md`](./team-orchestration.md), [`features/history.md`](./history.md).

## Future work

Aucune piste actée.
