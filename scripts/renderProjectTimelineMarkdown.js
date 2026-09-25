// scripts/renderProjectTimelineMarkdown.js — HIST-V2C : projection PURE et
// DETERMINISTE de docs/history/PROJECT_TIMELINE.json vers
// docs/history/PROJECT_TIMELINE.md. Fonction PURE : aucun acces disque,
// aucune horloge lue ici, aucun `Date.now()` — le meme tableau `entries`
// produit TOUJOURS EXACTEMENT la meme chaine Markdown, octet pour octet
// (voir HIST-V2C DESIGN FIX1 section 3 : le Markdown ne doit jamais devenir
// une deuxieme autorite, jamais une divergence possible avec le JSON).
//
// Rend le tableau dans L'ORDRE FOURNI par `entries` (jamais un re-tri
// implicite ici) — l'ordre du fichier canonique reste sous le controle de
// qui l'edite, ce module ne fait que projeter fidelement ce qui lui est
// donne. Seule la section "Date de naissance" derive explicitement le PLUS
// ANCIEN enregistrement (par date+time), independamment de sa position dans
// le tableau — un calcul robuste, pas une supposition sur l'ordre.
//
// HONNETETE DELIBEREE : la version precedente de ce fichier (maintenue a la
// main) portait des sections narratives ("Grandes periodes du produit")
// necessitant un jugement humain sur le decoupage en eres thematiques — un
// contenu qui NE PEUT PAS etre derive mecaniquement de `entries` sans
// inventer une heuristique fragile, et qui deviendrait silencieusement
// perime a chaque nouvel ajout au JSON sans regeneration manuelle. Ce
// generateur choisit donc de NE PAS reproduire cette prose : une section
// "Resume par categorie", purement mecanique (comptage), la remplace.

function escapeMarkdownCell(value) {
  // Backslashes DOIVENT etre echappes AVANT les pipes : sinon un `\|` deja
  // present dans la valeur produirait `\\|` (un backslash litteral suivi
  // d'un pipe NON echappe pour GFM), ce qui casse la table. En echappant
  // d'abord `\` -> `\\`, un `\|` d'origine devient `\\\|`, qui reste un
  // backslash litteral suivi d'un pipe correctement echappe.
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function formatDateTime(date, time) {
  return time ? `${date} ${time}` : `${date} —`;
}

function formatCommit(commit) {
  return commit ? `\`${commit}\`` : "—";
}

// Derive le PLUS ANCIEN enregistrement par date+time (jamais par position
// dans le tableau) — meme cle de tri conceptuelle que
// orchestrator/projectMilestones.js:milestoneSortKey, reimplementee ici
// volontairement (ce module reste independant, aucune dependance a
// orchestrator/*, meme discipline que les autres modules purs de ce depot).
function sortKey(entry) {
  const date = typeof entry.date === "string" ? entry.date : "";
  const time = typeof entry.time === "string" ? entry.time : "";
  return `${date}T${time}`;
}

function findEarliest(entries) {
  if (!entries.length) return null;
  return entries.reduce((earliest, entry) => (sortKey(entry) < sortKey(earliest) ? entry : earliest), entries[0]);
}

function categoryCounts(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const category = typeof entry.category === "string" && entry.category ? entry.category : "INCONNU";
    counts.set(category, (counts.get(category) || 0) + 1);
  }
  return Array.from(counts.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// Point d'entree UNIQUE : entries[] -> markdown string. Jamais d'autre
// parametre (pas d'horloge, pas de chemin, pas de config) — la purete/le
// determinisme du resultat en dependent entierement.
function renderProjectTimelineMarkdown(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const lines = [];

  lines.push("# Agent Dashboard — chronologie du projet");
  lines.push("");
  lines.push(
    "Ce fichier est une PROJECTION GENEREE de `docs/history/PROJECT_TIMELINE.json` — il ne doit jamais etre edite a la main. " +
      "Toute correction doit etre apportee au JSON canonique, puis ce fichier regenere via " +
      "`scripts/renderProjectTimelineMarkdown.js` (invoque par `scripts/import-project-milestones.js`)."
  );
  lines.push("");
  lines.push(
    "Les heures sont exprimees dans le fuseau enregistre par Git au moment de chaque commit. Une heure `—` signifie qu'aucune " +
      "heure fiable n'existe pour cette etape (documentee avant son commit, ou non encore commitee au moment de la redaction)."
  );
  lines.push("");

  const earliest = findEarliest(list);
  if (earliest) {
    lines.push("## Date de naissance du projet");
    lines.push("");
    lines.push(`- Date et heure : **${formatDateTime(earliest.date, earliest.time)}**`);
    lines.push(`- Commit : ${formatCommit(earliest.commit)}`);
    lines.push(`- Étape : ${escapeMarkdownCell(earliest.title)}`);
    lines.push(`- Statut : **${escapeMarkdownCell(earliest.status)}**`);
    lines.push("");
  }

  lines.push("## Chronologie complète");
  lines.push("");
  lines.push(`Total : ${list.length} jalon(s).`);
  lines.push("");
  lines.push("| Date | Heure | Catégorie | Étape | Commit | Description | Statut |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const entry of list) {
    lines.push(
      `| ${escapeMarkdownCell(entry.date)} | ${entry.time ? escapeMarkdownCell(entry.time) : "—"} | ` +
        `${escapeMarkdownCell(entry.category)} | ${escapeMarkdownCell(entry.title)} | ${formatCommit(entry.commit)} | ` +
        `${escapeMarkdownCell(entry.description)} | ${escapeMarkdownCell(entry.status)} |`
    );
  }
  lines.push("");

  lines.push("## Résumé par catégorie");
  lines.push("");
  lines.push("| Catégorie | Nombre |");
  lines.push("|---|---|");
  for (const [category, count] of categoryCounts(list)) {
    lines.push(`| ${escapeMarkdownCell(category)} | ${count} |`);
  }
  lines.push("");

  lines.push("## Source et règles de preuve");
  lines.push("");
  lines.push(
    "- Source canonique unique : `docs/history/PROJECT_TIMELINE.json` — chaque entrée y porte un `sourceEntryId` stable, " +
      "indépendant de sa position dans le tableau, de son titre ou de sa date."
  );
  lines.push(
    "- Une entrée au statut `CONFIRMÉ PAR GIT` porte un commit réel, vérifiable dans l'historique du dépôt. " +
      "Une entrée au statut `DOCUMENTÉ` relate un fait antérieur à son commit, sans SHA inventé."
  );
  lines.push("- Ce fichier ne contient jamais d'information absente du JSON canonique — il n'est jamais une source indépendante.");
  lines.push("");

  return lines.join("\n");
}

module.exports = { renderProjectTimelineMarkdown, findEarliest, categoryCounts };
