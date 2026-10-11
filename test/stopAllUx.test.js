// test/stopAllUx.test.js — verification STRUCTURELLE (texte source) de la
// correction UX du bouton "TOUT ARRETER" (chevauchement icone/texte, aucun
// retour visuel au clic, double-clic non protege, etats Claude/Codex pas
// actualises). Ce depot n'a AUCUN harnais DOM/navigateur pour les tests
// (voir test/timelineModeUi.test.js entete) — ces tests lisent directement
// public/app.js, public/index.html, public/style.css et public/i18n.js comme
// du texte, meme discipline. La classification succes/neutre/erreur
// elle-meme est testee REELEMENT (pas structurellement) dans
// test/stopAllOutcome.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const appSource = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
const htmlSource = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const cssSource = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");
const i18nSource = fs.readFileSync(path.join(__dirname, "..", "public", "i18n.js"), "utf8");

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

// --- index.html : markup du bouton + zone de statut accessible -------------

test("index.html : le bouton stopAllBtn porte aria-describedby vers une zone de statut aria-live=polite", () => {
  const btnMatch = htmlSource.match(/<button[^>]*id="stopAllBtn"[^>]*>/);
  assert.ok(btnMatch, "le bouton #stopAllBtn doit exister");
  assert.match(btnMatch[0], /aria-describedby="stopAllStatus"/);

  const statusMatch = htmlSource.match(/<p[^>]*id="stopAllStatus"[^>]*>/);
  assert.ok(statusMatch, "la zone #stopAllStatus doit exister");
  assert.match(statusMatch[0], /aria-live="polite"/);
  assert.match(statusMatch[0], /\bhidden\b/, "cachee par defaut (rien tant qu'aucun clic n'a eu lieu)");
});

test("index.html : l'icone du bouton stopAllBtn est aria-hidden (purement decorative, le texte porte le sens)", () => {
  const btnBlockMatch = htmlSource.match(/<button[^>]*id="stopAllBtn"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(btnBlockMatch);
  const iconMatch = btnBlockMatch[0].match(/<span[^>]*data-icon="stop-circle"[^>]*>/);
  assert.ok(iconMatch);
  assert.match(iconMatch[0], /aria-hidden="true"/);
});

test("index.html : le libelle du bouton stopAllBtn a un id stable (stopAllBtnLabel), cible par app.js pour le texte 'Arret en cours...'", () => {
  const btnBlockMatch = htmlSource.match(/<button[^>]*id="stopAllBtn"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(btnBlockMatch);
  assert.match(btnBlockMatch[0], /id="stopAllBtnLabel"/);
  assert.match(btnBlockMatch[0], /data-i18n="providers\.stopAll"/, "garde la traduction statique pour le chargement initial/changement de langue");
});

// --- style.css : alignement icone/texte + etats hover/focus/pressed/disabled/busy --

test("style.css : .stop-all-btn est un flex container aligne (corrige l'empilement icone/texte)", () => {
  const ruleMatch = cssSource.match(/\.stop-all-btn\s*\{[^}]*\}/);
  assert.ok(ruleMatch, "la regle .stop-all-btn doit exister");
  assert.match(ruleMatch[0], /display:\s*(inline-)?flex/);
  assert.match(ruleMatch[0], /align-items:\s*center/);
  assert.match(ruleMatch[0], /gap:/);
});

test("style.css : .stop-all-btn .icon force une taille coherente avec l'icone injectee (18px par defaut dans icons.js) -> plus de chevauchement", () => {
  assert.match(cssSource, /\.stop-all-btn \.icon\s*\{[^}]*width:\s*14px[^}]*height:\s*14px[^}]*\}/s);
});

test("style.css : .stop-all-btn declare hover, active (pressed), focus-visible et disabled distincts", () => {
  assert.match(cssSource, /\.stop-all-btn:hover:not\(:disabled\)/);
  assert.match(cssSource, /\.stop-all-btn:active:not\(:disabled\)/);
  assert.match(cssSource, /\.stop-all-btn:focus-visible\s*\{[^}]*box-shadow/);
  assert.match(cssSource, /\.stop-all-btn:disabled\s*\{[^}]*(cursor:\s*not-allowed|opacity)/);
});

test("style.css : un indicateur visuel distinct existe pour aria-busy=true (icone animee)", () => {
  assert.match(cssSource, /\.stop-all-btn\[aria-busy="true"\]/);
  assert.match(cssSource, /@keyframes stop-all-spin/);
});

test("style.css : .stop-all-status porte des tons distincts succes/neutre/erreur", () => {
  assert.match(cssSource, /\.stop-all-status\.is-success/);
  assert.match(cssSource, /\.stop-all-status\.is-neutral/);
  assert.match(cssSource, /\.stop-all-status\.is-error/);
});

// --- app.js : busy/disabled/aria-busy/garde anti-double-clic/refresh immediat --

test("app.js : le handler stopAllBtn charge classifyStopAllOutcome (public/stopAllOutcome.js), jamais une reimplementation locale de la classification", () => {
  assert.match(appSource, /classifyStopAllOutcome\(data\)/);
});

test("app.js : une garde anti-double-clic explicite (flag en dehors du handler) existe et est verifiee EN PREMIER dans le handler", () => {
  assert.match(appSource, /let stopAllInFlight\s*=\s*false;/);
  const handlerMatch = appSource.match(/stopAllBtn\.addEventListener\("click", async \(\) => \{([\s\S]*?)\n\}\);/);
  assert.ok(handlerMatch, "le handler click de stopAllBtn doit exister");
  const body = handlerMatch[1];
  const guardIndex = body.indexOf("if (stopAllInFlight) return;");
  assert.ok(guardIndex >= 0, "la garde anti-double-clic doit etre presente");
  const disableIndex = body.indexOf("stopAllBtn.disabled = true;");
  assert.ok(disableIndex > guardIndex, "la garde doit s'executer AVANT toute desactivation/action");
  assert.match(body, /stopAllInFlight = true;/);
  assert.match(body, /stopAllInFlight = false;/, "le flag doit redevenir false pour permettre un nouveau clic ulterieur");
});

test("app.js : des le clic, le bouton est desactive, aria-busy='true' est pose, et le libelle devient providers.stopAllBusy", () => {
  const handlerMatch = appSource.match(/stopAllBtn\.addEventListener\("click", async \(\) => \{([\s\S]*?)\n\}\);/);
  const body = handlerMatch[1];
  assert.match(body, /stopAllBtn\.disabled = true;/);
  assert.match(body, /stopAllBtn\.setAttribute\("aria-busy", "true"\)/);
  assert.match(body, /t\("providers\.stopAllBusy"\)/);
});

test("app.js : le bouton est TOUJOURS reactive et aria-busy retire (succes ET erreur), via un bloc finally", () => {
  const handlerMatch = appSource.match(/stopAllBtn\.addEventListener\("click", async \(\) => \{([\s\S]*?)\n\}\);/);
  const body = handlerMatch[1];
  assert.match(body, /\}\s*finally\s*\{/, "un bloc finally garantit la reactivation meme si fetch/json rejette");
  const finallyMatch = body.match(/finally\s*\{([\s\S]*)$/);
  assert.ok(finallyMatch);
  const finallyBody = finallyMatch[1];
  assert.match(finallyBody, /stopAllBtn\.disabled = false;/);
  assert.match(finallyBody, /stopAllBtn\.removeAttribute\("aria-busy"\)/);
  assert.match(finallyBody, /refreshTeamState\(\)/, "les etats Claude/Codex doivent etre actualises immediatement apres chaque tentative");
});

test("app.js : les trois issues (succes/aucun agent actif/erreur) sont bien distinguees via outcome.reason, jamais un seul message generique", () => {
  assert.match(appSource, /outcome\.reason === "none-active"/);
  assert.match(appSource, /outcome\.reason === "stopped"/);
  assert.match(appSource, /t\("providers\.stopAllNoneActive"\)/);
  assert.match(appSource, /t\("providers\.stopAllSuccess"\)/);
});

// --- i18n.js : toutes les nouvelles cles existent dans les 3 langues (fr/en/he) --

const NEW_STOPALL_KEYS = [
  "providers.stopAllBusy",
  "providers.stopAllSuccess",
  "providers.stopAllNoneActive",
  "status.stopAllPending",
  "status.stopAllError",
];

test("i18n : chaque nouvelle cle stopAll* existe EXACTEMENT 3 fois (fr+en+he), jamais une langue oubliee", () => {
  for (const key of NEW_STOPALL_KEYS) {
    const count = countOccurrences(i18nSource, `"${key}":`);
    assert.equal(count, 3, `"${key}" doit apparaitre exactement 3 fois (fr/en/he), trouve : ${count}`);
  }
});

test("i18n : aucune nouvelle cle stopAll* n'est utilisee dans app.js sans etre definie dans i18n.js (aucune cle fantome)", () => {
  const usedKeys = [...appSource.matchAll(/t\("(providers\.stopAll\w+|status\.stopAll\w+)"/g)].map((m) => m[1]);
  assert.ok(usedKeys.length > 0, "le handler doit bien appeler t() avec des cles stopAll*");
  for (const key of new Set(usedKeys)) {
    assert.ok(i18nSource.includes(`"${key}":`), `la cle "${key}" utilisee par app.js doit exister dans i18n.js`);
  }
});

// --- Semantique d'etat Stop-All : les cartes Claude/Codex (orchestration
// classique) affichaient "erreur" rouge apres un arret manuel -----------
//
// server.js propage desormais res.stoppedByUser jusqu'au statut
// "stopped" (voir test/classicOrchestration.test.js, tests 12-15, pour le
// comportement serveur reel). Ce depot n'a aucun harnais DOM pour verifier
// l'affichage reel (voir entete de ce fichier) : verifications
// structurelles sur le code source qui consomme ce statut cote client.

test("app.js : setState() traite 'stopped' distinctement de 'error' (texte status.stopped, classe CSS 'stopped', jamais 'error')", () => {
  const fnMatch = appSource.match(/function setState\(agent, status\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "la fonction setState doit exister");
  const body = fnMatch[0];
  assert.match(body, /status === "stopped"/);
  assert.match(body, /t\("status\.stopped"\)/);
  assert.match(body, /lane\.classList\.add\("stopped"\)/);
  assert.match(body, /lane\.classList\.remove\("busy", "error", "stopped"\)/, "le nettoyage initial doit aussi retirer 'stopped' pour ne jamais laisser une classe perimee");
});

test("app.js : handleOrchestrationStatus traite msg.status === 'stopped' SANS jamais appeler showError (arret volontaire, pas une erreur)", () => {
  const fnMatch = appSource.match(/function handleOrchestrationStatus\(msg\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "la fonction handleOrchestrationStatus doit exister");
  const body = fnMatch[0];
  const stoppedBranchMatch = body.match(/else if \(msg\.status === "stopped"\) \{([\s\S]*?)\} else if \(msg\.status === "error"\)/);
  assert.ok(stoppedBranchMatch, "une branche dediee a msg.status === 'stopped' doit exister, AVANT la branche 'error'");
  const stoppedBranch = stoppedBranchMatch[1];
  assert.match(stoppedBranch, /setState\("claude", "stopped"\)/);
  assert.match(stoppedBranch, /setState\("codex", "stopped"\)/);
  assert.doesNotMatch(stoppedBranch, /showError/, "un arret volontaire ne doit jamais declencher la banniere d'erreur globale");
  // La branche 'error' (vraie erreur), elle, doit rester inchangee.
  assert.match(body, /else if \(msg\.status === "error"\) \{[\s\S]*?setState\("claude", "error"\)[\s\S]*?showError/);
});

test("app.js : setSubtaskStatus/updateLaneFromSubtasks connaissent 'stopped' (reset de classe + priorite d'affichage)", () => {
  assert.match(appSource, /li\.classList\.remove\("running", "done", "error", "skipped", "stopped"\)/);
  const fnMatch = appSource.match(/function updateLaneFromSubtasks\(agent\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch);
  assert.match(fnMatch[0], /classList\.contains\("stopped"\)/);
  assert.match(fnMatch[0], /setState\(agent, "stopped"\)/);
});

test("style.css : etats visuels .lane.stopped et .plan-list li.stopped existent et sont DISTINCTS de .error (neutre, jamais rouge)", () => {
  const laneStoppedMatch = cssSource.match(/\.lane\.stopped \.dot\s*\{([^}]*)\}/);
  assert.ok(laneStoppedMatch, ".lane.stopped .dot doit exister");
  assert.doesNotMatch(laneStoppedMatch[1], /var\(--danger/, "la couleur de l'etat 'stopped' ne doit jamais reutiliser une variable --danger*");

  const liStoppedMatch = cssSource.match(/\.plan-list li\.stopped(?:::marker)?\s*\{([^}]*)\}/);
  assert.ok(liStoppedMatch, ".plan-list li.stopped doit exister");
});

test("i18n : status.stopped/status.interrupted existent deja dans les 3 langues (reutilises, aucune cle dupliquee necessaire)", () => {
  for (const key of ["status.stopped", "status.interrupted"]) {
    const count = countOccurrences(i18nSource, `"${key}":`);
    assert.equal(count, 3, `"${key}" doit exister exactement 3 fois (fr/en/he), trouve : ${count}`);
  }
});
