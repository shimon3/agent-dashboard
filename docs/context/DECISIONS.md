# Decisions

Décisions architecturales réellement confirmées par le code et son historique (`git log`, commentaires source). Chaque entrée : la décision, pourquoi, et son statut.

---

### 1 tâche mutative = 1 worktree Git = 1 branche

**Decision:** Chaque tâche `create`/`modify` d'un run Équipe obtient son propre `git worktree` et sa propre branche (`agent-dashboard/<runShort>/<taskShort>`), jamais partagé avec une autre tâche mutative.

**Reason:** Empêcher deux agents concurrents de modifier le même arbre de travail (conflits d'édition silencieux), et permettre une validation/intégration indépendante par tâche. Une tâche de vérification (`verify`/`command`) qui dépend d'exactement une tâche mutative isolée **emprunte** ce même worktree (jamais une copie) pour voir réellement son résultat.

**Status:** accepted. Implémenté P1.5A/B (`orchestrator/worktreeService.js`, `teamService.prepareAndDispatchTask`).

---

### Aucune commande Git destructive automatisée

**Decision:** Aucun `reset --hard`, `clean -fd`, `stash`, `merge`/`rebase` implicite n'est jamais exécuté automatiquement. Le seul mécanisme de récupération après un conflit de cherry-pick est `git cherry-pick --abort`, exécuté puis **vérifié** (HEAD restauré, dépôt propre, aucun `CHERRY_PICK_HEAD` résiduel) avant d'être considéré réussi.

**Reason:** Une opération destructive automatique sur le dossier de projet réel de l'utilisateur (pas un bac à sable) est un risque de perte de données inacceptable pour un outil qui manipule du code source personnel/professionnel. Toute situation ambiguë doit être remontée à un humain (`needs_human_review`), jamais résolue par une supposition.

**Status:** accepted. Vérifié explicitement par audit de code (recherche de `reset --hard`/`clean -fd`/`stash`/`merge` dans le diff) à chaque phase P1.5.

---

### Un worktree n'est supprimé automatiquement qu'après intégration vérifiée d'un run réussi

**Decision (2026-12-02, remplace "jamais supprimé automatiquement") :** à la fin d'un run Équipe `done`, `teamService.cleanupIntegratedWorktrees` supprime le DOSSIER de chaque worktree dont au moins une tâche est `integrated` et aucune tâche n'a un autre statut d'intégration que `integrated`/`none`. Passe par `worktreeService.removeWorktree` (confinement, worktree enregistré, garde d'attributs, `git worktree remove` **sans `--force`**). La branche est **conservée**. Runs `failed`/`stopped`/revue humaine : jamais nettoyés. Actif en production via `server.js` ; `AGENT_DASHBOARD_KEEP_WORKTREES=1` le désactive ; désactivé par défaut dans les deps de `createTeamService` (tests).

**Reason:** le contenu d'un worktree intégré est déjà dans le dépôt principal ET sur sa branche ; Git refuse de supprimer un worktree contenant des modifications non commitées. Aucun travail ne peut donc être perdu, et l'accumulation disque sous `~/.agent-dashboard/worktrees/` cesse pour le cas nominal.

**Status:** accepted.

---

### Une tâche de remédiation ne devient jamais une seconde unité d'intégration Git indépendante

**Decision:** Quand une QA échoue et qu'une tâche de correction est créée pour un worktree déjà existant, cette tâche de correction pointe explicitement (`integrationOwnerTaskId`) vers la tâche mutative originale ("racine"). Seule la racine porte `integrationStatus`/`integratedCommit` ; une tâche de correction garde `integrationStatus: "none"` pour toute sa vie.

**Reason:** Bug découvert et corrigé en session P1.5C2 (voir [`CURRENT_STATE.md`](./CURRENT_STATE.md) → "Important discoveries") : sans cette relation explicite, le commit final était correct (contenait bien l'état combiné original+corrections, grâce à `git add -A` sur le worktree partagé), mais la tâche originale — celle que le graphe de dépendances référence réellement — restait indéfiniment `awaiting_integration`, bloquant tout downstream sans jamais escalader.

**Status:** accepted. Implémenté et testé (`orchestrator/teamService.js::resolveIntegrationOwner`, `findLatestIntegrationUnitMember`), commit `64704f2`.

---

### L'intégration est sérialisée par `projectId`, jamais par run/tâche/provider

**Decision:** Un seul verrou par projet (`withIntegrationLock`, chaîne de promesses), jamais par run ni par provider.

**Reason:** Deux tâches qui terminent simultanément (même run, ou en théorie deux runs sur le même projet) ne doivent jamais exécuter deux `cherry-pick` concurrents vers le même dépôt principal — un seul dépôt Git principal existe par projet, indépendamment du nombre de runs/tâches en vol.

**Status:** accepted. Note : le Workspace Selector interdit déjà deux runs actifs simultanés sur un même projet (`workspaceService.isProjectSwitchBlocked`), donc ce scénario ne se produit pas en pratique aujourd'hui — le verrou reste néanmoins architecturalement correct et testé pour le cas où deux tâches du même run terminent en même temps.

---

### Un run n'est jamais conclu tant qu'une intégration légitime peut encore progresser

**Decision:** `maybeFinishRun` (teamService.js) refuse de conclure `done`/`failed` tant qu'une tâche `completed` a encore une intégration `awaiting_integration`/`integrating` en cours qui n'est pas définitivement écartée par un échec de QA.

**Reason:** Sans ce contrôle, un run pouvait conclure "done" avant même que l'intégration Git réelle (asynchrone, plusieurs sous-processus Git) n'ait commencé ou ne se termine — laissant du travail Git non conclu que plus personne ne surveille.

**Status:** accepted. Implémenté P1.5C2 (`hasPendingIntegration`).

---

### Aucun nom de branche/chemin de worktree dérivé d'un texte LLM

**Decision:** Les noms de branche et chemins de worktree sont construits **exclusivement** à partir d'UUID générés côté serveur (`runId`/`taskId`, `crypto.randomUUID()`), jamais du but, du titre de tâche, ou de tout texte produit par un LLM.

**Reason:** Un texte LLM n'est jamais une source fiable pour construire un chemin de fichier ou un identifiant Git (injection, traversal, collision). Défense en profondeur avec une revalidation stricte du format à chaque point d'usage.

**Status:** accepted. Voir l'en-tête de `orchestrator/worktreeService.js`.

---

### Toute commande Git est un `spawn` structuré, jamais un shell string

**Decision:** `runGit(args)` dans `worktreeService.js` appelle systématiquement `spawn("git", [...tableau...], { shell: false })` via `cross-spawn` — jamais `exec()`, jamais `shell: true`, jamais de concaténation de chaîne.

**Reason:** Élimine par construction toute injection de commande shell, même si un argument individuel venait à contenir des caractères spéciaux.

**Status:** accepted, invariant absolu — voir aussi [`SECURITY.md`](./SECURITY.md).

---

### Les permissions d'un agent viennent du rôle, jamais du texte libre du LLM

**Decision:** `agentModel.ROLE_PERMISSIONS` est une table statique (`architect`→Read seul, `backend`→Read/Write/Edit/Bash, etc.). Toute liste de permissions proposée par le planificateur LLM est filtrée par `sanitizePermissions` (ne garde que les valeurs reconnues) et retombe sur les permissions du rôle si la liste est vide/invalide.

**Reason:** Ne jamais faire confiance à un LLM pour s'auto-accorder des droits d'écriture/exécution shell.

**Status:** accepted.

---

### Un verdict de tâche (QA) doit être structuré, jamais déduit du texte libre ou du seul code de sortie

**Decision:** Une tâche `verify`/`command` doit se terminer par un bloc JSON `taskResult` structuré et validé (`planValidator.validateTaskResult`) pour être considérée comme ayant un verdict — un code de sortie 0 ne suffit jamais, une absence de bloc exploitable ne devient jamais un succès par défaut.

**Reason:** Un agent peut répondre normalement (exit 0) tout en concluant "échec" en prose ; chercher des mots-clés dans du texte libre est fragile et manipulable.

**Status:** accepted (QA Guard 1). Complété par QA Guard 2 (couverture des `acceptanceCriteria` posés par le planificateur, jamais choisis par le QA lui-même).

---

### Le serveur n'écoute que sur `127.0.0.1`

**Decision:** `server.listen(PORT, "127.0.0.1", ...)` — jamais `0.0.0.0` implicite.

**Reason:** L'app permet d'exécuter des commandes shell arbitraires (via les agents, permission `Bash`) et de choisir n'importe quel dossier du disque comme "projet" — une exposition réseau accidentelle donnerait un contrôle machine à tout appareil du même réseau.

**Status:** accepted. Voir [`SECURITY.md`](./SECURITY.md).
