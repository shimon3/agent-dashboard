# Known Issues

Chaque entrée : ID, statut, sévérité, description, reproduction, conséquence, fichiers concernés, direction proposée.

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

**Status:** OPEN — confirmé et reproduit à nouveau (re-vérifié par grep/lecture directe), duplication **délibérée et documentée dans le code**, pas un oversight — incohérence mineure, sans impact fonctionnel connu aujourd'hui.
**Severity:** Low

**Description:** `orchestrator/templates.js::buildAnalyzeGoal(templateId, goal)` compose le texte d'objectif enrichi envoyé à `/api/team/analyze` quand un template est utilisé, et est couvert par `test/templates.test.js`. Mais **aucune route de `server.js` ne l'appelle** — le frontend (`public/app.js`, fonction `composeTemplateGoal`, ligne 3286) réimplémente indépendamment exactement la même composition de chaîne côté client, puis appelle `/api/team/analyze` avec le texte déjà composé. Le commentaire juste au-dessus de `composeTemplateGoal` (`app.js`, lignes 3280-3285) **explique lui-même** cette duplication : `public/app.js` est un script navigateur sans accès à `require()`, donc la logique de `orchestrator/templates.js` ne peut pas y être partagée telle quelle — la duplication est un choix assumé par l'auteur original, pas une omission.

**Reproduction:** `grep -n "buildAnalyzeGoal" server.js orchestrator/*.js` → défini/exporté uniquement dans `templates.js`, jamais appelé ailleurs. `grep -n "composeTemplateGoal\|CONTEXTE DU TEMPLATE" public/app.js` → logique dupliquée avec commentaire explicatif explicite juste au-dessus.

**Consequence:** Deux implémentations de la même règle métier qui pourraient diverger silencieusement si l'une est modifiée sans l'autre (le commentaire côté frontend rappelle que la FORME doit rester strictement identique, mais rien ne le garantit mécaniquement — pas de test croisé entre les deux). Fonctionnellement correct aujourd'hui (les deux textes composés sont identiques), mais fragile en cas de modification future d'un seul côté.

**Related files:** `orchestrator/templates.js`, `public/app.js` (`composeTemplateGoal`, lignes 3280-3293).

**Direction proposée :** soit exposer une route serveur qui utilise réellement `buildAnalyzeGoal` et faire composer le texte côté serveur (le frontend n'aurait alors qu'à transmettre `templateId`+`goal` bruts), soit accepter formellement la duplication (déjà le choix de fait) et ajouter un test qui vérifie que les deux implémentations produisent une sortie identique pour un même entrée, pour détecter mécaniquement toute divergence future.

---

## ISSUE-004 — `orchestrator/sessionIds.js` est construit et testé mais jamais câblé

**Status:** OPEN — dette technique connue, documentée dans le code source lui-même
**Severity:** Low (fonctionnalité d'optimisation, pas de correction)

**Description:** Module complet (`detectCapabilities`, `issueClaudeSessionId`, `discoverCodexSessionId`) et testé (`test/sessionIds.test.js`, 12 tests) pour permettre une reprise de session CLI **par agent** (plutôt que le simple booléen `continueSession` actuellement utilisé, qui enchaîne sur la dernière session connue **par dossier de projet**, pas par agent). `teamService.js` ne l'importe ni ne l'appelle nulle part — un commentaire dans `teamService.js` (`buildTaskPrompt`, ~ligne 1339) le reconnaît explicitement comme "DETTE P1" dont l'intérêt réel n'a pas encore été mesuré.

**Reproduction:** `grep -n "sessionIds" orchestrator/teamService.js` → seulement une mention en commentaire.

**Consequence:** Aucune régression — le comportement actuel (`--continue`/`resume --last`, scope par dossier) fonctionne. Simplement une capacité construite mais non exploitée.

**Related files:** `orchestrator/sessionIds.js`, `orchestrator/teamService.js` (`buildTaskPrompt`).

**Direction proposée :** mesurer d'abord si le cache de tokens via reprise de session PAR AGENT apporte un gain réel avant de l'intégrer — ne pas le câbler par principe.

---

## Limitations connues (pas des bugs — des choix ou des lacunes assumées)

- **Aucun nettoyage automatique des worktrees** — accumulent sous `~/.agent-dashboard/worktrees/` indéfiniment (décision assumée, voir [`DECISIONS.md`](./DECISIONS.md)).
- **Pas de vérification Git réelle au redémarrage** pour un run interrompu en pleine intégration (`integrating`) — toujours marqué `interrupted` et escaladé, jamais une tentative de déterminer si le cherry-pick a réellement abouti avant le crash. Conservateur par construction, pas une lacune de conception mais un choix P1.5C2 délibéré (P1.5D pourrait l'améliorer, non commencé).
- **Pas d'`expectedBranch` explicite** suivi pour un run — `inspectMainIntegrationState`/`cherryPickIntoMain` sont appelés sans ce paramètre optionnel, donc un dépôt principal sur la "mauvaise branche" n'a pas de code d'erreur dédié (il est néanmoins bloqué comme tout autre état incohérent — juste sans diagnostic précis).
- **Une seule orchestration Classic à la fois** — documenté dans le README racine, limite MVP assumée.
- **Aucune authentification sur le dashboard lui-même** — voir [`SECURITY.md`](./SECURITY.md), prévu pour un usage local uniquement.
