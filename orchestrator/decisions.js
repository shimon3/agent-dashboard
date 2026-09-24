// orchestrator/decisions.js — journal d'evenements append-only, leger, pour
// le debug/la reprise (task_queued, task_started, run_interrupted, ...) ET
// pour les decisions lisibles par l'utilisateur ("Security Reviewer cree
// car...") : une decision est juste un evenement de type "decision", pas un
// second log parallele qui pourrait diverger. Persiste via persistence.js
// (cle "decisions"), diffuse aux abonnes (WS dans server.js, branche en M3).

const crypto = require("crypto");

const MAX_EVENTS = 2000;

let events = [];
const listeners = new Set();

function onEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function logEvent(runId, type, payload) {
  const entry = { id: crypto.randomUUID(), runId: runId || null, time: Date.now(), type, payload: payload || {} };
  events.push(entry);
  if (events.length > MAX_EVENTS) events.shift();
  for (const fn of listeners) {
    try {
      fn(entry);
    } catch {
      // un abonne qui plante ne doit pas casser la journalisation elle-meme.
    }
  }
  return entry;
}

// Raccourci pour les decisions "humaines" du journal (section 15 du cahier
// des charges) : meme mecanisme que logEvent, juste un type fixe + une forme
// de payload stable ({message, category}) pour que l'UI n'ait qu'un seul
// format a afficher.
//
// HIST-V1B1 : `extra` (optionnel, retro-compatible) fusionne des champs
// SUPPLEMENTAIRES dans ce meme payload — jamais un second format, jamais une
// deuxieme fonction. Sert UNIQUEMENT a porter un projectId explicite pour
// les rares decisions journalisees AVANT qu'un run existe (team_analysis,
// team_proposal_edit — voir orchestrator/eventAttribution.js,
// PROJECT_SCOPED_WITHOUT_RUN) ; tout appel existant a 3 arguments produit un
// payload strictement identique a avant (message/category uniquement).
//
// HIST-V1B1-FIX1 (revue independante, defaut bloquant) : `extra` est etale
// EN PREMIER, jamais en dernier — message/category restent TOUJOURS les
// valeurs authentiques transmises par l'appelant de logDecision, jamais
// ecrasables par un champ de meme nom glisse dans extra (par erreur ou
// intentionnellement). Seuls des champs VRAIMENT supplementaires (ex.
// projectId) peuvent survivre depuis extra ; message/category gagnent
// TOUJOURS, sans exception, meme si un futur appelant passait extra =
// { message: "...", category: "..." }.
function logDecision(runId, message, category, extra) {
  return logEvent(runId, "decision", { ...extra, message, category: category || "info" });
}

function getEvents(runId) {
  return runId ? events.filter((e) => e.runId === runId) : events.slice();
}

// Reprend le journal persiste au demarrage (voir persistence.js). Ne
// diffuse rien aux abonnes : ce n'est pas un nouvel evenement, juste un
// rechargement d'etat.
function loadEvents(persisted) {
  events = Array.isArray(persisted) ? persisted.slice(-MAX_EVENTS) : [];
}

// Reserve aux tests : repart d'un journal vierge entre deux cas.
function clearAll() {
  events = [];
  listeners.clear();
}

module.exports = { logEvent, logDecision, getEvents, loadEvents, onEvent, clearAll, MAX_EVENTS };
