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
- **HIST-V2 — Jalons historiques du projet, jusqu'à V2D inclus** (`6dfc767`→`33bf9cb`, 2026-09-24/25) : fondation pure `projectMilestones[]`, API `GET /api/projects/:projectId/milestones`, import canonique + génération de `docs/history/PROJECT_TIMELINE.md/json`, puis intégration dans l'UI Timeline (sélecteur de mode Tous/Jalons/Événements). Voir [`CURRENT_STATE.md`](./CURRENT_STATE.md) pour le détail commit-par-commit et les limites de validation.
- **HIST-V2C, import canonique complet** (`5c759be`, 2026-10-01, **sur `origin/master`**) : les deux entrées manquantes (`hist-v2c`/`hist-v2d`) ajoutées à `docs/history/PROJECT_TIMELINE.json/.md`, désormais 49 jalons (au lieu de 47) ; `EXPECTED_ENTRY_COUNT` corrigé en conséquence dans `scripts/import-project-milestones.js`, `test/importProjectMilestones.test.js` de retour à 24/24. Voir [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) ISSUE-009 (CLOSED).
- **Historique des conversations, Étape 1 + Étape 2** (`7be52ee`, 2026-10-01, **sur `origin/master`**) : sauvegarde automatique des échanges par projet, création/liste/réouverture d'une discussion (réouverture = transcript seul, jamais un agent relancé automatiquement), et reprise explicite d'une session CLI Claude/Codex **vérifiée sur disque** avant toute reprise (jamais un id stocké cru aveuglément) — voir "Précision" ci-dessous, désormais mise à jour en conséquence.
- **Correctif harnais de tests** (`a8e9913`, 2026-10-01, **sur `origin/master`**) : `test/timelineRoute.test.js`/`test/classicOrchestration.test.js` relancent avec un port décalé sur `EACCES`/`EADDRINUSE` (plages TCP exclues Windows/Hyper-V, pas une collision entre fichiers comme d'abord supposé — vérifié directement avec de vrais PID/ports).
- **Correctif sécurité `commitWorktreeChanges`** (`b5ca019`, 2026-10-01, **sur `origin/master`**) : `validateWorktreeTrust` ne lance plus jamais `git status` lors de son contrôle de confiance préliminaire (il n'en a structurellement pas besoin), fermant la fenêtre où un verdict "sûr" erroné du premier contrôle d'attributs Git laissait un `git status` réel s'exécuter sur un dépôt hostile. Voir [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) ISSUE-010 (CLOSED) — le contrôle qui bloque désormais en premier n'est pas garanti infaillible pour autant, voir le détail de la clôture.
- **Exclusion des artefacts locaux du packaging Windows** (`d39b0d7`, 2026-10-01, **sur `origin/master` — checkpoint actuel**) : `package:win` (`electron-packager`) ignore désormais `backups/`, `*.bak-secp06-electron` (y compris en sous-dossier) et `.claude/`. Validé par un vrai build Windows (`npm run package:win`, exit 0) : les trois exclusions confirmées absentes du package généré, fichiers cœur de l'app présents, `AgentDashboard.exe` lancé réellement (serveur lié sur `127.0.0.1:4173`), fermé sans résidu process.
- 430+ tests automatisés — dernier résultat vérifié : `npm run test:ordinary` **985 tests, 984 pass, 0 fail, 1 skip, exit 0** (2026-10-01, `HEAD` `069a22e` — aucun fichier de test modifié depuis) ; `test/gitAttributeGuard.test.js` seul **35/35** ; `npm run test:real-process` **202 tests, 201 pass, 0 fail, 1 skip (non identifié), exit 0, aucun résidu process attribuable** — relancé et vérifié le 2026-10-01 sur le checkpoint alors publié (`HEAD` `28bf162`, identique à `origin/master`), avant le commit `d39b0d7` qui ne touche que le script `package:win`, aucun fichier de test. Voir [`CURRENT_STATE.md`](./CURRENT_STATE.md) pour le détail de chaque run. Plusieurs fichiers de ce dernier groupe utilisent de vrais dépôts Git temporaires (pas de mocks pour l'isolation/intégration Git).

**Précision (pour éviter toute confusion avec HIST-V1/V2 ci-dessus) :** la ligne "Chat direct... historique par agent" en tête de cette liste désigne trois choses distinctes, à ne jamais confondre : (a) l'ancien fil `chatHistory` de `server.js`, en mémoire uniquement — **désormais remplacé** par la persistance par projet ci-dessus (Étape 1) ; (b) le simple indicateur booléen de continuité de session CLI (`session-state.json`, `--continue`/`resume --last`), qui permet d'enchaîner les appels CLI sans tout réexpliquer mais ne restaure pas l'historique affiché ; (c) la reprise **explicite et vérifiée** d'une session CLI associée à une discussion précise (Étape 2 ci-dessus), distincte de (b) car scopée à une conversation, jamais automatique, et refusée si l'id de session ne peut pas être vérifié sur disque. Aucune des trois n'est la Timeline HIST-V1/V2 (registre de projets + événements + jalons, persistée séparément). **Ceci met à jour une affirmation antérieure de ce fichier** ("il n'existe aujourd'hui aucune sauvegarde/reprise du contenu des conversations de chat à travers un redémarrage") qui était exacte au 2026-09-30 mais ne l'est plus depuis le commit `7be52ee` (2026-10-01, désormais sur `origin/master`).

## DONE — session du 2026-12-02 (branche `sec-p1e-codex-sandbox-audit`)

- **SEC-P1A → SEC-P1F** (avant cette session, déjà sur la branche) : identité d'exécution, arrêt ciblé d'un run Équipe (HTTP + UI), audit du sandbox Codex (downgrade jamais présenté comme un succès), lancements Windows tardifs (`processTree`/`executionOwnership`).
- **P1.5D sous-étapes 1 à 3** (déjà présentes dans le code, la doc était en retard) : `expectedBranch` capturée à la création du worktree et transmise à `inspectMainIntegrationState`/`cherryPickIntoMain`, métadonnées de reprise persistées atomiquement, recovery Git réel au redémarrage (`inspectIntegrationRecovery`).
- **P1.5D sous-étape 4** : l'agent "fantôme" d'une tâche forcée `failed` au redémarrage est remis en `error`/`currentTaskId=null` (portage de la WIP `44c2e41` + 2 tests).
- **Nettoyage automatique des worktrees intégrés** : à la fin d'un run `done`, `git worktree remove` (jamais `--force`, un worktree sale est conservé) ; la branche est conservée. Actif en production (`server.js`), désactivable avec `AGENT_DASHBOARD_KEEP_WORKTREES=1`. Voir [`DECISIONS.md`](./DECISIONS.md).
- **Diagnostic `UNEXPECTED_BRANCH`** : branche attendue/réelle et message lisible dans `task.integrationError` et dans la raison d'escalade.
- **Badge d'intégration Git** sur les cartes du Task Board (à intégrer / intégrée / conflit / échec / interrompue + message d'erreur), FR/EN/HE.
- **Historique persistant de l'orchestration classique** : `orchestrator/classicHistory.js` (`~/.agent-dashboard/classic-history.json`, 100 entrées max, écriture atomique), routes `GET /api/classic/history[/:id]`, section dans la vue Historique.
- **ISSUE-003** : test croisé `test/templatesFrontendParity.test.js` (le frontend et le serveur composent exactement le même objectif de template).

- **Après-midi du 2026-12-02 (PR #3 à #7, toutes fusionnées dans `master`, CI Windows verte)** :
  - #3 : ISSUE-012 fermée (marge du test SEC-P1F R3), tests P1.5D-4 indépendants de l'ordre de dispatch, test D de `stopAllShutdown` sans fenêtre fixe.
  - #4 : exe Windows sans `Microsoft/` ni `test/` ; `vmExecutionRoutes.test.js` réessaie sur les plages de ports réservées par Windows.
  - #5 : **bug réel corrigé** — intégration impossible ("Author identity unknown") sur un dépôt sans identité Git locale ; identité globale de l'utilisateur lue en lecture seule, sinon repli "Agent Dashboard". Validé par un vrai run Équipe (commit signé, worktree nettoyé).
  - #6 : nettoyage manuel des worktrees d'un run **arrêté** (les runs en échec / en revue restent exclus : reprise possible).
  - #7 : **Intégration GitHub, brique 1 (lecture seule)** — bloc GitHub dans la Vue d'ensemble (branche, avance/retard sans fetch, PR ouvertes + CI, dernière CI de la branche) via le CLI `gh` de l'utilisateur, aucun jeton stocké. Validé dans l'exe sur ce dépôt réel.

## IN PROGRESS

Rien. `master` contient tout le travail du 2026-12-02 (PR #2 à #7).

ISSUE-011 (perte intermittente de `stdout` d'un appel Git en test) reste **OPEN**, inchangé.

## NEXT

- **Boucle adaptative de l'orchestration classique — décision de conception requise** : le maître exécute ses propres sous-tâches EN PARALLÈLE de l'esclave ; un CLI ne fait qu'une chose à la fois. Le faire relire après chaque sous-tâche supprimerait ce parallélisme et doublerait le coût en tokens. Options : (a) relecture seulement aux points de synchronisation (fin de chaque "vague"), (b) mode séquentiel optionnel avec relecture, (c) abandonner l'idée au profit du mode Équipe (qui a déjà QA + remédiation).
- **Intégration GitHub, brique 2** : après un run Équipe réussi, proposer (sur confirmation explicite) de pousser la branche et d'ouvrir une PR via `gh`. À concevoir : portée des droits, texte de PR jamais repris brut d'un LLM, interaction avec l'intégration locale.
- **Reprise de session CLI par agent** (`sessionIds.js` n'est utilisé aujourd'hui que pour la reprise de conversation) : à mesurer avant de câbler — voir ISSUE-004.

## LATER

- Verrou de fichiers partagé pour Classic Orchestration si plusieurs sous-tâches d'un même agent devaient un jour tourner en parallèle.
- Mesurer l'intérêt réel de brancher `orchestrator/sessionIds.js` (reprise de session CLI par agent, pas seulement par dossier de projet) avant de l'intégrer — voir [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) ISSUE-004.

## IDEAS

Non conçues, non planifiées formellement — voir [`future/ideas.md`](./future/ideas.md) pour le détail de chacune (statut, problème résolu, architecture possible, questions ouvertes) :

- Provider Registry (remplacer la liste statique `PROVIDERS = ["claude", "codex"]` par quelque chose d'extensible).
- Contrat de données partagé (schéma commun task/agent/run réutilisable par un futur outil externe).
- **GitHub Integration** — voir [`future/github-integration.md`](./future/github-integration.md). **Brique 1 (lecture seule) livrée le 2026-12-02** (`orchestrator/githubStatus.js`, `GET /api/github/status`). Restent à l'état d'idée : push contrôlé, création de PR, navigation/clone de dépôts, création de repository.
