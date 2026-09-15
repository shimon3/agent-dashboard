# Templates (Équipe, V1)

## Purpose

Aider l'utilisateur à formuler un objectif en suggérant des rôles indicatifs pour des cas d'usage courants — **jamais** une proposition d'équipe toute faite : le vrai pipeline (`analyze` → `start`) reste seul responsable de produire et valider une proposition réelle.

## User-visible behavior

Grille de 6 cartes (Feature, Bugfix, Security, Refactor, Tests, Docs). Cliquer "Utiliser" ouvre une modale de préparation (jamais un lancement direct) : choix/confirmation du projet, objectif obligatoire, aperçu des rôles suggérés. "Préparer l'équipe" bascule sur la vue Team et déclenche `/api/team/analyze` avec l'objectif enrichi, exactement comme un objectif manuel.

## Current status

**Implemented (V1)** — catalogue statique, 6 templates.

## Source files

`orchestrator/templates.js`, `public/app.js` (rendu de la grille + modale, `composeTemplateGoal`).

## Main functions/classes

- `getTemplateCatalog()` / `getTemplateById(id)` — lecture seule.
- `validateGoal(goal)` — rejette un objectif vide, seule validation faite (déterminer si un objectif est "assez précis" reste un jugement humain).
- `buildAnalyzeGoal(templateId, goal)` — compose le texte réellement envoyé à l'analyse : objectif utilisateur **verbatim en tête**, contexte du template sur une ligne séparée, explicitement "indicatif, non contraignant". **Voir [`KNOWN_ISSUES.md`](../KNOWN_ISSUES.md) ISSUE-003 : cette fonction est testée mais jamais appelée par `server.js`** — le frontend (`composeTemplateGoal` dans `app.js`) réimplémente indépendamment la même composition, avec un commentaire explicite dans `app.js` justifiant ce choix (pas de `require()` disponible dans un script navigateur).
- `validateCatalog()` — validation structurelle du catalogue lui-même (ids uniques, `preferredRoles` référence uniquement des rôles réellement supportés par `agentModel.ROLE_PERMISSIONS`), appelée par les tests, jamais au runtime (le catalogue est un fichier source fixe).

## API/endpoints

`GET /api/templates` — seule route, renvoie le catalogue brut pour affichage. La préparation/le lancement réutilisent entièrement `POST /api/team/analyze` puis `POST /api/team/start` (voir [`features/team-orchestration.md`](./team-orchestration.md)), jamais une route dédiée.

## Persistence

Aucune — catalogue livré avec le code, aucun état, aucun appel LLM dans ce module.

## Security constraints

Aucun template ne porte de fichiers, permissions, ou provider — uniquement des rôles indicatifs (`preferredRoles`), jamais une exécution directe.

## Important invariants

- Aucun rôle inventé dans `preferredRoles` — chacun est vérifié exister réellement dans `agentModel.ROLE_PERMISSIONS` (ex. le template "docs" utilise `developer`, pas un rôle fictif "documentation-agent").
- Le catalogue ne contient **jamais** de tâche, fichier, permission ou provider — seulement une intention.

## Tests

`test/templates.test.js` (18 tests).

## Known limitations

Voir [`KNOWN_ISSUES.md`](../KNOWN_ISSUES.md) ISSUE-003 — `buildAnalyzeGoal` (backend) et `composeTemplateGoal` (frontend) sont deux implémentations indépendantes de la même règle, qui pourraient diverger silencieusement.

## Related features

[`features/team-orchestration.md`](./team-orchestration.md).

## Future work

Aucune piste actée au-delà de la résolution d'ISSUE-003.
