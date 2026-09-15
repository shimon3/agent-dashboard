// main.js — point d'entree de l'application desktop Electron.
// Demarre le meme serveur Express/WebSocket que la version web, puis ouvre
// une fenetre native qui pointe dessus. Toute la logique (orchestration,
// consommation de tokens) est inchangee : c'est le meme server.js.

const { app, BrowserWindow, shell, dialog, ipcMain } = require("electron");
const path = require("path");

const PORT = process.env.PORT || 4173;

let mainWindow;

function createWindow() {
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

  mainWindow.loadURL(`http://localhost:${PORT}`);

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
  require("./server"); // demarre le serveur local (voir server.js)
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
