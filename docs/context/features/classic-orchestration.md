# Classic Orchestration (mode maître/esclave)

## Purpose

Automatiser une tâche de développement en confiant la planification à un agent ("maître") et l'exécution séquentielle des sous-tâches à l'autre ("esclave"). Le mode historique de l'app, antérieur au mode Équipe.

## User-visible behavior

1. L'utilisateur choisit un dossier de projet, écrit un objectif global, choisit quel agent est le maître (l'autre devient automatiquement l'esclave).
2. Le maître découpe l'objectif en 2-6 sous-tâches concrètes (JSON), affichées dans "Plan du maître".
3. L'esclave exécute chaque sous-tâche l'une après l'autre dans le dossier de projet ; sa console affiche sa sortie en direct, chaque ligne du plan passe "en cours" puis "terminé".
4. Une fois toutes les sous-tâches terminées, le maître relit le dossier et rédige un compte-rendu court.
5. Le flux "Fichiers touchés" montre en temps réel les fichiers créés/modifiés (via `chokidar`), quel que soit l'agent.
6. Si une sous-tâche échoue (code de sortie non nul), l'orchestration s'arrête et l'erreur s'affiche — le plan garde la trace de ce qui a été fait avant l'échec.

## Current status

**Implemented.** Inchangé depuis longtemps ; aucune des phases P1.x (mode Équipe) n'y a touché.

## Source files

- `server.js` — toute la logique (`runOrchestration`, `normalizeSubtasks`, `tryParseSubtasks`/`extractSubtasks`, `summarizeForHandoff`, route `POST /api/orchestrate`). Aucun module dédié dans `orchestrator/`.
- `public/app.js` — composer, rendu du plan, lanes Claude/Codex, console live.

## Main functions/classes

- `runOrchestration(goal, masterCli, slaveCli)` — boucle asynchrone principale.
- `extractSubtasks(text)` / `tryParseSubtasks(text)` — extraction tolérante du plan JSON depuis une sortie LLM bruyante (comptage d'accolades, en partant de la dernière ouvrante).
- `normalizeSubtasks(obj)` — tolère l'ancien format (sous-tâche = simple chaîne).
- `summarizeForHandoff(rawOutput)` — condense la sortie d'un agent pour la transmettre à l'autre.

## API/endpoints

- `POST /api/orchestrate` — `{goal, master}` → lance `runOrchestration` de façon asynchrone (réponse immédiate, progression via WebSocket).
- Progression : messages WS `plan`, `subtask-status`, `handoff`, `orchestration-status`, `review`, `log` (avec `role: "master"|"slave"`).

## Persistence

**Aucune.** L'état (`orchestration` dans `server.js`) est en mémoire uniquement, perdu au redémarrage du serveur. Contraste explicite avec le mode Équipe (persisté).

## Security constraints

Voir [`SECURITY.md`](../SECURITY.md). Le plan du maître doit être un JSON exploitable (`{"subtasks": [...]}`) — si sa réponse contient trop de texte autour, l'extraction peut échouer et l'orchestration s'arrête avec une erreur (jamais une exécution sur un plan mal formé).

## Important invariants

- Une seule orchestration classique à la fois (`if (orchestration) return 409`).
- Les deux agents (maître + esclave) doivent être connectés et non en pause avant le lancement — vérifié explicitement, jamais une tentative silencieuse qui échouerait à la première sous-tâche.
- Chaque sous-tâche est assignée explicitement à "master" ou "slave" et porte la liste des fichiers qu'elle va toucher, pour permettre l'exécution parallèle future (non exploitée aujourd'hui — exécution strictement séquentielle).

## Tests

Aucun fichier de test dédié identifié (`test/*.test.js` couvre `orchestrator/*`, pas `server.js` directement). Le mode Classic Orchestration n'a pas de couverture automatisée séparée.

## Known limitations

Documentées explicitement dans le README racine ("Limites de cette version (MVP)") :
- Une seule orchestration à la fois.
- Le maître planifie une fois et ne revoit son plan qu'à la toute fin (pas d'adaptation sous-tâche par sous-tâche).
- Le flag `--allowedTools` de Claude est fixe (`Read` pour le maître, `Read,Write,Edit,Bash` pour l'esclave).
- Pas de verrouillage de fichiers partagé (non nécessaire aujourd'hui, exécution toujours séquentielle).
- Pas d'historique persistant (voir [`ROADMAP.md`](../ROADMAP.md), `LATER`).

## Related features

[`features/chat.md`](./chat.md) (partage le même verrou `busy`/`runOnce`), [`features/team-orchestration.md`](./team-orchestration.md) (mode alternatif, bien plus riche, voir [`ARCHITECTURE.md`](../ARCHITECTURE.md) pour le tableau comparatif).

## Future work

Voir [`ROADMAP.md`](../ROADMAP.md) → `LATER` : boucle adaptative, verrou de fichiers partagé, historique persistant.
