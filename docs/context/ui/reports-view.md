# Reports View

Source : `public/index.html` (`#view-reports`), `public/app.js` (lignes 1913-2241).

## Comportement

Grille de cartes, une par run terminé (`GET /api/reports`, `loadReports`, `app.js:1957`). Clic sur une carte → `showReportDetail(runId)` (`app.js:2012`) → `GET /api/reports/:runId`.

Le détail se compose de 6 sous-sections rendues par des fonctions dédiées : `renderReportSummary`, `renderReportTeam`, `renderReportTasks`, `renderReportQa`, `renderReportFailovers`, `renderReportUsage`.

**Règle stricte respectée par le rendu** : tout champ que le backend renvoie comme non disponible (`available:false`, `checks:null`, etc. — voir [`features/reports.md`](../features/reports.md)) affiche littéralement **« Non disponible »** (clé i18n `reports.notAvailable`), jamais une valeur de repli inventée (`0`, une chaîne vide interprétée comme "rien", etc.).

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| Carte de report | — | `loadReports()` | `GET /api/reports` | Implemented |
| Ouvrir le détail | clic sur une carte | `showReportDetail(runId)` | `GET /api/reports/:runId` | Implemented |
| **Retour aux Reports** | `#reportsDetailBackBtn` | — | aucun | Implemented |

## Related

[`features/reports.md`](../features/reports.md), [`features/history.md`](../features/history.md).
