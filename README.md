# Poste de commande — Claude Code + Codex CLI

Dashboard local qui te permet de piloter Claude Code et Codex CLI sur le meme dossier de projet, en deleguant des taches a l'un, a l'autre, ou aux deux en parallele — chacun connecte avec **ton compte** (abonnement claude.ai / ChatGPT), pas avec une cle API.

Deux facons equivalentes de l'utiliser — meme serveur, memes fonctionnalites (discussion, orchestration, tokens, connexion aux comptes) :
- **Dans le navigateur** (ce guide) : rien a installer a part Node.js, tu ouvres juste une page web locale. Ideal si l'installation de logiciels est restreinte (ex: poste de travail en entreprise).
- **En application de bureau (Electron)** : voir la section "Application Windows" plus bas, si tu veux une fenetre dediee plutot qu'un onglet de navigateur.

## Prerequis

1. **Node.js** 18+ installe sur ta machine.
2. **Claude Code** installe et connecte a ton compte :
   ```
   npm install -g @anthropic-ai/claude-code
   claude
   # /login -> choisis "Claude account with subscription"
   ```
3. **Codex CLI** installe et connecte a ton compte ChatGPT :
   ```
   npm install -g @openai/codex
   codex
   # suis le flux de connexion avec ton compte ChatGPT Plus/Pro/Team
   ```
4. Verifie qu'aucune variable `ANTHROPIC_API_KEY` ou `OPENAI_API_KEY` n'est definie dans ton shell (`echo $ANTHROPIC_API_KEY`), sinon les CLI basculeront sur la facturation API au lieu de ton abonnement.

## Installation du dashboard (mode navigateur — rien a installer d'autre)

```
cd agent-dashboard
npm install
npm start
```

Ouvre ensuite `http://localhost:4173` dans ton navigateur habituel (Chrome, Edge, Firefox...). Laisse la fenetre du terminal ouverte tant que tu utilises le dashboard — c'est elle qui fait tourner le serveur local ; ferme-la pour l'arreter.

Astuce si tu veux eviter de retaper `npm start` a chaque fois : cree un fichier `demarrer.bat` a cote de `package.json` avec ce contenu, puis double-clique dessus :
```
@echo off
npm start
pause
```

## Se connecter depuis l'application (sans terminal)

En haut de l'app, une barre "Comptes" avec un bouton "Se connecter" pour Claude et pour Codex. En cliquant :

- **Codex** : lance `codex login`, qui ouvre automatiquement ton navigateur sur la page ChatGPT (comportement natif de Codex CLI). Une fois connecte dans le navigateur, Codex enregistre lui-meme ses identifiants — rien d'autre a faire.
- **Claude** : lance `claude setup-token`, qui ouvre aussi automatiquement ton navigateur sur la page claude.ai. Une fois approuve, un jeton est imprime et l'app le recupere automatiquement (aucune saisie manuelle de ta part), puis le sauvegarde localement (`~/.agent-dashboard/claude-token.txt` — ou l'equivalent Windows `C:\Users\<toi>\.agent-dashboard\`) pour que la connexion survive aux redemarrages de l'app.

Le journal en bas de la barre "Comptes" affiche en direct ce que fait la commande, utile si le navigateur ne s'ouvre pas tout seul (tu peux alors copier l'URL affichee).

Si tu es deja connecte via un terminal precedemment (`claude` ou `codex` deja utilises et connectes sur cette machine), tu n'as rien a faire — l'app fonctionne directement, ces boutons ne sont utiles que pour une premiere connexion faite entierement depuis le dashboard.

## Discuter avec Claude ou Codex

En haut de l'app, un vrai fil de discussion — comme celui-ci avec Claude ou une conversation ChatGPT : tu ecris un message, tu appuies sur Entree (ou "Envoyer"), et l'agent te repond dans la bulle de gauche. Bascule entre "Claude" et "Codex" avec les deux boutons en haut du panneau : chacun garde son propre historique, independant de l'autre.

Chaque nouveau message est envoye avec les ~12 derniers echanges de ce fil comme contexte, pour que l'agent se souvienne de la conversation. L'historique est garde cote serveur (persiste tant que le serveur tourne, meme si tu recharges la page ; il est perdu si tu redemarres le serveur).

Cette discussion et l'orchestration automatique (plus bas) partagent les deux memes agents : si Claude est en train de repondre dans le chat ou en train de travailler dans une orchestration, il ne peut pas faire les deux en meme temps — tu auras un message d'erreur clair si tu sollicites un agent deja occupe.

## Utilisation — mode maitre / esclave

1. En haut, indique le **dossier de projet** partage (celui ou Claude et Codex vont tous les deux lire/ecrire), puis clique "Utiliser".
2. Ecris ton **objectif global** (ex: "construis le site vitrine avec la page d'accueil, un formulaire de contact et la base de donnees des demandes").
3. Choisis qui est le **maitre** : "Claude maitre" ou "Codex maitre". L'autre devient automatiquement l'esclave.
4. Clique "Lancer l'orchestration". Le deroule est automatique :
   - Le **maitre** decoupe l'objectif en 2 a 6 sous-taches concretes (affichees dans "Plan du maitre").
   - L'**esclave** execute chaque sous-tache l'une apres l'autre dans le dossier de projet ; sa console affiche sa sortie en direct, et chaque ligne du plan passe a "en cours" puis "termine".
   - Une fois toutes les sous-taches terminees, le **maitre** relit le dossier et redige un court compte-rendu ("Compte-rendu du maitre") : ce qui semble fait, ce qui manque.
5. En bas, le flux "Fichiers touches" montre en temps reel les fichiers crees/modifies, quel que soit l'agent qui les a touches.

## Economie de tokens : sessions continues

Chaque message de discussion (et chaque etape d'orchestration) n'envoie plus l'historique complet reconstruit en texte : a partir du 2e message pour un agent donne, l'app enchaine avec `--continue` (Claude) ou `resume --last` (Codex), qui font recharger l'historique par le CLI lui-meme, avec mise en cache efficace des tokens. Avant ce changement, chaque message repayait tout l'historique de la conversation en texte brut, ce qui faisait grimper le cout de facon cumulative — c'etait la cause principale d'une consommation de tokens qui semblait s'emballer.

Cette continuite est **scopee par dossier de projet** (comme le sont nativement `--continue`/`resume` chez les deux CLI) et persiste meme apres un redemarrage de l'app.

**Pour repartir sur une conversation neuve** avec un agent : re-clique sur "Utiliser" a cote du champ "Dossier de projet" (meme si tu ne changes pas le chemin) — ca reinitialise volontairement la continuite de session pour les deux agents.

**A savoir** : la discussion et l'orchestration automatique partagent la meme continuite de session par agent — si tu as discute avec Claude puis lances une orchestration avec Claude maitre, le maitre aura connaissance de la discussion precedente (generalement sans consequence, mais bon a savoir).

## Consommation de tokens en direct

Le panneau a droite affiche, pour Claude Code et Codex CLI, les tokens consommes depuis l'ouverture du dashboard : entree, sortie, cache — pas besoin de te reconnecter separement, le dashboard lit directement les journaux locaux que chaque CLI ecrit deja quand tu es connecte avec ton compte :

- Claude Code : `~/.claude/projects/**/*.jsonl`
- Codex CLI : `~/.codex/sessions/**/*.jsonl`

Ces compteurs comptent aussi bien l'usage lance depuis ce dashboard que celui d'une session `claude`/`codex` ouverte a cote dans un terminal, tant qu'elle tourne sur la meme machine.

Le bouton "Reinitialiser" remet les compteurs a zero (repart de la taille actuelle des journaux, sans toucher a tes vrais journaux).

**Limite a connaitre** : le format de ces fichiers `.jsonl` n'est pas documente officiellement par Anthropic ni OpenAI et peut varier selon la version installee des CLI. Le parsing dans `usage-tracker.js` (fonctions `scanClaude` et `scanCodex`) est ecrit pour rester silencieux plutot que planter s'il ne reconnait pas le format — donc si les compteurs restent a 0 alors que tu utilises activement les CLI, regarde le contenu reel d'un fichier recent (`tail -f ~/.claude/projects/*/*.jsonl` ou `~/.codex/sessions/.../*.jsonl`) et ajuste les noms de champs dans `usage-tracker.js` en consequence.

**Ces chiffres sont exacts, pas estimes** : ce sont les memes tokens que ceux comptes par les CLI elles-memes dans leurs propres journaux — pas une approximation. Le total est desormais **cumulatif et persistant** (sauvegarde dans `~/.agent-dashboard/usage-state.json`) : il ne repart plus de zero a chaque redemarrage de l'app comme dans une version precedente, ce qui pouvait donner une impression de chiffres incoherents. Seul le bouton "Reinitialiser" le remet a zero, explicitement.

**Ce que ces chiffres ne sont pas** : il n'existe pas, a ce jour, d'API officielle documentee pour recuperer le quota exact restant sur un abonnement Claude Pro/Max ou ChatGPT Plus personnel (ce que tu vois sur `claude.ai/settings/usage` ou dans les parametres ChatGPT). Ce dashboard compte donc les tokens reellement traites (aussi precis qu'un compteur peut l'etre), mais ne peut pas afficher "il te reste X% de ton forfait avant la prochaine fenetre de 5h" — cette information n'est disponible que dans l'interface officielle de chaque compte.

Si une sous-tache echoue (code de sortie non nul), l'orchestration s'arrete et l'erreur s'affiche — le plan garde la trace de ce qui a ete fait avant l'echec.

## Limites de cette version (MVP)

- Une seule orchestration a la fois : il faut attendre qu'elle se termine (ou echoue) avant d'en relancer une.
- Le maitre planifie une fois au debut et ne revoit son plan qu'a la toute fin (compte-rendu) ; il ne s'adapte pas encore sous-tache par sous-tache pendant l'execution.
- Le maitre doit repondre avec un JSON exploitable (`{"subtasks": [...]}`) pour que le plan soit reconnu ; si sa reponse contient trop de texte autour, l'extraction peut echouer et l'orchestration s'arrete avec une erreur.
- Le flag `--allowedTools` de Claude Code est fixe (`Read` pour le maitre, `Read,Write,Edit,Bash` pour l'esclave) — ajustable dans `server.js` (`AGENT_COMMANDS` et les appels a `runOnce`).
- Pas d'authentification sur le dashboard lui-meme : il est prevu pour tourner en local (`localhost`), ne l'expose pas directement sur internet.

## Historique et nettoyage (nouveau)

- **Historique des orchestrations classiques** : chaque orchestration maitre/esclave (plan, statut de chaque sous-tache, compte-rendu du maitre, erreur eventuelle) est enregistree dans `~/.agent-dashboard/classic-history.json` (100 dernieres) et visible dans la vue **Historique**, meme apres un redemarrage.
- **Nettoyage automatique des worktrees** (mode Equipe) : quand un run se termine avec succes, les worktrees dont le travail est deja integre dans ton depot sont supprimes (`git worktree remove`, jamais force : un worktree contenant du travail non commite est garde). Les branches sont conservees. Pour desactiver : variable d'environnement `AGENT_DASHBOARD_KEEP_WORKTREES=1`. Pour les anciens runs, un bouton "Nettoyer les worktrees integres" est disponible dans le detail du run (vue Historique).
- **Integration Git visible** : chaque carte du Task Board affiche l'etat d'integration de la tache (a integrer, integree, conflit, echec) et le message d'erreur, par exemple quand ton depot est sur la mauvaise branche.

## Pour aller plus loin

- Boucle adaptative : faire relire chaque resultat de sous-tache par le maitre avant de lancer la suivante, pour qu'il ajuste le plan en cours de route.
- Verrou de fichiers partage si un jour plusieurs sous-taches tournent en parallele.

## Application Windows (Electron)

Le dashboard existe aussi en vraie application de bureau Windows — meme interface, meme serveur, mais dans une fenetre native au lieu du navigateur.

**Fichier pret a l'emploi** : `AgentDashboard-windows-x64.zip`. Decompresse-le ou tu veux sur ta machine Windows, puis double-clique sur `AgentDashboard.exe`. Aucune installation de Node.js n'est necessaire pour l'utiliser — tout est deja empaquete dedans. Il te faut seulement, comme avant, que `claude` et `codex` soient installes et connectes a tes comptes (accessibles depuis le PATH systeme, puisque l'app les lance en sous-processus).

**Avertissement Windows a la premiere ouverture** : comme l'executable n'est pas signe numeriquement (une signature de code coute un abonnement annuel a un editeur), Windows SmartScreen va probablement afficher "Windows a protege votre ordinateur". Clique sur "Informations complementaires" puis "Executer quand meme". C'est normal pour un executable auto-construit, pas un signe de probleme.

**Reconstruire l'app apres une modification** (si tu changes `server.js`, `public/`, etc.) :
```
npm install
npm run package:win
```
Cela regenere `dist/AgentDashboard-win32-x64/` (executable Windows, buildable meme depuis Linux/Mac grace a electron-packager — Wine est necessaire sur Linux pour cette etape).

Pour lancer l'app en mode developpement sans repackager (Electron s'ouvre directement, utile pour tester des changements rapidement sur une machine ou Electron est installe) :
```
npm run start:electron
```
