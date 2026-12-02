// main.js — point d'entree de l'application desktop Electron.
// Demarre le meme serveur Express/WebSocket que la version web, puis ouvre
// une fenetre native qui pointe dessus. Toute la logique (orchestration,
// consommation de tokens) est inchangee : c'est le meme server.js.

const { app, BrowserWindow, shell, dialog, ipcMain } = require("electron");
const path = require("path");
const { createShutdownCoordinator } = require("./orchestrator/shutdownCoordinator");
const shutdownDiagnostics = require("./orchestrator/shutdownDiagnostics");

// SEC-P1.6 : empeche plusieurs instances concurrentes d'Agent Dashboard —
// sans ca, un second double-clic sur l'EXE pendant que l'app tourne deja
// tenterait un second server.listen() sur le MEME port (127.0.0.1:4173), qui
// echoue systematiquement (EADDRINUSE) et interromprait ce second lancement
// de facon peu claire pour l'utilisateur (voir server.js:server.on("error")).
// Demande AVANT tout require("./server")/creation de fenetre : si le verrou
// echoue, une autre instance tourne deja, on quitte immediatement sans rien
// initialiser de plus. Toute la suite du fichier est donc dans le "else"
// ci-dessous — le pattern standard recommande par Electron pour ce cas
// (app.quit() seul n'arrete pas l'execution synchrone du reste du script).
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  let mainWindow;
  let activePort;
  let localServer = null; // module server.js, une fois require() (voir app.whenReady ci-dessous)

  // SEC-P0.7C : coordinateur d'arret extrait dans un module PRODUCTION
  // independamment testable (orchestrator/shutdownCoordinator.js) — jamais
  // une logique d'arret dupliquee ici. Les callbacks ci-dessous restent de
  // simples adaptateurs vers localServer (assigne plus bas par
  // app.whenReady) : ils ne sont invoques qu'au moment reel de l'arret,
  // largement apres que localServer soit deja pret.
  //
  // BETA TRUST PASS B (FIX1) : `fatalObserved` est LA seule difference entre
  // un arret normal (before-quit) et un arret d'urgence (uncaughtException/
  // unhandledRejection, voir plus bas) — jamais une deuxieme instance du
  // coordinateur, jamais une deuxieme autorite d'arret. Les deux chemins
  // partagent le MEME `isQuitting`/`runShutdown` (voir shutdownCoordinator.js)
  // : structurellement impossible qu'un Stop-All parte deux fois en
  // parallele contre le meme arbre de process, quel que soit l'ordre
  // d'arrivee (before-quit normal, exception fatale, ou les deux).
  //
  // FIX1 (revue independante, defaut #2) : un arret normal (aucun incident
  // fatal observe) DOIT continuer a utiliser app.quit() — le cycle de vie
  // Electron normal (before-quit/will-quit) ne doit JAMAIS etre saute pour
  // un arret ordinaire, meme si aucun listener will-quit/quit n'existe
  // aujourd'hui : ce n'est pas une justification suffisante pour changer le
  // comportement de la sortie normale. Seul un incident fatal REELEMENT
  // observe bascule sur app.exit(1) (code de sortie garanti, immediat,
  // qui saute deliberement ce cycle puisqu'on est deja dans un etat que ce
  // cycle normal n'est pas concu pour geree en toute confiance).
  let fatalObserved = false;
  const shutdownCoordinator = createShutdownCoordinator({
    stopAllChildren: () => localServer.stopAllChildren(),
    closeServer: (cb) => localServer.server.close(cb),
    quit: () => (fatalObserved ? app.exit(1) : app.quit()),
    deadlineMs: 5000,
    logDebug: (level, message) => {
      try {
        localServer.logDebug(level, message);
      } catch {
        console.error(message);
      }
    },
    // SHUTDOWN-P1 : enregistre un marqueur local non sensible UNIQUEMENT
    // quand l'arret n'a pas pu etre confirme (voir shutdownCoordinator.js) —
    // consomme et affiche au PROCHAIN lancement, voir app.whenReady()
    // ci-dessous. N'elargit jamais l'autorite de terminaison, ne change pas
    // le delai.
    persistShutdownDiagnostic: (payload) => shutdownDiagnostics.recordUnresolvedShutdown(payload),
    // SHUTDOWN-P2 : meme instantane en lecture seule que le coordinateur
    // web/CLI (server.js). Invoque UNIQUEMENT si le delai global est
    // atteint, a un moment ou localServer est deja assigne (app.whenReady
    // a deja tourne) — jamais avant.
    captureProviderSnapshot: () => localServer.getProviderStatesSnapshot(),
  });

  // BETA TRUST PASS B : filet de securite pour toute exception/rejet non
  // gere ailleurs — invariant central : ne JAMAIS logger puis continuer
  // comme si le process etait sain (voir la revue de conception). Reutilise
  // le MEME shutdownCoordinator que before-quit (voir commentaire
  // ci-dessus) ; double garde independante de la sienne (`fatalHandling`)
  // pour ne jamais retenter le chemin de log/Stop-All si l'incident se
  // reproduit PENDANT l'arret d'urgence lui-meme (ex: logDebug qui replante).
  // `hardExitTimer` est un filet INDEPENDANT du deadline interne du
  // coordinateur (5000ms + 2000ms de marge de fermeture serveur) : si le
  // coordinateur lui-meme restait bloque pour une raison imprevue, le
  // process termine quand meme.
  //
  // FIX1 (revue independante, defaut #1) : un DEUXIEME incident fatal
  // pendant que le Stop-All verifie du PREMIER est encore en cours ne doit
  // JAMAIS forcer une sortie immediate — la revue independante a demontre
  // empiriquement qu'un process.exit() immediat ici pouvait tuer Node
  // PENDANT que stopAllChildren() attendait encore une confirmation reelle
  // de TerminateJobObject (voir orchestrator/processTree.js, en-tete : le
  // filet KILL_ON_JOB_CLOSE n'est PAS fiable quand le harnais est tue de
  // l'exterieur) — un risque reel de laisser un processus Claude/Codex
  // trackee orphelin. Le second incident se contente donc de logger et de
  // RENDRE LA MAIN : il ne relance jamais un second Stop-All (isQuitting du
  // coordinateur partage l'empeche de toute facon), et surtout il ne tente
  // plus JAMAIS de terminaison immediate propre a lui — c'est le
  // `hardExitTimer` DEJA ARME par le PREMIER incident (ci-dessous) qui reste
  // l'unique filet de secours borne, laissant au Stop-All en cours sa pleine
  // fenetre pour se terminer et confirmer proprement avant toute sortie
  // forcee.
  let fatalHandling = false;
  function handleFatal(kind, err) {
    if (fatalHandling) {
      try {
        console.error("FATAL: second incident pendant l'arret d'urgence deja en cours — aucun nouveau Stop-All, aucune sortie immediate ; le delai borne deja arme par le premier incident reste l'unique filet de secours.");
      } catch {
        /* rien de plus a faire */
      }
      return;
    }
    fatalHandling = true;
    fatalObserved = true;
    const detail = (err && err.stack) || err;
    try {
      console.error(`FATAL (${kind}) non gere :`, detail);
    } catch {
      /* rien de plus a faire */
    }
    try {
      if (localServer) localServer.logDebug("error", `FATAL (${kind}) non gere : ${detail} — arret d'urgence en cours (Stop-All verifie, jamais d'elargissement de l'autorite de terminaison).`);
    } catch {
      /* rien de plus a faire */
    }
    const hardExitTimer = setTimeout(() => {
      try {
        console.error("FATAL: arret d'urgence non confirme sous le delai, sortie forcee.");
      } catch {
        /* rien de plus a faire */
      }
      process.exit(1);
    }, 10000);
    hardExitTimer.unref?.();
    shutdownCoordinator.handleBeforeQuit();
  }
  process.on("uncaughtException", (err) => handleFatal("uncaughtException", err));
  process.on("unhandledRejection", (reason) => handleFatal("unhandledRejection", reason));

  app.on("second-instance", () => {
    // Un second lancement (double-clic pendant que l'app tourne deja) :
    // ramene la fenetre existante au premier plan plutot que d'en ouvrir une
    // deuxieme ou d'echouer silencieusement.
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  async function createWindow(port) {
    mainWindow = new BrowserWindow({
      width: 1320,
      height: 860,
      minWidth: 940,
      minHeight: 620,
      backgroundColor: "#0F1115",
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, "preload.js"),
      },
    });

    mainWindow.loadURL(`http://localhost:${port}`);

    // Les liens externes (ex: si un jour on ajoute de la doc cliquable)
    // s'ouvrent dans le navigateur systeme plutot que dans la fenetre de l'app.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url);
      return { action: "deny" };
    });
  }

  // Project Workspace Selector — SEUL canal IPC de l'app : ouvre le selecteur
  // de dossier NATIF Windows (dialog.showOpenDialog, cote main process
  // uniquement — jamais expose directement au renderer, voir preload.js).
  // Le chemin renvoye n'est PAS traite comme fiable pour autant : c'est
  // POST /api/config (server.js, valide via workspaceService.validateProjectPath)
  // qui reste le seul point qui active reellement un nouveau projet — ce
  // handler ne fait que demander a l'utilisateur de choisir, rien de plus.
  ipcMain.handle("workspace:pick-folder", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths.length) return null;
    return result.filePaths[0];
  });

  // SHUTDOWN-P1 : traduit le marqueur minimal (voir shutdownDiagnostics.js)
  // en une phrase comprehensible, sans jamais exposer les tags internes
  // (reasonCode) ni inventer un detail qu'on ne connait pas reellement
  // (unresolvedProviders reste vide pour deadline_exceeded/
  // stopAllChildren_error — voir shutdownCoordinator.js). Texte simple
  // codee en dur, meme precedent que dialog.showErrorBox plus bas dans ce
  // fichier (aucun dialogue natif de cette app ne passe par public/i18n.js,
  // qui ne sert que l'UI web dans le renderer).
  function formatShutdownWarningMessage(marker) {
    const providers = marker.unresolvedProviders.length ? marker.unresolvedProviders.join(", ") : null;
    let lead;
    if (marker.reasonCode === "unresolved_ownership" && providers) {
      lead = `La dernière fermeture n'a pas pu confirmer l'arrêt de : ${providers}.`;
    } else if (marker.reasonCode === "stopAllChildren_error") {
      lead = "La dernière fermeture a rencontré une erreur avant de pouvoir confirmer l'arrêt complet des agents.";
    } else {
      lead = "La dernière fermeture a dépassé son délai de sécurité avant de pouvoir confirmer l'arrêt complet des agents.";
    }
    return `${lead}\n\nSi un processus Claude ou Codex semble toujours actif, vérifiez le Gestionnaire des tâches Windows.`;
  }

  app.whenReady().then(() => {
    localServer = require("./server"); // demarre le serveur local (voir server.js)
    localServer.serverReady.then(async () => {
      const port = localServer.server.address().port;
      activePort = port;
      const authority = localServer.createElectronSession();
      await require("electron").session.defaultSession.cookies.set({
        url: `http://localhost:${port}`,
        name: localServer.SESSION_COOKIE,
        value: authority.id,
        httpOnly: true,
        sameSite: "strict",
        path: "/",
        secure: false,
        expirationDate: authority.expiresAt / 1000,
      });
      // SHUTDOWN-P1 (correctif revue, defaut non bloquant #2) : consomme
      // SEULEMENT maintenant que CETTE instance Electron a reellement
      // reussi a demarrer son serveur local (serverReady resolu) — jamais
      // avant require("./server"), jamais si serverReady echoue (voir le
      // .catch() ci-dessous, ex: port deja detenu par une autre instance ou
      // le mode web/CLI). Dans ce dernier cas, cette instance n'est pas la
      // "vraie" instance utilisateur : le marqueur doit rester intact pour
      // une instance qui demarrera reellement ensuite. Affiche AVANT
      // l'ouverture de la fenetre, pour rester visible au tout debut du
      // lancement reussi.
      const pendingShutdownWarning = shutdownDiagnostics.consumePendingShutdownWarning({
        logDebug: (level, message) => {
          try {
            localServer.logDebug(level, message);
          } catch {
            console.error(message);
          }
        },
      });
      if (pendingShutdownWarning) {
        dialog.showMessageBoxSync(null, {
          type: "warning",
          title: "Agent Dashboard",
          message: formatShutdownWarningMessage(pendingShutdownWarning),
        });
      }
      await createWindow(port);
    }).catch(() => {
      dialog.showErrorBox("Agent Dashboard", "Impossible de démarrer la session locale sécurisée.");
      app.quit();
    });

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0 && activePort) createWindow(activePort);
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  // SEC-P1.6 / SEC-P0.7C : arret propre avant que le process ne se termine
  // reellement — un agent Claude/Codex encore en cours au moment de la
  // fermeture de la fenetre ne doit jamais survivre en sous-processus
  // orphelin sur Windows (rien ne rattache automatiquement son cycle de vie
  // a celui du process parent, a la difference d'un groupe de process
  // POSIX). Toute la sequence (Stop-All VERIFIE et borne par un delai
  // explicite, puis fermeture du serveur, puis quit reel) vit dans
  // orchestrator/shutdownCoordinator.js — un module PRODUCTION
  // independamment testable, jamais une logique dupliquee ici (voir la
  // revue independante SEC-P0.7B-FIX1, section 17). La reentrance
  // (avant-quit qui se declenche plusieurs fois, y compris celui provoque
  // par notre propre app.quit() final) est geree PAR ce module
  // (handleBeforeQuit renvoie false et ne fait rien de plus si un arret est
  // deja en cours).
  app.on("before-quit", (event) => {
    if (!localServer) return;
    shutdownCoordinator.handleBeforeQuit(event);
  });
}
