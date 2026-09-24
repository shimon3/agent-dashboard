// orchestrator/decisionsRetention.js — primitive de retention PURE (jamais
// d'acces disque/horloge/reseau, jamais de dependance a
// orchestrator/eventAttribution.js ni a l'etat Equipe). Ce module ignore
// volontairement ce qu'est un "projet" ou un "run" : il regroupe des
// evenements par une simple cle de bucket que l'appelant lui fournit via
// `classify`, exactement comme orchestrator/eventAttribution.js ignore
// volontairement ce qu'est un bucket de retention. C'est
// orchestrator/teamService.js qui relie les deux en injectant classify =
// (event) => resolveEventProjectId(event, state.runs) — jamais ce module
// lui-meme.
//
// HIST-V1B2B : TOTALE vis-a-vis des EVENEMENTS/du classificateur (jamais
// d'exception provoquee par une donnee historique malformee ou un classify
// qui se comporte mal, voir resolveBucketKey) mais PLUS totale vis-a-vis de
// la CONFIGURATION — un plafond mal forme leve desormais InvalidRetentionCapError
// (voir plus bas) : une fois V2 actif, un plafond invalide est un defaut de
// programmation/configuration, jamais une donnee a tolerer silencieusement.
// Cette distinction (donnee tolerante, politique stricte) est deliberee,
// voir HIST-V1B2 FINAL DESIGN section 2.
//
// Autorite d'eviction UNIQUE : l'ORDRE PHYSIQUE du tableau `events` recu
// (deja append-only/chronologique par construction, voir decisions.js). A
// l'interieur d'un bucket, l'entree du PLUS FAIBLE index physique est
// evincee en premier. `event.time` n'est JAMAIS lu ici, ni comme cle
// primaire ni comme depart d'egalite — un tableau reordonne par erreur, des
// timestamps dupliques/non-monotones/inverses ne changent donc jamais le
// resultat : seule la position dans le tableau recu compte.

const SYSTEM_BUCKET = "__system__";

// HIST-V1B2B : erreur DISTINCTE et nommee pour un plafond de retention mal
// forme — jamais une Error generique, jamais confondue avec
// decisions.RetentionInvariantError (qui couvre un echec DIFFERENT : une
// re-verification post-eviction incoherente, jamais une configuration
// invalide). Des que V2 est actif, un plafond est une politique
// AUTORITAIRE : le confondre avec "illimite" ou "aucune eviction" serait
// desactiver silencieusement l'invariant que ce module existe pour garantir
// — voir HIST-V1B2 FINAL DESIGN section 2. Leve par computeEviction
// elle-meme (jamais par un appelant), avant toute classification/mutation.
class InvalidRetentionCapError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidRetentionCapError";
  }
}

// Un plafond AUTORITAIRE est TOUJOURS un entier non-negatif exact — jamais
// une chaine ("2000"), jamais NaN/Infinity (Number.isInteger rejette deja
// les deux), jamais une fraction, jamais negatif. Deliberement AUCUNE valeur
// ne signifie "illimite" : une fois V2 actif, chaque bucket a toujours un
// plafond reel et precis (2000/500 en production) — inventer un sens a une
// valeur mal formee reviendrait a deviner une politique, jamais accepte ici.
function isValidCap(cap) {
  return Number.isInteger(cap) && cap >= 0;
}

// HIST-V1B2B : plie UNE eviction (un bucket, un compte) dans un objet
// decisionsRetention — fonction PURE (ne mute jamais `retention`, renvoie
// toujours un NOUVEL objet), partagee a l'identique par migrateToV2
// (eviction historique, un seul passage) et par le callback onEvicted de la
// retention en continu (voir orchestrator/teamService.js) : UNE SEULE
// implementation de "System vs projet", jamais deux qui pourraient un jour
// diverger. `retention` doit deja avoir la forme { perProject, system:
// {evictedCount} } (voir persistence.sanitizeRetention/defaultState) —
// jamais reinventee ici.
function applyEvictionCounts(retention, bucketKey, count) {
  if (bucketKey === SYSTEM_BUCKET) {
    return { ...retention, system: { evictedCount: retention.system.evictedCount + count } };
  }
  const previous = retention.perProject[bucketKey];
  return {
    ...retention,
    perProject: {
      ...retention.perProject,
      [bucketKey]: { evictedCount: (previous ? previous.evictedCount : 0) + count },
    },
  };
}

// classify(event) doit renvoyer soit un identifiant de bucket (chaine non
// vide, typiquement un projectId), soit une valeur fausse (null/undefined) —
// toute valeur fausse ou non-chaine retombe sur `systemKey` (comportement
// "non-attribuable -> System" impose par le design approuve), jamais une
// invention d'un autre bucket. `classify` non fourni ou non-fonction :
// TOUT est traite comme System, jamais une exception.
function resolveBucketKey(event, classify, systemKey) {
  if (typeof classify !== "function") return systemKey;
  let resolved;
  try {
    resolved = classify(event);
  } catch {
    // Ne devrait jamais arriver (resolveEventProjectId est deja concu pour
    // ne jamais lever, voir HIST-V1B1) ; si un classify injecte le fait
    // quand meme, on ne laisse JAMAIS ce module lui-meme devenir non-total —
    // repli sur System, jamais une exception qui romprait computeEviction.
    resolved = null;
  }
  return typeof resolved === "string" && resolved ? resolved : systemKey;
}

// Renvoie { evictedIds, evictedByBucket } :
//  - evictedIds : liste (dans un ordre non signifiant) des `id` d'evenements
//    a retirer physiquement du tableau (voir decisions.removeEvents) ;
//  - evictedByBucket : Map<bucketKey, count> — jamais recalculable depuis le
//    tableau apres coup (une fois evince, l'evenement ne porte plus la
//    preuve de son eviction), c'est ce compte qui alimente
//    state.decisionsRetention.
//
// N'evince JAMAIS l'entree la plus RECENTE d'un bucket : pour un bucket en
// exces de `excess` entrees, ce sont exactement les `excess` entrees de plus
// faible index dans CE bucket qui sont choisies — les buckets sont
// independants (un bucket en exces n'affecte jamais le compte ni le choix
// d'un autre bucket).
function computeEviction(events, classify, options) {
  const { perProjectCap, systemCap, systemKey = SYSTEM_BUCKET } = options || {};

  // HIST-V1B2B : plafonds valides UNCONDITIONNELLEMENT, AVANT toute
  // classification/regroupement/mutation — meme si `events` est vide, meme
  // si aucun bucket n'aurait actuellement besoin d'eviction. Un plafond mal
  // forme est desormais un defaut de configuration/programmation qui doit
  // echouer FORT et TOT, jamais une "absence de plafond" silencieusement
  // interpretee comme "aucune eviction" (voir HIST-V1B2 FINAL DESIGN section
  // 2 : "must never silently disable a V2 retention cap"). Ceci protege
  // AUSSI bien le chemin configure (decisions.configureRetention, deja
  // strict a son propre niveau) que l'appel DIRECT de migrateToV2 (qui ne
  // passe jamais par ce garde-fou de configuration).
  if (!isValidCap(perProjectCap)) {
    throw new InvalidRetentionCapError("perProjectCap must be a non-negative integer");
  }
  if (!isValidCap(systemCap)) {
    throw new InvalidRetentionCapError("systemCap must be a non-negative integer");
  }
  const list = Array.isArray(events) ? events : [];

  // Un seul passage dans l'ordre physique du tableau : chaque bucket
  // accumule ses entrees dans le MEME ordre relatif que `list` (jamais trie,
  // jamais reordonne) — c'est cet ordre qui fait foi pour "plus ancien".
  const buckets = new Map();
  for (const event of list) {
    const bucketKey = resolveBucketKey(event, classify, systemKey);
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push(event);
  }

  const evictedIds = [];
  const evictedByBucket = new Map();

  for (const [bucketKey, bucketEvents] of buckets) {
    const cap = bucketKey === systemKey ? systemCap : perProjectCap;
    const excess = bucketEvents.length - cap;
    if (excess <= 0) continue;

    let evictedCount = 0;
    for (let i = 0; i < excess; i++) {
      const candidate = bucketEvents[i];
      if (candidate && typeof candidate.id === "string" && candidate.id) {
        evictedIds.push(candidate.id);
        evictedCount++;
      }
      // Un evenement sans `id` exploitable (ne devrait jamais arriver : voir
      // decisions.logEvent, qui pose toujours un crypto.randomUUID()) reste
      // en place plutot que de risquer une eviction par une cle invalide —
      // jamais une devinette sur "lequel" retirer.
    }
    if (evictedCount) evictedByBucket.set(bucketKey, evictedCount);
  }

  return { evictedIds, evictedByBucket };
}

module.exports = { computeEviction, resolveBucketKey, applyEvictionCounts, SYSTEM_BUCKET, InvalidRetentionCapError };
