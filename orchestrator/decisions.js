// orchestrator/decisions.js — journal d'evenements append-only, leger, pour
// le debug/la reprise (task_queued, task_started, run_interrupted, ...) ET
// pour les decisions lisibles par l'utilisateur ("Security Reviewer cree
// car...") : une decision est juste un evenement de type "decision", pas un
// second log parallele qui pourrait diverger. Persiste via persistence.js
// (cle "decisions"), diffuse aux abonnes (WS dans server.js, branche en M3).

const crypto = require("crypto");
const decisionsRetention = require("./decisionsRetention");

const MAX_EVENTS = 2000;

// HIST-V1B2A : garde-fou ABSOLU, independant de configureRetention —
// jamais le mecanisme d'application de la retention par bucket (qui reste
// enforceRetentionSync ci-dessous), seulement un filet de derniere ligne si
// celui-ci echouait a contenir la taille reelle malgre lui (ex. classify
// systematiquement faux mais jamais lui-meme en exception, voir plus bas).
// Tres au-dessus de la somme realiste des plafonds par bucket : ne doit
// normalement jamais se declencher.
const RETENTION_HARD_CEILING = 20000;

let events = [];
const listeners = new Set();

// HIST-V1B2A : configuration OPTIONNELLE de la retention par bucket —
// jamais active tant que createTeamService() ne l'appelle pas explicitement
// (voir teamService.js, PAS encore fait en B2A). Tant que `retentionConfig`
// est null, logEvent garde EXACTEMENT son comportement historique
// (MAX_EVENTS global, voir plus bas) : aucun changement de comportement pour
// un vrai fichier V1 tant que B2B n'active pas ceci.
let retentionConfig = null;

// Erreur DISTINCTE et nommee (jamais une Error generique) pour qu'un echec
// du controle de coherence post-eviction (voir enforceRetentionSync) soit
// immediatement attribuable dans une pile d'appel ou un test, plutot que
// silencieusement absorbe — voir HIST-V1B2 FINAL DESIGN FIX1 section 3 :
// onEvent (best-effort, exceptions avalees) est volontairement exclu du
// chemin d'application de la retention, precisement pour eviter qu'un echec
// ici puisse jamais devenir silencieux.
class RetentionInvariantError extends Error {
  constructor(message) {
    super(message);
    this.name = "RetentionInvariantError";
  }
}

// `config` attendu : { classify, perProjectCap, systemCap, systemKey,
// onEvicted }. Une configuration incomplete/mal formee est REFUSEE
// (retentionConfig retombe a null, comportement legacy inchange) plutot que
// d'activer une application partielle/silencieusement cassee de la
// retention.
function configureRetention(config) {
  const valid =
    !!config &&
    typeof config.classify === "function" &&
    Number.isInteger(config.perProjectCap) &&
    config.perProjectCap >= 0 &&
    Number.isInteger(config.systemCap) &&
    config.systemCap >= 0;
  retentionConfig = valid ? config : null;
}

// Applique la retention par bucket de facon SYNCHRONE, AVANT toute
// notification aux abonnes onEvent (voir logEvent) — jamais via onEvent
// lui-meme (best-effort, exceptions avalees, donc inadapte a l'application
// d'un invariant d'etat persiste, voir HIST-V1B2 FINAL DESIGN FIX1 section
// 3). N'est appelee que si retentionConfig est deja valide (voir
// configureRetention) : aucun try/catch ici delibermeent — computeEviction
// et resolveEventProjectId sont concus pour etre TOTAUX (jamais
// d'exception, voir leurs propres entetes), donc un echec ici serait un
// vrai defaut de programmation, jamais un cas attendu a masquer.
function enforceRetentionSync() {
  const { classify, perProjectCap, systemCap, systemKey = decisionsRetention.SYSTEM_BUCKET, onEvicted } = retentionConfig;
  const { evictedIds, evictedByBucket } = decisionsRetention.computeEviction(events, classify, {
    perProjectCap,
    systemCap,
    systemKey,
  });

  if (evictedIds.length) {
    const idSet = new Set(evictedIds);
    events = events.filter((e) => !idSet.has(e.id));

    for (const [bucketKey, count] of evictedByBucket) {
      // Controle de coherence post-eviction : ne devrait JAMAIS se
      // declencher si classify est deterministe (voir l'entete ci-dessus) —
      // filet de securite explicite plutot qu'une absence totale de
      // verification.
      const cap = bucketKey === systemKey ? systemCap : perProjectCap;
      const remaining = events.filter((e) => decisionsRetention.resolveBucketKey(e, classify, systemKey) === bucketKey).length;
      if (Number.isInteger(cap) && remaining > cap) {
        throw new RetentionInvariantError(
          `Bucket "${bucketKey}" toujours au-dessus du plafond (${remaining} > ${cap}) apres eviction.`
        );
      }
      if (typeof onEvicted === "function") onEvicted(bucketKey, count);
    }
  }

  // Garde-fou absolu (voir RETENTION_HARD_CEILING) : reduction brutale par
  // ordre physique global, jamais un remplacement de la retention par
  // bucket ci-dessus — ne doit normalement jamais s'executer.
  if (events.length > RETENTION_HARD_CEILING) {
    events = events.slice(events.length - RETENTION_HARD_CEILING);
  }
}

function onEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function logEvent(runId, type, payload) {
  const entry = { id: crypto.randomUUID(), runId: runId || null, time: Date.now(), type, payload: payload || {} };
  events.push(entry);
  if (retentionConfig) {
    enforceRetentionSync();
  } else if (events.length > MAX_EVENTS) {
    events.shift();
  }
  for (const fn of listeners) {
    try {
      fn(entry);
    } catch {
      // un abonne qui plante ne doit pas casser la journalisation elle-meme.
    }
  }
  return entry;
}

// HIST-V1B2A : retire physiquement les entrees dont l'id figure dans `ids`
// (Array.prototype.filter preserve l'ordre relatif des survivants, jamais un
// re-tri). Les id inconnus sont silencieusement ignores (aucune erreur, ils
// ne correspondent a rien) — jamais diffuse aux abonnes onEvent : ce n'est
// pas un nouvel evenement, exactement le meme principe que loadEvents
// ci-dessous. Reservee a l'usage interne d'enforceRetentionSync et a la
// future migration V1->V2 (HIST-V1B2, B2A) — jamais appelee ailleurs.
function removeEvents(ids) {
  if (!Array.isArray(ids) || !ids.length) return;
  const idSet = new Set(ids);
  events = events.filter((e) => !idSet.has(e.id));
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

// Reserve aux tests : repart d'un journal vierge entre deux cas. Reinitialise
// AUSSI retentionConfig (HIST-V1B2A) : sans cela, un test qui appelle
// configureRetention() laisserait cette configuration fuiter vers le test
// suivant (le module est un singleton partage par tous les tests d'un meme
// fichier, exactement comme events/listeners).
function clearAll() {
  events = [];
  listeners.clear();
  retentionConfig = null;
}

module.exports = {
  logEvent,
  logDecision,
  getEvents,
  loadEvents,
  onEvent,
  clearAll,
  MAX_EVENTS,
  // HIST-V1B2A : infrastructure de retention preparatoire — removeEvents et
  // configureRetention sont testables directement, mais AUCUN appelant de
  // production (createTeamService en B2A) n'invoque encore configureRetention
  // : tant qu'elle n'est pas appelee, logEvent garde son comportement
  // MAX_EVENTS historique inchange.
  removeEvents,
  configureRetention,
  RetentionInvariantError,
};
