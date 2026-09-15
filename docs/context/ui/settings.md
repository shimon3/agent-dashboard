# Settings

Source : `public/index.html` (`#view-settings`), `public/app.js` (lignes 908-1030, 1032-1296, 88-192).

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| Sélecteur de langue | `#langPickerTrigger` / `#langPickerMenu` | `initLanguagePicker()` (`app.js:100`) → `setLang(lang)` (`i18n.js:1320`) | aucun (local, `localStorage`) | Implemented — voir [`ui/i18n.md`](./i18n.md) |
| Dossier de projet | `#dirInput` | — | — | Implemented |
| **Utiliser** | `#dirSave` | `requestProjectSwitch()` (`app.js:1081-1088`) | `POST /api/config` | Implemented |
| Consommation de tokens | — | `renderUsage()` (`app.js:941`) | `GET /api/usage` (au chargement), puis WebSocket `usage` | Implemented — totaux + détail input/output/cache (Claude), input/output/cached/reasoning (Codex) |
| **Réinitialiser** (tokens) | `#usageReset` | listener (`app.js:972-974`) | `POST /api/usage/reset` | Implemented — remet les compteurs à zéro, ne touche jamais aux vrais journaux `.jsonl` des CLI |

## Related

[`features/team-orchestration.md`](../features/team-orchestration.md) (dossier de projet = Project Workspace Selector, voir aussi [`ui/navigation.md`](./navigation.md)), [`ui/i18n.md`](./i18n.md).
