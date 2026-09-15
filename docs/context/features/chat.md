# Chat

## Purpose

Conversation directe avec Claude ou Codex, comme un chat classique, indépendamment de toute orchestration.

## User-visible behavior

Un fil de discussion par agent (Claude / Codex), bascule entre les deux via deux boutons, chacun garde son propre historique. Chaque nouveau message est envoyé avec le contexte de session déjà géré côté CLI (`--continue`/`resume --last`) plutôt que de reconstruire l'historique en texte à chaque fois. Le rendu supporte les blocs de code (```` ``` ````) sans jamais interpréter de HTML.

## Current status

**Implemented.**

## Source files

- `server.js` — `chatHistory`, route `GET /api/chat/:agent`, route `POST /api/chat`.
- `public/app.js` — pills Claude/Codex, rendu des bulles (`buildBubble`), textarea, bouton Envoyer.

## Main functions/classes

- `runOnce(agent, message.trim(), "Read,Write,Edit,Bash", agentSessionStarted[agent])` — même fonction que l'orchestration classique et le mode Équipe.

## API/endpoints

- `GET /api/chat/:agent` → historique existant.
- `POST /api/chat` — `{agent, message}` → réponse `{ok:true}` immédiate, la réponse réelle de l'agent arrive par WebSocket (`chat`, `chat-status`).

## Persistence

**Aucune** — `chatHistory` est en mémoire uniquement (`server.js`), perdu au redémarrage.

## Security constraints

Voir [`SECURITY.md`](../SECURITY.md). Le message utilisateur est envoyé tel quel comme prompt (permissions `Read,Write,Edit,Bash` — l'agent de chat a donc accès complet, y compris Bash).

## Important invariants

- Le chat et le reste de l'app (orchestration classique, mode Équipe) partagent le **même verrou `busy.<provider>`** — un agent déjà occupé ailleurs renvoie une erreur claire (409) plutôt que de mettre en file d'attente silencieusement.
- Un agent en pause (`agentControl[agent].paused`) refuse un nouveau message de chat.

## Tests

Aucun fichier de test dédié identifié.

## Known limitations

- Historique perdu au redémarrage du serveur.
- Continuité de session partagée entre chat et orchestration classique pour un même agent — si l'utilisateur discute avec Claude puis lance une orchestration Claude-maître, le maître a connaissance de la discussion précédente (généralement sans conséquence, documenté dans le README racine).

## Related features

[`features/classic-orchestration.md`](./classic-orchestration.md), [`features/provider-failover.md`](./provider-failover.md) (le chat n'en bénéficie PAS — le failover est spécifique au mode Équipe).

## Future work

Aucune piste identifiée dans le code ou les décisions actuelles.
