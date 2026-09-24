// orchestrator/decisions.js — journal d'evenements append-only, leger, pour
// le debug/la reprise (task_queued, task_started, run_interrupted, ...) ET
// pour les decisions lisibles par l'utilisateur ("Security Reviewer cree
// car...") : une decision est juste un evenement de type "decision", pas un
// second log parallele qui pourrait diverger. Persiste via persistence.js
// (cle "decisions"), diffuse aux abonnes (WS dans server.js, branche en M3).

const crypto = require("crypto");
const decisionsRetention = require("./decisionsRetention");

const MAX_EVENTS = 2000;

let events = [];
const listeners = new Set();

// HIST-V1B2B : configuration de la retention par bucket — activee pour de
// vrai par createTeamService() a la construction (voir teamService.js).
// Reste OPTIONNELLE au niveau de ce module (jamais un require d'un plafond
// en dur ici) : tant que `retentionConfig` est null (jamais appelee, ou
// tests en isolation), logEvent garde son comportement legacy MAX_EVENTS
// global inchange, exactement comme avant B2B.
let retentionConfig = null;

// HIST-V1B2B-FIX1 : proprietaire EXCLUSIF actuel du journal partage — voir
// createHandle() plus bas. `null` tant qu'aucun TeamService n'a jamais ete
// construit (comportement historique de ce module en isolation, ex. dans les
// tests directs de ce fichier, inchange). Ce module reste un singleton
// process-wide DELIBERE (voir l'entete de ce fichier : un seul dossier de
// projet actif a la fois dans cette appli) — jamais un journal instance-scope
// par TeamService (refonte qui toucherait l'integralite des tests
// d'integration TeamService existants, lesquels manipulent aujourd'hui ce
// singleton directement pour leur propre isolation entre cas de test) : ce
// jeton d'ownership resout l'invariant reel (un TeamService REMPLACE ne doit
// plus jamais pouvoir agir sur le journal) sans cette refonte.
let activeOwnerId = null;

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

// HIST-V1B2B-FIX1 : erreur DISTINCTE et nommee (meme convention que
// RetentionInvariantError ci-dessus) pour qu'un TeamService PERIME qui tente
// encore d'agir sur le journal partage echoue fort et immediatement
// identifiable, jamais silencieusement — voir BLOCKER 1 de la revue
// independante (reproduction A/B : un TeamService cree APRES en remplace un
// plus ancien encore utilise ; sans ce garde, l'ancien pouvait continuer a
// journaliser/evincer/compter/persister sur le MEME journal global que le
// nouveau, produisant un instantane incoherent).
class StaleTeamServiceInstanceError extends Error {
  constructor(message) {
    super(message);
    this.name = "StaleTeamServiceInstanceError";
  }
}

// `config` attendu : { classify, perProjectCap, systemCap, systemKey,
// onEvicted }. Une configuration incomplete/mal formee est REFUSEE : renvoie
// `false` et NE TOUCHE JAMAIS a une configuration deja active/valide (une
// configuration invalide qui remplacerait silencieusement une configuration
// qui fonctionnait serait exactement la desactivation silencieuse de la
// retention que HIST-V1B2 FINAL DESIGN interdit) — jamais une reinitialisation
// implicite a null en cas de rejet. C'est a l'APPELANT (voir
// createTeamService, le seul point de production qui appelle ceci) de
// traiter `false` comme fatal : un plafond de production est TOUJOURS un
// entier litteral connu (2000/500), donc un rejet ici ne peut venir que d'un
// vrai defaut de programmation, jamais d'une donnee externe a tolerer.
function configureRetention(config) {
  const valid =
    !!config &&
    typeof config.classify === "function" &&
    Number.isInteger(config.perProjectCap) &&
    config.perProjectCap >= 0 &&
    Number.isInteger(config.systemCap) &&
    config.systemCap >= 0 &&
    (config.systemKey === undefined || (typeof config.systemKey === "string" && config.systemKey.length > 0));
  if (valid) retentionConfig = config;
  return valid;
}

// Applique la retention par bucket de facon SYNCHRONE, AVANT toute
// notification aux abonnes onEvent (voir logEvent) — jamais via onEvent
// lui-meme (best-effort, exceptions avalees, donc inadapte a l'application
// d'un invariant d'etat persiste, voir HIST-V1B2 FINAL DESIGN FIX1 section
// 3). N'est appelee que si retentionConfig est deja valide (voir
// configureRetention) : aucun try/catch ici deliberement — resolveEventProjectId
// reste TOTAL (jamais d'exception, voir eventAttribution.js), et
// computeEviction ne peut lever QUE InvalidRetentionCapError pour un plafond
// mal forme (voir decisionsRetention.js) — impossible ici puisque
// configureRetention a deja valide perProjectCap/systemCap avant d'accepter
// cette config ; si cela se produisait quand meme, ce serait un vrai defaut
// de programmation qui doit remonter fort, jamais un cas a masquer.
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
  // HIST-V1B2B : aucun plafond global apres ceci (voir HIST-V1B2 FINAL
  // DESIGN section 3) — un ancien garde-fou fixe (RETENTION_HARD_CEILING)
  // a ete retire deliberement : au-dela d'environ 10 projets actifs a
  // 2000 chacun, un tel plafond global aurait fini par evincer par ordre
  // physique GLOBAL, ignorant les buckets, recreant exactement l'iniquite
  // inter-projets que la retention par bucket existe pour eliminer. Seuls
  // les plafonds par bucket ci-dessus font foi ; aucun remplacement par un
  // autre nombre arbitraire.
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
//
// HIST-V1B2B : NE tronque PLUS a MAX_EVENTS (ce plafond global n'a de sens
// que pour l'ancien comportement non configure — voir logEvent). Un etat V2
// legitime peut porter LEGITIMEMENT plus de MAX_EVENTS decisions au total
// (plusieurs buckets de projet a leur propre plafond de 2000 chacun, plus
// System a 500) : tronquer ici par ordre physique GLOBAL detruirait de
// l'historique valide au hasard des buckets a chaque redemarrage, exactement
// l'iniquite que la retention par bucket existe pour eliminer (voir
// HIST-V1B2 FINAL DESIGN section 4). Ce module n'a pas besoin de re-imposer
// un plafond au chargement : qui a ECRIT ce tableau (l'ancien code global,
// ou migrateToV2/enforceRetentionSync) l'a deja borne correctement.
// `.slice()` (sans argument) copie le tableau recu sans jamais le muter,
// exactement comme avant.
function loadEvents(persisted) {
  events = Array.isArray(persisted) ? persisted.slice() : [];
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
  activeOwnerId = null;
}

// HIST-V1B2B-FIX1 : POINT D'ENTREE UNIQUE pour un TeamService — voir BLOCKER 1
// de la revue independante. Appelee EXACTEMENT une fois par createTeamService()
// (jamais ailleurs, jamais reappellee sur la meme instance) : devient
// IMMEDIATEMENT et INCONDITIONNELLEMENT le seul proprietaire actif du journal
// partage (memes garanties que configureRetention() ecrasait deja
// retentionConfig avant ce correctif — desormais explicite et nomme). Tout
// handle precedent devient PERIME au meme instant : son moindre appel
// (logEvent/logDecision/getEvents/loadEvents/removeEvents/configureRetention)
// leve StaleTeamServiceInstanceError plutot que d'agir silencieusement sur un
// journal qui ne lui appartient plus — c'est CE echec fort qui empeche la
// reproduction A/B (journal global mute par un A perime, callback de
// retention de B declenchee a tort par cette mutation, A persistant ensuite
// un instantane dont ses propres compteurs n'ont jamais ete mis a jour).
//
// Les fonctions exportees A PLAT ci-dessous (logEvent, getEvents, ...)
// restent volontairement INCHANGEES et jamais gardees par ce jeton : de
// nombreux tests (test/decisions.test.js, test/decisionsRetention.test.js, et
// la manipulation directe du journal dans les tests d'integration
// TeamService existants) appellent le singleton directement, en dehors de
// tout TeamService — leur casser cet acces aurait exige de reecrire
// l'integralite de cette suite, exactement la "grosse refonte" a eviter ici.
function createHandle() {
  const ownerId = Symbol("decisionsOwner");
  activeOwnerId = ownerId;

  function assertOwner() {
    if (activeOwnerId !== ownerId) {
      throw new StaleTeamServiceInstanceError(
        "Ce TeamService a ete remplace par une instance plus recente : operation refusee sur le journal decisions partage (voir HIST-V1B2B-FIX1, BLOCKER 1)."
      );
    }
  }

  return {
    logEvent(...args) {
      assertOwner();
      return logEvent(...args);
    },
    logDecision(...args) {
      assertOwner();
      return logDecision(...args);
    },
    getEvents(...args) {
      assertOwner();
      return getEvents(...args);
    },
    loadEvents(...args) {
      assertOwner();
      return loadEvents(...args);
    },
    removeEvents(...args) {
      assertOwner();
      return removeEvents(...args);
    },
    configureRetention(...args) {
      assertOwner();
      return configureRetention(...args);
    },
    StaleTeamServiceInstanceError,
  };
}

module.exports = {
  logEvent,
  logDecision,
  getEvents,
  loadEvents,
  onEvent,
  clearAll,
  MAX_EVENTS,
  // HIST-V1B2B : configureRetention est desormais appelee pour de vrai par
  // createTeamService() a la construction (voir teamService.js) — reste
  // testable directement ici (retentionConfig retombe au comportement
  // MAX_EVENTS historique tant qu'elle n'a jamais ete appelee avec succes,
  // ex. dans les tests en isolation de ce module).
  removeEvents,
  configureRetention,
  RetentionInvariantError,
  // HIST-V1B2B-FIX1 : voir createHandle() ci-dessus — seul point d'entree
  // reellement utilise par createTeamService() desormais (voir teamService.js).
  createHandle,
  StaleTeamServiceInstanceError,
};
