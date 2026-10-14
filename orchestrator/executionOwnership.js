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

function createExecutionOwnershipController({
  processTree,
  busy,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  logDebug = () => {},
  broadcast = () => {},
}) {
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
      logDebug(
        "error",
        `SEC-P0.7C: reconciliation paresseuse — ownership_lost decouvert pour provider=${record.provider}, executionId=${record.executionId}, ownershipId=${record.ownershipId} (le harnais etait deja mort ; aucun Stop n'avait encore ete demande).`
      );
      broadcast({ type: "agent-control", agent: record.provider, executionId: record.executionId, outcome: "ownership_lost" });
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
      broadcast({
        type: "agent-control",
        agent: record.provider,
        executionId: record.executionId,
        outcome: record.state,
      });
      if (record.state !== "terminated") {
        logDebug(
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
    };
    // Le record reste mutable pour sa machine d'etats, mais son identite
    // metier ne peut ni etre remplacee ni supprimee par un consommateur qui
    // obtient la reference historique exposee par getExecution().
    Object.defineProperty(record, "executionContext", {
      value: executionContext,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    activeExecutions[provider] = record;
    busy[provider] = true;

    return new Promise((resolve) => {
      record.settleRootExit = (code) => {
        if (record.rootExitSettled) return false;
        record.rootExitSettled = true;
        record.rootExited = true;
        resolve({ code, stoppedByUser: record.stopRequested, executionId });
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
              resolve({ code: -1, output: "", error: "spawn_not_started", executionId, stoppedByUser: record.stopRequested, spawnState: "not_started" });
              return;
            }
            if (spawned.spawnState === "spawn_reconciling" || spawned.spawnState === "ownership_lost") {
              record.state = spawned.spawnState;
              resolve({ code: -1, output: "", error: "spawn_reconciling", executionId, stoppedByUser: record.stopRequested, spawnState: spawned.spawnState });
              reconcileSpawnForRecord(record).catch(() => {});
              return;
            }
            if (!record.rootExited) record.state = "running";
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
            if (record.stopRequested) broadcast({ type: "agent-control", agent: provider, executionId, outcome: "spawn_failed_after_stop_pending" });
            resolve({ code: err.provenTerminated ? VERIFIED_STOP_EXIT_CODE : -1, output: "", error: err.message, executionId, stoppedByUser: record.stopRequested, spawnState: err.provenTerminated ? "terminated_verified" : "not_started" });
            return;
          }
          // Echec de spawn reel : rien n'a jamais existe a reconcilier,
          // sur de tout liberer immediatement (inchange par rapport a
          // SEC-P0.7B — ce cas ne necessite pas de reconciliation de
          // l'arbre, puisqu'aucun arbre n'a jamais existe).
          if (isCurrent(record)) {
            record.state = "spawn_reconciling";
            record.spawnPhase = "spawn_reconciling";
            resolve({ code: -1, output: "", error: "spawn_reconciling", executionId, stoppedByUser: record.stopRequested, spawnState: "spawn_reconciling" });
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
            logDebug(
              "error",
              `SEC-P0.7C: echec de spawn APRES une demande de Stop pendant le demarrage (provider=${provider}, executionId=${executionId}) — jamais de terminaison a rapporter, jamais un resultat differe qui disparait silencieusement.`
            );
            broadcast({ type: "agent-control", agent: provider, executionId, outcome: "spawn_failed_after_stop_pending" });
          }
          resolve({ code: -1, output: "", error: err.message, executionId, stoppedByUser: record.stopRequested });
        });
    });
  }

  // stopExecution(provider) -> { outcome, executionId?, result? }
  //
  // outcome ∈ "not_running" | "execution_mismatch" | "pending" |
  //           "stopped" | "ownership_lost" | "timeout_exhausted"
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

module.exports = { createExecutionOwnershipController, TERMINAL_RECORD_STATES };
