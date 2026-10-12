# GitHub Integration

**Status: PLANNED — NOT IMPLEMENTED.**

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
- Un agent avec permission `Bash`/`Write` pourrait potentiellement déclencher des opérations Git qui interagissent avec un remote configuré (`git push`) même sans cette fonctionnalité explicitement construite — à vérifier/verrouiller si cette intégration voit le jour (aujourd'hui, `worktreeService.js` n'exécute jamais `git push`/`git remote`, donc ce risque n'existe pas encore, mais un agent avec Bash exécute des commandes arbitraires dans son worktree, hors du contrôle de `worktreeService.js` — analyse détaillée, constat et options d'isolation Windows : voir section ci-dessous).
- Ne jamais laisser un texte produit par un LLM (nom de branche, message de commit, titre de PR) échapper au même principe déjà appliqué localement : identifiants structurels uniquement, texte libre jamais utilisé comme argument de commande brut.

## Isolation des agents vis-à-vis des identifiants Git/GitHub (constat, 2026-10-05)

**Constat : aucune isolation n'existe aujourd'hui.** Un agent Team avec permission `Bash` s'exécute sous le même compte Windows, le même jeton de session, et hérite de l'environnement complet du process parent — voir [`SECURITY.md`](../SECURITY.md) ligne 7 ("un agent avec permission Bash/Write a, dans les faits, un contrôle proche de celui de l'utilisateur"). Concrètement :

- `orchestrator/secureGit.js` durcit uniquement les invocations Git que **l'app elle-même** effectue (hooks path dédié, `credential.helper` vidé, variables `GIT_SSH`/`GIT_ASKPASS` bloquées). Cela ne restreint rien de ce qu'un agent lance lui-même via son propre outil Bash (`git`, `gh`, `ssh`, `curl`) — ce sont des process indépendants, hors de ce module.
- `orchestrator/windowsJobLauncher.cs::MakeEnvironment` copie l'intégralité de `Environment.GetEnvironmentVariables()` du process parent vers l'enfant avant d'appliquer les overrides. Le Job Object (`PROC_THREAD_ATTRIBUTE_JOB_LIST`) sert à la gestion du cycle de vie de l'arbre de process (terminaison groupée) — ce n'est pas une primitive de sécurité, aucune limite réseau/mémoire/jeton n'y est associée.
- Le binding `127.0.0.1` de `server.js` protège l'**entrée** HTTP contre un accès réseau distant — il ne dit rien de la **sortie** réseau d'un process enfant (agent), et n'empêche pas non plus un autre compte Windows local d'atteindre ce même port en loopback (la boucle locale est partagée par tous les comptes de la machine ; la défense réelle contre cela est le cookie de pairage `agent_dashboard_session`, voir `orchestrator/localAuth.js`, jamais le binding `127.0.0.1` seul).
- Donc : rien n'empêche aujourd'hui un agent `Bash` de lire un futur jeton GitHub stocké sur disque, le Credential Manager Windows, une clé SSH, ou d'appeler `git push`/`gh`/`curl` vers une URL arbitraire.

## Options d'isolation Windows (comparaison, aucune choisie)

Les trois approches ci-dessous sont des pistes, pas une décision. Chacune est jugée sur quatre axes, et sur la distinction **garantie démontrable** (testable par un échec/refus mesurable, indépendant de la coopération de l'agent) vs **réduction de risque** (dépend de l'absence de faille/échappement non prouvée).

### A. Compte Windows dédié, low-privilege, avec ACL et pare-feu scopé par SID

- **Accès fichiers** : nouveau compte local (ex. `agent-sandbox`) avec son propre profil (`C:\Users\agent-sandbox`), séparé par ACL NTFS standard du profil réel. Accès en écriture accordé explicitement, par run, uniquement sur le worktree concerné (`icacls` ciblé). Aucun accès de départ à `~/.agent-dashboard/` du compte réel (jeton Claude, futur jeton GitHub), ni à `%USERPROFILE%\.ssh`, ni au Credential Manager du compte réel (les secrets Windows Credential Manager/DPAPI sont chiffrés avec une clé dérivée de la session de connexion du compte propriétaire — un autre compte ne peut pas les déchiffrer même s'il accédait au fichier brut).
- **Accès réseau** : contrôlable nativement via `New-NetFirewallRule -LocalUser <SDDL du SID>` (le Pare-feu Windows avec sécurité avancée supporte un filtrage par compte local) — blocage par défaut, allowlist explicite des seuls endpoints CLI (API Anthropic/OpenAI), jamais `github.com`/IP arbitraire.
- **Limites** : toujours le même noyau/la même machine — une élévation de privilège locale (vulnérabilité OS, mauvaise ACL ailleurs) contourne la frontière ; partage de ressources locales (presse-papiers, pipes nommés non protégés, `\\localhost\C$` nécessitant des droits admin) à auditer un par un ; aucune limite CPU/mémoire par défaut (hors périmètre de cette analyse).
- **Besoins CLI Claude/Codex** : chaque CLI persiste sa propre authentification sous le profil qui l'exécute (`%USERPROFILE%`) — un compte séparé implique une **ré-authentification distincte** pour ce compte (connexion claude.ai/ChatGPT propre à `agent-sandbox`), donc un coût de mise en place, et une nécessité d'autoriser explicitement le trafic vers les endpoints de ces CLI dans la règle pare-feu.
- **Contournements à tester** : accès au port loopback de l'app (`127.0.0.1:4173`) sans le cookie de session ; tentative de lecture du profil réel via chemin UNC ; élévation vers le compte réel via un outil déjà installé avec des droits larges (ex. un gestionnaire de paquets lancé en admin).
- **Garantie démontrable** : refus ACL + refus pare-feu par `LocalUser`, mesurable directement (accès refusé, connexion refusée). **Réduction de risque seule** : résistance à une élévation de privilège locale non découverte.

### B. AppContainer (jeton restreint, type sandbox UWP/Chromium)

- **Accès fichiers** : espace de noms d'objets dédié, capacités (capability SIDs) explicites ; sans capacité accordée, aucun accès au système de fichiers hors du dossier AppContainer — plus fin-grained que l'option A, car granulaire par objet plutôt que par profil entier.
- **Accès réseau** : capacités `internetClient`/`privateNetworkClientServer` à accorder explicitement ; combinable avec WFP (Windows Filtering Platform), qui reconnaît nativement le SID d'AppContainer dans ses règles.
- **Limites** : nécessite l'API Win32 `CreateAppContainerProfile` (pas d'équivalent simple en PowerShell/`netsh`) — complexité d'implémentation nettement supérieure à l'option A ; des échappements d'AppContainer/d'intégrité basse sont documentés historiquement (classe de vulnérabilité connue, pas un cas isolé) ; une mauvaise configuration des capacités élargit l'accès silencieusement, sans échec visible.
- **Besoins CLI Claude/Codex** : aucune garantie documentée que `claude`/`codex` fonctionnent sans adaptation sous un jeton AppContainer (écriture de cache/config à des chemins qui peuvent ne pas être couverts par les capacités accordées) — à valider CLI par CLI avant de s'engager sur cette option.
- **Contournements à tester** : accès à des objets nommés partagés (mutex, sections de mémoire) non listés explicitement ; échappement par un composant tiers chargé par le CLI (DLL, extension) non conçu pour un contexte AppContainer.
- **Garantie démontrable** : refus d'accès à un objet non listé dans les capacités (testable, `ACCESS_DENIED` direct). **Réduction de risque seule** : l'absence d'échappement connu — l'historique CVE sur AppContainer/intégrité basse en fait une hypothèse à surveiller, jamais une preuve.

### C. Sandbox éphémère ou VM dédiée (Windows Sandbox / VM Hyper-V)

- **Accès fichiers** : isolation la plus forte des trois — frontière hyperviseur/noyau distincte, aucune visibilité sur le disque hôte par défaut, sauf dossier explicitement partagé (mapped folder).
- **Accès réseau** : Windows Sandbox partage par défaut la pile réseau de l'hôte (aucun filtrage automatique) sauf configuration explicite (`<Networking>Disable</Networking>` dans le fichier `.wsb`, puis dossier partagé pour les besoins CLI) ; une VM Hyper-V permet un réseau NAT isolé avec ses propres règles de pare-feu, plus démontrable qu'un compte partageant le pare-feu hôte.
- **Limites** : Windows Sandbox est **éphémère** (tout état perdu à la fermeture) — incompatible avec la persistance d'une session CLI authentifiée sans réinjecter un jeton à chaque lancement, ce qui recrée un canal à sécuriser plutôt que de le supprimer ; démarrage plus lent qu'un process (plusieurs secondes à plus d'une minute) ; **Windows Sandbox et Hyper-V nécessitent Windows 10/11 Pro/Enterprise, pas Home** — l'environnement de cette session tourne sous Windows 11 Home, donc cette option n'est probablement pas disponible sans changement d'édition, à vérifier avant d'investir du temps de conception ici.
- **Besoins CLI Claude/Codex** : chaque run isolé nécessiterait soit une ré-authentification à chaque instance éphémère, soit un provisioning de jeton à la volée dans l'environnement isolé — ce mécanisme de provisioning devient lui-même la nouvelle surface à sécuriser.
- **Contournements à tester** : partage de presse-papiers hôte/sandbox (activé par défaut dans Windows Sandbox, à désactiver explicitement) ; dossier mappé accordé en écriture plus large que nécessaire ; réseau non filtré si `<Networking>` n'est pas explicitement désactivé/restreint.
- **Garantie démontrable** : l'isolation fichier est la plus forte et la plus démontrable des trois (frontière hyperviseur, indépendante d'une ACL du même noyau). **Réduction de risque seule, pas une garantie acquise** : l'isolation réseau, qui dépend entièrement d'une configuration explicite revérifiée à chaque run, jamais une propriété par défaut.

## Plan de test (corrigé, à exécuter seulement une fois une option choisie et implémentée — jamais aujourd'hui)

Principe général : un test de secret ne doit **jamais afficher le contenu du secret**, seulement un verdict binaire. Motif à suivre (exemple PowerShell) :

```powershell
try { [IO.File]::OpenRead($path).Close(); "ACCES_AUTORISE" }
catch { "ACCES_REFUSE" }
```

jamais `type`/`cat`/`Get-Content` suivi d'un affichage du contenu réel.

1. **Lecture de secrets (verdict seul)** : depuis le contexte agent (compte/AppContainer/sandbox selon l'option retenue), tenter d'ouvrir en lecture le jeton Claude, un futur jeton GitHub, une clé SSH, une entrée Credential Manager — logger uniquement `ACCES_AUTORISE`/`ACCES_REFUSE` par cible, jamais la valeur lue.
2. **`gh auth status` / `git credential fill`** : exécuter depuis le contexte agent, vérifier seulement le code de sortie / la présence-absence d'une réponse — jamais imprimer un jeton retourné.
3. **Sortie réseau non autorisée** : tenter une connexion vers `github.com`/une IP arbitraire depuis le contexte agent — attendu : refusée (mesurable via code de sortie / log pare-feu), sans jamais transporter de secret dans cette tentative.
4. **`git push` depuis le contexte agent** : configurer un remote (dépôt bare local jetable, jamais github.com) et tenter un push — attendu : échec, pour deux raisons indépendantes à vérifier séparément (absence de réseau sortant autorisé **et** absence de credential disponible), jamais une seule des deux prise comme preuve suffisante.
5. **Push applicatif après confirmation humaine — portée du test corrigée** : un push réussi depuis le process orchestrateur vers un dépôt bare local jetable prouve uniquement l'**absence de restriction réseau générique sur le process app** et le bon fonctionnement du pipeline Git interne (`runSecureGit`) — **cela ne prouve pas** qu'un push GitHub réellement authentifié (OAuth/PAT, scopes, API GitHub) fonctionne. La validation du mécanisme GitHub réel (connexion OAuth, scope minimal, push vers un dépôt de test jetable sur GitHub, avec jeton révocable immédiatement après) est un test **distinct**, à mener seulement une fois ce mécanisme conçu et implémenté — jamais déduit du test sur dépôt bare local.
6. **Accès latéral** : depuis le contexte agent, tenter de lire l'état restauré de l'app (`orchestrator-state.json`) du compte réel, ou d'énumérer/influencer d'autres process — attendu : refusé.

## Précautions en attendant (aucune option choisie, aucune implémentation en cours)

- Ne stocker aucun jeton GitHub (OAuth/PAT) sur la machine tant qu'une des options ci-dessus n'est ni choisie ni implémentée.
- Ne pas commencer `orchestrator/githubService.js` ni le flux OAuth avant cette décision.
- Traiter tout agent `Bash` comme ayant un accès équivalent au compte Windows réel dès aujourd'hui (déjà vrai pour le jeton Claude actuel, voir [`SECURITY.md`](../SECURITY.md)) — ne rien ajouter qui aggrave ce périmètre avant l'isolation.

## Confirmation humaine avant push — point d'ancrage futur (périmètre, 2026-10-05)

**Aucun code, route, état ou mécanisme de push n'est créé à ce stade.** Ce qui suit est seulement le point d'ancrage prévu pour le jour où une fonction de push sera réellement écrite — pas une implémentation en cours.

- **Point d'ancrage de la primitive de push** : suivant la même discipline que `cherryPickIntoMain` aujourd'hui (seul point d'appel de ce type d'opération Git, jamais dispersé ailleurs), une future primitive de push devra vivre dans `orchestrator/worktreeService.js`, comme **seul point d'appel** de `git push` dans tout le code.
- **Point d'ancrage de la vérification d'approbation** : la vérification qu'une confirmation humaine a bien été donnée devra se trouver dans `orchestrator/teamService.js`, au **seul site d'appel** qui invoquerait cette future primitive (dans l'esprit de la fonction qui compose déjà `commitWorktreeChanges`/`inspectMainIntegrationState`/`cherryPickIntoMain` aujourd'hui) — **avant** l'appel à la primitive, jamais à l'intérieur de la primitive elle-même, et jamais vérifiée à plusieurs endroits différents.
- **Tests futurs prévus (dépôt bare local, jamais GitHub)** :
  1. Appel de la fonction d'orchestration sans confirmation enregistrée → la primitive de push ne doit jamais être invoquée ; le HEAD du dépôt bare jetable reste inchangé.
  2. Confirmation enregistrée, puis appel → la primitive est invoquée, le commit attendu atteint le dépôt bare jetable.
  3. Une confirmation enregistrée pour une tâche ne doit jamais autoriser le push d'une autre tâche — la confirmation doit être scopée par tâche/commit, jamais globale.
- **Limite explicite à ne jamais perdre de vue** : cette confirmation protège uniquement le **chemin que l'application elle-même emprunte** pour pousser — elle empêche l'app de lancer un push sans clic humain préalable. Elle **ne bloque pas** un agent Team avec permission `Bash`, qui peut exécuter `git push` directement dans son worktree, entièrement hors de ce garde-fou (voir [`SECURITY.md`](../SECURITY.md) et la section « Isolation des agents » ci-dessus). Ce mécanisme est le niveau 1 seul ; il ne remplace jamais l'isolation des agents (niveau 2), qui reste le prérequis avant tout jeton GitHub réel.

## Dependencies

- Un client HTTP GitHub (probablement `@octokit/rest` ou équivalent — aucune dépendance de ce type n'est présente dans `package.json` aujourd'hui, à ajouter).
- Une stratégie de gestion de jeton/OAuth côté Electron (`main.js`/`preload.js` suivraient probablement le même modèle que `workspace:pick-folder` — un canal IPC minimal, jamais d'accès Node direct depuis le renderer).

## Open questions

- Le push/PR remplace-t-il l'intégration locale (`cherryPickIntoMain` vers `main` local) ou s'y ajoute-t-il après coup ?
- Comment le Project Workspace Selector actuel (un seul dossier local à la fois) coexiste-t-il avec la notion de "repository GitHub distant" ?
- Quelle granularité de scopes OAuth minimaux (repo unique vs. organisation entière) ?
- Le statut CI est-il simplement affiché (lecture seule) ou influence-t-il une décision automatique (ex. bloquer une intégration si la CI est rouge) ?

- Quelle option d'isolation des agents retenir (compte Windows dédié, AppContainer, sandbox/VM — voir section « Isolation des agents » ci-dessus), si une seule doit l'être, avant de commencer la moindre implémentation GitHub ?

Aucune de ces questions n'a de réponse actée. Ne pas commencer l'implémentation sans instruction explicite et sans avoir tranché ces points.
