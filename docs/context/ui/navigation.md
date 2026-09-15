# Navigation

Source : `public/index.html`, `public/app.js` (lignes 194-275 pour la logique de navigation).

## Sidebar (`aside#appSidebar`)

Deux groupes de vues :
- **Workspace** : Overview, Team (active par défaut), Runs, Tasks, Chat.
- **Monitoring** : Activity, History, Reports.
- **System** : Providers, Templates, Settings.

Chaque `.nav-item[data-view]` a un listener qui appelle `setView(view)` (`app.js:218`).

| Élément | Sélecteur | Fonction JS | Action réelle | État |
|---|---|---|---|---|
| Item de navigation | `.nav-item[data-view]` | `setView(view)` | Change la vue affichée | Implemented |
| Item "Tasks" | `.nav-item[data-view="tasks"]` | `setView` → redirige vers `setMode("team")` puis scroll vers `#taskBoardSection` | **N'est pas une vraie page distincte** — alias visuel vers le Task Board de la vue Team (`LEGACY_MODE_BY_VIEW`, `app.js:203`) | Implemented (comme alias) |
| Item "Overview" | `.nav-item[data-view="overview"]` | `setView` → `renderOverview()` (`app.js:235`) | Affiche un résumé | Implemented |
| Pied de sidebar : tokens cumulés | `#sidebarTokensValue` | `renderUsage()` (`app.js:964-969`) | Affiche le total de tokens consommés | Implemented |
| Pied de sidebar : statut providers | (résumé texte) | `updateSidebarProviderSummary()` (`app.js:621`) | Dérivé de l'état d'authentification réel, jamais inventé | Implemented |
| Bouton menu mobile | `#mobileMenuBtn` | `openSidebar()` | Ouvre le tiroir de navigation sur mobile (< 768px) | Implemented |
| Bouton fermer sidebar mobile | `#sidebarCloseBtn` | `closeSidebar()` | Ferme le tiroir | Implemented |

## Topbar (`header.app-topbar`)

| Élément | Sélecteur | Fonction JS | Endpoint | Action réelle | État |
|---|---|---|---|---|---|
| Project Workspace Selector | `#workspacePickerTrigger` | `initWorkspacePicker()` (`app.js:1124`) | `POST /api/config` (via `requestProjectSwitch`) | Combobox ARIA : projet courant, projets récents, "+ Ouvrir un dossier…" (Electron : `window.electronAPI.pickFolder()` ; navigateur : redirige vers Settings, champ manuel) | Implemented |
| Statut providers (résumé) | `#topbarProviderStatus` | `providerStatusSummary()` (`app.js:595`) | — | Dérivé de `authState` réel | Implemented |
| **Docs** | `#topbarDocsBtn` | aucune | aucun | **`disabled`, `aria-disabled="true"`, tooltip "Coming soon"** — aucune destination réelle | **Disabled / Coming soon** |
| **Feedback** | `#topbarFeedbackBtn` | aucune | aucun | **`disabled`** — aucun mécanisme réel | **Disabled / Coming soon** |
| Settings | `#topbarSettingsBtn` | clic programmatique sur `.nav-item[data-view="settings"]` (`app.js:1090-1092`) | — | Ouvre la vue Settings | Implemented |
| **Theme** | `#topbarThemeBtn` | aucune | aucun | **`disabled`, "Coming soon"** — un seul thème existe | **Disabled / Coming soon** |
| Profil | `.app-topbar-profile` | aucune | aucun | **Purement visuel** (`title="topbar.noAccountSystem"`) — aucun système de comptes applicatif | **Purement visuel** |

## Vues sans contrôle interactif majeur

- **Activity** (`#view-activity`) : 3 blocs en lecture seule — timeline d'événements Team (`#activityTeamTimeline`), fichiers touchés en direct (`#activityFeed`, alimenté par le WebSocket `type:"file"`, source = `chokidar` côté serveur), journal de debug (`#debugFeed`, WebSocket `type:"debug"`).

## Related

[`ui/team-view.md`](./team-view.md), [`ui/reports-view.md`](./reports-view.md), [`ui/providers-accounts.md`](./providers-accounts.md), [`ui/settings.md`](./settings.md), [`ui/i18n.md`](./i18n.md).
