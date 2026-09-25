// test/renderProjectTimelineMarkdown.test.js — HIST-V2C : tests du module PUR
// scripts/renderProjectTimelineMarkdown.js. Aucune I/O disque ici -- ce
// module ne fait rien de tout cela (voir son entete).

const test = require("node:test");
const assert = require("node:assert/strict");

const { renderProjectTimelineMarkdown, findEarliest, categoryCounts } = require("../scripts/renderProjectTimelineMarkdown");

function entry(overrides = {}) {
  return {
    date: "2026-09-24",
    time: "21:23:02+03:00",
    category: "HISTORY",
    title: "Titre",
    commit: "abc1234",
    description: "Description.",
    status: "CONFIRMÉ PAR GIT",
    id: "hist-x",
    ...overrides,
  };
}

test("renderProjectTimelineMarkdown : deterministe -- meme entrees -> meme sortie octet pour octet, appels repetes", () => {
  const entries = [entry({ id: "a" }), entry({ id: "b", date: "2026-09-07" })];
  const out1 = renderProjectTimelineMarkdown(entries);
  const out2 = renderProjectTimelineMarkdown(entries);
  assert.equal(out1, out2);
});

test("renderProjectTimelineMarkdown : deterministe sur un NOUVEAU tableau structurellement identique (pas la meme reference)", () => {
  const entries1 = [entry({ id: "a" }), entry({ id: "b", date: "2026-09-07" })];
  const entries2 = [entry({ id: "a" }), entry({ id: "b", date: "2026-09-07" })];
  assert.equal(renderProjectTimelineMarkdown(entries1), renderProjectTimelineMarkdown(entries2));
});

test("renderProjectTimelineMarkdown : les 47 entrees reelles sont toutes representees (une ligne de table chacune)", () => {
  const data = require("../docs/history/PROJECT_TIMELINE.json");
  const md = renderProjectTimelineMarkdown(data);
  for (const e of data) {
    assert.ok(md.includes(e.title), `le titre "${e.title}" doit apparaitre dans le Markdown genere`);
  }
  // Compte exact de lignes de table (entre les deux marqueurs de section),
  // en excluant l'en-tete ("| Date | ... |") et le separateur ("|---|...|").
  const tableSection = md.split("## Chronologie complète")[1].split("## Résumé par catégorie")[0];
  const rowCount = tableSection
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("|---") && !l.startsWith("| Date |")).length;
  assert.equal(rowCount, data.length);
});

test("renderProjectTimelineMarkdown : conserve l'ordre FOURNI dans la table (jamais un re-tri implicite)", () => {
  const entries = [entry({ id: "b", date: "2026-09-24", title: "Deuxieme" }), entry({ id: "a", date: "2026-09-07", title: "Premier" })];
  const md = renderProjectTimelineMarkdown(entries);
  // La section "Date de naissance" affiche deliberement le PLUS ANCIEN
  // (donc "Premier") avant la table -- on isole donc strictement la table
  // elle-meme pour verifier que SON ordre reste celui fourni, jamais retrie.
  const tableSection = md.split("## Chronologie complète")[1];
  assert.ok(
    tableSection.indexOf("Deuxieme") < tableSection.indexOf("Premier"),
    "dans la TABLE elle-meme, l'ordre du tableau fourni doit etre preserve tel quel"
  );
});

test("findEarliest : derive le PLUS ANCIEN par date+time, independamment de la position dans le tableau", () => {
  const entries = [entry({ id: "b", date: "2026-09-24" }), entry({ id: "a", date: "2026-09-07" }), entry({ id: "c", date: "2026-09-16" })];
  assert.equal(findEarliest(entries).id, "a");
});

test("findEarliest : tableau vide -> null, jamais une exception", () => {
  assert.equal(findEarliest([]), null);
});

test("categoryCounts : comptage exact et trie alphabetiquement (deterministe, jamais l'ordre d'insertion)", () => {
  const entries = [entry({ category: "UI" }), entry({ category: "FEATURE" }), entry({ category: "UI" })];
  assert.deepEqual(categoryCounts(entries), [
    ["FEATURE", 1],
    ["UI", 2],
  ]);
});

test("renderProjectTimelineMarkdown : echappe les caracteres '|' dans les champs texte, jamais une table corrompue", () => {
  const entries = [entry({ title: "Titre avec | un pipe", description: "Description | aussi" })];
  const md = renderProjectTimelineMarkdown(entries);
  assert.ok(md.includes("Titre avec \\| un pipe"));
  assert.ok(md.includes("Description \\| aussi"));
});

// HIST-V2C-FIX1 -- FIX B : couverture dediee de l'echappement '|'/'\\'/'\\|'.
// Decoupe une ligne de table GFM en respectant l'echappement (un nombre
// PAIR de '\' consecutifs avant un '|' laisse ce '|' comme delimiteur reel ;
// un nombre IMPAIR le rend litteral) -- meme semantique que le rendu GFM
// reel, pour verifier structurellement qu'aucune cellule n'a ete corrompue.
function splitTableRow(line) {
  const cells = [];
  let current = "";
  let backslashRun = 0;
  for (const ch of line) {
    if (ch === "\\") {
      backslashRun++;
      current += ch;
    } else if (ch === "|" && backslashRun % 2 === 0) {
      cells.push(current);
      current = "";
      backslashRun = 0;
    } else {
      backslashRun = 0;
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

// Inverse exact de escapeMarkdownCell pour le couple ('\\','|') : lecture
// gauche-a-droite, gloutonne -- correcte car l'encodage produit toujours des
// jetons complets de 2 caracteres pour '\\' et '|' (jamais de chevauchement
// ambigu, voir le commentaire de escapeMarkdownCell).
function unescapeCell(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === "\\") {
      out += "\\";
      i++;
    } else if (text[i] === "\\" && text[i + 1] === "|") {
      out += "|";
      i++;
    } else {
      out += text[i];
    }
  }
  return out;
}

function firstDataRow(md) {
  const tableSection = md.split("## Chronologie complète")[1].split("## Résumé par catégorie")[0];
  const row = tableSection.split("\n").find((l) => l.startsWith("| ") && !l.startsWith("|---") && !l.startsWith("| Date |"));
  assert.ok(row, "une ligne de donnees doit exister dans la table");
  return row;
}

test("renderProjectTimelineMarkdown : un backslash seul dans un champ reste dans sa cellule, jamais une table corrompue", () => {
  const entries = [entry({ title: "Chemin C:\\Users\\x", description: "Normal" })];
  const md = renderProjectTimelineMarkdown(entries);
  const cells = splitTableRow(firstDataRow(md));
  assert.equal(cells.length, 9, "7 colonnes + 2 cellules limites vides = 9 elements");
  assert.equal(unescapeCell(cells[4].trim()), "Chemin C:\\Users\\x", "le titre doit se decoder exactement, dans SA cellule (Étape)");
  assert.equal(unescapeCell(cells[6].trim()), "Normal", "la cellule voisine (Description) ne doit pas etre affectee");
});

test("renderProjectTimelineMarkdown : un backslash suivi d'un pipe (\\|) ne casse JAMAIS la table (regression FIX B)", () => {
  const entries = [entry({ title: "Avant", description: "valeur avec \\| dedans", status: "Apres" })];
  const md = renderProjectTimelineMarkdown(entries);
  const row = firstDataRow(md);
  const cells = splitTableRow(row);
  assert.equal(cells.length, 9, "le '\\|' ne doit jamais introduire une colonne supplementaire ni en fusionner deux");
  assert.equal(unescapeCell(cells[6].trim()), "valeur avec \\| dedans", "le contenu doit rester EXACTEMENT dans la cellule Description");
  assert.equal(unescapeCell(cells[4].trim()), "Avant", "la cellule voisine de gauche (Étape) reste intacte");
  assert.equal(unescapeCell(cells[7].trim()), "Apres", "la cellule voisine de droite (Statut) reste intacte");
});

test("renderProjectTimelineMarkdown : pipe seul, backslash seul et '\\|' combines dans le MEME champ -- une seule cellule, jamais corrompue", () => {
  const value = "a | b \\ c \\| d";
  const entries = [entry({ description: value })];
  const md = renderProjectTimelineMarkdown(entries);
  const cells = splitTableRow(firstDataRow(md));
  assert.equal(cells.length, 9);
  assert.equal(unescapeCell(cells[6].trim()), value);
});

test("renderProjectTimelineMarkdown : les retours a la ligne (\\n et \\r\\n) sont collapses en espace, jamais une cellule multi-lignes", () => {
  const entries = [entry({ description: "Ligne 1\nLigne 2\r\nLigne 3" })];
  const md = renderProjectTimelineMarkdown(entries);
  assert.ok(md.includes("Ligne 1 Ligne 2 Ligne 3"));
  assert.equal(md.split("\n").filter((l) => l.includes("Ligne 1")).length, 1, "le contenu doit tenir sur UNE seule ligne physique");
});

test("renderProjectTimelineMarkdown : texte avec des caracteres Markdown ordinaires (*_`#[]) traverse intact, non touche par l'echappement de table", () => {
  const value = "Texte *gras* _italique_ `code` #titre [lien](url)";
  const entries = [entry({ description: value })];
  const md = renderProjectTimelineMarkdown(entries);
  assert.ok(md.includes(value), "seuls '|' et '\\' sont geres par l'echappement de table -- les autres caracteres Markdown restent tels quels");
});

test("renderProjectTimelineMarkdown : l'echappement '\\|' reste deterministe (meme entree -> meme sortie octet pour octet)", () => {
  const entries = [entry({ description: "valeur avec \\| dedans" })];
  assert.equal(renderProjectTimelineMarkdown(entries), renderProjectTimelineMarkdown(entries));
  const entries2 = [entry({ description: "valeur avec \\| dedans" })];
  assert.equal(renderProjectTimelineMarkdown(entries), renderProjectTimelineMarkdown(entries2));
});

test("renderProjectTimelineMarkdown : time:null et commit:null rendus comme '—', jamais 'null' litteral", () => {
  const entries = [entry({ time: null, commit: null })];
  const md = renderProjectTimelineMarkdown(entries);
  assert.ok(!md.includes("null"));
  assert.ok(md.includes("—"));
});

test("renderProjectTimelineMarkdown : tableau vide -> ne plante jamais, section 'Date de naissance' absente", () => {
  const md = renderProjectTimelineMarkdown([]);
  assert.ok(!md.includes("Date de naissance du projet"));
  assert.ok(md.includes("Total : 0 jalon(s)."));
});

test("renderProjectTimelineMarkdown : entree non-array -> traite comme vide, jamais une exception", () => {
  assert.doesNotThrow(() => renderProjectTimelineMarkdown(null));
  assert.doesNotThrow(() => renderProjectTimelineMarkdown(undefined));
  assert.doesNotThrow(() => renderProjectTimelineMarkdown("pas un tableau"));
});
