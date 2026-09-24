// orchestrator/decisionsRetention.js — HIST-V1B2A : primitive de retention
// PURE et TOTALE (jamais d'exception, jamais d'acces disque/horloge/reseau,
// jamais de dependance a orchestrator/eventAttribution.js ni a l'etat
// Equipe). Ce module ignore volontairement ce qu'est un "projet" ou un
// "run" : il regroupe des evenements par une simple cle de bucket que
// l'appelant lui fournit via `classify`, exactement comme
// orchestrator/eventAttribution.js ignore volontairement ce qu'est un
// bucket de retention. C'est orchestrator/teamService.js (HIST-V1B2, futur
// B2B) qui relie les deux en injectant classify = (event) =>
// resolveEventProjectId(event, state.runs) — jamais ce module lui-meme.
//
// Autorite d'eviction UNIQUE : l'ORDRE PHYSIQUE du tableau `events` recu
// (deja append-only/chronologique par construction, voir decisions.js). A
// l'interieur d'un bucket, l'entree du PLUS FAIBLE index physique est
// evincee en premier. `event.time` n'est JAMAIS lu ici, ni comme cle
// primaire ni comme depart d'egalite — un tableau reordonne par erreur, des
// timestamps dupliques/non-monotones/inverses ne changent donc jamais le
// resultat : seule la position dans le tableau recu compte.

const SYSTEM_BUCKET = "__system__";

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
    // Un plafond non exploitable (absent, non entier, negatif) ne provoque
    // jamais d'eviction pour ce bucket — jamais un plafond invente a sa
    // place.
    if (!Number.isInteger(cap) || cap < 0) continue;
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

module.exports = { computeEviction, resolveBucketKey, SYSTEM_BUCKET };
