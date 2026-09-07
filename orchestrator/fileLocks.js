// orchestrator/fileLocks.js — reservation avisee de fichiers entre taches,
// PAS un vrai verrou distribue (voir plan, section 6 : rester simple). Une
// Map en memoire suffit : Node est mono-thread, donc "verifier puis poser"
// est intrinsequement atomique tant qu'aucun await ne s'intercale entre les
// deux (voir acquire ci-dessous, deux passes synchrones).

const path = require("path");

const locks = new Map(); // cheminAbsoluResolu -> { taskId, agentId }

// Refuse tout chemin qui sortirait de projectDir une fois resolu, meme si le
// LLM a fourni un chemin absolu ou avec des "..". C'est la meme garde qu'il
// faut appliquer partout ou un chemin venu d'un LLM touche au disque (voir
// aussi la garde structurelle plus legere dans planValidator.js, qui tourne
// avant meme de connaitre projectDir).
function resolveInsideProject(projectDir, relPath) {
  const root = path.resolve(projectDir);
  const resolved = path.resolve(projectDir, relPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

// Tout ou rien : si un seul fichier demande est hors-projet ou deja reserve
// par une AUTRE tache, aucun verrou n'est pose (pas de reservation partielle
// qui laisserait une tache a moitie bloquee).
function acquire(projectDir, taskId, agentId, files) {
  const resolvedPaths = [];
  for (const f of files) {
    const resolved = resolveInsideProject(projectDir, f);
    if (!resolved) {
      return { ok: false, error: `Chemin hors du dossier de projet: ${f}` };
    }
    const existing = locks.get(resolved);
    if (existing && existing.taskId !== taskId) {
      return {
        ok: false,
        error: `Fichier deja reserve par une autre tache: ${f}`,
        conflictingTaskId: existing.taskId,
      };
    }
    resolvedPaths.push(resolved);
  }
  for (const resolved of resolvedPaths) locks.set(resolved, { taskId, agentId });
  return { ok: true, locked: resolvedPaths };
}

function release(taskId) {
  for (const [file, owner] of locks) {
    if (owner.taskId === taskId) locks.delete(file);
  }
}

function isLocked(projectDir, relPath) {
  const resolved = resolveInsideProject(projectDir, relPath);
  if (!resolved) return true; // hors-projet = traite comme indisponible
  return locks.has(resolved);
}

// Reservee aux tests : repart d'un etat vierge entre deux cas.
function clearAll() {
  locks.clear();
}

module.exports = { resolveInsideProject, acquire, release, isLocked, clearAll };
