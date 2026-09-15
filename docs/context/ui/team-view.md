# Team View (mode Équipe)

Source : `public/index.html` (`#modeTeam`), `public/app.js` (lignes 1298-1745 pour la proposition/composer/stop-resume, 2243-3025 pour le rendu et le Task Board).

Vue prioritaire de l'app (active par défaut). Couvre le composer d'objectif, la proposition d'équipe, le Task Board, et le Run Panel.

## En-tête Team

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| **Edit Team** | `#teamEditTeamBtn` | aucune | aucun | **`hidden disabled`, "Coming soon"** — aucune édition d'une équipe déjà lancée |
| **Automatic Team** | `#teamAutoTeamBtn` | aucune | aucun | **`hidden disabled`, "Coming soon"** |
| Nouvel objectif | `#teamNewObjectiveBtn` | scroll vers le composer (`app.js:2323-2326`) | aucun | Implemented |
| Stat grid | `#teamStatGrid` | `renderTeamMetrics()` (`app.js:2582`) | — | Implemented — agents actifs / tâches totales / run / tokens, tous dérivés de `computeTeamStats` (données réelles) |

## État vide (`#teamEmptyHero`, aucun agent ni tâche)

Hero + composer déplacé au centre (`placeComposer`, `app.js:2317`) + Recent Runs/Activity (`renderTeamEmptyRecent`, `app.js:2333`).

## Composer "Ask the team" (`#teamComposer`)

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| Objectif | `#teamGoalInput` (textarea) | — | — | Implemented |
| Pills planner Claude/Codex | `[data-planner]` | — | — | Implemented |
| **Envoyer** | `#teamAnalyzeBtn` | listener (`app.js:1552-1577`) | `POST /api/team/analyze` | Implemented. `disabled` si un run est déjà `planning`/`executing` (`isComposerLocked`, `app.js:1547`) |
| Chips d'action rapide (×6) | `[data-goal-preset]` | pré-remplit `#teamGoalInput` depuis `GOAL_PRESETS` (`app.js:1586`) | aucun | Implemented — jamais d'envoi automatique |

## Proposition d'équipe (`#teamProposalSection`)

Affichée après `POST /api/team/analyze`, avant tout lancement.

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| Rôle d'un agent | `<select>` par carte agent | `editProposalRequest(agentId, {role})` | `POST /api/team/proposal/edit` | Implemented |
| Provider d'un agent | pills provider par carte | `editProposalRequest(agentId, {provider})` | `POST /api/team/proposal/edit` | Implemented |
| **Retirer** un agent | bouton par carte | `editProposalRequest(agentId, {remove:true})` | `POST /api/team/proposal/edit` | Implemented — `disabled` si `proposal.agents.length <= 1` (`app.js:1653`) |
| **Lancer** | `#teamLaunchBtn` | listener (`app.js:1689`) | `POST /api/team/start` | Implemented |
| **Annuler** | — | efface la proposition localement (`app.js:1684`) | aucun appel réseau | Implemented |

## Task Board (`#taskBoardSection`)

Trois onglets, même donnée sous-jacente (`latestTaskBoardTasks`), **aucun appel réseau** au changement d'onglet.

| Onglet | Sélecteur | Fonction JS |
|---|---|---|
| Board | `.task-board-tab[data-board-view="board"]` | `renderTaskBoardView()` (`app.js:2783`) |
| List | `.task-board-tab[data-board-view="list"]` | idem |
| Dependencies | `.task-board-tab[data-board-view="dependencies"]` | idem |

**Colonnes du Board** (`BOARD_COLUMNS`) — 5 colonnes visuelles regroupant les 7 statuts réels de `task.status` (jamais réécrits, juste regroupés à l'affichage) :

| Colonne visuelle | Statuts réels regroupés |
|---|---|
| To do | `pending`, `ready` |
| Working | `working`, `review` |
| Completed | `completed` |
| Failed | `failed` |
| Blocked | `blocked` |

**Carte de tâche** affiche : titre, badge `taskType` (`create`/`modify`/`verify`/`command` — **il n'existe pas de champ "priorité"** côté serveur, ne jamais en inventer un), agent assigné + provider + rôle, durée réelle (si `startedAt` présent), badge dépendances, badge `reviewCount`, badge "Review" si le statut réel est `review`.

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| **Reprendre** (sur une carte) | bouton, visible si `task.status ∈ {failed, blocked}` | `retryTaskRequest(taskId)` (`app.js:3026`) | `POST /api/team/task/retry` | Implemented |
| **+ Add Task** | `#taskBoardAddBtn` | aucune | aucun | **`disabled`, "Coming soon"** — aucune route serveur d'ajout de tâche n'existe |

## Run Panel (`aside#runPanel`)

Visible uniquement sur Team/Tasks quand un run réel existe.

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| Statut/heure/barre de progression | — | `renderRunPanelCurrentRun()` (`app.js:2457`) | — | Implemented |
| **Arrêter l'équipe** | `#teamStopBtn` | listener (`app.js:1714`) | `POST /api/team/stop` | Implemented |
| Acceptance Criteria | `#runPanelAcceptance` | `pickAcceptanceTask()` (`app.js:2486`) | — | Implemented — masqué si aucune tâche `verify` réelle n'a de critères, agrège `task.acceptanceCriteria` + `task.result.criterionResults` |
| Activity Feed (timeline compacte) | — | `renderRunPanelActivity()` (`app.js:2541`) | — | Implemented |
| Bandeau Human Review | `#teamReviewBanner`, visible si `run.status === "needs_human_review"` | — | — | Implemented — raison réelle extraite du dernier événement `run_needs_human_review` |
| **Reprendre** (bandeau Human Review) | `#teamResumeBtn` | listener (`app.js:1723`) | `POST /api/team/resume` | Implemented |

## Related

[`features/team-orchestration.md`](../features/team-orchestration.md), [`features/human-review.md`](../features/human-review.md), [`ui/navigation.md`](./navigation.md).
