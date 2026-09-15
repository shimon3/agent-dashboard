# Agents

## Purpose

Modéliser un **agent** (rôle logique dans une équipe) séparément d'un **provider** (le CLI réellement exécuté) — voir [`ARCHITECTURE.md`](../ARCHITECTURE.md) → "Agent ≠ Provider".

## User-visible behavior

Chaque agent proposé a un nom, un rôle (`backend`, `qa`, `security-reviewer`...), un provider (`claude`/`codex`), un objectif, des permissions dérivées du rôle. L'utilisateur peut changer le rôle ou le provider d'un agent avant de lancer (`editProposal`). Un agent peut basculer de provider automatiquement en cours de run (voir [`features/provider-failover.md`](./provider-failover.md)) sans changer d'identité.

## Current status

**Implemented.**

## Source files

`orchestrator/agentModel.js`.

## Main functions/classes

- `createAgent({name, role, provider, objective, permissions, projectId, runId, parentAgentId})` — exige `projectId`+`runId` (l'identité de session en dépend).
- `permissionsForRole(role)` / `sanitizePermissions(requested, role)` — jamais de confiance dans une liste de permissions venue du LLM.
- `resolveRoleAlias(role)` — normalise un alias générique (`generalist`, `software-engineer`...) vers un rôle canonique **writable**, mais uniquement si une tâche réelle de cet agent a besoin d'écrire (voir `planValidator.validateTeamProposal`) — jamais par défaut.
- `resolveProviderCapabilities(provider, permissions)` — note que Codex n'a que 2 niveaux de sandbox (pas un contrôle par outil comme Claude) : `Read+Bash` sans `Write`/`Edit` bascule quand même en `workspace-write` dès que `Bash` est demandé.
- `isProviderCompatible(role, permissions, targetProvider)` — point d'extension nommé, toujours `true` aujourd'hui (aucune combinaison rôle/provider n'est actuellement incompatible) ; existe pour un futur rôle qui exigerait une capacité propre à un seul provider.
- `disableAgent(agent)` — statut `stopped` + horodatage, jamais une suppression.

## API/endpoints

Aucune route dédiée — les agents sont créés/mutés exclusivement via `teamService.start`/`editProposal`/`requestAgent` (voir [`features/team-orchestration.md`](./team-orchestration.md)).

## Persistence

Fait partie de `~/.agent-dashboard/orchestrator-state.json` (`state.agents`).

## Security constraints

Permissions calculées depuis `ROLE_PERMISSIONS` (table statique), jamais depuis le texte libre du LLM. Un rôle inconnu retombe sur `Read` seul.

## Important invariants

- `ROLE_PERMISSIONS` : `architect`/`security-reviewer`/`reviewer` → `Read` seul ; `backend`/`frontend`/`developer`/`devops` → `Read,Write,Edit,Bash` ; `qa` → `Read,Bash`.
- `sessionKey` unique par agent (`projectId::runId::provider::uuid`) — deux runs ou deux projets ne peuvent jamais reprendre la même session par accident. `sessionId`/`sessionStarted` existent sur le modèle mais ne sont **jamais renseignés** en pratique (voir [`KNOWN_ISSUES.md`](../KNOWN_ISSUES.md) ISSUE-004, `sessionIds.js` non câblé).
- `AGENT_STATUSES = ["idle","working","waiting","paused","stopped","done","error"]`.
- `MAX_HISTORY = 20` entrées par agent (`addHistory`, FIFO).

## Tests

`test/agentModel.test.js` (13 tests).

## Known limitations

`isProviderCompatible` est un point d'extension actuellement toujours vrai — aucune incompatibilité rôle/provider réelle n'existe aujourd'hui.

## Related features

[`features/team-orchestration.md`](./team-orchestration.md), [`features/provider-failover.md`](./provider-failover.md).

## Future work

[`future/ideas.md`](../future/ideas.md) → Provider Registry (généraliserait `PROVIDERS`/`ROLE_PERMISSIONS` au-delà de la liste statique actuelle).
