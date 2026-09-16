# Security

Modèle de sécurité réel, tel qu'implémenté dans `server.js` et `orchestrator/*.js`. Ce document décrit des contrôles **existants et vérifiés dans le code** — toute affirmation ici est vérifiable par grep/lecture directe, jamais une intention.

## Contexte : ce que cette app expose intrinsèquement

Agent Dashboard permet à des CLI (Claude Code, Codex) d'exécuter des commandes shell (permission `Bash`) et d'écrire des fichiers dans un dossier de projet choisi par l'utilisateur. Ce n'est **pas** un bac à sable isolé — un agent avec permission `Bash`/`Write` a, dans les faits, un contrôle proche de celui de l'utilisateur sur ce dossier (et, pour Codex, sur le dossier de travail via son sandbox `workspace-write`). Le modèle de sécurité de l'app porte donc sur : qui peut déclencher ces exécutions, avec quelles permissions, et jamais sur l'isolation du contenu produit par les agents eux-mêmes.

## Binding réseau : `127.0.0.1` uniquement

`server.js` : `server.listen(PORT, "127.0.0.1", ...)`. Sans cet hôte explicite, Node écoute par défaut sur toutes les interfaces (`0.0.0.0`), ce qui exposerait un contrôle shell complet à tout appareil du même réseau (wifi partagé, réseau d'entreprise). Voir [`DECISIONS.md`](./DECISIONS.md).

## Protection CSRF : vérification de l'en-tête `Origin`

```js
app.use("/api", (req, res, next) => {
  const origin = req.get("origin");
  if (origin && !ALLOWED_ORIGINS.has(origin)) return res.status(403).json(...);
  next();
});
```

`ALLOWED_ORIGINS = {http://localhost:4173, http://127.0.0.1:4173}`. N'importe quel onglet ouvert dans le même navigateur pourrait autrement envoyer une requête POST vers `/api/orchestrate` ou `/api/chat` avec un prompt Bash arbitraire, à l'insu de l'utilisateur — un port TCP local n'est pas isolé du reste du navigateur.

## Aucune clé API stockée ni utilisée

Les deux CLI restent authentifiés avec le compte abonnement de l'utilisateur (`claude.ai` / ChatGPT), jamais `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`. Le seul secret persisté par l'app elle-même est un jeton Claude récupéré via la connexion in-app (`~/.agent-dashboard/claude-token.txt`), écrit uniquement après une connexion explicite de l'utilisateur.

## Exécution des CLI : `spawn` structuré, jamais de shell

`cross-spawn` est utilisé partout où un processus `claude`/`codex`/`git` est lancé — jamais `child_process.exec()`, jamais `shell: true`, jamais de concaténation de chaîne de commande. Sur Windows, `claude`/`codex` sont des scripts `.cmd` dont le découpage d'arguments par `cmd.exe` est notoirement peu fiable à reproduire manuellement ; `cross-spawn` gère cela sans jamais construire une chaîne shell.

Même discipline absolue dans `orchestrator/worktreeService.js` pour Git : `runGit(args)` → `spawn("git", [...tableau...], { shell: false })`, sans exception (voir [`DECISIONS.md`](./DECISIONS.md)).

## Protection contre la pollution de prototype

```js
function isValidAgent(agent) {
  return agent === "claude" || agent === "codex";
}
```

Toute route qui utilise une valeur venue de la requête comme clé d'un objet littéral (`agentControl[agent]`, `chatHistory[agent]`...) valide d'abord avec cette liste explicite — jamais `if (!obj[agent])` seul, qui laisserait passer `agent: "__proto__"` (renvoie `Object.prototype`, une valeur "vraie") et permettrait de polluer le prototype global partagé par tout le process, ou de faire planter un handler async non protégé.

## Chemins de fichiers : jamais de confiance dans une entrée non fiable

- `orchestrator/fileLocks.js::resolveInsideProject` résout tout chemin relatif contre `projectDir` et rejette tout ce qui sortirait du dossier (même avec `..` ou un chemin absolu).
- `orchestrator/planValidator.js::looksLikeSafeRelativePath` rejette structurellement, **avant même de connaître `projectDir`**, tout chemin absolu ou contenant un segment `..` proposé par un plan LLM (agents, tâches, issues de QA).
- `orchestrator/worktreeService.js::isPathContained` fait une double vérification (textuelle puis via `realpathSync` du plus profond ancêtre existant) pour qu'un worktree ne puisse jamais s'échapper de `~/.agent-dashboard/worktrees/` — y compris via un lien symbolique/jonction Windows introduit après coup.
- `orchestrator/workspaceService.js::validateProjectPath` : un dossier de projet candidat (venu du dialogue natif Electron, d'une entrée manuelle, ou d'un "projet récent" stocké) doit être un chemin absolu, existant, et réellement un dossier — vérifié par `fs.statSync`, jamais supposé.

## Aucune donnée LLM n'influence un identifiant/chemin Git

Noms de branche, chemins de worktree : construits exclusivement depuis des UUID générés côté serveur (`crypto.randomUUID()`), jamais depuis le but, le titre de tâche, ou tout texte produit par un agent. Voir [`DECISIONS.md`](./DECISIONS.md) et l'en-tête de `worktreeService.js`.

## Permissions d'agent : jamais auto-attribuées par le LLM

`agentModel.sanitizePermissions` filtre toute liste de permissions proposée par le planificateur pour ne garder que des valeurs reconnues (`Read`/`Write`/`Edit`/`Bash`), avec repli sur les permissions par défaut du rôle si la liste est vide ou entièrement invalide. Un rôle inconnu retombe sur `Read` seul (le plus restrictif), jamais sur un accès large par défaut.

## Authentification locale : jumelage par code + cookie de session

`orchestrator/localAuth.js` : un navigateur externe (Chrome/Edge ouvrant `http://localhost:4173` manuellement) doit échanger un code de jumelage à usage unique (affiché au démarrage du serveur, valable 5 minutes, `POST /api/bootstrap/exchange`) contre un cookie de session (`agent_dashboard_session`, `HttpOnly`, `SameSite=Strict`, 32 octets aléatoires). Sans ce cookie valide, toute route `/api/*` sensible et toute mise à niveau WebSocket sont refusées (401), indépendamment du contrôle Host/Origin ci-dessus.

La fenêtre Electron officielle, elle, ne voit jamais cet écran : `server.js:createElectronSession()` est un point d'entrée **non-HTTP** — donc jamais joignable depuis une page web externe — appelé uniquement par `main.js`, qui pose directement un cookie de session valide avant `loadURL`. C'est la création de la session (in-process vs. HTTP) qui distingue la fenêtre officielle d'un navigateur externe, jamais un contournement des contrôles ci-dessus : le cookie obtenu est soumis aux mêmes vérifications Host/Origin/CSRF que n'importe quel autre.

L'app reste prévue pour tourner en local uniquement (README, section "Limites") — ne jamais l'exposer directement sur Internet, le binding `127.0.0.1` restant la première ligne de défense.

## État persisté restauré : jamais une autorité de confiance (SEC-P0.6)

Une valeur lue dans `~/.agent-dashboard/orchestrator-state.json` au redémarrage est une **claim**, jamais une preuve — que le fichier ait été corrompu ou délibérément trafiqué avec les mêmes privilèges que l'utilisateur.

- `orchestrator/stateValidator.js` valide l'état restauré **avant** toute reconciliation/planification (`teamService.js:init()`) : forme et enums connus (statuts, provider, permissions — jamais leur plafond, voir plus bas), graphe (IDs dupliqués, dépendances manquantes, cycles, propriété d'intégration croisée), et contexte projet (réutilise `projectContext`/SEC-P0.3, jamais une deuxième résolution). Un `schemaVersion` explicite distingue un format jamais vu (legacy) — validé avec la même rigueur, jamais une confiance implicite — d'un format courant. Toute incohérence met en quarantaine la plus petite unité concernée (`taskManager.forceFail`, `agentModel.disableAgent`, `escalateToHumanReview`) plutôt que de deviner une valeur ou de continuer silencieusement.
- `orchestrator/worktreeService.js::validateWorktreeTrust` est la frontière de confiance réelle d'un `task.worktreePath` restauré : distinct du dossier de projet (canonicalisé, résiste aux alias `..`/casse/jonction), confiné sous `~/.agent-dashboard/worktrees/`, réellement enregistré par Git pour **ce** dépôt, et sur la branche exacte attendue — une `branchName` absente/vide/espaces ne désactive **jamais** cette dernière vérification. Revalidée à chaque point où ce chemin pourrait devenir un `cwd` d'exécution ou une source de commit : avant dispatch (`prepareAndDispatchTask`), immédiatement avant le lancement réel de l'agent (`executeTask`, ferme la fenêtre entre les deux), et à l'intérieur même de `commitWorktreeChanges` avant tout `git add`/`git commit` — donc indépendamment sûre même appelée directement, sans dépendre de ce qu'un appelant a déjà vérifié.
- Aucune de ces deux protections ne dépend de l'autre : un état structurellement invalide qui échapperait à `stateValidator` (par exemple une tâche déjà `"completed"`, que `taskManager.forceFail` refuse par conception de retoucher) reste bloqué par `validateWorktreeTrust` au moment du commit/cherry-pick — jamais un seul point de défaillance.

## Erreurs internes jamais exposées au navigateur

`sendTeamError` (server.js) : une erreur "métier" connue (`err.apiCode`, posée explicitement par `teamService.js`) renvoie un code structuré. Toute autre exception (bug inattendu) ne renvoie **jamais** son message ni sa pile d'appel au client — seulement un code générique `INTERNAL_ERROR` — mais reste journalisée côté serveur (`console.error`, `logDebug`).

## Portée de ce document

Ce document couvre les contrôles applicatifs présents dans le code au 2026-09-16. Il ne couvre pas :

- La sécurité de la machine hôte elle-même (permissions OS, antivirus, etc.).
- La sécurité des CLI Claude Code / Codex eux-mêmes (hors périmètre de ce repository).
- Une éventuelle intégration GitHub future ([`future/github-integration.md`](./future/github-integration.md)) — **non implémentée**, donc aucune garantie de sécurité à documenter pour l'instant.
