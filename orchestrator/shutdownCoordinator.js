// orchestrator/shutdownCoordinator.js — SEC-P0.7C : coordination de l'arret
// Electron, extraite de main.js dans un module PRODUCTION independamment
// testable (node:test peut l'exercer directement, sans jamais charger le
// module "electron" ni copier cette logique dans un miroir de test — voir
// la revue independante SEC-P0.7B-FIX1, section 17 : "isolate the shutdown
// coordinator into a testable production module").
//
// Invariant central : un avant-quit doit d'abord tenter un arret VERIFIE
// (via stopAllChildren -> teamService.stopAll -> executionOwnership,
// exactement la meme autorite de terminaison scopee que /api/agent/stop et
// POST /api/stop-all — jamais une deuxieme implementation), borne par un
// DELAI EXPLICITE (deadlineMs) pour ne jamais bloquer indefiniment la
// fermeture de l'application. Apres ce delai, ou si une ownership reste
// ownership_lost/non confirmee, ce module ne fait JAMAIS que le RAPPORTER
// (log) et continue la fermeture — jamais d'elargissement de l'autorite de
// terminaison (jamais taskkill/Stop-Process/WMIC/kill par PID ou nom), et
// jamais l'affirmation trompeuse que "tout a ete arrete".
//
// Reentrance : `isQuitting` empeche toute execution concurrente/recursive de
// la sequence d'arret (avant-quit qui se declenche plusieurs fois, y
// compris celui provoque par le propre app.quit() final de ce module).
//
// SHUTDOWN-P2 : quand le delai global est atteint, l'operation
// stopAllChildren() perdante continue reellement de s'executer en
// arriere-plan (aucune cancellation n'existe ni n'est ajoutee ici — voir
// orchestrator/processTree.js, aucun AbortController nulle part). Ce module
// n'attend JAMAIS plus longtemps pour elle (deadlineMs reste la seule
// borne), mais l'OBSERVE passivement pendant la fermeture du serveur qui va
// de toute facon se produire (closeServerBounded, deja bornee par
// serverCloseFallbackMs) : si elle se resout a temps, le diagnostic final
// reflete cette confirmation reelle plutot qu'une liste vide ; sinon, un
// instantane des etats REELLEMENT connus au moment du delai (via
// captureProviderSnapshot, jamais une supposition) sert de base honnete.
// Aucune des deux voies n'ajoute la moindre attente artificielle : si
// closeServerBounded() se termine immediatement, rien n'attend davantage.

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// createShutdownCoordinator({ stopAllChildren, closeServer, quit, deadlineMs, logDebug, now })
//
// stopAllChildren() -> Promise<StopAllResult> : DOIT reutiliser l'autorite
//   de terminaison authoritative (jamais une nouvelle implementation).
// closeServer(callback) -> void : ferme le serveur HTTP/WebSocket, appelle
//   callback() une fois fait (ou jamais, d'ou le filet de securite interne).
// quit() -> void : declenche l'arret REEL du process (ex: app.quit()).
// deadlineMs : delai borne explicite pour l'arret VERIFIE avant de
//   continuer quoi qu'il arrive (defaut 5000ms).
// logDebug(level, message) : journalisation reutilisant le mecanisme
//   existant (jamais un nouveau sous-systeme de notification).
// captureProviderSnapshot() -> { [provider]: etatBrutExecutionOwnership }
//   (SHUTDOWN-P2) : interroge UNIQUEMENT au moment ou le delai est atteint,
//   pour capturer ce qui est REELLEMENT connu a cet instant — jamais une
//   supposition. Par defaut aucune information disponible (no-op : {}),
//   comportement strictement inchange pour tout appelant existant qui ne
//   le fournit pas.
function createShutdownCoordinator({
  stopAllChildren,
  closeServer,
  quit,
  deadlineMs = 5000,
  serverCloseFallbackMs = 2000,
  logDebug = () => {},
  persistShutdownDiagnostic = () => {},
  captureProviderSnapshot = () => ({}),
  now = Date.now,
}) {
  let isQuitting = false;
  let shutdownPromise = null;

  function summarizeUnresolved(result) {
    if (!result) return [];
    const unresolved = [];
    for (const provider of result.ownershipLost || []) unresolved.push(`${provider} (ownership_lost)`);
    for (const provider of result.unconfirmed || []) unresolved.push(`${provider} (stop_unconfirmed)`);
    for (const provider of result.pending || []) unresolved.push(`${provider} (pending)`);
    return unresolved;
  }

  function unresolvedProvidersFromResult(result) {
    return [...(result?.ownershipLost || []), ...(result?.unconfirmed || []), ...(result?.pending || [])];
  }

  // SHUTDOWN-P2 : classe un etat BRUT executionOwnership en l'une de deux
  // categories honnetes, jamais une troisieme inventee :
  //   - confirmedUnresolved : "ownership_lost" (harnais confirme mort sans
  //     confirmation propre) ou "stop_unconfirmed" (tentatives bornees
  //     epuisees sans preuve de mort) — un resultat NEGATIF deja confirme.
  //   - verifying : "starting"/"running"/"stopping"/tout etat inconnu —
  //     rien de confirme dans un sens ou l'autre. "stopping" en particulier
  //     signifie SEULEMENT qu'une verification est activement en cours,
  //     jamais que le processus est "encore vivant" (il peut tres bien
  //     deja etre mort, en attente de confirmation) ni "arrete".
  // Un provider absent du snapshot (jamais track, ou deja termine et donc
  // deja efface par executionOwnership) n'apparait dans AUCUNE categorie :
  // rien a signaler pour lui.
  function classifyProviderStates(snapshot) {
    const confirmedUnresolved = [];
    const verifying = [];
    for (const [provider, state] of Object.entries(snapshot || {})) {
      if (state === "ownership_lost" || state === "stop_unconfirmed") confirmedUnresolved.push(provider);
      else if (state === "starting" || state === "running" || state === "stopping") verifying.push(provider);
    }
    return { confirmedUnresolved, verifying };
  }

  // SHUTDOWN-P1 : la persistance du marqueur est volontairement protegee
  // par son propre try/catch, separe de la logique d'arret elle-meme — un
  // disque plein/en lecture seule ne doit jamais faire echouer ni
  // retarder la fermeture reelle de l'application, seulement priver
  // l'utilisateur de l'avertissement au prochain lancement.
  function safePersist(payload) {
    try {
      persistShutdownDiagnostic(payload);
    } catch (err) {
      logDebug("error", `SHUTDOWN-P1: echec de l'enregistrement du diagnostic de fermeture (${err.message}) — n'affecte pas l'arret en cours.`);
    }
  }

  async function runVerifiedStopAll() {
    const startedAt = now();
    let deadlineHit = false;
    let result = null;
    let stopAllError = null;
    // SHUTDOWN-P2 : reference conservee a l'operation elle-meme, QUE la
    // course soit gagnee ou perdue — jamais utilisee pour l'annuler
    // (aucune cancellation n'existe), uniquement pour l'observer
    // PASSIVEMENT plus tard si le delai est atteint (voir runShutdown).
    let strayPromise = null;
    try {
      const racePromise = stopAllChildren();
      strayPromise = racePromise;
      result = await Promise.race([
        racePromise.then((r) => r),
        sleep(deadlineMs).then(() => {
          deadlineHit = true;
          return null;
        }),
      ]);
    } catch (err) {
      stopAllError = err;
    }
    const elapsedMs = now() - startedAt;

    if (stopAllError) {
      logDebug("error", `SEC-P0.7C: arret Electron — Stop-All verifie a echoue (${stopAllError.message}) apres ${elapsedMs}ms. Fermeture poursuivie sans elargir l'autorite de terminaison (jamais de repli PID/nom).`);
      safePersist({ reasonCode: "stopAllChildren_error", unresolvedProviders: [], deadlineMs, elapsedMs });
      return { deadlineHit: false, elapsedMs, strayPromise: null };
    }

    if (deadlineHit) {
      logDebug(
        "error",
        `SEC-P0.7C: arret Electron — delai borne (${deadlineMs}ms) atteint avant la fin du Stop-All verifie. Fermeture poursuivie SANS elargir l'autorite de terminaison (jamais taskkill/Stop-Process/WMIC/PID/nom) ; toute ownership encore non resolue reste diagnostiquement visible via l'etat de l'application (executionOwnership), pas via un mecanisme de secours.`
      );
      // SHUTDOWN-P2 (option B) : instantane IMMEDIAT des etats reellement
      // connus — ne persiste PAS encore ici : la decision finale attend
      // l'eventuelle confirmation tardive pendant la fermeture du serveur
      // (option A, voir runShutdown), jamais une attente ajoutee ici meme.
      const initialSnapshot = classifyProviderStates(captureProviderSnapshot());
      if (initialSnapshot.verifying.length) {
        logDebug(
          "error",
          `SHUTDOWN-P2: au moment du delai atteint, verification toujours en cours (ni confirmee arretee ni confirmee non resolue) pour : ${initialSnapshot.verifying.join(", ")}.`
        );
      }
      return { deadlineHit: true, elapsedMs, strayPromise, initialSnapshot };
    }

    const unresolved = summarizeUnresolved(result);
    if (unresolved.length) {
      logDebug(
        "error",
        `SEC-P0.7C: arret Electron — Stop-All verifie termine en ${elapsedMs}ms, mais ownership non resolue pour : ${unresolved.join(", ")}. Le(s) processus peuvent rester actifs ; aucun repli PID/nom n'est jamais tente. Une verification manuelle peut etre necessaire.`
      );
      safePersist({ reasonCode: "unresolved_ownership", unresolvedProviders: unresolvedProvidersFromResult(result), deadlineMs, elapsedMs });
    } else {
      logDebug("info", `SEC-P0.7C: arret Electron — Stop-All verifie termine en ${elapsedMs}ms, toutes les executions trackees confirmees arretees.`);
    }
    return { deadlineHit: false, elapsedMs, strayPromise: null };
  }

  async function closeServerBounded() {
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        closeServer(finish);
      } catch (err) {
        logDebug("error", `SEC-P0.7C: arret Electron — erreur en fermant le serveur (${err.message}), fermeture poursuivie.`);
        finish();
      }
      // Filet de securite : si closeServer() ne rappelle jamais (ex. une
      // connexion WebSocket qui ne se termine pas d'elle-meme), ne jamais
      // bloquer indefiniment la fermeture de l'app.
      setTimeout(finish, serverCloseFallbackMs).unref?.();
    });
  }

  async function runShutdown() {
    const stopAllOutcome = await runVerifiedStopAll();

    if (!stopAllOutcome.deadlineHit) {
      // SEC-P0.7C : le serveur (canal de controle et de diffusion
      // agent-control/debug) reste ouvert PENDANT tout le Stop-All verifie
      // — fermer avant cela couperait la seule visibilite operateur sur le
      // resultat reel. Il n'est ferme qu'UNE FOIS le Stop-All verifie
      // termine, jamais avant.
      await closeServerBounded();
      quit();
      return;
    }

    // SHUTDOWN-P2 (option A) : observe PASSIVEMENT l'operation orpheline
    // pendant que closeServerBounded() se deroule de toute facon — AUCUNE
    // attente n'est ajoutee ici specifiquement pour elle : si
    // closeServerBounded() se termine immediatement (closeServer ideal),
    // rien n'attend davantage avant quit().
    let lateResult;
    let lateSettled = false;
    if (stopAllOutcome.strayPromise) {
      stopAllOutcome.strayPromise
        .then((r) => {
          lateResult = r;
          lateSettled = true;
        })
        .catch(() => {
          lateSettled = true;
        });
    }

    await closeServerBounded();

    if (lateSettled && lateResult) {
      const unresolved = summarizeUnresolved(lateResult);
      if (unresolved.length) {
        logDebug(
          "error",
          `SHUTDOWN-P2: confirmation tardive pendant la fermeture du serveur (deja en cours, aucune attente ajoutee) — ownership non resolue pour : ${unresolved.join(", ")}.`
        );
        safePersist({
          reasonCode: "unresolved_ownership",
          unresolvedProviders: unresolvedProvidersFromResult(lateResult),
          deadlineMs,
          elapsedMs: stopAllOutcome.elapsedMs,
        });
      } else {
        logDebug(
          "info",
          "SHUTDOWN-P2: confirmation tardive pendant la fermeture du serveur — toutes les executions trackees finalement confirmees arretees ; aucun diagnostic conserve."
        );
      }
    } else {
      // Ni resolue a temps, ni confirmee pendant la fermeture du serveur :
      // seul l'instantane IMMEDIAT (pris au moment du delai, option B) sert
      // de base — jamais une supposition sur ce qui est encore "verifying".
      const snapshot = stopAllOutcome.initialSnapshot || { confirmedUnresolved: [], verifying: [] };
      safePersist({
        reasonCode: snapshot.confirmedUnresolved.length ? "unresolved_ownership" : "deadline_exceeded",
        unresolvedProviders: snapshot.confirmedUnresolved,
        deadlineMs,
        elapsedMs: stopAllOutcome.elapsedMs,
      });
    }

    quit();
  }

  // handleBeforeQuit(event) -> boolean (true si cet appel a pris en charge
  // l'arret et empeche la fermeture par defaut ; false si un arret est deja
  // en cours et cet appel ne doit rien faire de plus que laisser la
  // fermeture par defaut se produire).
  function handleBeforeQuit(event) {
    if (isQuitting) return false;
    isQuitting = true;
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    shutdownPromise = runShutdown().catch((err) => {
      logDebug("error", `SEC-P0.7C: coordinateur d'arret Electron — erreur inattendue (${err.message}), on force quand meme la fermeture.`);
      try {
        quit();
      } catch {
        /* rien de plus a faire */
      }
    });
    return true;
  }

  return {
    handleBeforeQuit,
    isQuitting: () => isQuitting,
    // Expose pour les tests : attendre la fin de la sequence d'arret en cours.
    waitForShutdown: () => shutdownPromise || Promise.resolve(),
  };
}

module.exports = { createShutdownCoordinator };
