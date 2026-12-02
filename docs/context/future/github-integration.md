# GitHub Integration

**Status: brique 1 (lecture seule) IMPLÉMENTÉE le 2026-12-02 — le reste PLANNED.**

## Brique 1 livrée (2026-12-02)

- `orchestrator/githubStatus.js` + `GET /api/github/status` + bloc "GitHub" dans la Vue d'ensemble.
- Affiche : branche courante, avance/retard sur l'upstream (références **locales**, aucun `git fetch`), dépôt GitHub détecté depuis les remotes, PR ouvertes avec état CI agrégé, dernière exécution Actions de la branche.
- **Décisions actées** (réponses partielles aux questions ouvertes ci-dessous) :
  - lecture seule — aucun push, aucune création de PR/branche ;
  - **aucun jeton stocké ni lu par le dashboard** : réutilisation du CLI `gh` déjà authentifié par l'utilisateur (le jeton reste dans `gh`) — l'OAuth évoqué plus bas n'est donc pas nécessaire pour la lecture ;
  - le statut CI est **affiché**, il n'influence aucune décision automatique ;
  - `gh` résolu en chemin absolu (`execResolver`), argv uniquement, seulement `pr list` / `run list`, owner/repo et branche validés par motif strict ; titres rendus en texte, liens limités à `https://github.com/`.
- Tests : `test/githubStatus.test.js`.

Le texte ci-dessous (rédigé avant la brique 1) reste la référence pour la suite.

Aucune ligne de code liée à GitHub n'existe dans ce repository au 2026-09-15 : pas de route `server.js`, pas de module `orchestrator/`, pas de dépendance dans `package.json` (`git status` sur `package.json` confirme l'absence de tout SDK/client GitHub). Ce document décrit une **idée** discutée, pas un plan agréé ni un début d'implémentation.

## Problem solved

Aujourd'hui, Agent Dashboard opère sur un dossier de projet local choisi par l'utilisateur (Project Workspace Selector) et intègre automatiquement le résultat validé des tâches Équipe vers la branche `main` locale de ce dossier (voir [`features/git-worktrees.md`](../features/git-worktrees.md)). Il n'existe aucun moyen de :
- démarrer un projet à partir d'un dépôt GitHub distant (sans clone manuel préalable),
- pousser le résultat vers un remote,
- ouvrir une Pull Request pour revue humaine au lieu d'une intégration directe sur `main`,
- voir le statut CI d'un commit/PR.

## Expected UX (à valider)

- Connexion à un compte GitHub (OAuth, probablement dans le même esprit que la connexion Claude/Codex actuelle — un flux qui ouvre le navigateur, jamais de saisie manuelle de jeton).
- Un panneau "Repositories" listant les dépôts accessibles.
- Navigation dossiers/fichiers d'un dépôt sans clone complet préalable (lecture distante) — ou alternative : clone complet vers un Workspace local géré par le Project Workspace Selector existant.
- Création de repository depuis l'app.
- Import/clone d'un dépôt existant directement comme nouveau Workspace.
- Gestion de branches visible dans l'UI.
- Push contrôlé du résultat d'un run Équipe (probablement une extension du pipeline d'intégration existant — voir [`features/git-worktrees.md`](../features/git-worktrees.md) — plutôt qu'un mécanisme parallèle).
- Création de Pull Request comme alternative à (ou étape avant) le cherry-pick direct sur `main` local.
- Affichage du statut CI d'un commit/PR.

## Possible architecture (spéculatif, non conçu)

- Un nouveau module `orchestrator/githubService.js`, suivant la même discipline que `worktreeService.js` : aucune commande shell construite par concaténation, primitives testées isolément, jamais de logique métier mêlée aux appels API.
- Authentification : très probablement un jeton OAuth stocké de la même façon que le jeton Claude actuel (`~/.agent-dashboard/`), jamais une clé API brute saisie manuellement.
- Le pipeline d'intégration existant (`commitWorktreeChanges` → `inspectMainIntegrationState` → `cherryPickIntoMain`) pourrait gagner une étape optionnelle "push + PR" après le cherry-pick local réussi, plutôt que remplacer l'intégration locale.

## Security concerns

- Un jeton GitHub avec accès en écriture à des dépôts réels est un risque bien plus large qu'un jeton Claude/Codex (accès au code source de l'utilisateur sur GitHub, pas seulement en local). Le stockage et la portée de ce jeton (scopes OAuth minimaux nécessaires) devront être définis avec le même niveau de rigueur que le modèle de sécurité actuel (voir [`SECURITY.md`](../SECURITY.md)).
- Un agent avec permission `Bash`/`Write` pourrait potentiellement déclencher des opérations Git qui interagissent avec un remote configuré (`git push`) même sans cette fonctionnalité explicitement construite — à vérifier/verrouiller si cette intégration voit le jour (aujourd'hui, `worktreeService.js` n'exécute jamais `git push`/`git remote`, donc ce risque n'existe pas encore, mais un agent avec Bash exécute des commandes arbitraires dans son worktree, hors du contrôle de `worktreeService.js`).
- Ne jamais laisser un texte produit par un LLM (nom de branche, message de commit, titre de PR) échapper au même principe déjà appliqué localement : identifiants structurels uniquement, texte libre jamais utilisé comme argument de commande brut.

## Dependencies

- Un client HTTP GitHub (probablement `@octokit/rest` ou équivalent — aucune dépendance de ce type n'est présente dans `package.json` aujourd'hui, à ajouter).
- Une stratégie de gestion de jeton/OAuth côté Electron (`main.js`/`preload.js` suivraient probablement le même modèle que `workspace:pick-folder` — un canal IPC minimal, jamais d'accès Node direct depuis le renderer).

## Open questions

- Le push/PR remplace-t-il l'intégration locale (`cherryPickIntoMain` vers `main` local) ou s'y ajoute-t-il après coup ?
- Comment le Project Workspace Selector actuel (un seul dossier local à la fois) coexiste-t-il avec la notion de "repository GitHub distant" ?
- Quelle granularité de scopes OAuth minimaux (repo unique vs. organisation entière) ?
- Le statut CI est-il simplement affiché (lecture seule) ou influence-t-il une décision automatique (ex. bloquer une intégration si la CI est rouge) ?

Aucune de ces questions n'a de réponse actée. Ne pas commencer l'implémentation sans instruction explicite et sans avoir tranché ces points.
