// orchestrator/executionOwnership.js — SEC-P0.7B-FIX1 : controleur unique du
// cycle de vie d'une execution tracee (processTree), partage PAR
// L'IMPLEMENTATION (pas seulement par description) entre server.js et les
// tests. La revue independante SEC-P0.7B a prouve qu'un simple miroir
// manuscrit dans les tests peut faire passer une suite entiere alors que le
// vrai server.js contient un defaut reel — ce module existe pour que ca ne
// puisse plus arriver : il n'y a plus qu'UNE SEULE implementation de cette
// machine a etats, importee des deux cotes.
//
// Invariant central (FIX1) : DUREE DE VIE DU PROCESSUS RACINE != DUREE DE
// VIE DE L'ARBRE POSSEDE. La sortie naturelle du processus racine ne rend
// JAMAIS, a elle seule, l'ownership introuvable : tant que l'arbre entier
// n'est pas confirme vide/termine, ou que la perte du harnais n'est pas
// confirmee, l'execution reste adressable par le meme provider/executionId.
//
// Etats d'une execution (record) :
//   starting            -> spawnTracked en cours, ownershipId pas encore connu
//   running             -> ownershipId connu, racine vivante
//   stopping            -> une tentative d'arret (bornee) est en cours,
//                          quelle qu'en soit l'origine (sortie naturelle ->
//                          reconciliation, ou /api/agent/stop explicite) —
//                          les deux partagent EXACTEMENT le meme mecanisme
//                          (performBoundedStop), jamais deux implementations
//   stop_unconfirmed    -> tentative(s) bornee(s) epuisee(s) SANS preuve que
//                          le harnais/job soit mort : RECUPERABLE, un appel
//                          ulterieur (utilisateur ou reconciliation) retente
//                          sur EXACTEMENT la meme ownershipId
//   ownership_lost      -> harnais reellement mort confirme (processTree
//                          REASON_CODES.HARNESS_LOST) : TERMINAL, jamais de
//                          repli PID/nom, le record reste visible/adressable
//                          a des fins de diagnostic — jamais efface comme si
//                          l'arbre etait confirme mort
//   terminated          -> arbre entier confirme vide : seul etat qui libere
//                          reellement le slot provider (busy/activeExecutions)
//   launch_pending      -> SEC-P1F : processTree a rendu la main sur un
//                          lancement Windows TARDIF (launchState spawn_late /
//                          spawn_abandoning). Provider OCCUPE ; attente
//                          asynchrone BORNEE (launchSettleTimeoutMs) du
//                          verdict de processTree, par simple lecture
//                          (getOwnershipState, aucune E/S, aucune commande)
//   launch_uncertain    -> SEC-P1F : aucune preuve dans la borne (ou
//                          processTree LAUNCH_UNRESOLVED). Jamais un succes,
//                          jamais "provider indisponible" : le provider
//                          reste OCCUPE (aucun retry, aucune seconde
//                          execution) ; seule une preuve ulterieure de
//                          processTree (non-demarrage / terminaison
//                          verifiee / adoption) le fait converger
//
// Le champ `stopRequested` est porte PAR L'EXECUTION elle-meme (jamais par
// un objet partage cle par provider) : un Stop cible A ne peut jamais
// affecter B, et un echec de spawn de A ne laisse jamais fuiter d'intention
// d'arret vers une execution B ulterieure et sans rapport (voir la revue
// SEC-P0.7B, defaut MEDIUM "stopRequested leak").

const crypto = require("crypto");
const { copyTrustedExecutionContext } = require("./executionContext");

const TERMINAL_RECORD_STATES = new Set(["terminated", "ownership_lost"]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Attente reservee au polling d'observation : contrairement aux retries
// d'arret ci-dessus, elle ne constitue pas une operation active qui doive
// retenir Node a elle seule. Un vrai harnais, serveur ou autre handle actif
// laisse le timer fonctionner normalement ; sinon Node peut sortir.
function sleepUnref(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

// Politique de retry bornee (SEC-P0.7A-FIX1 : un PROCESS_TREE_STOP_TIMEOUT
// n'est jamais une preuve que le Job Object est mort — la MEME ownershipId
// reste utilisable). 1 tentative immediate + jusqu'a 3 retries espaces
// (250ms/500ms/1000ms, ~1.75s au pire), jamais plus, jamais un mecanisme de
// repli plus large, jamais une nouvelle ownership.
const DEFAULT_RETRY_DELAYS_MS = [250, 500, 1000];
// Le harnais appelle TerminateJobObject(job, 1). Cette valeur n'est utilisee
// que pour resoudre la promesse de sortie racine APRES que processTree a
// confirme `ok: true` (job vide + verification OS existante). Elle ne
// declenche elle-meme aucune terminaison et n'est jamais utilisee sur un
// timeout, une erreur ou ownership_lost.
const VERIFIED_STOP_EXIT_CODE = 1;

// SEC-P1F / F2 : lancement Windows tardif.
// - LATE_LAUNCH_STATES : valeurs de `launchState` (contrat F1 de
//   processTree.spawnTracked, en plus de `spawnState: "spawn_reconciling"`)
//   qui signalent un harnais VIVANT dont le lancement n'est pas encore
//   tranche.
// - Borne d'attente : processTree tranche lui-meme un lancement tardif selon
//   ses deux bornes F1 internes (60 s + 5 s par defaut, inchangees) ; 70 s
//   laisse une marge pour observer ce verdict. Nouvelle
//   borne propre a ce module (aucun timeout existant modifie), configurable
//   uniquement a la construction du controleur (jamais par HTTP/Chat/Team).
const LATE_LAUNCH_STATES = new Set(["spawn_late", "spawn_abandoning"]);
const LAUNCH_RECORD_STATES = new Set(["launch_pending", "launch_uncertain"]);
const DEFAULT_LAUNCH_SETTLE_TIMEOUT_MS = 70000;
const DEFAULT_LAUNCH_POLL_MS = 100;
const LAUNCH_UNCERTAIN_REASON = "EXECUTION_LAUNCH_UNCERTAIN";
const LAUNCH_OBSERVATION_ERROR_REASON = "EXECUTION_LAUNCH_OBSERVATION_ERROR";

function validateLaunchTiming(name, value, maximum) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > maximum) {
    throw new RangeError(`${name} doit etre un nombre fini strictement positif et inferieur ou egal a ${maximum} ms.`);
  }
  return value;
}

function createExecutionOwnershipController({
  processTree,
  busy,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  logDebug = () => {},
  broadcast = () => {},
  launchSettleTimeoutMs = DEFAULT_LAUNCH_SETTLE_TIMEOUT_MS,
  launchPollMs = DEFAULT_LAUNCH_POLL_MS,
}) {
  // Ces options servent uniquement a raccourcir les bornes dans les tests.
  // Aucun appelant ne peut allonger les delais de production existants, ni
  // injecter NaN/Infinity/zero et rendre la boucle d'observation non bornee.
  launchSettleTimeoutMs = validateLaunchTiming(
    "launchSettleTimeoutMs",
    launchSettleTimeoutMs,
    DEFAULT_LAUNCH_SETTLE_TIMEOUT_MS
  );
  launchPollMs = validateLaunchTiming("launchPollMs", launchPollMs, DEFAULT_LAUNCH_POLL_MS);

  // Les diagnostics sont hors de la machine d'ownership. Un consommateur
  // defectueux ne doit jamais interrompre une transition, changer son
  // verdict, liberer un provider ou empecher le reglement de l'appelant.
  function safeLogDebug(...args) {
    try {
      logDebug(...args);
    } catch {
      // Diagnostic best effort uniquement.
    }
  }

  function safeBroadcast(message) {
    try {
      broadcast(message);
    } catch {
      // Diagnostic best effort uniquement.
    }
  }

  // provider -> record | null. Reference stable exposee telle quelle : les
  // consommateurs existants (teamService.stopAll) qui lisaient deja
  // `activeExecutions[provider]` par reference continuent de fonctionner
  // sans modification de leur propre logique de LECTURE — seule l'ECRITURE
  // (ce module) change de proprietaire.
  const activeExecutions = {};

  function isCurrent(record) {
    return activeExecutions[record.provider] === record;
  }

  // SEC-P0.7C (revue independante SEC-P0.7B-FIX1, defaut MEDIUM "stale
  // ownership_lost state") : si le harnais meurt reellement PENDANT que la
  // racine est encore vivante et qu'AUCUN Stop n'a encore ete demande,
  // aucun code de ce module n'etait jusque-la declenche pour l'apprendre
  // (performBoundedStop n'est invoque que par le relais de sortie de la
  // racine — impossible, le harnais qui le relaierait est mort — ou par un
  // appel explicite a stopExecution). record.state restait donc a tort
  // "running" indefiniment, alors que orchestrator/processTree.js le savait
  // DEJA correctement en "ownership_lost" (son propre etat interne, mis a
  // jour par son propre gestionnaire d'evenement `exit` du harnais).
  //
  // Correctif : reconciliation PARESSEUSE (jamais un polling en arriere-
  // plan) — a chaque LECTURE decisionnelle (getExecution, stopExecution),
  // on interroge processTree.getOwnershipState (une simple lecture d'etat
  // deja connu, AUCUNE E/S, AUCUNE commande envoyee au harnais) et on ne
  // fait JAMAIS que CONVERGER vers son verdict s'il dit "ownership_lost" —
  // jamais l'inverse (jamais de retour a "running"), et jamais un appel qui
  // pourrait lui-meme terminer quoi que ce soit. Idempotent et sans effet
  // si l'etat est deja coherent.
  function reconcileWithProcessTree(record) {
    if (!record || TERMINAL_RECORD_STATES.has(record.state) || !record.ownershipId) return record;
    // SEC-P1F : un lancement tardif converge par la MEME lecture, vers le
    // verdict prouve de processTree uniquement (voir observeLaunch).
    if (LAUNCH_RECORD_STATES.has(record.state)) {
      observeLaunch(record);
      // Liberation prouvee pendant cette lecture : plus rien d'actif.
      return isCurrent(record) ? record : null;
    }
    const ptState = processTree.getOwnershipState(record.ownershipId);
    if (ptState && ptState.state === "ownership_lost" && record.state !== "ownership_lost") {
      record.state = "ownership_lost";
      if (!record.lastResult || record.lastResult.reasonCode !== "PROCESS_TREE_HARNESS_LOST") {
        record.lastResult = {
          ok: false,
          reasonCode: "PROCESS_TREE_HARNESS_LOST",
          ownershipId: record.ownershipId,
          message: "Reconciliation paresseuse (SEC-P0.7C) : le harnais etait deja confirme mort par processTree.js avant meme qu'un Stop ne soit demande.",
        };
      }
      safeLogDebug(
        "error",
        `SEC-P0.7C: reconciliation paresseuse — ownership_lost decouvert pour provider=${record.provider}, executionId=${record.executionId}, ownershipId=${record.ownershipId} (le harnais etait deja mort ; aucun Stop n'avait encore ete demande).`
      );
      safeBroadcast({ type: "agent-control", agent: record.provider, executionId: record.executionId, outcome: "ownership_lost" });
    }
    return record;
  }

  async function stopTrackedWithBoundedRetry(ownershipId) {
    let result = await processTree.stopTracked(ownershipId);
    if (result.ok) return { outcome: "stopped", result };
    if (result.reasonCode === "PROCESS_TREE_HARNESS_LOST") return { outcome: "ownership_lost", result };
    if (result.reasonCode === "PROCESS_TREE_UNTRACKED") return { outcome: "untracked", result };

    for (const delayMs of retryDelaysMs) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(delayMs);
      // eslint-disable-next-line no-await-in-loop
      result = await processTree.stopTracked(ownershipId);
      if (result.ok) return { outcome: "stopped", result };
      if (result.reasonCode === "PROCESS_TREE_HARNESS_LOST") return { outcome: "ownership_lost", result };
    }
    return { outcome: "timeout_exhausted", result };
  }

  // Coeur PARTAGE de toute tentative d'arret, quelle qu'en soit l'origine
  // (reconciliation apres sortie naturelle OU /api/agent/stop explicite) —
  // SEC-P0.7B ecrivait deux fois cette logique (inline + fire-and-forget) ;
  // FIX1 n'en garde qu'une, idempotente et dedupliquee : un appel concurrent
  // pendant qu'une tentative est deja en vol reutilise LA MEME promesse,
  // jamais une seconde tentative parallele sur la meme ownershipId (utile,
  // pas requis pour la securite : processTree.stopTracked serialise deja
  // en interne — voir SEC-P0.7A-FIX1 — mais evite un travail redondant et
  // simplifie le raisonnement sur les races).
  function performBoundedStop(record) {
    if (TERMINAL_RECORD_STATES.has(record.state)) {
      return Promise.resolve(record.state);
    }
    if (record.stopInFlightPromise) return record.stopInFlightPromise;

    record.state = "stopping";
    record.stopInFlightPromise = (async () => {
      const outcome = await stopTrackedWithBoundedRetry(record.ownershipId);
      record.lastResult = outcome.result;
      if (outcome.outcome === "stopped") {
        record.state = "terminated";
        if (isCurrent(record)) {
          activeExecutions[record.provider] = null;
          busy[record.provider] = false;
        }
        // `terminated` peut etre relaye par le harnais avant son evenement
        // asynchrone `exited`. processTree ferme alors legitimement le
        // harnais apres confirmation, et ce dernier message peut ne jamais
        // atteindre onExit. La MEME confirmation fiable qui autorise l'etat
        // terminal resout donc aussi l'attente racine, une seule fois.
        // settleRootExit est idempotent : un `exited` deja recu ou tardif ne
        // provoque ni double resolution ni seconde reconciliation.
        record.settleRootExit(VERIFIED_STOP_EXIT_CODE);
      } else if (outcome.outcome === "ownership_lost") {
        // TERMINAL mais JAMAIS efface : reste visible/adressable pour le
        // diagnostic (stopAll, /api/agent/stop) — jamais confondu avec
        // "rien en cours". Le slot provider reste occupe (busy=true) tant
        // qu'aucune intervention manuelle/redemarrage ne le libere :
        // demarrer une nouvelle execution alors qu'on ne peut plus garantir
        // que l'ancienne est morte romprait exactement le verrou busy.*
        // que ce module existe pour proteger.
        record.state = "ownership_lost";
      } else {
        // timeout_exhausted / untracked : RECUPERABLE, jamais efface, jamais
        // un succes. Un appel ulterieur (reconciliation ou utilisateur)
        // retentera sur cette meme ownershipId.
        record.state = "stop_unconfirmed";
      }
      record.stopInFlightPromise = null;
      safeBroadcast({
        type: "agent-control",
        agent: record.provider,
        executionId: record.executionId,
        outcome: record.state,
      });
      if (record.state !== "terminated") {
        safeLogDebug(
          "error",
          `SEC-P0.7B-FIX1: arret non confirme (provider=${record.provider}, executionId=${record.executionId}, ownershipId=${record.ownershipId}, state=${record.state}, reasonCode=${record.lastResult && record.lastResult.reasonCode}).`
        );
      }
      return record.state;
    })();
    return record.stopInFlightPromise;
  }

  function releaseVerifiedSpawn(record, state, code) {
    record.state = state;
    if (isCurrent(record)) {
      activeExecutions[record.provider] = null;
      busy[record.provider] = false;
    }
    if (record.settleRootExit && !record.rootExitSettled) record.settleRootExit(code);
  }

  async function reconcileSpawnForRecord(record) {
    const result = await processTree.reconcileSpawn(record.ownershipId);
    if (result.state === "not_started") {
      releaseVerifiedSpawn(record, "terminated", -1);
    } else if (result.state === "terminated_verified") {
      releaseVerifiedSpawn(record, "terminated", VERIFIED_STOP_EXIT_CODE);
    } else if (result.state === "owned_running") {
      record.state = "running";
      if (record.stopRequested) return performBoundedStop(record);
    } else if (result.state === "ownership_lost") {
      record.state = "ownership_lost";
    }
    return result;
  }

  // --- SEC-P1F / F2 : lancement Windows tardif ---------------------------

  function launchResultPayload(record, extra) {
    return {
      code: -1,
      output: "",
      executionId: record.executionId,
      stoppedByUser: record.stopRequested,
      ...extra,
    };
  }

  // Aucune preuve : jamais un succes, jamais une liberation, jamais
  // "provider indisponible". Le provider reste occupe ; l'appelant recoit un
  // resultat EXPLICITE launchUncertain (une seule fois).
  function markLaunchUncertain(record, result) {
    const changed = record.state !== "launch_uncertain";
    record.state = "launch_uncertain";
    record.launchUncertain = true;
    record.lastResult = result || record.lastResult || {
      ok: false,
      reasonCode: LAUNCH_UNCERTAIN_REASON,
      ownershipId: record.ownershipId,
      message: "Lancement Windows non tranche dans sa borne : ni demarrage prouve, ni non-demarrage, ni terminaison verifiee.",
    };
    record.settleCaller(
      launchResultPayload(record, {
        error: "launch_uncertain",
        spawnState: "launch_uncertain",
        launchUncertain: true,
        reasonCode: (record.lastResult && record.lastResult.reasonCode) || LAUNCH_UNCERTAIN_REASON,
      })
    );
    if (changed) {
      safeLogDebug(
        "error",
        `SEC-P1F: lancement incertain (provider=${record.provider}, executionId=${record.executionId}, ownershipId=${record.ownershipId}, reasonCode=${record.lastResult && record.lastResult.reasonCode}) — provider conserve occupe.`
      );
      safeBroadcast({ type: "agent-control", agent: record.provider, executionId: record.executionId, outcome: "launch_uncertain" });
    }
  }

  // Perte reelle du harnais pendant le lancement : TERMINAL et
  // fail-closed comme tout ownership_lost (provider conserve occupe) ; pour
  // l'appelant, le lancement reste incertain (le processus a pu demarrer).
  function markLaunchOwnershipLost(record, result) {
    record.state = "ownership_lost";
    record.launchUncertain = true;
    record.lastResult = result || {
      ok: false,
      reasonCode: "PROCESS_TREE_HARNESS_LOST",
      ownershipId: record.ownershipId,
      message: "Harnais perdu pendant un lancement tardif.",
    };
    record.settleCaller(
      launchResultPayload(record, {
        error: "launch_uncertain",
        spawnState: "ownership_lost",
        launchUncertain: true,
        reasonCode: "PROCESS_TREE_HARNESS_LOST",
      })
    );
    safeBroadcast({ type: "agent-control", agent: record.provider, executionId: record.executionId, outcome: "ownership_lost" });
  }

  function launchObservationError(record, err) {
    return {
      ok: false,
      reasonCode: LAUNCH_OBSERVATION_ERROR_REASON,
      ownershipId: record.ownershipId,
      message: `Observation du lancement tardif impossible : ${(err && err.message) || "erreur inconnue"}`,
    };
  }

  // Preuve processTree (non-demarrage, ou terminaison verifiee : Job vide +
  // PIDs morts cote Node) : seule voie qui libere le provider.
  function releaseLaunch(record, notStarted, result) {
    if (result) record.lastResult = result;
    const spawnState = notStarted ? "not_started" : "terminated_verified";
    record.spawnPhase = spawnState;
    record.settleCaller(
      launchResultPayload(record, {
        code: notStarted ? -1 : VERIFIED_STOP_EXIT_CODE,
        error: notStarted ? "spawn_not_started" : "launch_abandoned",
        spawnState,
      })
    );
    releaseVerifiedSpawn(record, "terminated", notStarted ? -1 : VERIFIED_STOP_EXIT_CODE);
    safeBroadcast({ type: "agent-control", agent: record.provider, executionId: record.executionId, outcome: "terminated" });
  }

  // Adoption : processTree n'expose "running" qu'apres que le harnais
  // proprietaire a confirme (status) que la racine est dans SON Job Object.
  // L'execution devient alors une execution normale (meme executionId, meme
  // ownershipId) ; une sortie racine deja relayee ou un Stop deja demande
  // sont appliques sur cette ownership.
  function adoptLaunch(record, pt) {
    record.state = "running";
    record.launchUncertain = false;
    record.spawnPhase = "owned_running";
    record.rootPid = (pt && pt.rootPid) || record.rootPid || null;
    safeLogDebug("info", `SEC-P1F: lancement tardif adopte apres preuve d'ownership (provider=${record.provider}, executionId=${record.executionId}).`);
    if (record.pendingRootExitCode !== undefined) record.settleRootExit(record.pendingRootExitCode);
    if (record.stopRequested || record.rootExited) performBoundedStop(record).catch(() => {});
  }

  // Lecture du verdict de processTree (getOwnershipState : etat deja connu,
  // aucune E/S) et, si fourni, du resultat d'un stopTracked. Ne fait que
  // CONVERGER vers une preuve ; un etat inconnu/absent ne prouve rien.
  function hasCompleteLaunchOwnership(record, pt) {
    return !!(
      pt &&
      pt.ownershipId === record.ownershipId &&
      (pt.state === "running" || pt.state === "stopping" || pt.state === "stop_unconfirmed") &&
      pt.spawnPhase === "owned_running" &&
      Number.isInteger(pt.rootPid) &&
      pt.rootPid > 0 &&
      pt.harnessAvailable === true
    );
  }

  function observeLaunch(record, stopResult) {
    if (!LAUNCH_RECORD_STATES.has(record.state) || !record.ownershipId) return;
    const previousState = record.state;
    let pt;
    try {
      pt = processTree.getOwnershipState(record.ownershipId);
    } catch (err) {
      // Seule une erreur de la source de preuve est classee comme erreur
      // d'observation. Les callbacks de diagnostic sont isoles plus haut.
      if (isCurrent(record) && !TERMINAL_RECORD_STATES.has(record.state)) {
        markLaunchUncertain(record, launchObservationError(record, err));
      }
      return;
    }

    const ptState = pt && pt.state;
    const reasonCode = stopResult && stopResult.reasonCode;
    if (ptState === "running" || ptState === "stopping" || ptState === "stop_unconfirmed") {
      // Apres une observation en erreur, une simple valeur `state` ne suffit
      // pas a retablir running. Il faut un NOUVEAU snapshot complet et
      // coherent de la meme ownership, produit par processTree.
      if (previousState === "launch_uncertain" && !hasCompleteLaunchOwnership(record, pt)) return;
      adoptLaunch(record, pt);
    } else if (ptState === "stopped" || (stopResult && stopResult.ok === true)) {
      const notStarted = (pt && pt.spawnPhase === "not_started") || reasonCode === "PROCESS_TREE_NOT_STARTED";
      releaseLaunch(record, notStarted, stopResult);
    } else if (ptState === "ownership_lost" || reasonCode === "PROCESS_TREE_HARNESS_LOST") {
      markLaunchOwnershipLost(record, stopResult);
    } else if (ptState === "launch_unresolved" || reasonCode === "PROCESS_TREE_LAUNCH_UNRESOLVED") {
      markLaunchUncertain(record, stopResult || { ok: false, reasonCode: "PROCESS_TREE_LAUNCH_UNRESOLVED", ownershipId: record.ownershipId });
    }
  }

  // Attente asynchrone BORNEE (launchSettleTimeoutMs) du verdict. Jamais
  // une attente infinie : a l'echeance, launch_uncertain.
  async function watchLaunch(record) {
    try {
      const deadline = Date.now() + launchSettleTimeoutMs;
      while (record.state === "launch_pending" && isCurrent(record)) {
        observeLaunch(record);
        if (record.state !== "launch_pending") return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          markLaunchUncertain(record, null);
          return;
        }
        // eslint-disable-next-line no-await-in-loop
        await sleepUnref(Math.min(launchPollMs, remaining));
      }
    } catch (err) {
      if (isCurrent(record) && !TERMINAL_RECORD_STATES.has(record.state)) {
        markLaunchUncertain(record, launchObservationError(record, err));
      }
    }
  }

  // Stop pendant un lancement : UNE demande processTree.stopTracked (qui
  // annule le lancement : marqueur prive + EOF du harnais proprietaire, puis
  // attente bornee), dedupliquee entre appelants concurrents. Resultat
  // honnete : "stopped" uniquement sur preuve, sinon "pending" (arret
  // differe) ou "launch_uncertain" / "ownership_lost".
  function requestLaunchStop(record) {
    if (record.launchStopPromise) return record.launchStopPromise;
    record.launchStopPromise = (async () => {
      try {
        let result;
        try {
          result = await processTree.stopTracked(record.ownershipId);
        } catch (err) {
          result = { ok: false, reasonCode: "EXECUTION_LAUNCH_STOP_ERROR", ownershipId: record.ownershipId, message: err && err.message };
        }
        observeLaunch(record, result);
        if (record.state === "launch_pending" || record.state === "launch_uncertain") record.lastResult = result;
        return await launchStopOutcome(record, result);
      } finally {
        // La deduplication couvre aussi l'observation et la classification
        // finales : un callback synchrone ne peut pas ouvrir une deuxieme
        // demande entre la reponse de stopTracked et launchStopOutcome.
        record.launchStopPromise = null;
      }
    })();
    return record.launchStopPromise;
  }

  async function launchStopOutcome(record, result) {
    const base = { executionId: record.executionId, result: record.lastResult || result };
    if (record.state === "terminated") return { outcome: "stopped", ...base };
    if (record.state === "ownership_lost") return { outcome: "ownership_lost", launchUncertain: true, ...base };
    if (record.state === "launch_uncertain") {
      return { outcome: "launch_uncertain", launchUncertain: true, pending: !!(result && result.pending), ...base };
    }
    if (record.state === "launch_pending") return { outcome: "pending", pending: true, ...base };
    // Adopte entre-temps : chemin d'arret normal (deja engage par adoptLaunch).
    const finalState = await performBoundedStop(record);
    if (finalState === "terminated") return { outcome: "stopped", executionId: record.executionId, result: record.lastResult };
    if (finalState === "ownership_lost") return { outcome: "ownership_lost", executionId: record.executionId, result: record.lastResult };
    return { outcome: "timeout_exhausted", executionId: record.executionId, result: record.lastResult };
  }

  // startExecution(provider, command, args, options) -> Promise resolvant
  // quand le PROCESSUS RACINE termine (sortie naturelle OU arret confirme
  // survenu avant meme la sortie naturelle) — PAS quand l'arbre entier est
  // reconcilie : ceci preserve le comportement/la latence deja observables
  // par les appelants existants (busy.*/chat/dispatcher attendaient deja
  // exactement ce signal). La reconciliation de l'arbre continue en
  // arriere-plan et gouverne SEULEMENT activeExecutions/busy (jamais la
  // resolution de cette promesse).
  function startExecution(provider, command, args, options = {}) {
    if (activeExecutions[provider]) {
      // Requirement #4 (revue FIX1) : ne JAMAIS ecraser une ownership non
      // resolue pour ce provider. server.js ne devrait deja jamais appeler
      // ceci si busy[provider] est vrai (verrou existant, voir la route
      // appelante), mais ce garde-fou est structurel, pas seulement
      // conventionnel — la securite prime sur la disponibilite immediate
      // du prochain lancement.
      const err = new Error(`Une execution est deja active ou en cours de reconciliation pour ${provider}.`);
      err.code = "PROVIDER_BUSY";
      // SEC-P1F : un refus pendant un lancement incertain/en cours est
      // signale comme tel (jamais un simple provider indisponible).
      const active = activeExecutions[provider];
      if (LAUNCH_RECORD_STATES.has(active.state) || active.launchUncertain) {
        err.launchUncertain = true;
        err.activeExecutionId = active.executionId;
        err.activeState = active.state;
      }
      return Promise.reject(err);
    }

    let executionContext;
    try {
      executionContext = copyTrustedExecutionContext(options.executionContext);
    } catch (err) {
      return Promise.reject(err);
    }

    const executionId = crypto.randomUUID();
    const record = {
      executionId,
      provider,
      ownershipId: null,
      rootPid: null,
      startedAt: Date.now(),
      state: "starting",
      spawnPhase: "spawn_reconciling",
      rootExited: false,
      rootExitSettled: false,
      stopRequested: false,
      lastResult: null,
      stopInFlightPromise: null,
      settleRootExit: null,
      settleCaller: null,
      callerSettled: false,
      // SEC-P1F : lancement tardif (voir watchLaunch/requestLaunchStop).
      launchUncertain: false,
      launchStopPromise: null,
      pendingRootExitCode: undefined,
    };
    // Le record reste mutable pour sa machine d'etats, mais ses identites
    // metier ne peuvent ni etre remplacees ni supprimees par un consommateur
    // qui obtient la reference historique exposee par getExecution().
    Object.defineProperty(record, "executionId", {
      value: executionId,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    Object.defineProperty(record, "executionContext", {
      value: executionContext,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    activeExecutions[provider] = record;
    busy[provider] = true;

    return new Promise((resolve) => {
      // Resolution UNIQUE de la promesse de l'appelant, quel que soit le
      // chemin (sortie racine, preuve de lancement, lancement incertain).
      record.settleCaller = (value) => {
        if (record.callerSettled) return false;
        record.callerSettled = true;
        resolve(value);
        return true;
      };
      record.settleRootExit = (code) => {
        if (record.rootExitSettled) return false;
        record.rootExitSettled = true;
        record.rootExited = true;
        record.settleCaller({ code, stoppedByUser: record.stopRequested, executionId });
        return true;
      };

      processTree
        .spawnTracked(command, args, {
          cwd: options.cwd,
          onStdout: options.onStdout,
          onStderr: options.onStderr,
          // SEC-P0.7 CRITICAL FIX : simple relais d'une option opaque
          // jusqu'a processTree.spawnTracked — ce module ne connait/decide
          // rien du contenu ni de l'usage de stdinFilePath (voir server.js,
          // qui l'utilise pour livrer le prompt Codex sans jamais le faire
          // transiter par argv), jamais un nouvel etat de la machine
          // ownership ci-dessous.
          stdinFilePath: options.stdinFilePath,
          onExit: (code) => {
            // SEC-P1F : pendant un lancement tardif, la sortie racine relayee
            // n'est ni un succes ni un signal d'arret tant que processTree
            // n'a pas prouve l'ownership : memorisee, appliquee a l'adoption
            // (voir adoptLaunch) ; sinon la preuve de lancement tranche.
            if (record.state === "starting" || LAUNCH_RECORD_STATES.has(record.state)) {
              if (record.pendingRootExitCode === undefined) record.pendingRootExitCode = code;
              return;
            }
            // Resolution IMMEDIATE de la promesse de l'appelant (timing
            // inchange) : le SIGNAL de fin de la racine, distinct de la
            // confirmation que l'arbre entier est vide.
            const firstExitNotification = record.settleRootExit(code);
            // Un `exited` tardif apres une terminaison deja confirmee ne
            // doit jamais relancer la machine a etats ni une seconde
            // tentative de Stop.
            if (!firstExitNotification) return;
            // Reconciliation en arriere-plan, MEME ownershipId, jamais
            // bloquante pour l'appelant ci-dessus. Si l'ownership n'est pas
            // encore connue (course extremement rapide ou` "exited" arrive
            // avant "spawned" sur le fil), le bloc .then() ci-dessous la
            // declenchera des que l'ownershipId sera disponible.
            if (record.ownershipId) {
              performBoundedStop(record).catch(() => {});
            }
          },
        })
        .then((spawned) => {
          if (isCurrent(record)) {
            record.ownershipId = spawned.ownershipId;
            record.rootPid = spawned.rootPid || null;
            record.spawnPhase = spawned.spawnState || "owned_running";
            if (spawned.spawnState === "not_started") {
              record.state = "terminated";
              activeExecutions[provider] = null;
              busy[provider] = false;
              record.settleCaller({ code: -1, output: "", error: "spawn_not_started", executionId, stoppedByUser: record.stopRequested, spawnState: "not_started" });
              return;
            }
            // SEC-P1F / F2 : lancement Windows tardif (harnais vivant, verdict
            // pas encore rendu). Provider conserve OCCUPE, l'appelant N'EST
            // PAS resolu tout de suite : attente bornee du verdict (adoption
            // prouvee -> execution normale ; non-demarrage / terminaison
            // verifiee -> liberation ; sinon launchUncertain).
            if (spawned.spawnState === "spawn_reconciling" && LATE_LAUNCH_STATES.has(spawned.launchState)) {
              record.state = "launch_pending";
              record.spawnPhase = spawned.launchState;
              safeLogDebug("info", `SEC-P1F: lancement tardif en cours (provider=${provider}, executionId=${executionId}, ownershipId=${spawned.ownershipId}) — provider conserve occupe.`);
              safeBroadcast({ type: "agent-control", agent: provider, executionId, outcome: "launch_pending" });
              if (record.stopRequested) requestLaunchStop(record).catch(() => {});
              watchLaunch(record).catch(() => {});
              return;
            }
            if (spawned.spawnState === "spawn_reconciling" || spawned.spawnState === "ownership_lost") {
              record.state = spawned.spawnState;
              record.settleCaller({ code: -1, output: "", error: "spawn_reconciling", executionId, stoppedByUser: record.stopRequested, spawnState: spawned.spawnState });
              reconcileSpawnForRecord(record).catch(() => {});
              return;
            }
            record.state = "running";
            // Une racine tres courte peut sortir pendant que spawnTracked
            // publie encore son resultat. La notification a ete conservee
            // ci-dessus ; elle ne devient resolvable qu'apres classification
            // effective du spawn comme ownership normale.
            if (record.pendingRootExitCode !== undefined) record.settleRootExit(record.pendingRootExitCode);
            // Un Stop demande PENDANT "starting", ou une sortie naturelle
            // survenue avant que l'ownership ne soit connue (course rare) :
            // jamais perdu, applique des que possible sur cette ownership.
            if (record.stopRequested || record.rootExited) {
              performBoundedStop(record).catch(() => {});
            }
          }
        })
        .catch((err) => {
          if (err && (err.provenNotStarted || err.provenTerminated)) {
            record.state = "terminated";
            activeExecutions[provider] = null;
            busy[provider] = false;
            if (record.stopRequested) safeBroadcast({ type: "agent-control", agent: provider, executionId, outcome: "spawn_failed_after_stop_pending" });
            record.settleCaller({ code: err.provenTerminated ? VERIFIED_STOP_EXIT_CODE : -1, output: "", error: err.message, executionId, stoppedByUser: record.stopRequested, spawnState: err.provenTerminated ? "terminated_verified" : "not_started" });
            return;
          }
          // Echec de spawn reel : rien n'a jamais existe a reconcilier,
          // sur de tout liberer immediatement (inchange par rapport a
          // SEC-P0.7B — ce cas ne necessite pas de reconciliation de
          // l'arbre, puisqu'aucun arbre n'a jamais existe).
          if (isCurrent(record)) {
            record.state = "spawn_reconciling";
            record.spawnPhase = "spawn_reconciling";
            record.settleCaller({ code: -1, output: "", error: "spawn_reconciling", executionId, stoppedByUser: record.stopRequested, spawnState: "spawn_reconciling" });
          }
          // SEC-P0.7C (revue independante SEC-P0.7B-FIX1, defaut "deferred
          // STOP_PENDING + spawn failure") : un Stop demande PENDANT
          // "starting" (STOP_PENDING cote API) dont le spawn echoue ensuite
          // ne passait JAMAIS par performBoundedStop — donc jamais par le
          // SEUL mecanisme qui diffuse un evenement "agent-control". Le
          // resultat (stoppedByUser=true, error=...) atteignait bien
          // l'appelant direct de startExecution (ex: /api/chat, qui l'
          // affiche dans le fil de discussion), mais JAMAIS le canal de
          // notification partage — un appelant futur qui n'a pas ce meme
          // traitement particulier n'aurait jamais rien vu. On diffuse donc
          // ici, avec le MEME executionId, un outcome dedie et explicite —
          // jamais "terminated" (rien n'a ete termine, rien n'a jamais
          // tourne), jamais silencieux — uniquement quand un Stop avait
          // reellement ete demande (sinon un echec de spawn ordinaire,
          // deja rapporte par ailleurs, resterait bruyant sans raison).
          if (record.stopRequested) {
            safeLogDebug(
              "error",
              `SEC-P0.7C: echec de spawn APRES une demande de Stop pendant le demarrage (provider=${provider}, executionId=${executionId}) — jamais de terminaison a rapporter, jamais un resultat differe qui disparait silencieusement.`
            );
            safeBroadcast({ type: "agent-control", agent: provider, executionId, outcome: "spawn_failed_after_stop_pending" });
          }
          record.settleCaller({ code: -1, output: "", error: err.message, executionId, stoppedByUser: record.stopRequested });
        });
    });
  }

  // stopExecution(provider) -> { outcome, executionId?, result? }
  //
  // outcome ∈ "not_running" | "execution_mismatch" | "pending" |
  //           "stopped" | "ownership_lost" | "timeout_exhausted" |
  //           "launch_uncertain" (SEC-P1F : jamais un succes ; les
  //           consommateurs existants le classent deja "non confirme")
  //
  // JAMAIS "not_running" tant qu'une execution reste enregistree pour ce
  // provider — y compris pendant la reconciliation post-sortie-naturelle,
  // y compris en etat ownership_lost (defaut HIGH SEC-P0.7B corrige ici).
  async function stopExecution(provider, { expectedExecutionId } = {}) {
    const record = reconcileWithProcessTree(activeExecutions[provider]);
    if (!record) return { outcome: "not_running" };

    // Arret cible fail-closed : un appelant qui a selectionne une execution
    // precise ne doit JAMAIS arreter celle qui l'aurait remplacee entre sa
    // lecture et cet appel. Les appels historiques sans expectedExecutionId
    // gardent exactement leur comportement global par provider.
    if (expectedExecutionId !== undefined && record.executionId !== expectedExecutionId) {
      return {
        outcome: "execution_mismatch",
        expectedExecutionId,
        executionId: record.executionId,
      };
    }

    // Intention d'arret portee PAR L'EXECUTION elle-meme, jamais un
    // drapeau partage par provider (defaut MEDIUM SEC-P0.7B corrige ici) —
    // une execution B demarree plus tard aura son PROPRE record, avec son
    // propre stopRequested initialise a false, quel que soit le sort de A.
    record.stopRequested = true;

    if (record.state === "starting") {
      return { outcome: "pending", executionId: record.executionId };
    }
    // SEC-P1F : Stop pendant un lancement tardif/incertain (Stop Run, Stop
    // All, /api/agent/stop) — jamais un succes sans preuve.
    if (LAUNCH_RECORD_STATES.has(record.state)) {
      return requestLaunchStop(record);
    }
    if (record.state === "spawn_reconciling") {
      const reconciled = await reconcileSpawnForRecord(record);
      if (reconciled.state === "ownership_lost") return { outcome: "ownership_lost", executionId: record.executionId, result: record.lastResult };
      if (reconciled.state === "not_started" || reconciled.state === "terminated_verified") {
        return { outcome: "stopped", executionId: record.executionId, result: record.lastResult };
      }
    }
    if (TERMINAL_RECORD_STATES.has(record.state)) {
      // "terminated" ne devrait jamais etre observe ici (efface des que
      // termine) ; "ownership_lost" reste explicitement rapporte, jamais
      // confondu avec un succes ni avec "rien en cours".
      return { outcome: record.state === "ownership_lost" ? "ownership_lost" : "not_running", executionId: record.executionId, result: record.lastResult };
    }

    const finalState = await performBoundedStop(record);
    if (finalState === "terminated") return { outcome: "stopped", executionId: record.executionId, result: record.lastResult };
    if (finalState === "ownership_lost") return { outcome: "ownership_lost", executionId: record.executionId, result: record.lastResult };
    return { outcome: "timeout_exhausted", executionId: record.executionId, result: record.lastResult };
  }

  function getExecution(provider) {
    return reconcileWithProcessTree(activeExecutions[provider] || null);
  }

  return {
    activeExecutions,
    startExecution,
    stopExecution,
    getExecution,
    // Expose pour reutilisation (teamService.stopAll — SEC-P0.7B-FIX1
    // section 12 : voir stopAll, jamais une deuxieme implementation de la
    // meme politique de retry).
    stopTrackedWithBoundedRetry,
  };
}

module.exports = { createExecutionOwnershipController, TERMINAL_RECORD_STATES, LAUNCH_RECORD_STATES };
