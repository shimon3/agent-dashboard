// main.js — point d'entree de l'application desktop Electron.
// Demarre le meme serveur Express/WebSocket que la version web, puis ouvre
// une fenetre native qui pointe dessus. Toute la logique (orchestration,
// consommation de tokens) est inchangee : c'est le meme server.js.

const { app, BrowserWindow, shell, dialog, ipcMain } = require("electron");
const path = require("path");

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
  let isQuitting = false;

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

  // SEC-P1.6 : arret propre avant que le process ne se termine reellement —
  // un agent Claude/Codex encore en cours au moment de la fermeture de la
  // fenetre ne doit jamais survivre en sous-processus orphelin sur Windows
  // (rien ne rattache automatiquement son cycle de vie a celui du process
  // parent, a la difference d'un groupe de process POSIX). Reutilise
  // EXACTEMENT la meme logique que POST /api/stop-all (voir
  // server.js:stopAllChildren), jamais une deuxieme implementation qui
  // pourrait diverger. `isQuitting` + preventDefault() evite toute boucle :
  // le second passage (declenche par notre propre app.quit() ci-dessous)
  // voit isQuitting deja vrai et laisse la fermeture reelle se produire.
  app.on("before-quit", (event) => {
    if (isQuitting || !localServer) return;
    isQuitting = true;
    event.preventDefault();
    (async () => {
      try {
        localServer.stopAllChildren();
      } catch {
        // Rien de plus a faire cote UI : on quitte quand meme, jamais
        // bloquer la fermeture de l'app pour un arret de sous-processus qui
        // echoue.
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        app.quit();
      };
      localServer.server.close(finish);
      // Filet de securite : si server.close() ne rappelle jamais (ex. une
      // connexion WebSocket qui ne se termine pas d'elle-meme), ne jamais
      // bloquer indefiniment la fermeture de l'app.
      setTimeout(finish, 2000).unref();
    })();
  });
}
