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
function createShutdownCoordinator({
  stopAllChildren,
  closeServer,
  quit,
  deadlineMs = 5000,
  serverCloseFallbackMs = 2000,
  logDebug = () => {},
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

  async function runVerifiedStopAll() {
    const startedAt = now();
    let deadlineHit = false;
    let result = null;
    let stopAllError = null;
    try {
      result = await Promise.race([
        stopAllChildren().then((r) => r),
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
    } else if (deadlineHit) {
      logDebug(
        "error",
        `SEC-P0.7C: arret Electron — delai borne (${deadlineMs}ms) atteint avant la fin du Stop-All verifie. Fermeture poursuivie SANS elargir l'autorite de terminaison (jamais taskkill/Stop-Process/WMIC/PID/nom) ; toute ownership encore non resolue reste diagnostiquement visible via l'etat de l'application (executionOwnership), pas via un mecanisme de secours.`
      );
    } else {
      const unresolved = summarizeUnresolved(result);
      if (unresolved.length) {
        logDebug(
          "error",
          `SEC-P0.7C: arret Electron — Stop-All verifie termine en ${elapsedMs}ms, mais ownership non resolue pour : ${unresolved.join(", ")}. Le(s) processus peuvent rester actifs ; aucun repli PID/nom n'est jamais tente. Une verification manuelle peut etre necessaire.`
        );
      } else {
        logDebug("info", `SEC-P0.7C: arret Electron — Stop-All verifie termine en ${elapsedMs}ms, toutes les executions trackees confirmees arretees.`);
      }
    }
    return { result, deadlineHit, stopAllError, elapsedMs };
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
    await runVerifiedStopAll();
    // SEC-P0.7C : le serveur (canal de controle et de diffusion
    // agent-control/debug) reste ouvert PENDANT tout le Stop-All verifie —
    // fermer avant cela couperait la seule visibilite operateur (broadcast
    // WebSocket, journal de debug) sur le resultat reel, sans rien apporter
    // en retour (le mecanisme d'arret des executions trackees ne passe de
    // toute facon jamais par ce serveur HTTP/WS — IPC direct Node<->harnais
    // PowerShell). Il n'est ferme qu'UNE FOIS le Stop-All verifie termine
    // (ou son delai atteint), jamais avant.
    await closeServerBounded();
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
