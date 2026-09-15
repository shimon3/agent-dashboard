# Ideas

Idées discutées mais **non conçues, non planifiées formellement** — au stade le plus précoce (`Status: Idea`, pas même `Planned`). Objectif de ce fichier : qu'une idée évoquée aujourd'hui ne soit pas perdue dans six mois. Aucune de ces idées n'a de début d'implémentation dans le code.

---

## Provider Registry

**Status:** Idea

**Problem solved:** Aujourd'hui, `orchestrator/agentModel.js` définit `PROVIDERS = ["claude", "codex"]` comme une liste statique codée en dur, référencée directement dans de nombreux endroits (`isValidProvider`, `AGENT_COMMANDS` dans `server.js`, `checkClaudeAuth`/`checkCodexAuth` séparées, etc.). Ajouter un troisième provider CLI exigerait de modifier du code à plusieurs endroits distincts plutôt que d'enregistrer une nouvelle entrée.

**Expected UX:** Aucun changement visible pour l'utilisateur dans un premier temps — c'est une réorganisation interne. À terme, potentiellement un écran "Providers" permettant d'ajouter un CLI compatible sans toucher au code.

**Possible architecture:** Un registre (`orchestrator/providerRegistry.js`?) qui centraliserait, par provider : la commande à lancer, comment détecter l'authentification, les capacités de sandbox (voir `agentModel.resolveProviderCapabilities`, déjà un embryon de cette idée pour Codex), et le format de session. `server.js::AGENT_COMMANDS` et `agentModel.js::PROVIDERS`/`ROLE_PERMISSIONS` seraient les deux points d'entrée à unifier en premier.

**Security concerns:** Un provider tiers ajouté au registre exécute une commande shell (voir [`SECURITY.md`](../SECURITY.md)) — la même discipline `spawn` structuré, jamais de shell string, devrait s'appliquer à tout nouveau provider.

**Dependencies:** Aucune connue.

**Open questions:** Un provider tiers doit-il être un CLI local (comme aujourd'hui) ou pourrait-il être un provider API distant ? Cette distinction change radicalement le modèle de sécurité ("pas de clé API stockée" est un principe actuel fort, voir [`SECURITY.md`](../SECURITY.md)).

---

## Contrat de données partagé (shared contract)

**Status:** Idea

**Problem solved:** Les structures de données (Task, Agent, Run, Report DTO) sont aujourd'hui définies implicitement par le code JS (`taskManager.createTask`, `agentModel.createAgent`, `reportService.buildReportDTO`...), sans schéma formel partageable. Un outil externe (script, future intégration GitHub, éventuel client tiers) n'a aucune référence stable à consommer.

**Expected UX:** Aucun changement visible pour l'utilisateur — bénéfice pour l'intégration d'outils externes et la documentation automatique.

**Possible architecture:** Un schéma (JSON Schema, TypeScript types, ou simple documentation structurée) dérivé des formes réelles déjà produites par `taskManager.js`/`agentModel.js`/`reportService.js`, généré ou maintenu à côté du code plutôt qu'en remplacement.

**Security concerns:** Aucune connue à ce stade — purement documentaire/structurel.

**Dependencies:** Dépend du choix de format (JSON Schema n'a pas de dépendance runtime ; des types TypeScript impliqueraient d'introduire TypeScript dans un projet actuellement 100% JavaScript non typé).

**Open questions:** Cette idée a-t-elle un consommateur réel identifié aujourd'hui, ou est-elle purement préventive ? Sans consommateur concret, la valeur immédiate est faible face au coût de maintenance d'un schéma séparé du code.

---

## Nettoyage automatique des worktrees intégrés

**Status:** Idea

**Problem solved:** Aucun worktree n'est jamais supprimé automatiquement (décision assumée, voir [`DECISIONS.md`](../DECISIONS.md)) — ils s'accumulent indéfiniment sous `~/.agent-dashboard/worktrees/`.

**Expected UX:** Le disque ne grossit plus indéfiniment sans action de l'utilisateur.

**Possible architecture:** `orchestrator/worktreeService.js::removeWorktree` existe déjà et est testé — il manque uniquement la politique de déclenchement (quand est-il sûr de supprimer un worktree dont la tâche est `integrationStatus: "integrated"` ?) et son câblage dans `teamService.js`.

**Security concerns:** Ne jamais supprimer un worktree qui contient encore un état non intégré ou non confirmé — risque de perte de travail réel si la politique est trop agressive.

**Dependencies:** Aucune.

**Open questions:** Suppression immédiate après intégration, ou conservation pendant une durée/le temps du run, ou suppression manuelle uniquement (bouton explicite) ? Voir aussi [`ROADMAP.md`](../ROADMAP.md) (`NEXT`, suggéré pour P1.5D — non agréé).

---

## Reprise de session CLI par agent (au lieu de par dossier de projet)

**Status:** Idea (déjà partiellement construite, jamais câblée — voir [`KNOWN_ISSUES.md`](../KNOWN_ISSUES.md) ISSUE-004)

**Problem solved:** `orchestrator/sessionIds.js` existe et est testé pour permettre à chaque **agent** d'un run Équipe de reprendre sa propre session CLI (`--session-id`/`--resume` pour Claude, découverte du `session_id` pour Codex), plutôt que la continuité actuelle qui est scopée par **dossier de projet** (tous les agents Claude d'un même projet partagent la même notion de "dernière session").

**Expected UX:** Aucun changement visible — gain potentiel en cache de tokens (donc en coût), pas en fonctionnalité utilisateur directe.

**Possible architecture:** Déjà écrite dans `orchestrator/sessionIds.js` — il s'agirait de la brancher dans `teamService.js::buildTaskPrompt`/`executeTask`, en utilisant `agent.sessionKey`/`agent.sessionId` (déjà présents sur le modèle Agent, jamais renseignés en pratique aujourd'hui).

**Security concerns:** Aucune nouvelle — même modèle que la continuité actuelle.

**Dependencies:** Aucune nouvelle.

**Open questions:** Le gain réel (cache de tokens vs. contexte frais à chaque appel) n'a **jamais été mesuré** sur un cas réel — ne pas câbler par principe avant d'avoir cette mesure (note explicite dans le code source lui-même, `teamService.js`).
