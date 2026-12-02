// orchestrator/classicHistory.js — historique PERSISTANT des orchestrations
// classiques (maitre/esclave). Jusqu'ici, ces runs vivaient uniquement en
// memoire (variable `orchestration` de server.js) et disparaissaient au
// redemarrage.
//
// Principe : un "recorder" observe les MEMES evenements que ceux deja
// diffuses au navigateur (orchestration-status, plan, subtask-status,
// handoff, review) — jamais une seconde source de verite. Le run est ecrit
// sur disque a sa fin, quel que soit le chemin de sortie (succes, echec,
// arret, plan inexploitable), via finish() appele dans un `finally`.
//
// Fichier separe de orchestrator-state.json (mode Equipe) : aucune
// interaction avec son schema/migration. Ecriture atomique (tmp + rename),
// meme discipline que persistence.js:saveState. Retention bornee
// (MAX_ENTRIES, les plus anciens sont evinces).

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const MAX_ENTRIES = 100;
const MAX_TEXT = 4000;
const TERMINAL_STATUSES = ["done", "failed", "stopped", "error"];

function defaultHistoryFile() {
  return path.join(os.homedir(), ".agent-dashboard", "classic-history.json");
}

function clip(text, max = MAX_TEXT) {
  if (typeof text !== "string") return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function loadEntries(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed && parsed.entries) ? parsed.entries.filter((e) => e && typeof e.id === "string") : [];
  } catch {
    // Jamais ecrase en silence : mis de cote pour inspection, on repart vide.
    try {
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {
      /* deja disparu */
    }
    return [];
  }
}

function saveEntries(file, entries) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function createClassicHistory({ file = defaultHistoryFile(), maxEntries = MAX_ENTRIES, now = () => new Date() } = {}) {
  function list() {
    // Plus recent d'abord, sans le detail lourd (journal/review).
    return loadEntries(file)
      .slice()
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      .map((e) => ({
        id: e.id,
        goal: e.goal,
        master: e.master,
        slave: e.slave,
        projectRoot: e.projectRoot || null,
        status: e.status,
        startedAt: e.startedAt,
        endedAt: e.endedAt || null,
        subtaskCount: Array.isArray(e.subtasks) ? e.subtasks.length : 0,
        subtasksDone: Array.isArray(e.subtasks) ? e.subtasks.filter((s) => s.status === "done").length : 0,
        error: e.error || null,
      }));
  }

  function get(id) {
    return loadEntries(file).find((e) => e.id === id) || null;
  }

  function persist(entry) {
    const entries = loadEntries(file).filter((e) => e.id !== entry.id);
    entries.push(entry);
    entries.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
    while (entries.length > maxEntries) entries.shift();
    saveEntries(file, entries);
  }

  // Un recorder par orchestration. observe(msg) recoit chaque message
  // diffuse ; finish() ecrit l'entree (idempotent).
  function startRecording({ goal, master, slave, projectRoot }) {
    const entry = {
      id: crypto.randomUUID(),
      goal: clip(goal, 2000),
      master,
      slave,
      projectRoot: projectRoot || null,
      status: "planning",
      startedAt: now().toISOString(),
      endedAt: null,
      subtasks: [],
      journal: [],
      review: null,
      error: null,
      phase: null,
    };
    let finished = false;

    function observe(msg) {
      if (finished || !msg || typeof msg !== "object") return;
      switch (msg.type) {
        case "orchestration-status":
          if (typeof msg.status === "string") entry.status = msg.status;
          if (msg.error) entry.error = clip(String(msg.error), 2000);
          if (msg.phase) entry.phase = msg.phase;
          break;
        case "plan":
          if (Array.isArray(msg.subtasks)) {
            entry.subtasks = msg.subtasks.map((s) => ({
              assignee: s.assignee,
              task: clip(s.task, 2000),
              files: Array.isArray(s.files) ? s.files.slice(0, 50) : [],
              status: "pending",
            }));
          }
          break;
        case "subtask-status":
          if (Number.isInteger(msg.index) && entry.subtasks[msg.index]) entry.subtasks[msg.index].status = msg.status;
          break;
        case "handoff":
          if (msg.entry) entry.journal.push({ assignee: msg.entry.assignee, task: clip(msg.entry.task, 500), summary: clip(msg.entry.summary, 1000) });
          break;
        case "review":
          entry.review = clip(msg.text);
          break;
        default:
          break;
      }
    }

    function finish() {
      if (finished) return entry;
      finished = true;
      // Une sortie sans statut terminal diffuse (exception inattendue) n'est
      // jamais presentee comme un succes.
      if (!TERMINAL_STATUSES.includes(entry.status)) {
        entry.error = entry.error || "Orchestration interrompue sans statut final.";
        entry.status = "error";
      }
      entry.endedAt = now().toISOString();
      persist(entry);
      return entry;
    }

    return { id: entry.id, observe, finish };
  }

  return { list, get, startRecording, file };
}

module.exports = { createClassicHistory, defaultHistoryFile, MAX_ENTRIES };
