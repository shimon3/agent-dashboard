# Plan de la journée — Agent Dashboard (travail autonome)

## Context
Tu veux faire beaucoup avancer le projet aujourd'hui : réparer, faire évoluer, améliorer, en me laissant travailler seul.
Situation de départ :
- La branche `sec-p1e-codex-sandbox-audit` a 38 commits d'avance sur `github/master`. Le commit `354c031` n'est pas encore poussé.
- Une modification non commitée attend : `test/teamServiceIntegration.test.js`, avec un délai de test porté de 5 s à 30 s.
- Le dernier état vérifié (17/11) : 1 624 tests réussis, 0 échec.
- La sécurité est très avancée (SEC-P0.7 et SEC-P1A à P1F). Les **fonctionnalités** n'ont pas avancé depuis octobre.

## Ce qui a été fait
**Cœur**
- Discussion avec Claude ou Codex, historique des conversations par projet, reprise de session CLI vérifiée.
- Orchestration classique maître/esclave.
- Mode Équipe : graphe de dépendances, QA Guard 1 et 2, remédiation, bascule Claude↔Codex, revue humaine.

**Git et sécurité**
- 1 worktree par tâche, intégration par cherry-pick, verrou par projet, garde contre les attributs Git hostiles.
- Arbre de processus Windows avec Job Object, STOP ALL vérifié, arrêt propre en web et en Electron.
- Correction de l'injection `.cmd`.
- SEC-P1 : identité d'exécution, arrêt ciblé d'un run (HTTP + interface), audit du sandbox Codex, lancements Windows tardifs.

**Interface et autres**
- Board, Liste, Dépendances, Historique, Rapports V1, Templates, Timeline et jalons, FR/EN/HE.
- Comptage des tokens.
- Backend d'exécution VM (adaptateur + test en direct).
- Application Electron.
- Workflow CI Windows.

## Ce qu'il reste à faire (par priorité)
1. **P1.5D, reprise intelligente au redémarrage** : une intégration coupée par un crash est aujourd'hui toujours escaladée. Une branche WIP `github/wip/p1.5d-step4-agent-phantom` existe, non relue.
2. **Nettoyage automatique des worktrees intégrés** : ils s'accumulent sans limite dans `~/.agent-dashboard/worktrees/`.
3. **`expectedBranch` par run** : donner un diagnostic clair quand le dépôt principal est sur la mauvaise branche.
4. **Orchestration classique** : historique persistant, boucle adaptative où le maître relit chaque sous-tâche.
5. **Dette technique** : ISSUE-004 (`sessionIds.js` jamais branché) et ISSUE-003 (`buildAnalyzeGoal` dupliqué dans le frontend).
6. **Plus tard, sans conception à ce jour** : intégration GitHub, Provider Registry, signature de l'exe, ISSUE-011 (perte intermittente de la sortie de Git).

## Exécution autonome (ordre)

### Étape 0 — Base saine (~20 min)
- Commiter la modification du délai dans `test/teamServiceIntegration.test.js`.
- Lancer `npm test` (environ 10 min) pour avoir une référence.
- Pousser la branche sur `github`.

### Étape 1 — P1.5D, reprise au redémarrage (~2 h)
- Relire le commit `44c2e41` (WIP step 4) et l'adapter ou le réécrire sur la branche actuelle.
- Au redémarrage, pour une tâche restée `integrating` :
  - vérifier avec Git (fonctions de `orchestrator/worktreeService.js` : `inspectMainIntegrationState`, sha du commit du worktree) si le cherry-pick est présent dans le dépôt principal ;
  - s'il est présent, marquer la tâche `integrated` sans escalade ;
  - sinon, garder le comportement actuel (`interrupted` + escalade, mode fail-closed).
- Fichiers concernés : `orchestrator/teamService.js` (réconciliation au chargement), `orchestrator/stateValidator.js`.
- Tests : nouveau fichier `test/teamServiceRecovery.test.js`, avec de vrais dépôts Git temporaires.

### Étape 2 — Nettoyage des worktrees (~1 h)
- Après une intégration vérifiée, plus aucune remédiation possible et le run terminé : `git worktree remove` + suppression de la branche, en passant par `secureGit`.
- Ne jamais toucher un worktree sale ou non intégré.
- Ajouter un réglage d'activation (activé par défaut) et une ligne dans le journal.
- Fichiers : `orchestrator/worktreeService.js`, `orchestrator/teamService.js`, `public/app.js` (réglage).

### Étape 3 — `expectedBranch` (~45 min)
- Enregistrer la branche courante au démarrage du run.
- La passer à `inspectMainIntegrationState` et `cherryPickIntoMain`.
- Ajouter un code d'erreur dédié et ses traductions dans `public/i18n.js`.

### Étape 4 — Orchestration classique (~2 h)
- Persister les runs classiques avec `orchestrator/persistence.js`, comme le fait le mode Équipe, et les afficher dans l'Historique.
- Boucle adaptative en option : après chaque sous-tâche, le maître répond `continue` ou `revise` avec un plan ajusté. La sortie est validée par `planValidator`. En cas de réponse invalide, on garde le plan initial.

### Étape 5 — Dette technique (~45 min)
- ISSUE-003 : servir `buildAnalyzeGoal` depuis le serveur (route ou module partagé) et supprimer la copie dans le frontend.
- ISSUE-004 : brancher `sessionIds.js` s'il est utile, sinon le supprimer proprement. Je décide après lecture.

### Étape 6 — Clôture (~30 min)
- Mettre à jour `docs/context/CURRENT_STATE.md` (checkpoint court en tête), `ROADMAP.md` et `KNOWN_ISSUES.md`.
- Pousser la branche et ouvrir une PR vers `master` avec `gh`. **Je ne fusionne pas moi-même** : c'est toi qui fusionnes.

Règles appliquées pendant tout le travail :
- 1 commit par étape, avec tests ciblés verts avant de commiter.
- `npm test` complet à la fin de chaque grande étape.
- Si une étape bloque plus de 30 min sur un échec que je ne comprends pas, je la documente dans `KNOWN_ISSUES.md` et je passe à la suivante.

## Vérification
- `npm test`, les deux suites (ordinaire et real-process), verte à la fin.
- Nouveaux tests ciblés pour P1.5D, le nettoyage et `expectedBranch`.
- Lancement réel avec `npm start`, puis vérification dans le navigateur (Chrome) : Historique classique, réglage du nettoyage, aucune erreur dans la console.
