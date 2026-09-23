// test/teamServiceProjectRegistry.test.js — HIST-V1A : integration au niveau
// orchestrator/teamService.js (registerProjectOpen/getProjects, quarantine
// via stateValidator au demarrage, persistance reelle sur disque).
//
// N'exerce PAS server.js directement : server.js ne passe aucun `stateFile`
// a createTeamService (il utilise le fichier REEL de l'utilisateur,
// ~/.agent-dashboard/orchestrator-state.json) — spawner server.js ici
// toucherait ce fichier reel. Exactement comme test/teamServiceWorktree.test.js
// et test/teamServiceIntegration.test.js deja dans ce depot, ce fichier
// construit teamService directement avec un `stateFile` temporaire, ce qui
// exerce la MEME fonction (teamService.registerProjectOpen) que server.js
// appelle a ses deux points d'integration (switch explicite /api/config,
// restauration au demarrage) — jamais une reimplementation separee.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createTeamService } = require("../orchestrator/teamService");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

function tempDir(prefix = "hist-v1a-ts-project-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempStateFile() {
  return path.join(os.tmpdir(), `hist-v1a-ts-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

function baseDeps(overrides = {}) {
  const projectDir = overrides.projectDir || tempDir();
  return {
    getProjectDir: () => projectDir,
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy: { claude: false, codex: false },
    stopRequested: { claude: false, codex: false },
    broadcast: () => {},
    logDebug: () => {},
    stateFile: tempStateFile(),
    dispatcherRetryIntervalMs: 10,
    ...overrides,
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- registerProjectOpen : persiste reellement sur disque -------------------

test("registerProjectOpen persiste le registre sur disque (rechargeable via persistence.loadState)", () => {
  const deps = baseDeps();
  const service = createTeamService(deps);
  service.init();

  const dir = tempDir();
  const projectId = service.registerProjectOpen(dir, Date.parse("2026-02-01T08:00:00.000Z"));
  assert.ok(projectId);

  const { state: reloaded } = persistence.loadState(deps.stateFile);
  assert.equal(reloaded.projects.length, 1);
  assert.equal(reloaded.projects[0].projectId, projectId);
  assert.equal(reloaded.projects[0].path, dir);
  assert.equal(reloaded.projects[0].firstOpenedAt, "2026-02-01T08:00:00.000Z");
});

test("getProjects renvoie une copie defensive : la muter ne change jamais le registre reel", () => {
  const deps = baseDeps();
  const service = createTeamService(deps);
  service.init();
  const dir = tempDir();
  service.registerProjectOpen(dir, Date.now());

  const snapshot = service.getProjects();
  assert.equal(snapshot.length, 1);
  snapshot[0].displayName = "TAMPERED";
  snapshot.push({ projectId: "fake", path: "x", displayName: "x", firstOpenedAt: "x", lastOpenedAt: "x" });

  const after = service.getProjects();
  assert.equal(after.length, 1, "la mutation du tableau renvoye ne doit jamais affecter l'etat reel");
  assert.notEqual(after[0].displayName, "TAMPERED");
});

// --- Simule le hook "switch explicite" (server.js: /api/config) ------------

test("switch explicite simule : ouvrir un second projet puis revenir au premier ne cree jamais de doublon ni ne perd le premier", () => {
  const deps = baseDeps();
  const service = createTeamService(deps);
  service.init();

  const dirA = tempDir("hist-v1a-ts-a-");
  const dirB = tempDir("hist-v1a-ts-b-");

  const idA1 = service.registerProjectOpen(dirA, Date.parse("2026-03-01T10:00:00.000Z"));
  const idB = service.registerProjectOpen(dirB, Date.parse("2026-03-01T11:00:00.000Z"));
  const idA2 = service.registerProjectOpen(dirA, Date.parse("2026-03-02T09:00:00.000Z")); // "retour" sur A

  assert.equal(idA1, idA2, "reouvrir A doit toujours redonner le meme projectId");
  assert.notEqual(idA1, idB);

  const projects = service.getProjects();
  assert.equal(projects.length, 2, "A et B doivent rester exactement deux enregistrements, jamais trois");
  const recordA = projects.find((p) => p.projectId === idA1);
  const recordB = projects.find((p) => p.projectId === idB);
  assert.equal(recordA.firstOpenedAt, "2026-03-01T10:00:00.000Z");
  assert.equal(recordA.lastOpenedAt, "2026-03-02T09:00:00.000Z", "le retour sur A doit mettre a jour SA lastOpenedAt");
  assert.equal(recordB.lastOpenedAt, "2026-03-01T11:00:00.000Z", "B ne doit jamais etre affecte par la reouverture de A");
});

// --- Simule le hook "restauration au demarrage" (server.js: init() + appel
// conditionnel a registerProjectOpen pour restoredActiveProject) -----------

test("restauration au demarrage simulee : un projet deja connu d'une session precedente est reconnu (meme projectId, firstOpenedAt preserve)", () => {
  const stateFile = tempStateFile();
  const dir = tempDir();

  // Session 1 : premiere ouverture reelle.
  const deps1 = baseDeps({ stateFile });
  const service1 = createTeamService(deps1);
  service1.init();
  const firstProjectId = service1.registerProjectOpen(dir, Date.parse("2026-04-01T07:00:00.000Z"));

  // Session 2 : nouveau process (nouvelle instance teamService, MEME fichier
  // d'etat) — reproduit exactement ce que server.js fait au redemarrage :
  // teamService.init() recharge l'etat, PUIS le hook de restauration appelle
  // registerProjectOpen pour le projectDir restaure (voir server.js,
  // `restoredActiveProject`).
  const deps2 = baseDeps({ stateFile, projectDir: dir });
  const service2 = createTeamService(deps2);
  service2.init();
  const restoredProjectId = service2.registerProjectOpen(dir, Date.parse("2026-04-03T07:00:00.000Z"));

  assert.equal(restoredProjectId, firstProjectId, "le meme dossier restaure doit redonner le meme projectId apres redemarrage");
  const projects = service2.getProjects();
  assert.equal(projects.length, 1, "la restauration ne doit jamais creer un second enregistrement");
  assert.equal(projects[0].firstOpenedAt, "2026-04-01T07:00:00.000Z", "firstOpenedAt doit survivre au redemarrage");
  assert.equal(projects[0].lastOpenedAt, "2026-04-03T07:00:00.000Z");
});

// --- Enregistrement projects[] invalide : quarantaine sure, jamais devine --

test("un enregistrement projects[] structurellement invalide est mis en quarantaine au demarrage, sans jamais planter ni etre devine", () => {
  const stateFile = tempStateFile();
  const dir = tempDir();

  // Construit un etat PERSISTE a la main avec un enregistrement projects[]
  // deliberement casse (projectId manquant) a cote d'un enregistrement valide.
  const seedDeps = baseDeps({ stateFile });
  const seedService = createTeamService(seedDeps);
  seedService.init();
  const validProjectId = seedService.registerProjectOpen(dir, Date.now());

  const { state: onDisk } = persistence.loadState(stateFile);
  onDisk.projects.push({ path: "/tampered/no-id", displayName: "Tampered", firstOpenedAt: "x", lastOpenedAt: "x" });
  persistence.saveState(onDisk, stateFile);

  // Nouvelle instance = nouveau demarrage = nouvelle validation.
  const deps2 = baseDeps({ stateFile, projectDir: dir });
  const service2 = createTeamService(deps2);
  service2.init();

  const projects = service2.getProjects();
  assert.equal(projects.length, 1, "l'enregistrement casse doit avoir ete retire, jamais conserve tel quel");
  assert.equal(projects[0].projectId, validProjectId, "le VRAI projet valide doit rester intact");

  const events = decisions.getEvents();
  const quarantineEvent = events.find((e) => e.type === "state_project_quarantined");
  assert.ok(quarantineEvent, "un evenement de quarantaine doit etre journalise pour diagnostic");
  assert.equal(quarantineEvent.payload.projectId, null, "un enregistrement sans projectId exploitable ne doit jamais en inventer un");
});

test("un enregistrement projects[] dont le projectId ne correspond pas a son propre path (JSON trafique) est mis en quarantaine", () => {
  const stateFile = tempStateFile();
  const dir = tempDir();

  const seedDeps = baseDeps({ stateFile });
  const seedService = createTeamService(seedDeps);
  seedService.init();
  seedService.registerProjectOpen(dir, Date.now());

  const { state: onDisk } = persistence.loadState(stateFile);
  onDisk.projects[0].projectId = "0000000000000000"; // ne correspond plus a onDisk.projects[0].path
  persistence.saveState(onDisk, stateFile);

  const deps2 = baseDeps({ stateFile, projectDir: dir });
  const service2 = createTeamService(deps2);
  service2.init();

  assert.equal(service2.getProjects().length, 0, "un projectId incoherent avec son propre path doit etre retire, jamais corrige silencieusement");
});

// --- Non-regression : History/Reports existants restent inchanges ----------

test("l'historique existant (getHistory) fonctionne normalement, avec ou sans registre de projets peuple", () => {
  const dir = tempDir();
  const deps = baseDeps({ projectDir: dir });
  const service = createTeamService(deps);
  service.init();

  assert.deepEqual(service.getHistory(), [], "aucun run -> historique vide, comme avant HIST-V1A");
  service.registerProjectOpen(dir, Date.now());
  assert.deepEqual(service.getHistory(), [], "peupler le registre de projets ne doit jamais affecter getHistory()");
});
