// orchestrator/projectRegistry.js — HIST-V1A : active la collection
// `projects` de orchestrator-state.json (declaree depuis toujours dans
// persistence.js:COLLECTIONS, jamais peuplee jusqu'ici — voir l'audit
// "Workspace History Discovery"). Module PUR, sans etat propre et sans acces
// direct au fichier de persistance : orchestrator/teamService.js reste le
// SEUL proprietaire de `state`/persistNow(), exactement comme pour
// runs/tasks/agents/decisions — ce module ne fait que calculer la
// transformation a appliquer a state.projects, jamais l'ecrire lui-meme.
//
// Reutilise EXCLUSIVEMENT projectContext.captureProjectContext (SEC-P0.3) :
// jamais une deuxieme facon de resoudre/canonicaliser un chemin ou de
// calculer un projectId. Un chemin qui differe seulement par un slash final,
// une casse differente sur un volume insensible a la casse, ou un lien
// symbolique/jonction, produit donc TOUJOURS le meme `root`/`projectId` que
// l'appel a fs.realpathSync deja fait par captureProjectContext — c'est ce
// qui garantit qu'un meme projet reel ne peut jamais obtenir deux
// enregistrements distincts.

const path = require("path");
const projectContext = require("./projectContext");

// Nom affiche initial = dernier segment du chemin REEL (realpath), jamais un
// nom fictif ou saisi — meme principe que workspaceService.projectNameFromPath,
// volontairement reimplemente ici (une seule ligne) plutot qu'importe : ce
// module ne doit dependre ni de workspaceService.js ni de teamService.js
// (aucune dependance circulaire, aucun couplage avec le Project Workspace
// Selector — ce sont deux etats persistes distincts, voir l'audit
// "Workspace History Discovery" section 3).
function projectDisplayNameFromPath(root) {
  return path.basename(root) || root;
}

// Fonction PURE : ne touche jamais au disque au-dela de la resolution deja
// faite par captureProjectContext, ne mute jamais le tableau `projects`
// recu — renvoie soit { ok:false, code } (chemin illisible/invalide, jamais
// enregistre — on n'invente jamais un projet pour un dossier qu'on ne peut
// pas resoudre reellement), soit { ok:true, projectId, projects } avec un
// NOUVEAU tableau (l'appelant est libre de l'assigner a state.projects).
//
// Ouvrir le MEME projet (meme projectId) une deuxieme fois :
//  - conserve firstOpenedAt tel quel (jamais reecrit) ;
//  - met a jour lastOpenedAt ;
//  - conserve l'id du tableau (aucune entree dupliquee, meme index logique) ;
//  - ne touche a AUCUN autre champ (displayName reste celui du premier
//    enregistrement, jamais recalcule silencieusement a chaque reouverture —
//    un renommage de dossier produit de toute facon un projectId different,
//    voir l'entete de projectContext.js et la discussion V1 "moved/renamed").
function registerProjectOpen(projects, dir, now = Date.now()) {
  const captured = projectContext.captureProjectContext(dir);
  if (!captured.ok) return { ok: false, code: captured.code };
  const { projectId, root } = captured.context;
  const nowIso = new Date(now).toISOString();
  const source = Array.isArray(projects) ? projects : [];
  const existingIndex = source.findIndex((p) => p && p.projectId === projectId);

  if (existingIndex === -1) {
    const record = {
      projectId,
      path: root,
      displayName: projectDisplayNameFromPath(root),
      firstOpenedAt: nowIso,
      lastOpenedAt: nowIso,
    };
    return { ok: true, projectId, projects: [...source, record] };
  }

  const updated = source.slice();
  updated[existingIndex] = { ...updated[existingIndex], lastOpenedAt: nowIso };
  return { ok: true, projectId, projects: updated };
}

function findProject(projects, projectId) {
  if (!Array.isArray(projects)) return null;
  return projects.find((p) => p && p.projectId === projectId) || null;
}

// Verification de JOIGNABILITE a la lecture UNIQUEMENT — jamais persistee
// (voir la discussion V1 "missing/moved project": un dossier introuvable
// aujourd'hui peut redevenir accessible demain — ex. lecteur reseau/USB
// reconnecte — donc jamais un drapeau ecrit dans l'etat qui pourrait mentir
// plus tard). Un projet est "reachable" si son `path` stocke resout
// EXACTEMENT vers lui-meme (meme projectId recalcule) : un chemin qui existe
// mais pointe desormais vers un AUTRE dossier reel (extremement improbable,
// mais jamais suppose inoffensif) ne compte pas comme reachable non plus.
function isProjectReachable(project) {
  if (!project || typeof project.path !== "string" || typeof project.projectId !== "string") return false;
  const captured = projectContext.captureProjectContext(project.path);
  if (!captured.ok) return false;
  return captured.context.projectId === project.projectId;
}

// HIST-V2C : forme PURE et EXPORTABLE de la notion "projet connu" — prend
// `state` en parametre explicite (jamais par fermeture), pour etre
// reutilisable par un outil externe (voir scripts/import-project-milestones.js)
// SANS instancier orchestrator/teamService.js (lourd : deps WS/auth/dispatcher
// completes, hors de propos pour un script one-shot en lecture/ecriture
// ponctuelle de l'etat). Logiquement EQUIVALENTE a la fonction privee
// isKnownProject() de teamService.js (meme regle : connu via state.projects[]
// OU state.runs[], jamais via projectMilestones[] — voir HIST-V2 FINAL DESIGN
// FIX2 section 7 et la revue independante HIST-V2B section 3) — mais PAS
// litteralement partagee avec elle : teamService.js reste hors du perimetre
// de ce round (voir HIST-V2C DESIGN FIX1 section 1). Un futur round pourra
// faire deleguer teamService.js vers cette meme fonction pour eliminer la
// duplication pour de vrai ; en attendant, test/importProjectMilestones.test.js
// verifie la non-divergence des deux implementations sur des fixtures
// partagees.
//
// projectMilestones[] N'EST JAMAIS CONSULTE ICI, intentionnellement : cette
// fonction ne doit jamais pouvoir rendre un projectId "connu" a partir de ses
// seuls jalons historiques — c'est l'invariant central que ce round doit
// preserver (un import ne peut jamais devenir sa propre autorite).
function isProjectKnown(state, projectId) {
  if (findProject(state.projects, projectId)) return true;
  return Array.isArray(state.runs) && state.runs.some((r) => r && r.projectId === projectId);
}

module.exports = {
  projectDisplayNameFromPath,
  registerProjectOpen,
  findProject,
  isProjectReachable,
  isProjectKnown,
};
