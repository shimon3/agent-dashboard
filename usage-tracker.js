// usage-tracker.js — lit en direct les journaux locaux que Claude Code et
// Codex CLI ecrivent deja sur la machine (aucune reconnexion necessaire,
// aucune cle API : ce sont les memes fichiers que les CLI utilisent pour
// leurs propres commandes /usage et /status).
//
// Claude Code : ~/.claude/projects/**/*.jsonl
// Codex CLI   : ~/.codex/sessions/**/*.jsonl
//
// Le format exact de ces fichiers n'est pas documente officiellement et peut
// varier selon la version des CLI : le parsing ci-dessous est volontairement
// tolerant (il ignore silencieusement ce qu'il ne reconnait pas) plutot que
// de planter ou d'inventer des chiffres.

const fs = require("fs");
const path = require("path");
const os = require("os");

const HOME = os.homedir();
const CLAUDE_LOG_DIR = process.env.CLAUDE_LOG_DIR || path.join(HOME, ".claude", "projects");
const CODEX_LOG_DIR = process.env.CODEX_LOG_DIR || path.join(HOME, ".codex", "sessions");

const state = {
  claude: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  codex: { input: 0, output: 0, cached: 0, reasoning: 0 },
};

const fileOffsets = new Map(); // chemin -> octets deja lus
const codexBaseline = new Map(); // chemin -> derniers totaux cumules vus, pour calculer un delta

// Claude Code ecrit parfois la MEME entree assistant deux fois de suite dans
// le fichier .jsonl, avec le meme message.id et le meme usage (observe en
// pratique sur des tours qui utilisent un outil) : sans deduplication, ces
// tours sont comptes deux fois et gonflent artificiellement les totaux.
// Cet ensemble retient les message.id deja compabilises, et est borne +
// persiste pour rester efficace meme apres un redemarrage de l'app.
const seenClaudeMessageIds = new Set();
const MAX_SEEN_IDS = 5000;

function rememberClaudeMessageId(id) {
  if (!id) return false; // pas d'id exploitable : on ne peut pas dedupliquer, on compte (comportement d'avant)
  if (seenClaudeMessageIds.has(id)) return true;
  seenClaudeMessageIds.add(id);
  if (seenClaudeMessageIds.size > MAX_SEEN_IDS) {
    seenClaudeMessageIds.delete(seenClaudeMessageIds.values().next().value);
  }
  return false;
}

// Persistance : sans ca, les compteurs repartiraient de zero a chaque
// redemarrage de l'app, ce qui donne l'impression de chiffres au hasard.
// On sauvegarde l'etat sur disque pour avoir un vrai total cumule dans le temps.
const STATE_DIR = path.join(HOME, ".agent-dashboard");
const STATE_FILE = path.join(STATE_DIR, "usage-state.json");

function loadPersisted() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (raw.state) {
      state.claude = { ...state.claude, ...raw.state.claude };
      state.codex = { ...state.codex, ...raw.state.codex };
    }
    if (raw.fileOffsets) {
      for (const [k, v] of Object.entries(raw.fileOffsets)) fileOffsets.set(k, v);
    }
    if (raw.codexBaseline) {
      for (const [k, v] of Object.entries(raw.codexBaseline)) codexBaseline.set(k, v);
    }
    if (Array.isArray(raw.seenClaudeMessageIds)) {
      for (const id of raw.seenClaudeMessageIds) seenClaudeMessageIds.add(id);
    }
    return true;
  } catch {
    return false;
  }
}

function persist() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({
        state,
        fileOffsets: Object.fromEntries(fileOffsets),
        codexBaseline: Object.fromEntries(codexBaseline),
        seenClaudeMessageIds: Array.from(seenClaudeMessageIds),
      })
    );
  } catch {
    // pas grave si ca echoue une fois : on reessaiera au prochain scan
  }
}

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // dossier absent (CLI jamais utilisee, ou chemin different) : pas une erreur fatale
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

function readNewLines(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return [];
  }
  const prevOffset = fileOffsets.get(filePath) || 0;
  if (stat.size <= prevOffset) {
    if (stat.size < prevOffset) fileOffsets.set(filePath, 0); // fichier tronque/recree entre deux scans
    return [];
  }
  const length = stat.size - prevOffset;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(filePath, "r");
  fs.readSync(fd, buffer, 0, length, prevOffset);
  fs.closeSync(fd);
  fileOffsets.set(filePath, stat.size);
  return buffer.toString("utf8").split("\n").filter(Boolean);
}

function num(v) {
  return typeof v === "number" && !Number.isNaN(v) ? v : 0;
}

// Reprend l'etat sauvegarde s'il existe (vrai total cumule dans le temps).
// Sinon (premiere ouverture), demarre le comptage a partir de maintenant :
// on n'importe pas d'un coup des mois d'historique deja present sur la machine.
function initBaseline() {
  if (loadPersisted()) return;

  for (const f of walk(CLAUDE_LOG_DIR)) {
    try { fileOffsets.set(f, fs.statSync(f).size); } catch {}
  }
  for (const f of walk(CODEX_LOG_DIR)) {
    try {
      fileOffsets.set(f, fs.statSync(f).size);
      const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        let obj;
        try { obj = JSON.parse(lines[i]); } catch { continue; }
        if (obj?.payload?.type !== "token_count") continue;
        const totals = obj.payload?.info?.total_token_usage || obj.payload?.info?.last_token_usage;
        if (!totals) continue;
        codexBaseline.set(f, {
          input: num(totals.input_tokens),
          output: num(totals.output_tokens),
          cached: num(totals.cached_input_tokens),
          reasoning: num(totals.reasoning_output_tokens),
        });
        break;
      }
    } catch {}
  }
  persist();
}

function reset() {
  state.claude = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  state.codex = { input: 0, output: 0, cached: 0, reasoning: 0 };
  codexBaseline.clear();
  fileOffsets.clear();
  seenClaudeMessageIds.clear();
  for (const f of walk(CLAUDE_LOG_DIR)) {
    try { fileOffsets.set(f, fs.statSync(f).size); } catch {}
  }
  for (const f of walk(CODEX_LOG_DIR)) {
    try { fileOffsets.set(f, fs.statSync(f).size); } catch {}
  }
  persist();
}

// Claude Code journalise l'usage par tour (pas cumule) : on additionne chaque ligne.
function scanClaude() {
  let changed = false;
  for (const f of walk(CLAUDE_LOG_DIR)) {
    for (const line of readNewLines(f)) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const usage = obj?.message?.usage || obj?.usage;
      if (!usage) continue;
      // Voir seenClaudeMessageIds plus haut : certains tours (typiquement
      // avec appel d'outil) sont journalises deux fois a l'identique.
      if (rememberClaudeMessageId(obj?.message?.id)) continue;
      state.claude.input += num(usage.input_tokens);
      state.claude.output += num(usage.output_tokens);
      state.claude.cacheRead += num(usage.cache_read_input_tokens);
      state.claude.cacheWrite += num(usage.cache_creation_input_tokens);
      changed = true;
    }
  }
  return changed;
}

// Codex CLI journalise des totaux CUMULES par fichier de session : on calcule
// un delta par rapport a la derniere valeur vue pour ce fichier.
function scanCodex() {
  let changed = false;
  for (const f of walk(CODEX_LOG_DIR)) {
    for (const line of readNewLines(f)) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj?.payload?.type !== "token_count") continue;
      const totals = obj.payload?.info?.total_token_usage || obj.payload?.info?.last_token_usage;
      if (!totals) continue;

      const cur = {
        input: num(totals.input_tokens),
        output: num(totals.output_tokens),
        cached: num(totals.cached_input_tokens),
        reasoning: num(totals.reasoning_output_tokens),
      };

      if (!codexBaseline.has(f)) {
        // Premiere fois qu'on voit ce fichier : on memorise le total actuel
        // sans l'ajouter, pour ne pas compter l'historique d'avant le demarrage.
        codexBaseline.set(f, cur);
        continue;
      }
      const prev = codexBaseline.get(f);
      state.codex.input += Math.max(0, cur.input - prev.input);
      state.codex.output += Math.max(0, cur.output - prev.output);
      state.codex.cached += Math.max(0, cur.cached - prev.cached);
      state.codex.reasoning += Math.max(0, cur.reasoning - prev.reasoning);
      codexBaseline.set(f, cur);
      changed = true;
    }
  }
  return changed;
}

module.exports = { initBaseline, reset, scanClaude, scanCodex, persist, state, CLAUDE_LOG_DIR, CODEX_LOG_DIR };
