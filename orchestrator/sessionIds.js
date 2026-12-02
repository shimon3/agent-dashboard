// orchestrator/sessionIds.js — identite de session CLI par agent, jamais
// par provider. Verifie via `claude --help` / `codex exec resume --help`
// reels (voir le plan) : Claude accepte --session-id <uuid> a la creation et
// --resume <uuid> ensuite ; Codex n'assigne pas d'id a la creation mais son
// session_id est lisible en clair sur la 1ere ligne de son fichier
// $CODEX_HOME/sessions/**/*.jsonl (~/.codex par defaut, voir codexSessionsDir).
//
// La detection des flags est DYNAMIQUE et mise en cache en memoire (jamais
// persistee) : une CLI installee peut changer de version pendant que le
// serveur ne tourne pas, donc on ne suppose jamais qu'un flag restera
// present pour toujours. Si la sonde ne trouve pas ce qui est attendu, on
// retombe sur le comportement historique (--continue / resume --last) sans
// planter. AUCUNE fonction ici n'appelle reellement claude/codex par
// defaut : `probe` est toujours injecte par l'appelant (server.js branchera
// dessus en M3 avec runQuick ; les tests injectent un mock).

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const capabilityCache = new Map(); // provider -> { sessionById }

async function detectCapabilities(provider, probe) {
  if (capabilityCache.has(provider)) return capabilityCache.get(provider);

  let caps = { sessionById: false };
  try {
    if (provider === "claude") {
      const res = await probe("claude", ["--help"]);
      const output = res?.output || "";
      caps = { sessionById: /--session-id\b/.test(output) && /--resume\b/.test(output) };
    } else if (provider === "codex") {
      const res = await probe("codex", ["exec", "resume", "--help"]);
      const output = res?.output || "";
      caps = { sessionById: /SESSION_ID/.test(output) };
    }
  } catch {
    caps = { sessionById: false };
  }

  capabilityCache.set(provider, caps);
  return caps;
}

// Reserve aux tests (et a un futur bouton "redetecter" cote UI) : oublie le
// resultat mis en cache pour reforcer une sonde reelle au prochain appel.
function clearCapabilityCache() {
  capabilityCache.clear();
}

// Claude : id assigne PAR NOUS des la creation. L'unicite vient de
// crypto.randomUUID(), mais l'isolation reelle (deux runs qui ne se
// marchent jamais dessus) vient du fait que cet id est toujours utilise
// avec le sessionKey complet de l'agent (projectId::runId::provider::...,
// voir agentModel.js) — jamais tout seul.
function issueClaudeSessionId() {
  return crypto.randomUUID();
}

// SEC-P1E : dossier des sessions Codex du profil REELLEMENT utilise. Codex
// lit et ecrit sous $CODEX_HOME quand cette variable est definie (verifie en
// laboratoire : sessions et journaux ecrits dans le CODEX_HOME isole, jamais
// sous ~/.codex) ; ~/.codex n'est que la valeur par defaut de Codex lui-meme.
// Les processus Codex lances par Agent Dashboard heritent de l'environnement
// du serveur : c'est donc CE process.env qui fait foi par defaut.
function codexSessionsDir(env = process.env) {
  const home = env && typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  return home ? path.join(path.resolve(home), "sessions") : path.join(os.homedir(), ".codex", "sessions");
}

const CODEX_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// SEC-P1E : fichier de session Codex d'un identifiant EXACT. Codex nomme ses
// fichiers `rollout-<horodatage>-<session id>.jsonl` (verifie en
// laboratoire, Codex 0.162.1). Jamais de recherche par date de modification
// ni par correspondance approximative : identifiant invalide, aucun fichier,
// ou PLUSIEURS fichiers pour ce meme identifiant -> null (jamais un choix).
function findCodexSessionFileById(sessionId, { sessionsDir, listSessionFiles } = {}) {
  if (typeof sessionId !== "string" || !CODEX_SESSION_ID.test(sessionId)) return null;
  const dir = sessionsDir || codexSessionsDir();
  const list = listSessionFiles || defaultListSessionFiles;
  const suffix = `-${sessionId.toLowerCase()}.jsonl`;
  const matches = list(dir).filter((file) => {
    const base = path.basename(file).toLowerCase();
    return base.startsWith("rollout-") && base.endsWith(suffix);
  });
  return matches.length === 1 ? matches[0] : null;
}

function defaultListSessionFiles(dir) {
  const out = [];
  function walk(d) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".jsonl")) out.push(full);
    }
  }
  walk(dir);
  return out;
}

// Codex ne permet pas d'assigner un id a la creation : on le decouvre apres
// coup en cherchant, parmi les fichiers de session recents, celui dont la
// meta de premiere ligne correspond a CE projectDir (isolation : un fichier
// d'un autre projet ne peut jamais etre pris par erreur, meme s'il est plus
// recent). `since` ecarte tout fichier anterieur au lancement de l'appel
// (evite de reprendre une vieille session du meme dossier). Toutes les
// dependances IO sont injectables pour ne jamais toucher le vrai disque
// dans les tests.
function discoverCodexSessionId(
  projectDir,
  { since, sessionsDir, listSessionFiles, readFile, statFile } = {}
) {
  const dir = sessionsDir || codexSessionsDir();
  const list = listSessionFiles || defaultListSessionFiles;
  const read = readFile || ((f) => fs.readFileSync(f, "utf8"));
  const stat = statFile || ((f) => fs.statSync(f));
  const root = path.resolve(projectDir);

  let best = null;
  for (const file of list(dir)) {
    let fileStat;
    try {
      fileStat = stat(file);
    } catch {
      continue;
    }
    if (since && fileStat.mtimeMs < since) continue;

    let firstLine;
    try {
      firstLine = read(file).split("\n", 1)[0];
    } catch {
      continue;
    }
    let meta;
    try {
      meta = JSON.parse(firstLine);
    } catch {
      continue;
    }
    const sessionId = meta?.payload?.session_id;
    const cwd = meta?.payload?.cwd;
    if (!sessionId || !cwd || path.resolve(cwd) !== root) continue;

    if (!best || fileStat.mtimeMs > best.mtimeMs) best = { sessionId, mtimeMs: fileStat.mtimeMs };
  }
  return best ? best.sessionId : null;
}

// Historique des conversations, Etape 2 : verifie qu'UN sessionId Claude
// PRECIS existe encore reellement sur disque pour CE projet — jamais une
// confiance aveugle en un id stocke un jour dans une conversation. Claude
// nomme son fichier de session exactement `<sessionId>.jsonl` (verifie
// directement sur une vraie installation : ~/.claude/projects/<dossier
// derive du cwd>/<sessionId>.jsonl), donc une recherche par NOM DE FICHIER
// est deja un filtre fort — mais le contenu est quand meme confirme (au
// moins une ligne porte "cwd" egal au projectDir attendu), meme discipline
// d'isolation que discoverCodexSessionId ci-dessus. Reutilise
// defaultListSessionFiles (meme parcours recursif que pour Codex) : les
// deux CLI ecrivent des .jsonl, seule l'ARBORESCENCE differe
// (~/.claude/projects/** vs ~/.codex/sessions/**), jamais une deuxieme
// implementation de parcours de dossier.
function verifyClaudeSessionExists(
  sessionId,
  projectDir,
  { sessionsDir, listSessionFiles, readFile } = {}
) {
  if (typeof sessionId !== "string" || !sessionId) return false;
  const dir = sessionsDir || path.join(os.homedir(), ".claude", "projects");
  const list = listSessionFiles || defaultListSessionFiles;
  const read = readFile || ((f) => fs.readFileSync(f, "utf8"));
  const root = path.resolve(projectDir);

  const target = list(dir).find((file) => path.basename(file, ".jsonl") === sessionId);
  if (!target) return false;

  let content;
  try {
    content = read(target);
  } catch {
    return false;
  }
  return content.split("\n").some((line) => {
    if (!line) return false;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    return typeof parsed.cwd === "string" && path.resolve(parsed.cwd) === root;
  });
}

// Historique des conversations, Etape 2 : meme parcours que
// discoverCodexSessionId, mais verifie un id PRECIS deja connu plutot que
// d'en decouvrir "le plus recent depuis X" — utilise au moment d'une reprise
// explicite pour confirmer que la session stockee existe TOUJOURS et
// appartient bien a ce projet (jamais une confiance aveugle en un id stocke
// un jour). `since` n'a ici aucun sens (on cherche un id EXACT, pas "le plus
// recent") : delibérement absent, contrairement a discoverCodexSessionId.
function verifyCodexSessionExists(
  sessionId,
  projectDir,
  { sessionsDir, listSessionFiles, readFile } = {}
) {
  if (typeof sessionId !== "string" || !sessionId) return false;
  const dir = sessionsDir || codexSessionsDir();
  const list = listSessionFiles || defaultListSessionFiles;
  const read = readFile || ((f) => fs.readFileSync(f, "utf8"));
  const root = path.resolve(projectDir);

  for (const file of list(dir)) {
    let firstLine;
    try {
      firstLine = read(file).split("\n", 1)[0];
    } catch {
      continue;
    }
    let meta;
    try {
      meta = JSON.parse(firstLine);
    } catch {
      continue;
    }
    const foundId = meta?.payload?.session_id;
    const cwd = meta?.payload?.cwd;
    if (foundId === sessionId && typeof cwd === "string" && path.resolve(cwd) === root) return true;
  }
  return false;
}

module.exports = {
  detectCapabilities,
  clearCapabilityCache,
  issueClaudeSessionId,
  discoverCodexSessionId,
  defaultListSessionFiles,
  verifyClaudeSessionExists,
  verifyCodexSessionExists,
  codexSessionsDir,
  findCodexSessionFileById,
};
