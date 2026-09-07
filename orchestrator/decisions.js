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
function logDecision(runId, message, category) {
  return logEvent(runId, "decision", { message, category: category || "info" });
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
