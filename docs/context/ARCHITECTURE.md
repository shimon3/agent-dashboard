# Architecture

Décrit les couches réellement présentes dans le code, du processus Electron jusqu'à l'exécution CLI et l'intégration Git. Source : `main.js`, `preload.js`, `server.js`, `orchestrator/*.js`.

## Vue d'ensemble

```
Electron (main.js, preload.js)
    │  fenêtre native + IPC "workspace:pick-folder" (sélection de dossier NATIVE uniquement)
    ▼
server.js  (Express + WebSocket, port 4173, 127.0.0.1 uniquement)
    │  routes HTTP /api/*  +  broadcast() vers tous les clients WS
    ▼
orchestrator/teamService.js  ("Team Service")
    │  agents dynamiques, graphe de tâches, dispatcher, QA, remédiation, intégration Git
    ▼
orchestrator/taskManager.js  (machine à états des tâches — pure, sans I/O)
orchestrator/dispatcher.js   (ordonnancement par provider, concurrence configurable)
    ▼
runOnce()  (server.js)  →  executionOwnership.startExecution (orchestrator/executionOwnership.js)
    ▼
processTree.spawnTracked (orchestrator/processTree.js)  →  harnais PowerShell + Job Object Windows
    ▼
windowsJobLauncher.cs (lancement natif, atomique, voir "Ownership de process-tree" ci-dessous)
    ▼
Claude Code CLI  /  Codex CLI  (sous-processus, authentifiés par abonnement utilisateur)
```

En parallèle, une couche indépendante d'isolation Git :

```
orchestrator/worktreeService.js
    │  primitives Git structurées (jamais de shell string, jamais de concat)
    ▼
git worktree add  →  ~/.agent-dashboard/worktrees/<projectId>/<runShort>/<taskShort>/
    │  1 tâche mutative = 1 branche = 1 worktree
    ▼
commitWorktreeChanges → inspectMainIntegrationState → cherryPickIntoMain
    │  intégration CONTRÔLÉE (jamais automatique tant que non validée) vers le dépôt principal
    ▼
main (branche du dépôt de projet choisi par l'utilisateur)
```

`worktreeService.js` ne connaît ni Claude ni Codex ni `teamService` — c'est `teamService.js` qui les connecte (voir [`features/git-worktrees.md`](./features/git-worktrees.md)).

## `main.js` / `preload.js` — coquille Electron

- `main.js` démarre `server.js` en `require()` direct (même process Node) puis ouvre une `BrowserWindow` qui charge `http://localhost:4173`. Aucune logique métier ici.
- `preload.js` expose **un seul** pont IPC (`window.electronAPI.pickFolder()`, via `contextBridge`) — `contextIsolation: true`, `nodeIntegration: false`. Le chemin renvoyé par le dialogue natif n'est jamais traité comme fiable : c'est `POST /api/config` (→ `workspaceService.validateProjectPath`) qui valide réellement.
- La version web (navigateur, `npm start`) et la version Electron partagent **exactement** le même `server.js` et le même frontend `public/*` — aucune divergence de logique entre les deux.
- **Authentification automatique de la fenêtre Electron** (SEC-P1.6) : `main.js` appelle `server.js:createElectronSession()`, un hook **in-process, jamais une route HTTP** (donc jamais joignable depuis une page web externe), qui crée directement une session (`orchestrator/localAuth.js:createSession("electron")`) sans passer par le code de jumelage. Le cookie obtenu est posé via `session.defaultSession.cookies.set(...)` **avant** `loadURL` — la fenêtre officielle ne voit donc jamais l'écran de jumelage, alors qu'un navigateur externe (Chrome/Edge sur `http://localhost:4173`) reste soumis à `/api/bootstrap/exchange` comme avant : la distinction se fait à la création de la session (`clientType: "electron"` vs `"browser"`), jamais par un contournement des contrôles Host/Origin/CSRF/WebSocket, identiques pour les deux. Couvert par `test/localAuth.integration.test.js`.
- **Instance unique** : `app.requestSingleInstanceLock()` (tout en haut de `main.js`, avant tout `require("./server")`) empêche un second lancement de tenter un second `server.listen()` sur le même port ; `app.on("second-instance", ...)` ramène la fenêtre existante au premier plan.
- **Arrêt propre (SEC-P0.7)** : `app.on("before-quit", ...)` délègue à `orchestrator/shutdownCoordinator.js` (module unique, partagé avec le mode web/CLI — voir "Ownership de process-tree Windows" plus bas), qui appelle `server.js:stopAllChildren()` (même ownership trackée que `POST /api/stop-all`) et **attend un résultat VÉRIFIÉ**, borné par un délai explicite, avant de fermer le serveur puis de laisser Electron quitter réellement — jamais une simple demande d'arrêt non confirmée.
- `server.js` écoute désormais aussi l'événement `error` de l'objet `server` (ex. `EADDRINUSE`) et transforme cette erreur en rejet de `serverReady` plutôt qu'en exception non interceptée qui plantait tout le process Electron.

## `server.js` — couche HTTP/WebSocket

Rôle : traduire HTTP/WS ↔ appels aux modules `orchestrator/*`, tenir l'état global partagé (projet actif, verrous `busy`/`currentChild`/`stopRequested`, historique de chat, debug log), et posséder `runOnce()` — le seul point qui lance réellement un sous-processus `claude`/`codex`.

Points clés :

- **`busy` / `currentChild` / `stopRequested`** (objets mutés en place, jamais réassignés) sont le verrou de concurrence PARTAGÉ entre le Chat, l'Orchestration Classique et le Team mode — c'est ce qui garantit qu'un agent Claude ne peut jamais tourner deux fois en même temps, quel que soit le mode qui l'utilise. `teamService` les reçoit par référence à sa création (`createTeamService({..., busy, currentChild, stopRequested})`).
- **`runOnce(cliAgent, prompt, tools, continueSession, options)`** : prépare la commande `claude -p ...` / `codex exec ...` puis délègue tout le cycle de vie du sous-processus à `orchestrator/executionOwnership.js` (jamais un `spawn()`/`cross-spawn` direct sur le CLI cible — voir "Ownership de process-tree" ci-dessous), avec `options.cwd` optionnel (voir `worktreeService.resolveExecutionDir`) — c'est ce paramètre qui permet à `teamService` d'exécuter une tâche dans un worktree isolé plutôt que dans `projectDir`.
- **Deux CLI, deux comportements de prompt, aucun des deux en argument de ligne de commande (SEC-P0.7)** : Claude reçoit un fichier temporaire relu par son outil `Read` (`writePromptFile`) ; Codex reçoit le marqueur littéral `"-"` en argument et lit son prompt réel sur STDIN — le fichier temporaire est alors ouvert directement comme `hStdInput` du processus tracké (`stdinFilePath`, voir "Ownership de process-tree"), jamais placé dans l'argv. Ce choix (plutôt que la même approche `Read` que Claude) existe parce que la lecture de fichier de Codex passe par une vraie commande shell, que certains environnements sandboxés bloquent.
- **`checkClaudeAuth()` / `checkCodexAuth()`** interrogent réellement `claude auth status --json` / `codex login status` (avec repli sur la présence d'un fichier d'identifiants), jamais une simple supposition — mis en cache 3s, `force=true` pour une sonde fraîche (utilisé par le failover provider, voir [`features/provider-failover.md`](./features/provider-failover.md)).
- **CSRF / sécurité réseau** : voir [`SECURITY.md`](./SECURITY.md).

## `orchestrator/teamService.js` — Team Service

Le module central du mode Équipe (2000+ lignes). Reçoit toutes ses dépendances externes par injection (`createTeamService(deps)`) — `getProjectDir`, `runOnce`, `checkClaudeAuth`/`checkCodexAuth`, `busy`/`currentChild`/`stopRequested`, `broadcast`, `logDebug`, `scanUsage`/`getUsageSnapshot`, et `worktreeService` (le vrai module en production, un faux objet dans la plupart des tests P0-P1.4).

Responsabilités : validation de plan (délègue à `planValidator`), création d'agents (délègue à `agentModel`), machine à états des tâches (délègue à `taskManager`), ordonnancement (délègue à `dispatcher`), verrouillage de fichiers (délègue à `fileLocks`), journal d'événements (délègue à `decisions`), persistance (délègue à `persistence`), isolation et intégration Git (délègue à `worktreeService`).

Il ne connaît **jamais** Express/HTTP/WebSocket directement — `server.js` est le seul pont.

## `orchestrator/taskManager.js` — machine à états, pure

Aucun I/O, aucun appel réseau. Définit :
- `task.status` : `pending → ready → working → (review) → completed` ou `failed`/`blocked` (voir `TRANSITIONS`).
- `task.integrationStatus` : machine **parallèle**, jamais fusionnée avec `task.status` (voir [`features/git-worktrees.md`](./features/git-worktrees.md)).
- `task.taskType` : `create`/`modify` (mutatif, exige un changement réel de fichier) vs `verify`/`command` (QA, aucun changement de fichier requis).

## `orchestrator/dispatcher.js` — ordonnancement

File FIFO par provider (`claude`/`codex`), concurrence 1 par défaut chacun (configurable), consulte `isProviderBusy` (branché sur `busy.*` de `server.js`) avant de démarrer un job. Claude et Codex tournent en parallèle l'un de l'autre ; au sein d'un même provider, un seul agent à la fois.

## Ownership de process-tree Windows (SEC-P0.7)

Couche qui remplace le `spawn()` direct historique pour tout lancement réel de `claude`/`codex` — `orchestrator/executionOwnership.js` (état) + `orchestrator/processTree.js` (primitive Windows) + `orchestrator/windowsJobLauncher.cs` (lancement natif compilé à la volée par un harnais PowerShell). Isolée : `processTree.js` ne connaît ni `runOnce`, ni `server.js`, ni `teamService.js`.

- **Lancement atomique** : `CreateProcessW(CREATE_SUSPENDED)` avec `PROC_THREAD_ATTRIBUTE_JOB_LIST` posé *avant* la création (le processus appartient au Job Object dès sa création, jamais un `AssignProcessToJobObject` après coup) → `IsProcessInJob` revérifie l'appartenance côté OS → seulement alors `ResumeThread`. Aucun chemin ne peut faire exécuter du code utilisateur avant l'appartenance au Job.
- **Arrêt** : `TerminateJobObject` sur le handle du Job de cette exécution est l'**unique** mécanisme de terminaison — jamais par PID nu, jamais par nom d'exécutable, jamais un `taskkill`/`Stop-Process`/WMIC générique. Les PID ne servent qu'à *vérifier* un état, jamais à choisir une cible.
- **Ownership ambiguë (spawn douteux, timeout de réponse, harnais perdu)** : un timeout n'est jamais preuve que le processus n'a pas démarré (`stop_unconfirmed`, récupérable, retry sur la même ownership) ; seule la mort confirmée du harnais (événement `exit` réel) fait passer l'état à `ownership_lost` — terminal, fail-closed, jamais un repli par PID/nom, le provider reste verrouillé tant que la reconciliation n'a pas confirmé `not_started` ou une terminaison vérifiée.
- **Rétention terminale bornée** (Blocker #3) : une convergence SAFE (`state === "stopped"`) libère les références lourdes (callbacks, flux, handle du harnais) et ne garde qu'un tombstone léger, éliminé plus tard par une politique bornée (cardinalité/TTL) déclenchée uniquement à la création d'un nouveau tombstone — jamais un minuteur global. `ownership_lost` est structurellement exempté de cette éviction.
- **Prompt Codex jamais en argv (SEC-P0.7, voir plus haut)** : livré via un fichier temporaire ouvert comme `hStdInput` du processus tracké (`stdinFilePath`), jamais concaténé dans la ligne de commande d'un lanceur `.cmd/.bat` intermédiaire.
- **Arrêt applicatif (Electron et web/CLI)** : `orchestrator/shutdownCoordinator.js`, un module unique partagé par `main.js` (`before-quit`) et `server.js` (`SIGINT`/`SIGTERM`) — arrêt VÉRIFIÉ (Stop-All réel via cette même ownership), borné par un délai explicite, jamais une affirmation trompeuse que "tout est arrêté" si une ownership reste non résolue.

## Agent ≠ Provider

- **Provider** = le CLI réellement exécuté : `"claude"` ou `"codex"` (`orchestrator/agentModel.js:PROVIDERS`). Deux valeurs possibles, point final.
- **Agent** = un rôle logique dans une équipe (`backend`, `qa`, `security-reviewer`...), avec ses propres permissions (`ROLE_PERMISSIONS`) et son provider assigné. **Plusieurs agents peuvent partager le même provider** (ex : deux agents `codex` différents dans la même équipe) ; à l'inverse un agent peut basculer de provider en cours de route (voir [`features/provider-failover.md`](./features/provider-failover.md)), sans changer d'identité d'agent.

## Classic Orchestration ≠ Team Mode

Deux modes distincts, **jamais fusionnés dans le code**, qui partagent uniquement `runOnce()` et le verrou `busy.*` :

| | Classic Orchestration | Team Mode |
|---|---|---|
| Agents | Exactement 2, fixes : "maître" et "esclave" | 1 à `maxAgents` (5 par défaut), proposés dynamiquement par un LLM planificateur |
| Planification | Une fois, au début, JSON `{"subtasks":[...]}` | Une fois, au début, plus riche (rôles, provider, dépendances, `taskType`, `acceptanceCriteria`) |
| Exécution | Séquentielle | Graphe de dépendances, parallélisable |
| Isolation Git | Aucune — exécute directement dans `projectDir` | Un worktree Git isolé par tâche mutative (voir [`features/git-worktrees.md`](./features/git-worktrees.md)) |
| QA / remédiation | Aucune — succès jugé sur le seul code de sortie | QA Guard 1/2, cycles de remédiation automatiques (voir [`features/team-orchestration.md`](./features/team-orchestration.md)) |
| État | En mémoire uniquement (`orchestration` dans `server.js`), perdu au redémarrage | Persisté sur disque (`orchestrator/persistence.js`), reconcilié au redémarrage |
| Fichier principal | `server.js` (`runOrchestration`) | `orchestrator/teamService.js` |
| Code source | `server.js` uniquement — **jamais touché par les phases P1.5A→C2** | `orchestrator/*.js` |

Le README racine ([`../../README.md`](../../README.md), à la racine du repo — pas ce dossier `docs/context/`) décrit **uniquement** Classic Orchestration et le Chat — il ne mentionne pas encore le mode Équipe, qui est une couche additive plus récente. Ne pas se fier à ce README pour comprendre le mode Équipe.

## Isolation Git par worktree → intégration contrôlée

Voir [`features/git-worktrees.md`](./features/git-worktrees.md) pour le détail complet. Résumé architectural :

```
tâche mutative (create/modify)
    ↓  prepareAndDispatchTask (teamService.js)
worktree isolé créé (worktreeService.createWorktree)
    ↓
exécution agent (cwd = worktree, jamais projectDir)
    ↓
QA/validation (si prévue par le plan — emprunte le MÊME worktree, ne le possède jamais)
    ↓  attemptIntegrations (teamService.js), sous verrou par projectId
commitWorktreeChanges → inspectMainIntegrationState → cherryPickIntoMain
    ↓
integrationStatus = integrated  (persisté AVANT tout déblocage de dépendance)
    ↓
tâches dépendantes débloquées, leur PROPRE worktree créé depuis le NOUVEAU HEAD
```

Aucune commande Git destructive n'est jamais automatisée (`reset --hard`, `clean -fd`, `stash`, `merge`/`rebase` implicite) — voir [`DECISIONS.md`](./DECISIONS.md).

## Persistance

| Donnée | Fichier | Module |
|---|---|---|
| Projet actif + projets récents | `~/.agent-dashboard/workspace-state.json` | `orchestrator/workspaceService.js` |
| Agents/tâches/runs/décisions (mode Équipe) | `~/.agent-dashboard/orchestrator-state.json` | `orchestrator/persistence.js` |
| Consommation de tokens cumulée | `~/.agent-dashboard/usage-state.json` | `usage-tracker.js` (racine, hors `orchestrator/`) |
| Continuité de session (`--continue`/`resume`) | `~/.agent-dashboard/session-state.json` | `server.js` |
| Jeton Claude récupéré depuis l'app | `~/.agent-dashboard/claude-token.txt` | `server.js` |
| Worktrees Git isolés | `~/.agent-dashboard/worktrees/<projectId>/<runShort>/<taskShort>/` | `orchestrator/worktreeService.js` |

Écriture atomique (fichier temporaire + `rename`) pour `workspace-state.json` et `orchestrator-state.json` — un crash pendant l'écriture ne corrompt jamais l'état persisté (voir `orchestrator/persistence.js`).

**Validation au redémarrage (SEC-P0.6)** : `orchestrator-state.json` porte un `schemaVersion` explicite ; `teamService.js:init()` fait valider intégralement l'état rechargé par `orchestrator/stateValidator.js` (forme, enums, graphe de dépendances/propriété, contexte projet) **avant** toute reconciliation ou planification — jamais une confiance implicite dans un fichier qui a pu être corrompu ou trafiqué avec les mêmes privilèges que l'utilisateur. Un `task.worktreePath` restauré n'est, lui, jamais une autorité : `worktreeService.js:validateWorktreeTrust` le revalide contre l'état réel du filesystem/Git à chaque point où il pourrait devenir un `cwd` d'exécution ou une source de commit (dispatch, exécution, et à l'intérieur même de `commitWorktreeChanges` avant tout `git add`/`git commit`) — voir [`SECURITY.md`](./SECURITY.md) pour le détail.

## Frontend (`public/`)

`index.html` (structure + traductions statiques `data-i18n`), `app.js` (~3300 lignes — état, rendu, WebSocket, appels API), `i18n.js` (dictionnaires FR/EN/HE + RTL), `style.css`. Aucun framework — JS vanilla. Toute mise à jour d'état Team (`team-status`, `task-update`, `agent-update`, `decision`, `stop-all`) déclenche un **re-fetch complet** de `GET /api/team/state` côté client plutôt qu'un patch fin (choix délibéré, voir commentaire `app.js` ~ligne 561). Voir [`ui/navigation.md`](./ui/navigation.md) pour le détail des vues.

## Ce que cette couche NE fait PAS (au 2026-09-15)

- Aucune intégration GitHub réelle (push, PR, clone) — voir [`future/github-integration.md`](./future/github-integration.md).
- Aucune reprise de session CLI par agent via id — `orchestrator/sessionIds.js` existe et est testé mais n'est **pas câblé** dans `teamService.js` (dette technique notée dans le code lui-même).
- Aucun registre de providers au-delà de la liste statique `["claude","codex"]` — voir [`future/ideas.md`](./future/ideas.md).
