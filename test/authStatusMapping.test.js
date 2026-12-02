// test/authStatusMapping.test.js — BUG-AUTH-01 : le serveur (WebSocket
// "auth-status", voir orchestrator/localAuth.js::safeAuthEvent) emet
// "started"/"waiting-for-user"/"authenticated"/"failed"/"timeout" ; le
// frontend (public/app.js::setAuthStatus) ne connaissait que
// "connecting"/"connected"/"error" (vocabulaire du polling HTTP demarre au
// clic). Resultat observe : apres un succes ou un echec arrivant par
// WebSocket, le bouton "Se connecter" restait desactive indefiniment.
//
// Ce depot n'a aucun harnais DOM/navigateur (voir
// test/timelineModeUi.test.js entete) : on extrait donc la fonction
// setAuthStatus REELLE de public/app.js (brace-matching sur le texte
// source, jamais une reimplementation separee qui pourrait diverger) et on
// l'execute dans un sandbox vm avec un DOM minimal simule — plus fort
// qu'une simple assertion textuelle, sans necessiter de vrai navigateur.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const appJsPath = path.join(__dirname, "..", "public", "app.js");
const appJsSource = fs.readFileSync(appJsPath, "utf8");

// --- Extraction brace-balancee de setAuthStatus (jamais une regex figee sur
// le nombre de lignes, qui casserait au premier commentaire ajoute) --------
function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature "${signature}" introuvable dans public/app.js`);
  const braceStart = source.indexOf("{", start);
  let depth = 0;
  let i = braceStart;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  assert.ok(depth === 0, "accolade fermante de setAuthStatus introuvable (extraction cassee)");
  return source.slice(start, i + 1);
}

const setAuthStatusSource = extractFunctionSource(
  appJsSource,
  "function setAuthStatus(agent, status, error, email) {"
);

// --- Couplage structurel avec le vocabulaire REEL du serveur ---------------
// Si orchestrator/localAuth.js ajoute un jour un statut, ce test doit le
// savoir sans qu'on ait a s'en souvenir manuellement ici.
const localAuthSource = fs.readFileSync(
  path.join(__dirname, "..", "orchestrator", "localAuth.js"),
  "utf8"
);
const allowedStatusesMatch = localAuthSource.match(/allowedStatuses = new Set\(\[([^\]]+)\]\)/);
assert.ok(allowedStatusesMatch, "allowedStatuses introuvable dans orchestrator/localAuth.js");
const serverStatuses = allowedStatusesMatch[1]
  .split(",")
  .map((s) => s.trim().replace(/^"|"$/g, ""))
  .filter(Boolean);

test("orchestrator/localAuth.js : vocabulaire serveur connu (garde contre un statut ajoute sans mise a jour du mapping client)", () => {
  assert.deepEqual(
    serverStatuses.sort(),
    ["started", "waiting-for-user", "authenticated", "failed", "timeout"].sort(),
    "un nouveau statut serveur a ete ajoute : mettre a jour la normalisation dans public/app.js::setAuthStatus"
  );
});

for (const terminalLike of ["authenticated", "failed", "timeout"]) {
  test(`public/app.js : setAuthStatus normalise bien le statut serveur "${terminalLike}"`, () => {
    assert.match(
      setAuthStatusSource,
      terminalLike === "authenticated"
        ? /status === "authenticated"/
        : new RegExp(`status === "${terminalLike}"`),
      `setAuthStatus doit normaliser explicitement "${terminalLike}"`
    );
  });
}

// --- Harnais DOM minimal -----------------------------------------------
function buildSandbox() {
  const elements = new Map();
  const calls = { stopCredentialsPoll: [] };

  function makeElement(id) {
    const classes = new Set();
    return {
      id,
      textContent: "",
      disabled: false,
      classList: {
        add: (c) => classes.add(c),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        has: (c) => classes.has(c),
      },
      closest: () => null,
    };
  }

  for (const agent of ["claude", "codex"]) {
    for (const prefix of ["authStatus", "authBtn", "sidebarStatus", "sidebarDot"]) {
      elements.set(`${prefix}-${agent}`, makeElement(`${prefix}-${agent}`));
    }
  }
  elements.set("topbarProviderStatus", makeElement("topbarProviderStatus"));
  elements.set("topbarProviderDot", makeElement("topbarProviderDot"));
  elements.set("sidebarProvidersSummaryText", makeElement("sidebarProvidersSummaryText"));
  elements.set("sidebarProvidersSummaryDot", makeElement("sidebarProvidersSummaryDot"));

  // Valeur initiale lue depuis la source reelle (pas un "unverified" en dur
  // ici) : si public/app.js change l'etat initial, ce test suit sans qu'on
  // ait a le deviner.
  const initMatch = appJsSource.match(/const authState = (\{[^}]*\});/);
  assert.ok(initMatch, "declaration de authState introuvable dans public/app.js");
  const authState = vm.runInNewContext(`(${initMatch[1]})`);

  const sandbox = {
    document: { getElementById: (id) => elements.get(id) || null },
    t: (key, vars) => (vars && vars.email ? `${key}:${vars.email}` : key),
    providerStatusLabel: (status) => status,
    authState,
    stopCredentialsPoll: (agent) => calls.stopCredentialsPoll.push(agent),
    updateTopbarProviderStatus: () => {},
    updateSidebarProviderSummary: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(setAuthStatusSource, sandbox);
  return { sandbox, elements, calls, authState };
}

function run(sandbox, agent, status, error, email) {
  sandbox.setAuthStatus(agent, status, error, email);
}

test("authenticated -> bouton reactive + poll arrete + email affiche", () => {
  const { sandbox, elements, calls } = buildSandbox();
  run(sandbox, "claude", "authenticated", undefined, "user@example.com");
  assert.equal(elements.get("authBtn-claude").disabled, false);
  assert.deepEqual(calls.stopCredentialsPoll, ["claude"]);
  assert.match(elements.get("authStatus-claude").textContent, /user@example\.com/);
});

test("failed -> bouton reactive + poll arrete + aucun code interne (category) affiche", () => {
  const { sandbox, elements, calls } = buildSandbox();
  run(sandbox, "claude", "failed");
  assert.equal(elements.get("authBtn-claude").disabled, false);
  assert.deepEqual(calls.stopCredentialsPoll, ["claude"]);
  assert.doesNotMatch(elements.get("authStatus-claude").textContent, /provider_authentication_failed|not_confirmed/);
});

test("failed (refus/fin sans connexion) -> meme garantie de reactivation, quelle que soit la cause", () => {
  const { sandbox, elements, calls } = buildSandbox();
  run(sandbox, "codex", "failed", undefined, undefined);
  assert.equal(elements.get("authBtn-codex").disabled, false);
  assert.deepEqual(calls.stopCredentialsPoll, ["codex"]);
});

test("timeout -> traite comme error (garde future, meme si non emis aujourd'hui par le serveur)", () => {
  const { sandbox, elements, calls } = buildSandbox();
  run(sandbox, "claude", "timeout");
  assert.equal(elements.get("authBtn-claude").disabled, false);
  assert.deepEqual(calls.stopCredentialsPoll, ["claude"]);
});

test("started -> bouton reste desactive (tentative en cours)", () => {
  const { sandbox, elements, calls } = buildSandbox();
  elements.get("authBtn-claude").disabled = true; // etat pose par le clic avant l'appel
  run(sandbox, "claude", "started");
  assert.equal(elements.get("authBtn-claude").disabled, true);
  assert.deepEqual(calls.stopCredentialsPoll, []);
});

test("waiting-for-user -> bouton reste desactive (heartbeat pendant l'attente navigateur)", () => {
  const { sandbox, elements, calls } = buildSandbox();
  elements.get("authBtn-claude").disabled = true;
  run(sandbox, "claude", "waiting-for-user");
  assert.equal(elements.get("authBtn-claude").disabled, true);
  assert.deepEqual(calls.stopCredentialsPoll, []);
});

test("connecting/connected/error (vocabulaire client preexistant) : comportement inchange", () => {
  const { sandbox, elements, calls } = buildSandbox();
  run(sandbox, "claude", "connecting");
  assert.equal(elements.get("authBtn-claude").disabled, false, "connecting seul ne desactive pas le bouton (fait par le handler de clic)");

  run(sandbox, "claude", "connected", undefined, "a@b.com");
  assert.equal(elements.get("authBtn-claude").disabled, false);
  assert.deepEqual(calls.stopCredentialsPoll, ["claude"]);

  run(sandbox, "codex", "error", "boom");
  assert.equal(elements.get("authBtn-codex").disabled, false);
  assert.equal(elements.get("authStatus-codex").textContent, "boom");
});

test("evenement retarde (exigence 5) : un \"waiting-for-user\" arrivant APRES un resultat terminal ne doit pas l'effacer", () => {
  const { sandbox, elements, calls } = buildSandbox();
  run(sandbox, "claude", "authenticated", undefined, "a@b.com");
  const textAfterSuccess = elements.get("authStatus-claude").textContent;
  const disabledAfterSuccess = elements.get("authBtn-claude").disabled;

  // Heartbeat tardif d'une tentative deja close (course possible entre
  // WebSocket et polling) : ne doit RIEN changer.
  run(sandbox, "claude", "waiting-for-user");

  assert.equal(elements.get("authStatus-claude").textContent, textAfterSuccess);
  assert.equal(elements.get("authBtn-claude").disabled, disabledAfterSuccess);
  assert.deepEqual(calls.stopCredentialsPoll, ["claude"], "pas de deuxieme appel stopCredentialsPoll pour l'evenement tardif ignore");
});

test("evenement retarde (exigence 5) : un \"started\" arrivant APRES un echec terminal ne doit pas l'effacer", () => {
  const { sandbox, elements } = buildSandbox();
  run(sandbox, "codex", "failed");
  const textAfterFailure = elements.get("authStatus-codex").textContent;

  run(sandbox, "codex", "started");

  assert.equal(elements.get("authStatus-codex").textContent, textAfterFailure);
  assert.equal(elements.get("authBtn-codex").disabled, false);
});

test("nouvelle tentative (\"connecting\") sort bien d'un etat terminal precedent", () => {
  const { sandbox, elements } = buildSandbox();
  run(sandbox, "claude", "failed");
  assert.equal(elements.get("authBtn-claude").disabled, false);

  // Reproduit le handler de clic reel (public/app.js) : "connecting" doit
  // etre accepte meme juste apres un etat terminal, pour permettre de
  // retenter.
  run(sandbox, "claude", "connecting");
  assert.equal(elements.get("authStatus-claude").textContent, "providers.connectingHint");
});

test("aucun token/credential/secret ne transite jamais par setAuthStatus (parametres observes vs affiches)", () => {
  const { sandbox, elements } = buildSandbox();
  const secretLikeCategory = "sk-ant-should-never-appear-here";
  run(sandbox, "claude", "failed", secretLikeCategory);
  // "error" est bien affiche tel que fourni par l'appelant (comportement
  // preexistant du chemin HTTP) : cette fonction ne lit JAMAIS le champ
  // "category" du serveur (voir server.js/safeAuthEvent) et ne peut donc
  // jamais afficher un code/jeton qu'on ne lui a pas explicitement passe
  // en "error". On verifie ici qu'aucune valeur ne fuit par un AUTRE canal
  // (textContent des elements non cibles).
  for (const [id, el] of elements) {
    if (id === "authStatus-claude") continue;
    assert.doesNotMatch(String(el.textContent), /sk-ant-/, `fuite potentielle dans ${id}`);
  }
});
