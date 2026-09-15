# Providers (connexion, pause, stop)

Source : `public/index.html` (`#view-providers`), `public/app.js` (lignes 573-780).

## Comportement

Une carte par provider (Claude, Codex). Le statut affiché est la **vérité terrain** : `GET /api/auth/status` interroge réellement `claude auth status --json` / `codex login status` côté serveur (avec repli sur la présence d'un fichier d'identifiants), jamais une simple supposition depuis le texte affiché par le CLI pendant la connexion. Poll automatique pendant qu'une connexion est en cours (`startCredentialsPoll`, `app.js:701`, toutes les 2s).

| Élément | Sélecteur | Fonction JS | Endpoint | État |
|---|---|---|---|---|
| **STOP ALL** | `#stopAllBtn` | listener (`app.js:1739`) | `POST /api/stop-all` | Implemented — arrête chat + orchestration classique + run Équipe actif + file du dispatcher |
| **Se connecter** | `authBtn-<provider>` | listener (`app.js:670`) | `POST /api/auth/login` | Implemented — ouvre le navigateur système pour l'OAuth (comportement natif des CLI), l'app ne voit ni ne stocke de mot de passe |
| **Pause** / **Reprendre** | `pauseBtn-<provider>` | listener (`app.js:751`) | `POST /api/agent/pause` | Implemented — toggle réel de `agentControl[agent].paused` ; un agent en pause refuse tout nouveau message/tâche |
| **Stop** | `stopBtn-<provider>` | listener (`app.js:769`) | `POST /api/agent/stop` | Implemented — tue le processus CLI en cours pour cet agent uniquement |
| Journal de connexion | `#authLog` | — | WebSocket `auth-log` | Implemented |

## Important

La pause **ne peut pas interrompre** un appel CLI déjà en cours (Windows ne permet pas de suspendre un processus quelconque comme un vrai `SIGSTOP`) — elle empêche seulement le **prochain** appel de démarrer, jusqu'à ce qu'elle soit levée. Stop, lui, tue réellement le processus en cours s'il y en a un.

## Related

[`features/chat.md`](../features/chat.md), [`features/team-orchestration.md`](../features/team-orchestration.md), [`SECURITY.md`](../SECURITY.md).
