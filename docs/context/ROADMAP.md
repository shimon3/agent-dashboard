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
- 430 tests automatisés, dont deux fichiers dédiés à de vrais dépôts Git temporaires (pas de mocks pour l'isolation/intégration Git).

## IN PROGRESS

Rien n'est actuellement en cours d'implémentation dans le code — le working tree est propre au dernier checkpoint (voir [`CURRENT_STATE.md`](./CURRENT_STATE.md)). Le seul travail actif au moment de la rédaction de cette roadmap est la documentation de contexte elle-même (`docs/context/`).

## NEXT

Pas encore commencé, mais directement suggéré par les limitations notées à la fin de P1.5C2 (voir [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md)) :

- **P1.5D — recovery intelligent au redémarrage** : aujourd'hui, une intégration interrompue en plein vol (`integrating`) au moment d'un crash est toujours marquée conservativement `interrupted` + escaladée. Une vérification Git réelle post-crash pourrait distinguer "le cherry-pick a réellement abouti juste avant le crash" de "rien ne s'est passé", et lever l'escalade dans le premier cas.
- **Suivi d'un `expectedBranch` par run** pour un diagnostic plus précis quand le dépôt principal est sur la mauvaise branche au moment de l'intégration.
- **Nettoyage automatique des worktrees** intégrés (aujourd'hui aucun n'est jamais supprimé automatiquement).

Aucun de ces points n'est un plan agréé — ce sont des pistes déduites des limitations documentées, à valider explicitement avant tout début d'implémentation.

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
