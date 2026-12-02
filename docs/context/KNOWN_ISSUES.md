# Known Issues

Chaque entrée : ID, statut, sévérité, description, reproduction, conséquence, fichiers concernés, direction proposée.

---

## SEC-P0.7 — CLOSED (2026-09-23)

Mis à jour le 2026-09-23 : les quatre blockers et les deux conditions sont VERIFIED, y compris une vulnérabilité CRITICAL découverte et corrigée pendant la revue finale (voir ISSUE-007 ci-dessous). Commité (`89022bc80e3f3a4c6eaa831ba53355eac0bcf566`, poussé sur `origin/master`) et validé par un smoke test réel sur l'exécutable packagé (voir ci-dessous). **SEC-P0.7 est clos — plus rien d'ouvert dans son périmètre.** Voir [`CURRENT_STATE.md`](./CURRENT_STATE.md) pour le détail complet de la session.

**VERIFIED :**

- Condition #1 — SIGINT/SIGTERM ;
- Condition #2 — validation real-process et `npm test` ×3 (puis ×4 après ajout de `test/windowsCmdLaunchSafety.test.js` au gate standard) — **confirmé formellement le 2026-09-23**, ce qui remplace/annule la mention historique ci-dessous (ISSUE-006) selon laquelle Condition #2 était bloquée ;
- Blocker #1 HIGH — lancement atomique Windows Job Object ;
- Blocker #2 HIGH — conservation et réconciliation d'une ownership ambiguë ;
- Blocker #3 MEDIUM — libération des ressources lourdes + retention bornée des tombstones terminaux sûrs ;
- Blocker #4 MEDIUM — récupération d'une exception de préparation inattendue (`prepareAndDispatchTask`) ;
- Injection de commande `.cmd/.bat` via le prompt Codex (CRITICAL, découverte pendant la revue finale) — CLOSED, voir ISSUE-007 ;
- Revue de sécurité globale finale SEC-P0.7 — PASS ;
- Validation complète finale (`npm test` ×3 + ×1 après mise à jour du gate) — PASS ;
- **Commit final `89022bc8` poussé sur `origin/master`** (`HEAD` local = `origin/master`, vérifié) ;
- **Smoke test réel sur l'exécutable packagé (clean rebuild + lancement + Claude + Codex + arrêt actif) — PASS**, voir ci-dessous.

**Smoke test packagé (2026-09-23)** : `npm run package:win` depuis le commit `89022bc8` (build propre, ancienne sortie `dist/` gitignorée supprimée avant reconstruction) — succès, fraîcheur du code packagé vérifiée directement (diff des fichiers de production contre le blob `HEAD`, pas seulement l'horodatage). Lancement réel de `AgentDashboard.exe` : fenêtre ouverte (capture d'écran vérifiée — tableau de bord réellement rendu, fournisseurs déjà connectés, aucun écran blanc, aucun écran de jumelage affiché à tort dans la fenêtre officielle), serveur local démarré sans `EADDRINUSE`. Invocation réelle de Claude (`CLAUDE_OK`) et de Codex (`CODEX_OK`) depuis l'app packagée — les deux réussies, confirmant en particulier que le nouveau transport stdin du prompt Codex fonctionne dans le build packagé réel, pas seulement sous `node --test`. Fermeture de l'application via le bouton X **pendant que Codex exécutait encore activement une requête** : le coordinateur d'arrêt a convergé correctement (délai borné avant convergence complète, comme attendu), et une comparaison PID/heure-de-création précise contre la baseline d'origine confirme un résidu attribuable nul (`AgentDashboard.exe`/`node.exe`/`codex.exe`/harnais) après stabilisation — aucun processus non lié touché.

Invariant Blocker #1 : `CreateProcessW(CREATE_SUSPENDED)` → `PROC_THREAD_ATTRIBUTE_JOB_LIST` → `IsProcessInJob` → `ResumeThread` → `spawned`.

Invariant Blocker #2 : ambiguous spawn → ownership retained → provider locked → bounded reconciliation → release seulement après `not_started` ou `terminated_verified` ; `ownership_lost` reste fail-closed.

Invariant Blocker #3 : convergence terminale SAFE (`state === "stopped"` uniquement) → ressources lourdes libérées idempotemment → tombstone léger conservé → éviction paresseuse bornée (cardinalité/TTL, déclenchée uniquement à la création d'un nouveau tombstone). `ownership_lost` et tout état ambigu sont structurellement exemptés d'éviction.

Invariant Blocker #4 : une exception inattendue à la frontière `prepareAndDispatchTask` converge désormais via la même récupération partagée que celle déjà utilisée pour une exception échappée d'`executeTask` — idempotente (ne jamais écraser une annulation intentionnelle déjà appliquée), jamais une tâche laissée `ready`/un run laissé `executing` indéfiniment.

Invariant Codex `.cmd/.bat` : le contenu du prompt Codex ne doit jamais devenir du texte de programme cmd.exe. Livré via un fichier temporaire UTF-8 (`stdinFilePath`) ouvert directement comme `hStdInput` du processus tracké — jamais concaténé dans `BuildCommand`/argv.

Preuves compactes déjà acquises : tests adversariaux Blocker #1, intégration processTree/server, groupe ambiguous-spawn ×10, processTree ×5, processTreeServerIntegration ×5, executionOwnership ×5, Stop/execution ownership ×5 et stopAllShutdown ×3, tous sans résidu attribuable après correction de la fixture C/D (résidu C/D initial provenant de la fixture de test, corrigé sans affaiblir `ownership_lost`) ; plus, côté Blocker #3, `processTreeRetention.test.js` ×10 ; côté Blocker #4, le groupe ciblé ×10 ; côté correctif CMD/BAT, `windowsCmdLaunchSafety.test.js` ×10 puis intégré au gate standard ; et enfin `npm test` (684 tests, gate d'origine) ×3 consécutifs sans échec ni résidu, puis ×1 de plus (692 tests) après ajout de la nouvelle suite au gate.

---

## ISSUE-001 — Remediation pouvait laisser un downstream bloqué indéfiniment sans escalade

**Status:** CLOSED (corrigé et committé, `64704f2`)
**Severity:** High (avait déjà atteint le code committé avant d'être détecté et corrigé dans la même session)

**Description:** Quand une tâche mutative `A` échouait sa QA et qu'une tâche de correction `R` réutilisait le worktree de `A`, l'intégration Git réussissait (le commit final contenait bien l'état combiné A+R), mais c'est `R` — pas `A` — qui finissait avec `integrationStatus: "integrated"`. `A` restait `awaiting_integration` pour toujours, car sa propre QA (celle qui avait échoué) ne devient jamais `completed`.

**Reproduction:** Plan avec `A` (create) → `QA` (verify, dépend de A) → `B` (create, dépend de A). QA échoue avec une issue sur le fichier de A → remédiation crée `R` dans le worktree de A → re-QA passe → intégration réussit. `B` (qui dépend de `A`, jamais de `R` — `R` n'existe pas dans le plan original) restait bloquée `dependency_awaiting_integration` pour toujours, et le run ne concluait ni ne s'escaladait jamais.

**Consequence:** Un run pouvait rester `"executing"` silencieusement pour toujours après une remédiation réussie, sans qu'aucune action humaine ne soit sollicitée.

**Related files:** `orchestrator/teamService.js` (`resolveIntegrationOwner`, `findLatestIntegrationUnitMember`, `canIntegrateTask`, `hasPendingIntegration`, `attemptRemediation`), `orchestrator/taskManager.js` (`integrationOwnerTaskId`), `test/teamServiceIntegration.test.js`.

**Direction (appliquée) :** champ explicite `integrationOwnerTaskId`, résolu et persisté à la création d'une tâche de correction, avec protection contre owner inexistant/d'un autre run/non mutatif/worktree divergent/cycle. Seule la racine porte `integrationStatus`. Le gating QA suit le membre le plus récent de l'unité d'intégration. Voir [`DECISIONS.md`](./DECISIONS.md) et [`CURRENT_STATE.md`](./CURRENT_STATE.md).

---

## ISSUE-002 — Suite de tests occasionnellement lente/flaky sous forte charge

**Status:** OPEN — atténué, pas résolu
**Severity:** Low (n'affecte que l'exécution des tests, jamais le comportement en production)

**Description:** `npm test` exécute 430 tests, dont beaucoup lancent de vrais sous-processus `git` (centaines cumulées sur l'ensemble de la suite, notamment `test/worktreeService.test.js`, `test/teamServiceWorktree.test.js`, `test/teamServiceIntegration.test.js`). En exécution isolée (un seul fichier, voire un seul test), tout est fiable et rapide (~1-3s par test). Lors d'un run complet, des tests individuels ont occasionnellement pris beaucoup plus longtemps que d'habitude (observé jusqu'à ~15-60s pour un test normalement <3s), causant des timeouts sur des assertions basées sur une attente bornée (`waitUntil` avec un `timeoutMs`).

**Reproduction:** Lancer `npm test` plusieurs fois de suite ; un test différent échoue occasionnellement à chaque run (jamais le même de façon répétée), toujours un test qui fait beaucoup d'opérations Git réelles. Relancer le même test seul (`node --test --test-name-pattern="..." test/fichier.test.js`) ne reproduit jamais l'échec.

**Consequence:** Un run `npm test` peut occasionnellement afficher un faux échec. Aucune conséquence en production (le code applicatif n'est jamais concerné, seul le harnais de test l'est).

**Related files:** `test/teamServiceIntegration.test.js`, `test/teamServiceWorktree.test.js` (helper `waitUntil`).

**Direction proposée :** probablement lié à une contention système (antivirus scannant les nombreux dossiers `.git` temporaires créés, ou limite de création de sous-processus sur la machine Windows d'exécution) — non confirmé avec certitude. Mitigé en pratique par des budgets d'attente généreux (`waitUntil` avec polling, jamais un délai fixe) plutôt que résolu à la racine. Si ça persiste, envisager de paralléliser moins les tests réels-Git, ou d'augmenter encore les timeouts des tests les plus lourds (ex. le test de concurrence à deux providers).

---

## ISSUE-003 — `templates.js::buildAnalyzeGoal` est testé mais dupliqué côté frontend au lieu d'être appelé

**Status:** CLOSED (2026-12-02) — duplication conservée (script navigateur sans `require()`), mais désormais vérifiée mécaniquement par `test/templatesFrontendParity.test.js`, qui extrait `composeTemplateGoal` de `public/app.js` et la compare à `buildAnalyzeGoal` pour chaque template : toute divergence future casse le test.
**Severity:** Low

**Description:** `orchestrator/templates.js::buildAnalyzeGoal(templateId, goal)` compose le texte d'objectif enrichi envoyé à `/api/team/analyze` quand un template est utilisé, et est couvert par `test/templates.test.js`. Mais **aucune route de `server.js` ne l'appelle** — le frontend (`public/app.js`, fonction `composeTemplateGoal`, ligne 3286) réimplémente indépendamment exactement la même composition de chaîne côté client, puis appelle `/api/team/analyze` avec le texte déjà composé. Le commentaire juste au-dessus de `composeTemplateGoal` (`app.js`, lignes 3280-3285) **explique lui-même** cette duplication : `public/app.js` est un script navigateur sans accès à `require()`, donc la logique de `orchestrator/templates.js` ne peut pas y être partagée telle quelle — la duplication est un choix assumé par l'auteur original, pas une omission.

**Reproduction:** `grep -n "buildAnalyzeGoal" server.js orchestrator/*.js` → défini/exporté uniquement dans `templates.js`, jamais appelé ailleurs. `grep -n "composeTemplateGoal\|CONTEXTE DU TEMPLATE" public/app.js` → logique dupliquée avec commentaire explicatif explicite juste au-dessus.

**Consequence:** Deux implémentations de la même règle métier qui pourraient diverger silencieusement si l'une est modifiée sans l'autre (le commentaire côté frontend rappelle que la FORME doit rester strictement identique, mais rien ne le garantit mécaniquement — pas de test croisé entre les deux). Fonctionnellement correct aujourd'hui (les deux textes composés sont identiques), mais fragile en cas de modification future d'un seul côté.

**Related files:** `orchestrator/templates.js`, `public/app.js` (`composeTemplateGoal`, lignes 3280-3293).

**Direction proposée :** soit exposer une route serveur qui utilise réellement `buildAnalyzeGoal` et faire composer le texte côté serveur (le frontend n'aurait alors qu'à transmettre `templateId`+`goal` bruts), soit accepter formellement la duplication (déjà le choix de fait) et ajouter un test qui vérifie que les deux implémentations produisent une sortie identique pour un même entrée, pour détecter mécaniquement toute divergence future.

---

## ISSUE-004 — `orchestrator/sessionIds.js` est construit et testé mais jamais câblé

**Status:** OPEN (mis à jour 2026-12-02) — `sessionIds.js` est désormais importé (`server.js`, `teamService.js`) pour la reprise **vérifiée** d'une conversation (Historique des conversations, Étape 2). La reprise de session **par agent** dans le mode Équipe reste non câblée, volontairement, tant que son gain n'est pas mesuré.
**Severity:** Low (fonctionnalité d'optimisation, pas de correction)

**Description:** Module complet (`detectCapabilities`, `issueClaudeSessionId`, `discoverCodexSessionId`) et testé (`test/sessionIds.test.js`, 12 tests) pour permettre une reprise de session CLI **par agent** (plutôt que le simple booléen `continueSession` actuellement utilisé, qui enchaîne sur la dernière session connue **par dossier de projet**, pas par agent). `teamService.js` ne l'importe ni ne l'appelle nulle part — un commentaire dans `teamService.js` (`buildTaskPrompt`, ~ligne 1339) le reconnaît explicitement comme "DETTE P1" dont l'intérêt réel n'a pas encore été mesuré.

**Reproduction:** `grep -n "sessionIds" orchestrator/teamService.js` → seulement une mention en commentaire.

**Consequence:** Aucune régression — le comportement actuel (`--continue`/`resume --last`, scope par dossier) fonctionne. Simplement une capacité construite mais non exploitée.

**Related files:** `orchestrator/sessionIds.js`, `orchestrator/teamService.js` (`buildTaskPrompt`).

**Direction proposée :** mesurer d'abord si le cache de tokens via reprise de session PAR AGENT apporte un gain réel avant de l'intégrer — ne pas le câbler par principe.

---

## ISSUE-005 — `npm test` (concurrence par défaut) se bloque indéfiniment quand plusieurs fichiers real-process tournent en parallèle

**Status:** RESOLVED/VERIFIED — cause racine identifiée, mitigation appliquée (`package.json`, committée dans `e8e1b5c8` puis étendue dans `89022bc8` avec l'ajout de `processTreeRetention.test.js`/`windowsCmdLaunchSafety.test.js` au gate), et **validation finale complétée le 2026-09-23** : `npm test` exécuté 3 fois consécutives (gate d'origine, 684 tests) puis 1 fois de plus (gate mis à jour avec `test/windowsCmdLaunchSafety.test.js`, 692 tests) — les 4 runs sont exit 0, 0 échec, résidu attribuable nul. Voir [`CURRENT_STATE.md`](./CURRENT_STATE.md), sections "2026-09-22 session" rounds 3-4 et "2026-09-23 session" pour le détail complet.
**Severity:** Élevée pour l'infrastructure de test (empêchait toute preuve fiable de `npm test`), nulle en production par défaut (voir ci-dessous).

**Description:** `node --test test/*.test.js` (concurrence par défaut) se bloquait de façon reproductible (3/3 tentatives) dès qu'assez de fichiers utilisant de vrais sous-processus Windows (harnais PowerShell/Job Object, ou opérations Git réelles) tournaient en parallèle. Une combinaison de ≤3 fichiers réels-process ne bloque jamais ; une combinaison de 6 (`processTree.test.js`, `processTreeServerIntegration.test.js`, `stopAllShutdown.test.js`, `worktreeService.test.js`, `teamServiceWorktree.test.js`, `teamServiceIntegration.test.js`) bloque de façon fiable et rapide.

**Reproduction :** `node --test --test-reporter=spec` sur ces 6 fichiers ensemble ; le worker bloqué reste vivant (`Responding=True`), sans jamais planter ni progresser, pendant des dizaines de minutes sans intervention.

**Cause racine (confiance élevée, ligne de code exacte non isolée) :** contention entre plusieurs harnais PowerShell/Job-Object réels actifs simultanément, chacun dans son propre process worker `node --test`. `orchestrator/processTree.js` (code PRODUCTION) a été relu intégralement : son protocole (`sendCommandRaw`) a toujours des timeouts bornés explicites (10s spawn, 5s stop par défaut) — **l'absence de timeout responsable du blocage n'est pas dans ce module**, elle est ailleurs (teardown de test ou ordonnancement interne de `node --test` sous charge), non isolée précisément. Preuve décisive : `node --test --test-concurrency=1` sur les 31 fichiers **ne bloque jamais** (654 tests, 651 pass, 1 fail sans rapport, 2 skip, ~8min50).

**Consequence :** `npm test` ne pouvait produire aucun résultat exploitable avant cette investigation — pas un défaut du code produit lui-même, mais une incapacité à le prouver testé.

**Related files :** `orchestrator/processTree.js` (lu, non modifié), `package.json` (correctif).

**Direction (appliquée, committée dans `e8e1b5c8`) :** `package.json` sépare `test` en `test:ordinary` (24 fichiers légers, concurrence par défaut) + `test:real-process` (les 7 fichiers real-process, `node --test --test-concurrency=1`), chaînés par `npm test = test:ordinary && test:real-process`. Vérifié programmatiquement : les deux listes sont disjointes et couvrent exactement les 31 fichiers du dépôt (pas de glob négatif, deux listes explicites). `--test-timeout` existe et fonctionne sur Node v24.12.0 mais n'a pas été ajouté (hors périmètre du correctif minimal demandé).

**Note pour la production :** `orchestrator/processTree.js`/`executionOwnership.js` sont le MÊME code qu'en production. Le facteur déclenchant (nombre de harnais réels actifs simultanément) est structurellement possible en production sous une configuration à très haute concurrence — mais `orchestrator/dispatcher.js` limite par défaut à 1 exécution par provider (2 providers = 2 harnais max), bien en dessous du seuil de reproduction observé (6). Risque jugé faible en configuration par défaut ; non formellement exclu en configuration à concurrence élevée. Extrapolation raisonnée, jamais observée en pratique.

**Ce qui reste à faire :** rien. Validation complétée (voir ci-dessus) ; le correctif `package.json` est committé (`e8e1b5c8`, étendu dans `89022bc8`).

---

## ISSUE-006 — `PING.exe` orphelins laissés par les fixtures de test "bystander" (nettoyage cmd.exe/ping.exe cassé sous Windows)

**Status:** RESOLVED/VERIFIED — 14/14 sites corrigés, committés dans `e8e1b5c8`. Le site restant décrit ci-dessous (test 21) est **déjà corrigé dans le code actuel** : relu directement le 2026-09-23, `test/processTreeServerIntegration.test.js` (version committée dans `e8e1b5c8`) contient déjà l'attente explicite de réconciliation proposée plus bas, avec un `finally` de nettoyage garanti. Re-testé en isolation avec capture PID `ping.exe` avant/après : 0 avant, 0 après. Testé aussi via 4 runs complets de `npm test` (voir ISSUE-005) : résidu attribuable nul à chaque fois. La mention "1 site restant, non corrigé" ci-dessous est **conservée pour l'historique** de l'investigation (rounds 5-6, 2026-09-22) mais ne reflète plus l'état du code.
**Severity:** Basse pour la sécurité (voir "Violation de l'ownership ?" ci-dessous — aucune trouvée). Hygiène de suite de tests : résolue.

**Description :** `npm run test:real-process` peut se terminer proprement (exit 0, tous les tests passent) tout en laissant des `PING.exe` orphelins vivants. Origine identifiée précisément : ~8 fixtures de test délibérées ("bystander", pour prouver qu'un processus non tracké n'est jamais touché) font `spawn(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"])` puis, en nettoyage, `process.kill(bystander.pid, "SIGTERM")` — mais `bystander.pid` est le PID de **`cmd.exe`**, pas de `ping.exe` (son enfant). Windows n'a pas de cascade de terminaison parent→enfant automatique : tuer `cmd.exe` laisse `ping.exe` orphelin et vivant.

**Reproduction :** exécuter individuellement `test/processTree.test.js`, `test/processTreeServerIntegration.test.js`, `test/stopAllShutdown.test.js` (les 3 seuls fichiers concernés, sur les 7 real-process) avec une capture PID/CreationDate des `PING.exe` avant/après chacun.

**Violation de l'ownership SEC-P0.7 ? Non.** Aucun cas trouvé où `stopTracked`/`executionOwnership.stopExecution` a positivement rapporté un succès sur un processus qui se serait ensuite révélé vivant — ces bystanders ne sont jamais soumis au Job Object par construction du test (c'est justement ce qu'ils vérifient). Le seul cas voisin (`FIX1-D`, qui tue délibérément le harnais tracké pour simuler `HARNESS_LOST`) voit le produit rapporter honnêtement l'échec (`ok:false`, fail-closed) plutôt qu'un faux succès — comportement déjà documenté et accepté, pas une découverte nouvelle.

**Correctif appliqué (13/14 sites, committés dans `e8e1b5c8`) :** dans les 3 fichiers concernés — (a) 8 spawns bystander changés en `spawn("ping", ["-t","127.0.0.1"])` direct (le PID conservé devient le vrai PID de `ping.exe`) ; (b) 5 cleanups après un scénario `HARNESS_LOST` (qui doivent rester `cmd.exe /c ping -t` car ils passent par la vraie API produit) reçoivent un nouveau helper local `killTreeByPid(pid)` (`taskkill /PID <pid> /T /F`, jamais par nom) au lieu du `process.kill` non cascadant.

**Site restant (non corrigé) :** test **21** de `test/processTreeServerIntegration.test.js` ("la référence partagée `activeExecutions` reste peuplée pendant la réconciliation post-sortie-racine") — ne contient aucun pattern bystander/cleanup ; contrairement au test **4** (qui attend explicitement `reconciled === true` et `verifyTerminated().ok === true`), il vérifie `activeExecutions` juste après la sortie de la racine tracée sans attendre que la réconciliation automatique en arrière-plan du produit ait fini de terminer le descendant détaché. Le fichier se termine probablement avant, laissant `ping.exe` orphelin.

**Direction proposée (historique) :** ajouter une attente explicite de réconciliation avant la fin du test 21, sur le modèle du test 4. **Déjà appliquée** dans le code actuel (voir la note de statut en tête de cette entrée) — aucune action supplémentaire requise.

---

## ISSUE-007 — Injection de commande Windows `.cmd/.bat` via le prompt Codex (CRITICAL, découverte et corrigée le 2026-09-23)

**Status:** CLOSED — trouvée pendant la revue de sécurité globale finale SEC-P0.7 du 2026-09-23, corrigée le même jour, revue indépendamment deux fois après correctif (revue ciblée post-correctif + seconde revue globale finale), toutes deux PASS.
**Severity:** CRITICAL au moment de la découverte (exécution de commande arbitraire, atteignable depuis le chat ET le mode Équipe) ; fermée.

**Description :** `orchestrator/windowsJobLauncher.cs:BuildCommand`, quand l'exécutable résolu est un `.cmd/.bat` (`codex`/`claude` se résolvent en `codex.cmd`/`claude.cmd` sur une installation npm Windows standard — vérifié empiriquement, aucun `.exe` n'existe), invoque un `cmd.exe /d /s /c "..."` intermédiaire. `server.js` plaçait le contenu BRUT du prompt Codex directement en argument de ligne de commande (`AGENT_COMMANDS.codex`), atteignable depuis `/api/chat` (corps HTTP brut) et depuis le mode Équipe (prompt généré par un LLM). `cmd.exe` réinterprète `&`/`|`/`^`/`%`/`<`/`>`/CR-LF indépendamment des guillemets — un vecteur d'injection de commande réel, démontré par traçage statique et par test (aucun exploit réel jamais exécuté).

**Reproduction (documentée, jamais exploitée) :** tracer `server.js:runOnce` → `AGENT_COMMANDS.codex` → `resolveTrustedExecutable("codex")` → `windowsJobLauncher.cs:BuildCommand` ; confirmer que le prompt brut atteignait l'argv ; confirmer la résolution `.cmd` réelle via `where codex`.

**Correctif appliqué :** le prompt Codex n'atteint plus jamais l'argv — `AGENT_COMMANDS.codex` émet désormais le marqueur littéral `"-"` (fresh ET resume), et `codex exec`/`codex exec resume` lisent nativement leur prompt sur STDIN dans ce cas (vérifié localement via `codex exec --help`/`codex exec resume --help`, sans réseau). Le vrai contenu est écrit dans un fichier temporaire (`stdinFilePath`) livré comme `hStdInput` réel du processus tracké via un nouveau paramètre de `windowsJobLauncher.cs:PTTrackedProcess.Start`, ouvert par `CreateFileW` AVANT `CreateProcessW`, sans jamais toucher `BuildCommand`. La séquence atomique `CreateProcessW(CREATE_SUSPENDED)` → `PROC_THREAD_ATTRIBUTE_JOB_LIST` → `IsProcessInJob` → `ResumeThread` (Blocker #1) est inchangée. Défense en profondeur ajoutée pour la frontière générique `.cmd/.bat` (jamais le mécanisme dont dépend la sécurité du prompt Codex lui-même) : `AssertSafeForCmdWrapping` refuse (fail-closed, jamais un échappement tenté) tout lancement `.cmd/.bat` dont la commande résolue ou un argument contient encore `&|^%<>` ou CR/LF.

**Related files :** `orchestrator/windowsJobLauncher.cs`, `orchestrator/processTree.js`, `orchestrator/executionOwnership.js` (relais minimal), `server.js`, `test/windowsCmdLaunchSafety.test.js` (nouveau, 8 tests).

**Validation :** `test/windowsCmdLaunchSafety.test.js` ×10 en isolation, puis intégré au gate standard `npm test` (validé ×1 après intégration, en plus des ×3 runs sur le gate d'origine). Sondage empirique indépendant des 14 caractères candidats (8 rejetés, 6 autorisés-et-analysés-sûrs) contre le lanceur réel. Contenu du shim `codex.cmd` réellement installé inspecté directement (forwarding `%*` standard, aucune réinterprétation supplémentaire). Aucune régression trouvée sur Blocker #1/#2/#3/#4, SEC-P0.6, ou l'autorité de terminaison. **Confirmé de plus par un smoke test réel sur l'exécutable packagé** (`89022bc8`, 2026-09-23) : invocation Codex réelle (`Réponds uniquement: CODEX_OK`) réussie depuis l'app packagée, confirmant le nouveau transport stdin en conditions réelles (pas seulement sous `node --test`) — voir [`CURRENT_STATE.md`](./CURRENT_STATE.md), section "Packaged-EXE smoke test".

---

## ISSUE-008 — `test/localAuth.integration.test.js` : 4 échecs sur un run, absents du run suivant immédiat

**Status:** OPEN — observé une fois, non reproduit à la relance immédiate, cause non confirmée
**Severity:** Low (test uniquement, aucune régression produit constatée — voir "Consequence")

**Description :** Le 2026-09-30, `npm run test:ordinary` (HEAD `33bf9cb`, aucun changement de code) a échoué sur 4 tests de `test/localAuth.integration.test.js` :
- 3 échecs avec `Error: connect ECONNREFUSED 127.0.0.1:<port>` (`authenticated sensitive GET may omit Origin, unauthenticated GET cannot`, `session status exposes only local authentication state`, `bootstrap exchange is canonical, one-time, and never returns the code`) ;
- 1 échec par assertion (`WebSocket accepts only authenticated canonical Origin/Host clients`, `false !== true`).

Relancé immédiatement après, sans aucune modification : **862 tests, 861 pass, 0 fail, 1 skip**, propre — `test/localAuth.integration.test.js` intégralement vert.

**Reproduction :** Non reproduite à la demande — un seul run sur deux a échoué, dans les mêmes conditions (même machine, même code, même commande). Pas de pattern de réussite/échec établi sur plus de deux essais.

**Hypothèse (non confirmée) :** le test démarre un vrai serveur HTTP local et s'y connecte immédiatement (`ECONNREFUSED` = tentative de connexion avant que `server.listen()` n'ait fini de binder le port, ou port encore momentanément occupé par un test précédent du même run). Cohérent dans sa nature avec le pattern déjà documenté en [ISSUE-002](#issue-002--suite-de-tests-occasionnellement-lenteflaky-sous-forte-charge) (flakiness occasionnelle sous charge, non reproductible en isolation), mais **cette instance précise sur `localAuth.integration.test.js` n'avait jamais été documentée avant ce jour**, et ISSUE-002 ne visait explicitement que les tests Git lourds. **Aucune preuve précise (log de timing, trace réseau, mesure de délai de bind) n'a été recueillie** — cette section reste une hypothèse, pas une cause racine établie. Ne pas la citer comme confirmée dans une session future sans nouvelle preuve.

**Consequence :** Aucune régression produit constatée — le second run, identique en tout point (même `HEAD`, aucun fichier modifié entre les deux), est passé intégralement. Faux échec occasionnel du harnais de test uniquement, à ce stade de l'investigation.

**Related files :** `test/localAuth.integration.test.js`, `orchestrator/localAuth.js`.

**Direction proposée :** si l'échec se reproduit, capturer l'heure exacte de `server.listen()` (callback) vs l'heure de la première requête de test, pour confirmer ou infirmer l'hypothèse de course au démarrage. Ne rien changer au code produit sur la seule base de cette observation isolée.

---

## ISSUE-009 — `docs/history/PROJECT_TIMELINE.json` porte maintenant 49 entrées ; `EXPECTED_ENTRY_COUNT` (47) et les tests associés n'ont pas été mis à jour en conséquence

**Status:** CLOSED (2026-09-30, même jour) — `EXPECTED_ENTRY_COUNT` porté à 49 dans `scripts/import-project-milestones.js`, et les littéraux `47`/`46`/`48` mis à jour dans `test/importProjectMilestones.test.js` (tests 1, 2, 3, 4, 5, 6, 7ter, 14, 15, 19, 20 — voir "Direction proposée" ci-dessous pour la liste d'origine). `node --test test/importProjectMilestones.test.js` : **24/24 pass**. Comportement fail-closed explicitement revérifié préservé : le test 7ter (batch de 48 entrées) et le test 20 (batch de 48 entrées via `main()`) déclenchent tous deux `DATASET_WRONG_COUNT` comme avant, seul le seuil a changé (47→49). `test/renderProjectTimelineMarkdown.test.js` (17/17, non affecté) revalidé en même temps.
**Severity:** Low (aucun impact produit — `test:ordinary`/`test:real-process` ne sont pas affectés, seul `test/importProjectMilestones.test.js` l'est)

**Description :** Le 2026-09-30, deux entrées ont été ajoutées au dataset canonique (`hist-v2c` pour `c2f7837`, `hist-v2d` pour `33bf9cb`, tous deux déjà commités sur `master` avant cet ajout) pour combler le décalage documenté précédemment. `docs/history/PROJECT_TIMELINE.json` passe donc de 47 à 49 entrées, régénérées fidèlement dans `docs/history/PROJECT_TIMELINE.md` (Total, table, et Résumé par catégorie — HISTORY 10→12 — cohérents avec le JSON, vérifié directement). **`scripts/import-project-milestones.js:EXPECTED_ENTRY_COUNT` reste à 47** (constante non modifiée, cette tâche étant strictement limitée à la documentation) — cette constante existe précisément pour empêcher une dérive silencieuse du dataset canonique, donc son refus ici est le comportement voulu, pas un bug.

**Reproduction :** `node --test test/importProjectMilestones.test.js` → 24 tests, **9 pass, 15 fail**. Cause racine unique et confirmée : `validateCanonicalDataset` rejette `REAL_DATASET` avec `DATASET_WRONG_COUNT` (49 ≠ 47), ce qui fait échouer en cascade le test 1 (`assert.equal(REAL_DATASET.length, 47)`), tous les tests qui appellent `computeImportPlan({ rawEntries: REAL_DATASET, ... })` en attendant `plan.ok === true`, et le test 19 (accède à `plan.milestones` sur un plan `ok:false`, `TypeError`). Aucun de ces échecs ne révèle un défaut de logique — ils sont tous la même cause, répétée. `test/renderProjectTimelineMarkdown.test.js` (17/17 pass) et `npm run test:ordinary`/`test:real-process` (non affectés, aucune dépendance à `EXPECTED_ENTRY_COUNT` ni à `REAL_DATASET.length`) ne sont pas concernés.

**Consequence :** Le dataset canonique (JSON+MD) est correct et auto-cohérent. Seule la vérification automatisée dédiée à l'outil d'import (`test/importProjectMilestones.test.js`) est rouge tant que ce correctif n'est pas appliqué — l'outil `scripts/import-project-milestones.js` refuserait aujourd'hui d'importer ce dataset dans un état d'application réel (fail-closed, comme conçu).

**Related files :** `docs/history/PROJECT_TIMELINE.json`, `docs/history/PROJECT_TIMELINE.md`, `scripts/import-project-milestones.js` (`EXPECTED_ENTRY_COUNT`), `test/importProjectMilestones.test.js` (tests 1, 4, 5, 6, 9-17, 19, tous les littéraux `47`/`48`).

**Direction proposée :** dans une tâche autorisée à toucher le code/les tests (hors périmètre de celle-ci) : mettre à jour `EXPECTED_ENTRY_COUNT` à 49 dans `scripts/import-project-milestones.js`, puis les littéraux `47`/`48` correspondants dans `test/importProjectMilestones.test.js` (le test 7ter, qui tronque volontairement `REAL_DATASET.slice(0, 46)` pour un nombre invalide, reste valide sans changement). Revalider `test/importProjectMilestones.test.js` (24/24 attendu) après ce correctif, avant toute invocation réelle de `scripts/import-project-milestones.js` contre un état d'application existant.

---

## ISSUE-010 — `commitWorktreeChanges` : un verdict "sûr" erroné au premier contrôle d'attributs laisse un `git status` réel s'exécuter et le filtre hostile s'activer, avant qu'un contrôle suivant ne bloque l'opération

**Status:** CLOSED (2026-10-01) — le scénario démontré (faux verdict "sûr" forcé au premier contrôle, position 1) ne laisse plus fuiter aucun `git status` ; voir "Correctif" ci-dessous pour ce qui reste hors de portée de cette fermeture
**Severity:** Medium — aucun `git add`/commit atteint dans les 6 scénarios testés (le résultat final reste `ok:false`), mais l'exécution du filtre hostile (preuve : fichier marqueur créé) a déjà eu lieu avant ce refus final ; la sévérité réelle dépend entièrement de la fiabilité d'`inspectGitExecutionAttributes` elle-même, jamais démontrée fausse en conditions réelles (voir "Reproduction")

**Description :** Le correctif du 2026-09-30 (voir `orchestrator/worktreeService.js` : `inspectRepository` expose désormais `statusLines`, réutilisées par `inspectTaskWorktreeGitState` au lieu d'un deuxième contrôle+`git status` redondants) élimine une duplication prouvée par trace réelle, mais `commitWorktreeChanges` continue d'appeler `inspectGitExecutionAttributes` à **3 points séquentiels indépendants** : (1) dans `validateWorktreeTrust` → `inspectTaskWorktreeGitState` → `inspectRepository` ; (2) dans le rappel direct de `inspectTaskWorktreeGitState` par `commitWorktreeChanges` ; (3) dans `addGuard`, juste avant `git add`. Un test dédié (`test/gitAttributeGuard.test.js`) force artificiellement chacun de ces 3 points, à tour de rôle, à renvoyer `{ok:true, safe:true}` alors que le dépôt contient réellement un filtre `clean`/`process` hostile, et observe la trace Git réelle (`GIT_TRACE2`) plutôt que de la supposer.

**Reproduction :** 6 scénarios (`clean`/`process` × positions de contrôle forcées 1/2/3), tous exécutés le 2026-09-30 contre un dépôt réellement hostile :
- **Position 1 forcée** (`clean` et `process`) : le vrai `git status --porcelain=v1` s'exécute (1 appel réel confirmé dans la trace), le filtre hostile s'active réellement et crée le fichier marqueur (`fs.existsSync(repo.marker) === true` dans les deux cas) — **avant** que le contrôle réel suivant (position 2, non forcée) ne détecte l'attribut hostile et bloque l'opération. Résultat final : `ok:false`, aucun `git add`/commit atteint.
- **Position 2 forcée** et **position 3 forcée** (`clean` et `process`) : sans effet observable — le contrôle réel en position 1 détecte l'attribut hostile et bloque systématiquement en premier (le dépôt est hostile dès le départ dans ce scénario), donc le compteur d'appels (`getCallCount()`) ne dépasse jamais 1 et les positions forcées 2/3 ne sont jamais atteintes. Confirmé explicitement par assertion sur le compteur, pas supposé depuis le seul résultat final.
- Dans les 6 scénarios : `git add` et `git commit` n'apparaissent jamais dans la trace.

**Consequence :** Le correctif de duplication réduit le nombre de fenêtres d'exposition redondantes (5→3 contrôles d'attributs, 4→2 lectures de statut sur le chemin sain), mais **ne protège pas** contre un verdict "sûr" erroné survenant précisément au premier contrôle de la chaîne : dans ce cas précis, un `git status` réel part et peut déjà déclencher un filtre `clean`/`process` hostile avant qu'un refus final ne soit rapporté à l'appelant. Ceci reste, à ce jour, un résultat obtenu uniquement par un test qui force artificiellement le verdict via un patch du module — **aucune preuve qu'`inspectGitExecutionAttributes` produise réellement un tel faux "sûr" en conditions naturelles n'a été apportée**. La cause des échecs intermittents observés précédemment sur ce même fichier de test (voir [ISSUE-002](#issue-002--suite-de-tests-occasionnellement-lenteflaky-sous-forte-charge), 1 run sur 5 lors des relances de stabilité du 2026-09-30, sur un test différent et sans filtre hostile) reste inconnue à ce jour : l'hypothèse d'une visibilité différée du système de fichiers n'a jamais été prouvée, et rien ne permet de relier ces échecs intermittents au défaut décrit ici — les deux sont rapportés séparément, sans lien de causalité établi.

**Correctif (2026-10-01) :** `validateWorktreeTrust` n'a structurellement jamais eu besoin du résultat d'un `git status` — son seul usage de `inspectTaskWorktreeGitState` est le triplet `ok`/`code`/`worktreePath`/`branch`, jamais `dirty`/`clean`/`additions`/`statusLines` (vérifié en lisant tous les appelants réels : `validateWorktreeTrust` lui-même et `teamService.js:validateTaskWorktreeTrust`, la porte de confiance SEC-P0.6B avant dispatch). Plutôt que d'ajouter un deuxième contrôle d'attributs devant ce `git status` — ce qui n'aurait rien garanti si `inspectGitExecutionAttributes` se trompe de façon déterministe sur le même dépôt, les deux appels verraient alors le même état et rendraient le même verdict erroné — le correctif **retire `git status` de ce premier passage**. `inspectRepository`/`inspectTaskWorktreeGitState` reçoivent un nouveau paramètre `skipStatus` (`false` par défaut, tous les appelants existants inchangés) ; `validateWorktreeTrust` l'utilise avec `skipStatus: true`. Résultat : dans tout le flux `commitWorktreeChanges`, `git status` ne peut plus s'exécuter qu'à un seul endroit (la deuxième inspection, directe) — un verdict "sûr" erroné à la position 1 n'a donc plus aucune commande de statut à faire fuiter, et le contrôle réel suivant (position 2) bloque l'opération avant que quoi que ce soit ne touche le worktree.

**Tests :** `test/gitAttributeGuard.test.js` mis à jour et relancé isolément — **35/35** ; le test à verdict forcé position 1 observe désormais **0 appel `git status` et aucun marqueur créé** (contre 1 appel réel et marqueur présent avant ce correctif), le test "chemin sain" observe désormais 1 seul `git status` au lieu de 2 (3 contrôles d'attributs inchangés). `test/worktreeService.test.js`, `test/worktreeTrust.test.js`, `test/worktreeTrustIntegration.test.js`, `test/commitWorktreeChangesTrust.test.js`, `test/teamService.test.js`, `test/teamServiceMilestones.test.js` relancés ensemble — **272/272**, aucune régression du changement de signature. Suite complète `npm run test:ordinary` — **985 tests, 984 réussis, 0 échec, 1 ignoré**, exit 0.

**Limite non résolue par cette fermeture :** ce correctif ferme précisément le scénario démontré (le faux verdict forcé à la position 1 ne peut plus déclencher `git status`). Il **ne rend pas le contrôle final infaillible** : le contrôle réel qui bloque désormais l'opération (position 2, ou `addGuard` en position 3 si jamais atteint) reste une invocation de la même fonction `inspectGitExecutionAttributes` — si celle-ci se trompait de façon déterministe sur un dépôt donné, ce contrôle se tromperait aussi. Aucune preuve qu'un tel cas existe en conditions réelles n'a été apportée ni recherchée ici ; ce point reste, comme avant, une limite de conception assumée plutôt qu'un risque écarté.

**Related files :** `orchestrator/worktreeService.js` (`inspectRepository`, `inspectTaskWorktreeGitState`, `validateWorktreeTrust`, paramètre `skipStatus`), `orchestrator/teamService.js` (`validateTaskWorktreeTrust`, consommateur vérifié de `validateWorktreeTrust`), `orchestrator/gitAttributeGuard.js` (`inspectGitExecutionAttributes`, inchangée), `test/gitAttributeGuard.test.js` (helper `loadIsolatedWorktreeService`, 6 tests `commitWorktreeChanges: verdict "sûr" force au contrôle #N/3 sur filtre <op> réellement hostile`, mis à jour).

---

## ISSUE-011 — Échecs Git réels intermittents dans `test/gitAttributeGuard.test.js` (zéro `stdout:data` malgré `exit code 0` — ordre des événements normal, cause ultime non confirmée)

**Status:** OPEN — investigation avancée (quatre passes, 2026-10-01 à 2026-10-05), mécanisme exact confirmé sur plusieurs occurrences et sur 2 commandes Git supplémentaires (perte totale de `stdout:data`, pas une race d'ordonnancement), cause système ultime toujours non confirmée malgré une tentative dédiée de preuve OS-level (ETW, passe 4 — voir en bas de cette entrée).
**Severity:** Low (test uniquement à ce stade — aucune régression produit constatée, voir "Consequence")

**Historique (symptôme d'origine, 2026-09-30) :** `npm run test:ordinary` avait échoué sur 1 test : **985 tests, 983 pass, 1 fail, 1 skip, code de sortie 1**, dans `test/gitAttributeGuard.test.js:533` (`commitWorktreeChanges: verdict "sûr" force au controle #3/3 sur filtre clean reellement hostile`) — `isolated.getCallCount()` attendu à `1`, observé `0`. Non reproduit à la relance immédiate ni sur 4 exécutions complètes propres qui ont suivi. L'analyse structurelle de l'époque avait localisé le seul point capable de produire `getCallCount()===0` à `listWorktrees` (`git worktree list --porcelain`, dans `inspectWorktree`), sans preuve directe.

**Mise à jour (2026-10-01/02) — le symptôme n'est plus considéré comme spécifique à `listWorktrees`.** Deux passes d'investigation supplémentaires, strictement en lecture/diagnostic (aucun correctif appliqué), ont reproduit la même classe d'échec sous plusieurs codes différents :
- `NOT_A_REGISTERED_WORKTREE` (le worktree créé par `git worktree add` n'apparaît pas dans la liste renvoyée par `listWorktrees` juste après) ;
- `NO_HEAD_COMMIT` (un `rev-parse HEAD` qui avait réussi quelques appels plus tôt échoue sur le même worktree) ;
- un contrôle d'attributs réel (non forcé) qui ne bloque pas un dépôt pourtant réellement hostile.

Des contrôles Git réels échouent donc de façon intermittente à travers plusieurs points de la chaîne (`worktree list`, `rev-parse HEAD`, `ls-files`/`check-attr`), pas seulement `listWorktrees` — un contrôle Git voit parfois ne pas voir une information qui vient pourtant d'être créée/vérifiée avec succès un instant plus tôt.

**Reproduction actuelle :** `node --test test/gitAttributeGuard.test.js`, relancé en boucle. Environ **3 échecs sur 15 exécutions complètes** ont été observés lors de la première passe (2026-10-01) — **cet échantillon ne doit pas être lu comme un taux stable ou garanti**, seulement comme ce qui a été observé pendant cette investigation. Deux scénarios isolés construits pour tenter d'isoler le défaut (`createWorktree` → `listWorktrees` répété ~150 fois dans un process unique ; scénario teamService complet répété ~30 fois) **n'ont reproduit aucune anomalie**. Les anomalies observées se situent surtout dans, ou juste après, le bloc de tests qui enchaîne le plus d'appels Git réels consécutifs et utilise des filtres hostiles réels (spawn `node marker-helper.js`).

**Preuve la plus directe (2026-10-02)**, capturée par une instrumentation temporaire de `secureGit.js:runSecureGit` (voir "Instrumentation" ci-dessous) sur une exécution ayant échoué avec `NO_HEAD_COMMIT` :

```text
seq 230  rev-parse HEAD                    code=0 stdoutLen=40
seq 231  worktree list --porcelain         code=0 stdoutLen=346
seq 232  rev-parse --is-inside-work-tree   code=0 stdoutLen=4
seq 233  ls-files ...                       code=0 stdoutLen=12
seq 234  config --null --list              code=0 stdoutLen=446
seq 235  check-attr ...                     code=0 stdoutLen=0
seq 236  rev-parse --show-toplevel         code=0 stdoutLen=101
seq 237  rev-parse --git-dir               code=0 stdoutLen=80
seq 238  symbolic-ref HEAD                 code=0 stdoutLen=33
seq 239  rev-parse HEAD                    code=0 stdoutLen=0
seq 240  status --porcelain=v1             code=0 stdoutLen=13
```

Même dépôt, même worktree : le même `rev-parse HEAD` avait renvoyé un SHA valide de 40 caractères 9 appels plus tôt (seq 230). En seq 239, l'appel s'est terminé avec `code=0` (succès) mais la sortie capturée par le wrapper Node était **vide**. Conséquence observée : `commitWorktreeChanges` a renvoyé `NO_HEAD_COMMIT` alors qu'un HEAD valide existait réellement sur ce worktree.

**Mise à jour (2026-10-02, passe 3) — ordre exact des événements mesuré, race `close`/`data` RÉFUTÉE pour les occurrences capturées.** La passe précédente suspectait une race entre l'événement `close` du child process et la consommation complète du flux `stdout`. Une instrumentation plus précise (listeners attachés directement sur l'objet `child.stdout`/`child.stderr`/`child` réel, horodatage `process.hrtime.bigint()`, correlée avec le moment exact où la Promise de `runSecureGit` se résout) a capturé l'ordre réel des événements sur 3 FAIL distincts (3 échecs sur 4 exécutions consécutives de `node --test test/gitAttributeGuard.test.js`, après validation de l'instrumentation sur un run PASS propre).

Exemple capturé (`git worktree list --porcelain`, juste après un `git worktree add` réussi sur le même dépôt) :

```text
+0.000 ms   spawn
+56.218 ms  stderr:end       cumLen=0
+56.545 ms  stdout:end       cumLen=0
+56.783 ms  stdout:close     cumLen=0
+56.932 ms  stderr:close     cumLen=0
+57.097 ms  child:exit       exitCode=0
+57.218 ms  child:close      exitCode=0
+57.340 ms  wrapper:resolve  resultCode=0 resultStdoutLen=0
```

**Aucun événement `stdout:data` n'a été reçu** — pas un seul chunk, même partiel. L'ordre des autres événements est au contraire parfaitement normal : `stdout:end` → `child:exit` → `child:close` → `wrapper:resolve`, identique à un run PASS de référence vérifié au préalable. Le même mécanisme a été capturé sur une commande différente (`git ls-files --cached --others --exclude-standard --full-name -z`, deux occurrences supplémentaires), avec la même signature exacte (zéro `stdout:data`, ordre des autres événements normal) — ce qui explique à la fois `NOT_A_REGISTERED_WORKTREE`, le cas où le contrôle d'attributs réel lit `checkedPaths=[]` et ne bloque pas, et le cas où un `status` réel s'exécute alors qu'il ne devrait pas : un seul et même mécanisme (perte totale de `stdout:data` sur un appel Git quelconque réussi), pas plusieurs défauts séparés.

**Conclusion actuelle :**

**CONFIRMÉ :**
- sur plusieurs occurrences (`git worktree list --porcelain`, `git ls-files ...`, `git rev-parse HEAD`), une commande Git lancée via `runSecureGit` se termine avec `exit code 0` et émet `stdout:end` → `child:exit` → `child:close` → puis seulement la résolution du wrapper — **mais aucun événement `stdout:data` n'a jamais été reçu** ;
- l'ordre relatif des événements est normal et identique à un run PASS — **ce n'est pas un problème d'ordonnancement entre nos propres listeners** ;
- les listeners de diagnostic sont attachés directement sur l'objet `child.stdout` réel (indépendamment de toute logique d'accumulation de `secureGit.js`), donc ce n'est pas non plus un buffer JS partagé/shadowed/mal scopé côté notre code : c'est le flux Node lui-même qui ne reçoit rien ;
- le problème n'est pas limité à `listWorktrees`/`rev-parse HEAD` : la même signature exacte a été capturée sur `ls-files`, donc pas spécifique à une commande Git précise, à son parseur, à `samePath()` ou à `realpathOrSelf()`.

**RÉFUTÉ pour les occurrences capturées :** l'hypothèse qu'une race entre l'événement `close` du child process et la consommation du flux `stdout` ferait résoudre `runSecureGit` *avant* que les données n'arrivent. Les traces montrent l'inverse : `stdout:end` arrive **avant** `child:exit`/`child:close`/`wrapper:resolve`, dans l'ordre attendu — il n'y a pas de données "en retard" qu'on aurait manquées en résolvant trop tôt. **Cette hypothèse ne doit plus être présentée comme la piste principale actuelle.**

**NON CONFIRMÉ :**
- la cause système ultime de cette perte totale de `stdout:data` ;
- laquelle des deux possibilités suivantes est la bonne, sans décider entre les deux sans nouvelle preuve :
  1. le processus Git lui-même n'écrit réellement aucun octet sur `stdout` malgré `exit code 0` ;
  2. Git écrit bien la sortie, mais elle est perdue entre le processus Git et le flux `child.stdout` de Node — probablement au niveau pipe/handle Windows ou d'une couche inférieure à notre accumulation JavaScript ;
- le rôle éventuel de la pression CPU, d'un antivirus, ou du buffering des pipes Windows dans cette perte.

**Hypothèses éliminées ou affaiblies pour les occurrences capturées :**
- race d'ordonnancement `close`/`data` dans le wrapper `runSecureGit` : **RÉFUTÉE** pour ces occurrences — l'ordre mesuré est normal (voir ci-dessus) ;
- buffer JS partagé/shadowé/mal scopé dans `secureGit.js` : éliminé — des listeners indépendants attachés directement sur le flux réel observent la même absence totale de données ;
- dépôt/worktree Git corrompu : non soutenu (le même worktree fonctionne normalement avant et après) ;
- `samePath()` / `realpathOrSelf()` comme cause directe : éliminé pour ces occurrences (la divergence est en amont de toute comparaison de chemin) ;
- `listWorktrees` comme point unique de défaillance : éliminé (la même signature touche aussi `rev-parse HEAD`, `ls-files`) ;
- cache négatif permanent de `resolveTrustedExecutable("git")` (résolution de l'exécutable) : non soutenu (aurait dû faire cascader l'échec sur tous les appels Git réels suivants du même process, jamais observé) ;
- concurrence inter-process externe comme condition nécessaire : non soutenue (reproduit aussi en exécution séquentielle isolée, machine par ailleurs inactive) ;
- simple volume total de spawns Git comme explication suffisante : non soutenu, puisque des boucles isolées exécutant davantage d'appels Git réels n'ont reproduit aucune anomalie.

**Instrumentation (traçabilité) :** instrumentation temporaire chargée via `node --require <preload hors dépôt>`. Passe 2 : patch en mémoire de l'export `runSecureGit` de `secureGit.js`. Passe 3 : patch supplémentaire de l'export de `cross-spawn` dans `require.cache` (résolu de la même façon que `secureGit.js` le résout, AVANT que ce dernier ne soit lui-même chargé), pour attacher des listeners `data`/`end`/`close` sur l'objet `child`/`child.stdout`/`child.stderr` réel dès sa création, horodatés via `process.hrtime.bigint()`, corrélés avec la résolution du wrapper via le PID du process enfant. **Aucun fichier du dépôt modifié dans aucune des trois passes.** Défauts d'instrumentation détectés et corrigés avant de retenir une observation (passe 2) : comparaison `.includes()` remplacée par une réplique exacte de `samePath()` ; flush en écrasement remplacé par un flush en ajout après avoir constaté que `node --test <fichier>` lance un second process enfant distinct (deux PID confirmés) qui pouvait écraser les données réelles selon l'ordre de sortie.

**Contexte de reproduction :** les anomalies continuent de se concentrer dans, ou juste après, le bloc de tests qui enchaîne le plus d'appels Git réels consécutifs et utilise des filtres hostiles réels — **cette corrélation n'est pas encore une causalité démontrée** (des boucles isolées à plus fort volume n'ont rien reproduit, voir "Hypothèses éliminées" ci-dessus).

**Pourquoi aucun correctif n'est appliqué :** le mécanisme exact (perte totale de `stdout:data`, pas une race d'ordonnancement) est désormais confirmé sur plusieurs occurrences, mais sa cause système ultime ne l'est pas. Ajouter un retry/délai/changement de listener/d'API `child_process` sans confirmer cette cause serait exactement le type de correctif arbitraire à éviter (masquerait un éventuel vrai défaut sans jamais le confirmer, ou corrigerait le mauvais symptôme).

**Consequence :** Aucune régression produit constatée à ce jour — observé uniquement sous le harnais de test (`node --test`), jamais tracé jusqu'à un comportement erroné de l'application packagée. Faux échec occasionnel du harnais de test, à ce stade de l'investigation.

**Related files :** `orchestrator/secureGit.js` (`runSecureGit` — résolution basée sur l'événement `close`, l'ordre lui-même est confirmé normal, mais `stdout` peut arriver vide) ; `node_modules/cross-spawn` (point de création du child process, désormais instrumenté en lecture seule) ; `orchestrator/worktreeService.js` (`listWorktrees`, `inspectWorktree`, `inspectRepository`, `inspectTaskWorktreeGitState` — consommateurs affectés, pas la cause) ; `orchestrator/gitAttributeGuard.js` (`inspectGitExecutionAttributes` — également affecté) ; `test/gitAttributeGuard.test.js` (bloc de tests à forte cadence Git réelle/filtres hostiles, où les anomalies se concentrent).

**Mise à jour (2026-10-05, passe 4) — nouvelle session d'investigation dédiée, deux tentatives de preuve OS-level (ETW), aucune des deux concluante.** Session menée depuis `HEAD` `25fb712ba5920313f5fb5f3f481866960ebd1572` (confirmé identique à `origin/master`, 0 ahead/0 behind, avant et après la session — aucun fichier du dépôt modifié, aucun commit).

Instrumentation : un monkeypatch de `child_process.spawn` (hors dépôt, chargé via `node --require`, écoutes brutes attachées directement sur `child.stdout`/`child.stderr`/`child` réels — même discipline que les passes 2/3, aucun fichier du dépôt modifié) a d'abord été validé sur un run PASS propre : 626 appels Git réels observés, 0 faux positif.

34 exécutions complètes de `test/gitAttributeGuard.test.js` ont ensuite été lancées en boucle, pour un total de **9 FAIL / 34 (~26 %)**. Ce taux est une observation de cette seule session, pas une mesure stable établie — il ne doit pas être lu comme confirmant l'hypothèse de contention déjà évoquée dans ce document ; aucune cause n'est établie par ce seul chiffre.

Deux nouvelles commandes Git réelles (non forcées) ont été observées avec la même signature déjà confirmée (exit 0, zéro octet de `stdout` côté Node) :
- `git rev-parse --is-inside-work-tree` — 2 occurrences distinctes, chacune dans un worktree réel et valide (devrait toujours renvoyer `true\n`) ;
- `git config --null --list` — 1 occurrence (devrait toujours renvoyer au moins les entrées `core.*` du dépôt).

Ces deux commandes rejoignent celles déjà documentées plus haut dans cette entrée (`rev-parse HEAD`, `ls-files`, `worktree list --porcelain`) : le mécanisme (perte totale de `stdout:data` sur une commande Git qui a pourtant réussi) est donc reconfirmé, sans changer de nature, sur un ensemble plus large de commandes. Dans les occurrences capturées cette session, chacune précède immédiatement un échec `isolated.getCallCount() === 0` (le même symptôme que celui d'origine, 2026-09-30) — une corrélation observée directement dans la trace, pas une preuve de mécanisme causal exhaustivement vérifiée dans le code appelant.

Deux tentatives de capture ETW (`Microsoft-Windows-Kernel-File`, PowerShell élevé en administrateur, aucune installation) ont été menées pour tenter d'obtenir une preuve OS-level indépendante de `child.stdout`, afin de trancher entre A (Git n'écrit réellement rien) et B (Git écrit, la donnée est perdue avant `child.stdout`) :
- **Tentative 1** (masque de mots-clés complet `0xffffffffffffffff`) : fichier ETL de 598 Mo. Un scan `Get-WinEvent` filtré sur le PID cible (18,7 minutes) a renvoyé `COUNT=0`. Un contrôle de cohérence a cependant montré que l'énumération `-Oldest` de `Get-WinEvent` ne couvre pas de façon fiable la fenêtre temporelle attendue (le premier événement renvoyé comme « le plus ancien » est postérieur à l'instant du FAIL ciblé) — **ce `COUNT=0` est donc inexploitable, ni comme preuve de A ni comme preuve de B.**
- **Tentative 2** (masque réduit au sous-ensemble WRITE + OP_END, `0x240`) : fichier ETL encore plus gros (≈1,06 Go) que la tentative 1, malgré un masque censé être plus étroit — le filtrage par mots-clés de `logman` pour ce fournisseur ne s'est pas appliqué de façon exploitable sur cette machine. Abandonnée avant tout parsing.

**Aucune des deux tentatives ETW ne constitue une preuve de A ou de B** — l'échec de la méthode ETW elle-même n'est pas une preuve en faveur de A (ni de B). Les deux fichiers `.etl` ont été supprimés après l'abandon de la tentative 2.

**Verdict de cette passe : A vs B reste NON TRANCHÉ.** Aucune régression produit n'a été constatée. Aucun correctif n'est recommandé à ce stade — conformément à la position déjà établie dans "Pourquoi aucun correctif n'est appliqué" ci-dessus, qui reste valide sans changement.

**Next investigation (aucun correctif proposé) :** déterminer si Git écrit réellement les octets lors d'un FAIL, **indépendamment du pipe `stdout` de Node** — l'objectif reste de trancher entre A (Git n'écrit réellement rien) et B (Git écrit, mais Node/Windows perd la sortie avant qu'elle n'atteigne `stdout:data`), sans décider entre les deux sans preuve directe. **Ne pas refaire une troisième tentative avec le provider ETW `Microsoft-Windows-Kernel-File`** (deux tentatives distinctes, 2026-10-05, toutes deux abandonnées pour des raisons méthodologiques — voir "Mise à jour (2026-10-05, passe 4)" ci-dessus — sans avoir produit de preuve exploitable dans un sens ou dans l'autre). La prochaine passe, si elle a lieu, devra utiliser une méthode différente, capable d'observer le comportement du même `git.exe` au-dessous de Node, idéalement au niveau du handle `stdout` lui-même ou des appels Windows `WriteFile`/`NtWriteFile`, pour déterminer si Git écrit réellement les octets avant leur disparition.

---

## ISSUE-012 — `test/processTree.test.js` « SEC-P1F R3 » échoue systématiquement sur cette machine (2026-12-02)

**Status:** CLOSED (2026-12-02) — cause mesurée : le harnais PowerShell met ~4 s à démarrer sur cette machine (3 mesures : 4,3 / 4,0 / 4,1 s, antivirus actif), donc 4 s + 2,5 s injectées = 6,5 s > borne implicite de 5,4 s (`launchConfirmMs` par défaut 5000). Correctif test uniquement : R3 passe `launchConfirmMs: 20000` explicitement (R4 couvre déjà le cas bornes épuisées). Aucun code produit modifié. `processTree.test.js` : 36/37, 0 échec, 1 skip plateforme ; SEC-P1F R1-R8 : 3/3 runs verts.
**Severity:** Low (comportement observé = fail-closed, jamais un faux succès)

**Observation :** le test attend qu'un lancement tardif annulé (`lateSpawnDeadlineMs: 300`, hook `delayBeforeSpawnMs: 2500`) soit **prouvé** non démarré (`state: "stopped"`, `spawnPhase: "not_started"`). Sur la machine de développement, le 2026-12-02, l'état final est `launch_unresolved` (harnais vivant, `rootPid: null`) : la preuve d'annulation n'arrive pas dans le délai, l'ownership reste donc retenue (fail-closed). 3 échecs sur 3 en isolé (`--test-name-pattern="SEC-P1F R3"`).

**Pas une régression :** échoue à l'identique sur `81e87d3` (le commit qui l'a introduit et validé vert le 2026-11-17, worktree détaché dédié). Aucun commit depuis ne touche `processTree.js`/`windowsJobLauncher.cs`. Le reste de `processTree.test.js` passe (35/37, 1 skip plateforme).

**Hypothèse (confirmée, voir Status) :** délai de démarrage/réponse du harnais PowerShell plus long aujourd'hui (état machine, mise à jour Windows/Defender) que la marge du test (300 ms).

**Direction proposée :** mesurer le temps d'aller-retour réel de la commande d'annulation du harnais avant de toucher au code ; si la marge du test est seule en cause, l'élargir (le comportement produit reste fail-closed dans tous les cas).

**Also observed le même jour, sous charge uniquement :** `processTree.test.js` « SEC-P0.7 blocker #2 C/D », `teamServiceIntegration.test.js` « A -> B, remediation… » (ENOENT sur `b.txt`), `teamServiceWorktree.test.js` « objectif sum » (délai) ont échoué pendant un `npm test` lancé en parallèle d'autres processus lourds. `teamServiceWorktree.test.js` relancé seul : 23/23.

---

## Éléments non-bloquants identifiés pendant les revues SEC-P0.7 (2026-09-23)

Chacun explicitement analysé et classé pendant les revues finales/post-correctif — aucun ne constitue un blocker SEC-P0.7 ni un défaut de sécurité/correction actuellement atteignable.

- **`executionOwnership.js` — branche `.catch()` de `startExecution` sans garde `isCurrent(record)`** (asymétrique avec sa sœur `.then()`). Classification : LOW, structurellement **non atteignable aujourd'hui** (aucun chemin ne peut faire devenir "courant" un autre enregistrement tant que le `spawnTracked` de celui-ci est encore en vol) ; candidat raisonnable de défense en profondeur si jamais corrigé, mais délibérément non modifié pendant SEC-P0.7 (hors périmètre demandé).
- **Fichier temporaire du prompt (Claude et Codex, `writePromptFile`)** — peut survivre à un crash brutal de l'application avant son nettoyage. Classification : LOW/INFORMATIONAL, motif préexistant (identique pour Claude depuis avant SEC-P0.7), pas une régression introduite par le correctif `.cmd/.bat`.
- **Budget interne `-EncodedCommand` du harnais** — ~27 192 / 28 000 caractères (limite Windows réelle : 32 767). Classification : NON-BLOCKING, risque de maintenance uniquement — la taille est STATIQUE (dépend uniquement du texte de `HARNESS_SCRIPT`, jamais du prompt/chemin/config à l'exécution) et tout dépassement futur échouerait de façon sûre (échec de spawn au niveau OS, jamais une exécution silencieusement corrompue).
- **Flake de synchronisation dans `test/teamServiceWorktree.test.js`** ("QA avec DEUX dépendances mutatives isolées DISTINCTES") — cause racine identifiée : le test synchronise sur `runOnce.calls.length === 3`, qui prouve seulement que le troisième appel a *démarré*, pas que les deux tâches précédentes ont atteint `"completed"`. Classification : TEST-ONLY, aucun code produit jamais exercé dans ce scénario (rien n'y lève d'exception) — non corrigé, hors périmètre.
- **Enregistrements `ownership_lost` jamais éliminés automatiquement** (Blocker #3) — choix délibéré : le fail-closed prime sur la borne mémoire pour cet état précis. Classification : ACCEPTED DESIGN, pas une lacune.

---

## Limitations connues (pas des bugs — des choix ou des lacunes assumées)

- **Nettoyage des worktrees limité aux runs `done` entièrement intégrés** (depuis 2026-12-02) — les worktrees de runs `failed`/`stopped`/en revue humaine, ou antérieurs à cette fonctionnalité, s'accumulent toujours sous `~/.agent-dashboard/worktrees/` (voir [`DECISIONS.md`](./DECISIONS.md)).
- ~~Pas de vérification Git réelle au redémarrage~~ — **résolu par P1.5D sous-étape 3** (`inspectIntegrationRecovery`) : une intégration interrompue dont le cherry-pick est prouvé abouti n'est plus escaladée.
- ~~Pas d'`expectedBranch` explicite~~ — **résolu par P1.5D sous-étape 2**, diagnostic lisible (`expectedBranch`/`actualBranch`) depuis 2026-12-02.
- **Une seule orchestration Classic à la fois** — documenté dans le README racine, limite MVP assumée.
- **Aucune authentification sur le dashboard lui-même** — voir [`SECURITY.md`](./SECURITY.md), prévu pour un usage local uniquement.
