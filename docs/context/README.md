# Agent Dashboard — mémoire technique du projet

Ce dossier (`docs/context/`) est une mémoire technique persistante du projet, destinée à être lue **au début de chaque nouvelle session** par un agent IA (Claude Code, Codex, ChatGPT, ou tout futur agent) travaillant sur ce repository — pour éviter de repartir de zéro à chaque fois qu'une conversation perd son contexte.

## Qu'est-ce qu'Agent Dashboard ?

Un dashboard local (Electron + serveur Express/WebSocket) qui pilote **Claude Code** et **Codex CLI** en sous-processus, sur le compte abonnement de l'utilisateur (pas de clé API), dans un dossier de projet choisi. Il propose plusieurs modes d'usage :

- **Chat** : conversation directe avec Claude ou Codex.
- **Classic Orchestration** (mode maître/esclave) : un agent planifie, l'autre exécute séquentiellement.
- **Team mode** (mode Équipe) : un ou plusieurs agents dynamiquement proposés, exécutant un graphe de tâches en parallèle, avec QA, remédiation automatique, isolation Git par worktree, et intégration Git contrôlée du résultat vers la branche principale.

Voir [`ARCHITECTURE.md`](./ARCHITECTURE.md) pour le détail des couches, et `features/` pour chaque fonctionnalité individuellement.

## Quels fichiers lire en premier

1. **[`CURRENT_STATE.md`](./CURRENT_STATE.md)** — l'état exact du projet à l'instant présent : checkpoint Git, ce qui est terminé, ce qui est en cours, le prochain pas exact. **C'est le fichier le plus important — lis-le en premier, toujours.**
2. La documentation de la fonctionnalité que tu vas modifier (`features/*.md` ou `ui/*.md`).
3. Le code source réel des fichiers concernés — cette documentation résume et explique, elle ne remplace jamais la lecture du code.

## Où trouver quoi

| Besoin | Fichier |
|---|---|
| État actuel, checkpoint, prochaine étape | [`CURRENT_STATE.md`](./CURRENT_STATE.md) |
| Architecture des couches (Electron → serveur → orchestration → CLI, isolation Git) | [`ARCHITECTURE.md`](./ARCHITECTURE.md) |
| Décisions architecturales importantes et leur raison d'être | [`DECISIONS.md`](./DECISIONS.md) |
| Ce qui est fait / en cours / prévu / à l'état d'idée | [`ROADMAP.md`](./ROADMAP.md) |
| Bugs connus, limitations | [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md) |
| Modèle de sécurité (CSRF, binding réseau, sandboxes CLI, chemins non fiables) | [`SECURITY.md`](./SECURITY.md) |
| Une fonctionnalité précise (mode Équipe, worktrees Git, failover provider, templates, reports...) | `features/*.md` |
| Une vue ou un contrôle précis de l'interface | `ui/*.md` |
| Une idée future non implémentée (GitHub Integration, etc.) | `future/*.md` |

### Index des fonctionnalités (`features/`)

- [`features/classic-orchestration.md`](./features/classic-orchestration.md) — mode maître/esclave (le mode historique).
- [`features/chat.md`](./features/chat.md) — conversation directe avec un agent.
- [`features/team-orchestration.md`](./features/team-orchestration.md) — cœur du mode Équipe : agents, tâches, dispatcher, QA, remédiation.
- [`features/agents.md`](./features/agents.md) — modèle Agent (rôle, permissions, provider) et sa différence avec un provider.
- [`features/git-worktrees.md`](./features/git-worktrees.md) — isolation Git par worktree et intégration Git contrôlée (P1.5A→C2).
- [`features/provider-failover.md`](./features/provider-failover.md) — bascule automatique Claude ↔ Codex sur incident structurel.
- [`features/human-review.md`](./features/human-review.md) — cycle de vie `needs_human_review`, reprise, retry.
- [`features/templates.md`](./features/templates.md) — catalogue de templates Équipe (V1).
- [`features/reports.md`](./features/reports.md) — Reports V1 (lecture seule, DTO normalisé).
- [`features/history.md`](./features/history.md) — historique des runs terminés.

### Index de l'interface (`ui/`)

- [`ui/navigation.md`](./ui/navigation.md) — sidebar, topbar, vues, sélecteur de langue.
- [`ui/team-view.md`](./ui/team-view.md) — vue Team : composer, proposition, Task Board (Board/List/Dependencies), Run Panel.
- [`ui/reports-view.md`](./ui/reports-view.md) — vue Reports.
- [`ui/providers-accounts.md`](./ui/providers-accounts.md) — vue Providers : connexion, pause, stop, STOP ALL.
- [`ui/settings.md`](./ui/settings.md) — vue Settings : dossier de projet, langue, usage tokens.
- [`ui/i18n.md`](./ui/i18n.md) — système de traduction (FR/EN/HE, RTL).

### Index du futur (`future/`)

- [`future/github-integration.md`](./future/github-integration.md) — **PLANNED — NOT IMPLEMENTED.**
- [`future/ideas.md`](./future/ideas.md) — idées non conçues (Provider Registry, contrat partagé, etc.), explicitement au stade « Idea ».

## Instructions for AI agents

Before modifying Agent Dashboard:

1. Read [`CURRENT_STATE.md`](./CURRENT_STATE.md).
2. Read the documentation for the feature being modified (`features/*.md` or `ui/*.md`).
3. Inspect the actual source code — this documentation summarizes and explains, it never replaces reading the code.
4. Treat source code and tests as the final source of truth. If this documentation and the code disagree, the code is right and this documentation is stale — fix the documentation, not your understanding.
5. Never assume a roadmap feature already exists. Check [`ROADMAP.md`](./ROADMAP.md)'s `DONE` section, not just its existence in `IDEAS`/`LATER`.
6. Never silently change an architectural decision recorded in [`DECISIONS.md`](./DECISIONS.md). If you believe one should change, say so explicitly and update the file — don't just diverge from it in code.
7. Update the relevant context documentation when a feature changes.

## Règle de maintenance

- Tout changement significatif d'une fonctionnalité doit mettre à jour le document de contexte correspondant (`features/*.md` ou `ui/*.md`).
- Tout changement architectural doit mettre à jour [`ARCHITECTURE.md`](./ARCHITECTURE.md) et/ou [`DECISIONS.md`](./DECISIONS.md).
- Toute fin de jalon (milestone) doit mettre à jour [`CURRENT_STATE.md`](./CURRENT_STATE.md) et [`ROADMAP.md`](./ROADMAP.md).
- Tout bug important découvert doit mettre à jour [`KNOWN_ISSUES.md`](./KNOWN_ISSUES.md).

Mais : **cette documentation ne remplace jamais la vérification du code source et des tests.** Elle décrit un état constaté à un instant donné ; en cas de doute ou de divergence apparente, le code et `npm test` font foi.
