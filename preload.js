// preload.js — seul pont entre le processus main (Node/Electron complet) et
// la fenetre (le meme frontend que la version web, sans acces Node). Expose
// UNIQUEMENT ce qui est reellement necessaire — un unique appel pour ouvrir
// le selecteur de dossier natif — jamais require/ipcRenderer bruts, jamais
// nodeIntegration. contextIsolation reste actif (voir main.js) : ce script
// tourne dans un monde JS isole, contextBridge est le seul moyen pour la
// page de voir "window.electronAPI".
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  // Renvoie le chemin absolu choisi (string) ou null si l'utilisateur annule
  // — jamais d'exception qui remonterait a la page pour un simple "Annuler".
  pickFolder: () => ipcRenderer.invoke("workspace:pick-folder"),
});
