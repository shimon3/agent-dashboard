# Agent Dashboard — chronologie du projet

Cette chronologie a été reconstruite à partir de l'historique Git disponible dans le dépôt, des dates auteur et committer, des messages et contenus de commits, du tag `v0.1.0-p0`, du reflog local et de la documentation historique versionnée.

Les heures sont exprimées dans le fuseau local enregistré par Git (`UTC+03:00`). Une heure `—` signifie qu'aucune heure Git fiable n'existe pour l'étape concernée.

## Date de naissance du projet

- Date et heure : **2026-09-07 10:15:44 +03:00**
- Premier commit : `64b2fc67f5347d0bb93e7908a38ea5d0453d78a4`
- Message : `Initial commit: Agent Dashboard - orchestrateur Claude Code + Codex CLI`
- Statut : **CONFIRMÉ PAR GIT**

## Chronologie complète

| Date | Heure | Catégorie | Étape | Commit | Description | Statut |
|---|---|---|---|---|---|---|
| 2026-09-07 | 10:15:44 +03:00 | FOUNDATION | Création d'Agent Dashboard | `64b2fc6` | Première application locale Electron/web pilotant Claude Code et Codex CLI avec chat, orchestration maître/esclave et suivi des tokens. | CONFIRMÉ PAR GIT |
| 2026-09-07 | 10:45:46 +03:00 | UI | Onglets Chat et Orchestration | `214d7a4` | Séparation des deux usages principaux dans l'interface. | CONFIRMÉ PAR GIT |
| 2026-09-07 | 11:55:25 +03:00 | FEATURE | Team M1–M3 | `1ecd627` | Introduction du moteur multi-agents, des tâches, dépendances, décisions et de la persistance. | CONFIRMÉ PAR GIT |
| 2026-09-07 | 12:22:10 +03:00 | FEATURE | Team M4 | `56af85e` | Ajout de l'interface Équipe et correction d'un faux succès découvert lors d'un test réel. | CONFIRMÉ PAR GIT |
| 2026-09-07 | 13:13:33 +03:00 | FIX | Verdicts structurés | `861af8f` | La validation des tâches utilise des verdicts structurés et accepte les vérifications sans écriture. | CONFIRMÉ PAR GIT |
| 2026-09-07 | 13:15:11 +03:00 | RELEASE | P0 stable | `861af8f` | Publication du tag annoté `v0.1.0-p0`. | CONFIRMÉ PAR GIT |
| 2026-09-07 | 14:14:25 +03:00 | FEATURE | Remédiation QA | `dce7438` | Ajout des cycles automatiques de correction et de revérification. | CONFIRMÉ PAR GIT |
| 2026-09-08 | 11:59:29 +03:00 | FEATURE | Coordination owner/follower | `4799a5b` | Coordination des tâches principales et de leurs tâches suiveuses. | CONFIRMÉ PAR GIT |
| 2026-09-08 | 12:04:25 +03:00 | FEATURE | Tokens Team | `1e21736` | Suivi de la consommation de tokens par tâche et par run. | CONFIRMÉ PAR GIT |
| 2026-09-08 | 12:11:46 +03:00 | FEATURE | Human review et retry | `8a852ba` | Ajout de la reprise humaine, de l'édition des agents proposés et du retry ciblé. | CONFIRMÉ PAR GIT |
| 2026-09-08 | 13:27:50 +03:00 | SECURITY | Arrêt de processus borné | `6c5012d` | Les prompts d'agent ne peuvent plus demander une terminaison large de processus. | CONFIRMÉ PAR GIT |
| 2026-09-08 | 13:52:20 +03:00 | HISTORY | Run History P1.3 | `6eb2084` | Ajout de l'historique en lecture seule des runs terminés. | CONFIRMÉ PAR GIT |
| 2026-09-08 | 23:40:48 +03:00 | FEATURE | Provider failover | `06cea92` | Bascule automatique entre Claude et Codex sur incident structurel. | CONFIRMÉ PAR GIT |
| 2026-09-09 | 00:12:58 +03:00 | TEST | QA Guards | `0660fa9` | Contrôle des verdicts QA et de la couverture des critères d'acceptation. | CONFIRMÉ PAR GIT |
| 2026-09-14 | 14:51:27 +03:00 | UI | Refonte premium | `357a3b6` | Refonte de la navigation, du workspace de run et de la vue Team. | CONFIRMÉ PAR GIT |
| 2026-09-14 | 15:30:14 +03:00 | UI | Task Board | `61d4ffe` | Ajout des vues Board, List et Dependencies et du compositeur Team. | CONFIRMÉ PAR GIT |
| 2026-09-15 | 09:56:39 +03:00 | UI | Internationalisation | `7b94a79` | Ajout du français, de l'anglais, de l'hébreu et de la prise en charge RTL. | CONFIRMÉ PAR GIT |
| 2026-09-15 | 10:40:47 +03:00 | FEATURE | Workspace Selector | `4eff3ee` | Ajout de la sélection et de la validation du projet actif. | CONFIRMÉ PAR GIT |
| 2026-09-15 | 15:15:57 +03:00 | FEATURE | Templates Team V1 | `f48b830` | Ajout de workflows Team prédéfinis. | CONFIRMÉ PAR GIT |
| 2026-09-15 | 16:20:49 +03:00 | HISTORY | Reports V1 | `351096e` | Ajout des rapports de runs et des détails d'activité. | CONFIRMÉ PAR GIT |
| 2026-09-15 | 17:11:57 +03:00 | FEATURE | Isolation par worktrees | `4619424` | Chaque tâche mutative peut travailler dans un worktree dédié. | CONFIRMÉ PAR GIT |
| 2026-09-15 | 22:17:03 +03:00 | FEATURE | Intégration Git contrôlée | `64704f2` | Ajout du commit et de l'intégration validée des résultats de tâches. | CONFIRMÉ PAR GIT |
| 2026-09-15 | 22:42:58 +03:00 | DOCS | Contexte projet persistant | `7ee1cce` | Création de la documentation d'architecture, sécurité, roadmap et fonctionnalités. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 06:05:32 +03:00 | SECURITY | Protection CWD | `7eaa7eb` | Prévention du détournement d'exécutable depuis le dossier courant. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 07:06:07 +03:00 | SECURITY | Plafonds de permissions | `d124698` | Les permissions des agents sont limitées par des plafonds applicatifs. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 09:29:33 +03:00 | SECURITY | Contexte projet immuable | `670dad6` | Les opérations sensibles sont liées au contexte canonique capturé. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 11:02:12 +03:00 | SECURITY | SEC-P0.4 | `e361849` | Sécurisation des accès HTTP et WebSocket locaux. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 11:57:52 +03:00 | SECURITY | SEC-P0.5A | `f7c01ee` | Création d'une frontière sûre pour l'exécution Git. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 13:14:44 +03:00 | SECURITY | SEC-P0.5B1 | `88f62ce` | Neutralisation des configurations Git hostiles. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 14:58:07 +03:00 | SECURITY | SEC-P0.5B2.1 | `6186f81` | Protection contre les attributs Git capables de déclencher une exécution. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 19:16:13 +03:00 | FIX | SEC-P1.5 Pairing Gate | `be52685` | Correction des faux positifs de jumelage et du contournement CSS de l'attribut `hidden`. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 19:16:29 +03:00 | SECURITY | SEC-P1.6 Electron | `4f514d0` | Durcissement du cycle de vie de l'exécutable autonome. | CONFIRMÉ PAR GIT |
| 2026-09-16 | 23:25:41 +03:00 | SECURITY | SEC-P0.6 | `7cd0858` | Validation de l'état persisté et de la confiance des worktrees. | CONFIRMÉ PAR GIT |
| 2026-09-22 | — | SECURITY | Revue SEC-P0.7A/B/C | — | Les documents relatent les cycles de revue et de correction réalisés avant leur commit. | DOCUMENTÉ |
| 2026-09-23 | 09:39:02 +03:00 | SECURITY | Checkpoint SEC-P0.7A/B/C | `e8e1b5c` | Premier checkpoint Git du modèle d'ownership et d'arrêt coordonné des processus. | CONFIRMÉ PAR GIT |
| 2026-09-23 | 13:09:53 +03:00 | SECURITY | SEC-P0.7 complété | `89022bc` | Finalisation des blockers et correction critique de l'injection CMD/BAT. | CONFIRMÉ PAR GIT |
| 2026-09-23 | 15:30:54 +03:00 | TEST | Clôture SEC-P0.7 | `e8d3979` | Validation réelle de l'exécutable packagé et de son arrêt sans résidu attribuable. | CONFIRMÉ PAR GIT |
| 2026-09-23 | 19:03:37 +03:00 | RELEASE | Beta Trust Pass | `ea3218c` | Passage de confiance final pour les essais externes. | CONFIRMÉ PAR GIT |
| 2026-09-23 | 23:30:15 +03:00 | HISTORY | HIST-V1A | `0587c34` | Ajout du registre persistant des projets. | CONFIRMÉ PAR GIT |
| 2026-09-24 | 08:44:54 +03:00 | HISTORY | HIST-V1B1 | `c356798` | Ajout de l'attribution déterministe des événements. | CONFIRMÉ PAR GIT |
| 2026-09-24 | 11:13:44 +03:00 | HISTORY | HIST-V1B2A | `cf59ccd` | Ajout de la fondation de rétention et de la migration V2 préparatoire. | CONFIRMÉ PAR GIT |
| 2026-09-24 | — | HISTORY | HIST-V1B2B | — | Activation non commitée du schéma V2, de la migration et de la rétention continue par bucket. | EN COURS — NON COMMITÉ |

## Grandes périodes du produit

### Fondation — 7 septembre 2026

Création du dashboard Claude/Codex, du chat et de l'orchestration classique, puis arrivée du premier moteur Team et publication de la base P0 stable.

### Orchestration — 7 au 15 septembre 2026

Développement du moteur Team, des Tasks, de la QA, de la revue humaine, du failover, de l'historique, de l'interface premium, du Workspace, des Reports et de l'isolation Git par worktrees.

### Sécurisation — 16 au 23 septembre 2026

Durcissement des frontières d'exécution, des permissions, du contexte projet, de HTTP/WebSocket, de Git, de l'état persisté et enfin de l'ownership des processus Windows avec SEC-P0.6 et SEC-P0.7A/B/C.

### Beta — 23 septembre 2026

Clôture de SEC-P0.7 après validation de l'exécutable packagé, puis Beta Trust Pass pour les essais externes.

### Workspace History — 23 au 24 septembre 2026

HIST-V1A introduit le registre de projets, HIST-V1B1 l'attribution déterministe des événements et HIST-V1B2A les primitives préparatoires de rétention.

### État actuel — 24 septembre 2026

HIST-V1B2B est présent uniquement dans le working tree non commité. Cette entrée constate son existence et son périmètre apparent ; elle ne certifie pas que le diff est approuvé ni qu'il est exempt de mutations temporaires issues de la revue interrompue.

## Sources et règles de preuve

- Source principale : `git log --all`, avec dates auteur et committer, parents, messages et contenus des commits.
- Références disponibles : branche `master`, référence locale `origin/master` et tag annoté `v0.1.0-p0`.
- Le reflog disponible confirme la séquence locale des commits et mises à jour de la référence distante.
- Les libellés HIST-V1A, HIST-V1B1 et HIST-V1B2A sont présents dans les blobs de leurs commits respectifs.
- HIST-V1B2B est identifié uniquement depuis le diff non commité et porte donc le statut `EN COURS — NON COMMITÉ`.
- L'étape documentaire du 2026-09-22 ne reçoit aucune heure ni aucun SHA inventé.
