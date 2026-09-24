// orchestrator/timelineCursor.js — HIST-V1C : encodage/decodage PUR du
// curseur d'API Timeline (GET /api/projects/:projectId/timeline). Module
// pur, memes garanties que decisionsRetention.js/eventAttribution.js :
// aucun acces a state/decisions, aucune notion de projet/retention, aucune
// horloge, aucun disque. teamService.js reste seul a savoir QUOI faire d'un
// curseur decode (resoudre sa position dans le journal deja isole par
// projet) — ce module sait UNIQUEMENT encoder/decoder l'enveloppe.
//
// HIST-V1C FINAL DESIGN section 1 : le curseur n'encode QUE {id} — jamais
// `time`, jamais un index, jamais un chemin. `time` n'a AUCUN role dans la
// resolution d'un curseur (voir teamService.getProjectTimeline) : impossible
// d'etre tente d'approximer une position evincee via l'horodatage si cette
// information n'existe tout simplement pas dans l'enveloppe elle-meme.

// Encode {id} en base64url — jamais un id vide/non-string (defaut de
// programmation de l'appelant, pas une donnee externe a tolerer ici).
function encodeCursor(id) {
  if (typeof id !== "string" || !id) {
    throw new Error("timelineCursor.encodeCursor: id doit etre une chaine non vide.");
  }
  return Buffer.from(JSON.stringify({ id }), "utf8").toString("base64url");
}

// Decode `raw` -> { id } | null. Renvoie null pour TOUTE forme mal formee
// (base64 invalide, JSON invalide, objet sans `id` de type string non vide,
// champs supplementaires inattendus tolerés silencieusement — seul `id`
// compte) — jamais une exception : c'est a l'appelant (teamService.js) de
// traduire null en INVALID_CURSOR. Fonction TOTALE, comme
// eventAttribution.resolveEventProjectId.
function decodeCursor(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let json;
  try {
    json = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (typeof parsed.id !== "string" || !parsed.id) return null;
  return { id: parsed.id };
}

module.exports = { encodeCursor, decodeCursor };
