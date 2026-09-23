// main.js — point d'entree de l'application desktop Electron.
// Demarre le meme serveur Express/WebSocket que la version web, puis ouvre
// une fenetre native qui pointe dessus. Toute la logique (orchestration,
// consommation de tokens) est inchangee : c'est le meme server.js.

const { app, BrowserWindow, shell, dialog, ipcMain } = require("electron");
const path = require("path");
const { createShutdownCoordinator } = require("./orchestrator/shutdownCoordinator");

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
  const shutdownCoordinator = createShutdownCoordinator({
    stopAllChildren: () => localServer.stopAllChildren(),
    closeServer: (cb) => localServer.server.close(cb),
    quit: () => app.quit(),
    deadlineMs: 5000,
    logDebug: (level, message) => {
      try {
        localServer.logDebug(level, message);
      } catch {
        console.error(message);
      }
    },
  });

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
