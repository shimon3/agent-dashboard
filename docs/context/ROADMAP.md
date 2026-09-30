# Roadmap

Sépare strictement ce qui est **fait** (vérifié dans le code, testé) de ce qui est **prévu**, **plus tard**, ou **à l'état d'idée**. Ne jamais mélanger roadmap et fonctionnalités existantes — si une ligne est ici sous `DONE`, elle est dans le code ; sinon, elle ne l'est pas, quelle que soit la clarté de sa description.

## DONE

- Chat direct avec Claude/Codex, historique par agent, continuité de session par dossier de projet.
- Classic Orchestration (mode maître/esclave), plan JSON, exécution séquentielle, journal partagé.
- Connexion aux comptes depuis l'app (`claude setup-token`, `codex login`), sans terminal.
- Consommation de tokens en direct, cumulative et persistante.
- Project Workspace Selector (dossier de projet actif + projets récents, protection contre changement pendant un run actif).
- Team mode : proposition dynamique d'équipe, édition avant lancement, exécution en graphe de dépendances.
- QA Guard 1 (cohérence verdict/checks) et QA Guard 2 (couverture des acceptance criteria posés par le planificateur).
- Remédiation automatique (cycles correction + re-vérification, jusqu'à `maxRemediationCycles`), avec ordonnancement owner/follower entre agents.
- Provider failover automatique (Claude ↔ Codex) sur incident structurel, jamais sur un échec de contenu.
- Human review : `needs_human_review`, reprise (`resumeRun`), retry ciblé d'une tâche (`retryTask`).
- STOP ALL (arrêt global : chat + orchestration classique + run Équipe + file du dispatcher).
- Isolation Git par worktree (P1.5A/B) : 1 tâche mutative = 1 worktree = 1 branche.
- Intégration Git contrôlée (P1.5C1/C2) : commit du worktree, revalidation du dépôt principal, cherry-pick, gestion de conflit (abort vérifié), gating QA, verrou d'intégration par projet, déblocage automatique des dépendances, ownership correct à travers la remédiation.
- Task Board (vues Board/List/Dependencies), History (runs terminés), Reports V1 (DTO en lecture seule, jamais de valeur inventée pour une donnée absente).
- Templates Équipe V1 (catalogue statique, préparation guidée, jamais de lancement direct sans passer par le pipeline analyze→start).
- i18n FR/EN/HE avec RTL pour l'hébreu.
- **Beta Trust Pass** (`ea3218c`, 2026-09-23) : passage de confiance final pour les essais externes — durcissement `main.js`/`server.js`, tests `chatRoute`/`classicOrchestration`/`webShutdownSignals` étendus.
- **HIST-V1 — Timeline projet** (`0587c34`→`4c397e6`, 2026-09-23/24) : registre de projets persistant, attribution déterministe des événements, rétention scopée par projet (schéma V2 + migration), API de lecture Timeline paginée par projet, UI Timeline (sélecteur de projet, filtre, pagination), fix de rafraîchissement du sélecteur au switch de workspace.
- **HIST-V2 — Jalons historiques du projet, jusqu'à V2D inclus** (`6dfc767`→`33bf9cb`, 2026-09-24/25) : fondation pure `projectMilestones[]`, API `GET /api/projects/:projectId/milestones`, import canonique + génération de `docs/history/PROJECT_TIMELINE.md/json` (47 jalons, outil one-shot `scripts/import-project-milestones.js`), puis intégration dans l'UI Timeline (sélecteur de mode Tous/Jalons/Événements). Voir [`CURRENT_STATE.md`](./CURRENT_STATE.md) pour le détail commit-par-commit et les limites de validation.
- 430+ tests automatisés — `npm run test:ordinary` : 862 tests, 861 pass, 1 skip (2026-09-30, après un premier run flaky sur `localAuth.integration.test.js`, voir [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) ISSUE-008) ; `npm run test:real-process` : 202 tests, 201 pass, 1 skip (non identifié), exit 0, aucun résidu process attribuable (2026-09-30, même `HEAD`) — voir [`CURRENT_STATE.md`](./CURRENT_STATE.md) pour le détail des deux runs, distincts l'un de l'autre. Plusieurs fichiers de ce dernier groupe utilisent de vrais dépôts Git temporaires (pas de mocks pour l'isolation/intégration Git).

**Précision (pour éviter toute confusion avec HIST-V1/V2 ci-dessus) :** la ligne "Chat direct... historique par agent" en tête de cette liste désigne (a) le fil de discussion `chatHistory` de `server.js`, **en mémoire uniquement, jamais persisté sur disque** — perdu à tout redémarrage du serveur/de l'app —, et (b) le simple indicateur booléen de continuité de session CLI (`session-state.json`, `--continue`/`resume --last`) qui permet d'enchaîner les appels CLI sans tout réexpliquer, mais qui ne restaure pas l'historique des messages affichés. Ni l'un ni l'autre n'est la Timeline HIST-V1/V2 (registre de projets + événements + jalons, celle-là bien persistée sur disque). Il n'existe aujourd'hui aucune sauvegarde/reprise du contenu des conversations de chat à travers un redémarrage — vérifié par lecture directe de `server.js` (aucun `writeFileSync`/lecture pour `chatHistory`), pas seulement supposé.

## IN PROGRESS

Rien n'est actuellement en cours d'implémentation dans le code — le working tree est propre au dernier checkpoint (`33bf9cb`, voir [`CURRENT_STATE.md`](./CURRENT_STATE.md)). Le seul travail actif au 2026-09-30 est la mise à jour de cette documentation de contexte elle-même (`docs/context/`), pour rattraper le retard pris pendant HIST-V1/V2 (voir [`CURRENT_STATE.md`](./CURRENT_STATE.md), qui n'avait pas été mis à jour depuis SEC-P0.7).

## NEXT

Pas encore commencé, mais directement suggéré par les limitations notées à la fin de P1.5C2 (voir [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md)) :

- **P1.5D — recovery intelligent au redémarrage** : aujourd'hui, une intégration interrompue en plein vol (`integrating`) au moment d'un crash est toujours marquée conservativement `interrupted` + escaladée. Une vérification Git réelle post-crash pourrait distinguer "le cherry-pick a réellement abouti juste avant le crash" de "rien ne s'est passé", et lever l'escalade dans le premier cas.
- **Suivi d'un `expectedBranch` par run** pour un diagnostic plus précis quand le dépôt principal est sur la mauvaise branche au moment de l'intégration.
- **Nettoyage automatique des worktrees** intégrés (aujourd'hui aucun n'est jamais supprimé automatiquement).

Aucun de ces points n'est un plan agréé — ce sont des pistes déduites des limitations documentées, à valider explicitement avant tout début d'implémentation.

**HIST-V2E :** recherché explicitement (code source et documentation) au 2026-09-30 — **aucune trace**. HIST-V2 s'arrête à V2D (`33bf9cb`, mode Tous/Jalons/Événements dans l'UI Timeline). Aucune étape suivante n'est définie ; rien n'est inventé ici tant qu'une décision explicite n'est pas prise.

## LATER

- Boucle adaptative pour Classic Orchestration : faire relire chaque résultat de sous-tâche par le maître avant de lancer la suivante (aujourd'hui : planification unique au début, revue seulement à la toute fin).
- Verrou de fichiers partagé pour Classic Orchestration si plusieurs sous-tâches devaient un jour tourner en parallèle (aujourd'hui : toujours séquentiel).
- Historique persistant pour Classic Orchestration (aujourd'hui : en mémoire uniquement, perdu au redémarrage — contrairement au mode Équipe, déjà persisté).
- Mesurer l'intérêt réel de brancher `orchestrator/sessionIds.js` (reprise de session CLI par agent, pas seulement par dossier de projet) avant de l'intégrer — voir [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) ISSUE-004.

## IDEAS

Non conçues, non planifiées formellement — voir [`future/ideas.md`](./future/ideas.md) pour le détail de chacune (statut, problème résolu, architecture possible, questions ouvertes) :

- Provider Registry (remplacer la liste statique `PROVIDERS = ["claude", "codex"]` par quelque chose d'extensible).
- Contrat de données partagé (schéma commun task/agent/run réutilisable par un futur outil externe).
- **GitHub Integration** — voir [`future/github-integration.md`](./future/github-integration.md). **PLANNED — NOT IMPLEMENTED.** Inclurait : connexion GitHub, navigation repositories/dossiers/fichiers, création de repository, import/clone vers un Workspace, gestion de branches, push contrôlé, Pull Requests, statut CI. Rien de tout cela n'existe dans le code à ce jour — aucune route, aucun module, aucune dépendance liée à GitHub n'est présente dans `package.json` ou `orchestrator/`.
