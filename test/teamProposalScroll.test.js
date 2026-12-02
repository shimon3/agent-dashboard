// test/teamProposalScroll.test.js — verification STRUCTURELLE (texte source)
// du defilement automatique vers teamProposalSection (voir diagnostic : la
// proposition Equipe apparait sous "Activite recente", hors zone visible sur
// la plupart des resolutions). Ce depot n'a AUCUN harnais DOM/navigateur pour
// ces tests (voir public/timelineHelpers.js entete : app.js/index.html ne
// sont executes que par un vrai navigateur) — ces tests lisent donc
// directement public/app.js comme du texte, meme discipline que
// test/timelineModeUi.test.js.
//
// La preuve comportementale (scroll reel, dedup HTTP+WS, absence de scroll
// hors page Equipe, aux resolutions 1920x1080/1366x768) a ete faite
// separement dans un navigateur isole avec une proposition fictive — voir
// le rapport de validation associe a ce correctif. Ces tests-ci ne font que
// garder le pattern en place pour une regression future.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const appJsSource = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

function extractFunctionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature introuvable dans app.js: ${signature}`);
  const braceStart = source.indexOf("{", start);
  assert.ok(braceStart >= 0, `accolade ouvrante introuvable pour: ${signature}`);
  // La fermeture de la fonction de plus haut niveau est toujours une ligne
  // "}" seule, non indentee (meme convention que le reste d'app.js) — les
  // accolades internes (forEach, if, etc.) sont systematiquement indentees.
  const closeMatch = source.slice(braceStart).match(/\n\}/);
  assert.ok(closeMatch, `fermeture de fonction introuvable pour: ${signature}`);
  const end = braceStart + closeMatch.index + closeMatch[0].length;
  return source.slice(start, end);
}

const renderTeamProposalBody = extractFunctionBody(appJsSource, "function renderTeamProposal(proposalId, proposal) {");

test("lastRenderedProposalId existe, initialisee a null, declaree au niveau module (pas a l'interieur de renderTeamProposal)", () => {
  assert.match(appJsSource, /let lastRenderedProposalId = null;/);
  const declIndex = appJsSource.indexOf("let lastRenderedProposalId = null;");
  const fnIndex = appJsSource.indexOf("function renderTeamProposal(proposalId, proposal) {");
  assert.ok(declIndex >= 0 && declIndex < fnIndex, "lastRenderedProposalId doit etre declaree avant renderTeamProposal, au niveau module");
});

test("renderTeamProposal() demasque la section AVANT de tenter un scroll (teamProposalSection.hidden = false precede scrollIntoView)", () => {
  const hiddenIndex = renderTeamProposalBody.indexOf("teamProposalSection.hidden = false;");
  const scrollIndex = renderTeamProposalBody.indexOf("teamProposalSection.scrollIntoView(");
  assert.ok(hiddenIndex >= 0, "teamProposalSection.hidden = false doit rester present");
  assert.ok(scrollIndex >= 0, "un appel scrollIntoView doit exister dans renderTeamProposal");
  assert.ok(hiddenIndex < scrollIndex, "hidden=false doit precedir le scroll");
});

test("le scroll est garde par une comparaison de proposalId (dedup HTTP+WS / anti re-scroll sur edition)", () => {
  const guardMatch = renderTeamProposalBody.match(/if\s*\(\s*proposalId\s*!==\s*lastRenderedProposalId\s*&&[^)]*\)\s*\{/);
  assert.ok(guardMatch, "la condition de garde doit comparer proposalId a lastRenderedProposalId");
});

test("le scroll est garde par la visibilite reelle de la page Equipe (modeViews.team.hidden)", () => {
  const guardMatch = renderTeamProposalBody.match(/if\s*\([^)]*!modeViews\.team\.hidden[^)]*\)\s*\{/);
  assert.ok(guardMatch, "la condition de garde doit verifier !modeViews.team.hidden");
});

test("lastRenderedProposalId n'est assigne QUE dans le bloc qui scroll reellement (jamais marque sur un simple changement de page)", () => {
  const guardBlockMatch = renderTeamProposalBody.match(/if\s*\(\s*proposalId\s*!==\s*lastRenderedProposalId\s*&&\s*!modeViews\.team\.hidden\s*\)\s*\{([\s\S]*?)\n\s*\}/);
  assert.ok(guardBlockMatch, "bloc de garde introuvable");
  const guardedBlock = guardBlockMatch[1];
  assert.match(guardedBlock, /teamProposalSection\.scrollIntoView\(/, "le scroll doit etre DANS le bloc garde");
  assert.match(guardedBlock, /lastRenderedProposalId\s*=\s*proposalId;/, "l'assignation doit etre DANS le meme bloc garde (pas inconditionnelle)");

  // Aucune autre assignation de lastRenderedProposalId ailleurs dans le fichier
  // (sinon le marquage pourrait avoir lieu meme sans scroll reel).
  const allAssignments = appJsSource.match(/lastRenderedProposalId\s*=\s*[^=]/g) || [];
  // 1 attendue : "= null" (declaration) ; l'assignation "= proposalId" compte
  // comme une 2e occurrence du pattern mais est deja verifiee ci-dessus comme
  // etant a l'interieur du bloc garde — on verifie juste qu'il n'y en a pas
  // une troisieme (inconditionnelle) ailleurs.
  const proposalIdAssignments = (appJsSource.match(/lastRenderedProposalId\s*=\s*proposalId;/g) || []).length;
  assert.equal(proposalIdAssignments, 1, "lastRenderedProposalId = proposalId; ne doit apparaitre qu'une seule fois dans tout app.js");
});
