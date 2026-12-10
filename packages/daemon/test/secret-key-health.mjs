import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 832463ae — the daemon-level "secret key missing" health state behind the shell banner. NON-sticky:
//   (A) a fresh install (no key, nothing sealed) is never an episode;
//   (B) a missing key over sealed rows raises ONCE: many spawns' credential resolves + back-to-back observes
//       + status reads leave ONE onset and ONE raise log, and the dropped-rows line fires once per project
//       (with the dropped count + names); rows are dropped, never marked undeliverable, no audit event, no
//       key is minted;
//   (C) a restart (a new Db on the same file) neither re-raises nor resets "missing since";
//   (U) an UNREADABLE (wrong-length) key file keeps the episode OPEN (only a present key closes it); since card
//       ffd3b52e the same onset moves to reason wrong-length (one "changed" transition, missingSince null);
//   (H) card ffd3b52e: wrong-length and read-error (EISDIR) each raise ONCE, drop with a reason-named line,
//       leak no path/key bytes, and clear when a valid key returns; nothing sealed = no episode;
//   (D) the original key file coming back clears the episode with no restart, and the SAME rows deliver
//       again with no manual de-provisioning step;
//   (E) a second disappearance is a new episode (re-raises), and an episode raised OUTSIDE a resolve (boot)
//       still gets its dropped-rows line, once per project;
//   (W) a WRONG key (another machine's) closes the episode, but the log makes no "read again" claim and the
//       rows stay "re-enter";
//   (F) starting a fresh key keeps every sealed row (none deleted) and flags the dead ones "re-enter";
//   (G) a stale onset with nothing sealed left is closed quietly.
// HERMETIC + CLAUDE-FREE + NETWORK-FREE: temp LOOM_HOME, the real Db, the real envelope at SECRET_KEY_PATH.
// Run: 1) pnpm build, 2) node test/secret-key-health.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-secret-key-health-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SECRET_KEY_PATH } = await import("../dist/paths.js");
const { encryptSecret } = await import("../dist/keys/envelope.js");
const { buildQuestionAsk } = await import("../dist/mcp/questionTool.js");
const { resolveCredentialSessionEnv } = await import("../dist/keys/credentialSessionEnv.js");
const { observeSecretKeyHealth, SECRET_KEY_MISSING_SINCE_META, SECRET_KEY_UNUSABLE_REASON_META } = await import("../dist/keys/secretKeyHealth.js");
const { secretKeyFileState } = await import("../dist/keys/envelope.js");
const { readSecretKeyStatus, startFreshKey } = await import("../dist/keys/secretKeyStatus.js");

check("hermetic: SECRET_KEY_PATH lives under the temp LOOM_HOME", path.resolve(SECRET_KEY_PATH).startsWith(path.resolve(tmpHome)));

const captureLogs = () => {
  const lines = []; const o = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a) => { lines.push(a.join(" ")); }; console.error = (...a) => { lines.push(a.join(" ")); }; console.warn = (...a) => { lines.push(a.join(" ")); };
  return { lines, restore: () => { console.log = o.log; console.error = o.error; console.warn = o.warn; } };
};
const RAISE_RE = /\[secret-key\] secret\.key is missing/;
const CLEAR_RE = /\[secret-key\] secret\.key is present again/;
const READ_AGAIN_RE = /read again/i;
const dropLinesFor = (lines, projectId) => lines.filter((l) => DROP_RE.test(l) && l.includes(`for project ${projectId} `));
const DROP_RE = /undeliverable: secret key missing/;
const dropLinesUnreadable = (lines, projectId, re) => lines.filter((l) => re.test(l) && l.includes(`for project ${projectId} `));

const now = new Date().toISOString();
const dbFile = path.join(tmpHome, "skh.db");
let db = new Db(dbFile);
const onset = () => db.getMeta(SECRET_KEY_MISSING_SINCE_META) ?? null;

function seedProject(id) {
  db.insertProject({ id, name: `Proj-${id}`, repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${id}-a`, projectId: id, name: "A", startupPrompt: "x", position: 0, profileId: null });
  db.insertSession({
    id: `${id}-mgr`, projectId: id, agentId: `${id}-a`, engineSessionId: null, title: null, cwd: tmpHome,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager",
  });
}
function deliverCredential(projectId, qid, envVar, secret) {
  const built = buildQuestionAsk({ type: "credential", title: "t", body: "b", envVar }, { sessionId: `${projectId}-mgr`, projectId, db, role: "manager" });
  if ("error" in built) throw new Error(built.error);
  db.insertQuestion({ ...built.question, id: qid });
  db.answerCredentialQuestion(qid, { secretBlob: encryptSecret(secret, db), answeredAt: new Date().toISOString() });
}
const undeliverableMarks = () => db.db.prepare("SELECT COUNT(*) AS n FROM delivered_credentials WHERE undeliverable_notified_at IS NOT NULL").get().n;
const undeliverableEvents = () => db.db.prepare("SELECT COUNT(*) AS n FROM orchestration_events WHERE kind = 'credential_undeliverable'").get().n;
const deliveredRows = () => db.db.prepare("SELECT COUNT(*) AS n FROM delivered_credentials").get().n;

try {
  // ===== (A) fresh install: no key, nothing sealed → no episode =====
  {
    check("(A) precondition: no key file and nothing sealed", !fs.existsSync(SECRET_KEY_PATH) && !db.hasSealedSecretRows());
    const logs = captureLogs();
    let h; try { h = observeSecretKeyHealth(db); } finally { logs.restore(); }
    check("(A) no episode: missingSince null, no transition, no onset stored", h.missingSince === null && h.transition === null && onset() === null);
    check("(A) nothing logged", !logs.lines.some((l) => RAISE_RE.test(l)));
  }

  seedProject("p1");
  deliverCredential("p1", "q1", "ALPHA_TOKEN", "sk-alpha");
  deliverCredential("p1", "q2", "BETA_TOKEN", "sk-beta");
  seedProject("p2");
  deliverCredential("p2", "q3", "GAMMA_TOKEN", "sk-gamma");
  db.createConnection({ name: "forge", host: "api.example.com", authScheme: "api-key", secretBlob: encryptSecret("sk-conn", db) });
  const originalKey = fs.readFileSync(SECRET_KEY_PATH);
  check("setup: both credentials deliver while the key is present", (() => { const e = resolveCredentialSessionEnv(db, "p1"); return e.ALPHA_TOKEN === "sk-alpha" && e.BETA_TOKEN === "sk-beta"; })());
  const sealedBefore = db.listSealedSecretRows().length;
  const deliveredBefore = deliveredRows();

  // ===== (B) missing key over sealed rows: raised ONCE, never per spawn =====
  let firstOnset;
  {
    fs.rmSync(SECRET_KEY_PATH);
    const logs = captureLogs();
    const envs = [];
    const observed = [];
    try {
      // The first spawn's resolve raises the episode.
      envs.push(resolveCredentialSessionEnv(db, "p1"));
      firstOnset = onset();
      // Two back-to-back observers (manager ruling 3: synchronous, so they can't both raise).
      observed.push(observeSecretKeyHealth(db), observeSecretKeyHealth(db));
      // Many more spawns, plus the status GET's own observe.
      for (let i = 0; i < 4; i++) envs.push(resolveCredentialSessionEnv(db, "p1"));
      observed.push(readSecretKeyStatus(db));
      for (let i = 0; i < 3; i++) resolveCredentialSessionEnv(db, "p2");
    } finally { logs.restore(); }
    const raiseLogs = logs.lines.filter((l) => RAISE_RE.test(l));
    const dropLogs = dropLinesFor(logs.lines, "p1");
    check("(B) an onset is stored on the first resolve", typeof firstOnset === "string" && !Number.isNaN(Date.parse(firstOnset)));
    check("(B) back-to-back observes leave ONE onset, unchanged, and neither re-raises",
      observed[0].transition === null && observed[1].transition === null && observed[0].missingSince === firstOnset && observed[1].missingSince === firstOnset);
    check("(B) after 5 spawns + 2 observes + a status read: still the same single onset", onset() === firstOnset);
    check("(B) exactly ONE raise log line for the episode (not one per spawn)", raiseLogs.length === 1);
    check("(B) exactly ONE dropped-rows line for p1 across its 5 spawns, carrying the count and names, never a value",
      dropLogs.length === 1 && /2 credential\(s\)/.test(dropLogs[0]) && dropLogs[0].includes("ALPHA_TOKEN") && dropLogs[0].includes("BETA_TOKEN") && !dropLogs[0].includes("sk-alpha"));
    check("(B) ...and exactly ONE for p2 across its 3 spawns (once per project per episode)", dropLinesFor(logs.lines, "p2").length === 1);
    check("(B) every spawn still drops the rows (the per-spawn drop is unchanged)", envs.every((e) => !("ALPHA_TOKEN" in e) && !("BETA_TOKEN" in e)));
    check("(B) the status read reports missing + the same onset as missingSince", observed[2].state === "missing" && observed[2].missingSince === firstOnset);
    check("(B) no row is marked undeliverable and no credential_undeliverable event exists", undeliverableMarks() === 0 && undeliverableEvents() === 0);
    check("(B) no key file was minted by any of it", !fs.existsSync(SECRET_KEY_PATH));
  }

  // ===== (C) a restart neither re-raises nor resets "missing since" =====
  {
    db.close();
    db = new Db(dbFile);
    const logs = captureLogs();
    let h; try { h = observeSecretKeyHealth(db); resolveCredentialSessionEnv(db, "p1"); } finally { logs.restore(); }
    check("(C) after a restart the onset survives unchanged", h.missingSince === firstOnset && h.transition === null && onset() === firstOnset);
    // (The dropped-rows dedupe is in-memory, so a REAL restart logs each project's line once more; this
    // simulated one shares the module, so only the durable half — no re-raise — is asserted here.)
    check("(C) no raise line after the restart", !logs.lines.some((l) => RAISE_RE.test(l)));
  }

  // ===== (U) an UNREADABLE key file keeps the episode OPEN =====
  {
    fs.writeFileSync(SECRET_KEY_PATH, Buffer.alloc(5, 1)); // wrong length: not Loom's key
    const logs = captureLogs();
    let h, status;
    try { h = observeSecretKeyHealth(db); status = readSecretKeyStatus(db); } finally { logs.restore(); }
    // Card ffd3b52e: this used to assert `transition === null && missingSince === firstOnset` (the episode was
    // left untouched). The episode is now WIDENED: the same onset moves to reason "wrong-length", logged once.
    check("(U) a wrong-length file does not close the episode: the SAME onset moves to reason wrong-length (one 'changed' transition)",
      h.transition === null ? false : h.transition === "changed" && h.unusable?.since === firstOnset && h.unusable?.reason === "wrong-length" && onset() === firstOnset);
    check("(U) missingSince is null while the reason isn't 'missing' (its meaning is unchanged)", h.missingSince === null && status.missingSince === null);
    check("(U) the status carries unusable {wrong-length, same onset}", status.unusable?.reason === "wrong-length" && status.unusable?.since === firstOnset);
    check("(U) the 'secret.key is now ...' change line is logged EXACTLY once across the observe + status read", logs.lines.filter((l) => /\[secret-key\] secret\.key is now the wrong length/.test(l)).length === 1);
    check("(U) a further observe after the change returns transition null", observeSecretKeyHealth(db).transition === null);
    check("(U) no clear line for it", !logs.lines.some((l) => CLEAR_RE.test(l)));
    check("(U) the status read says unreadable", status.state === "unreadable");
    fs.rmSync(SECRET_KEY_PATH);
  }

  // ===== (D) the key comes back: cleared with no restart, rows deliver again with no manual step =====
  {
    fs.writeFileSync(SECRET_KEY_PATH, originalKey);
    const logs = captureLogs();
    let env, status, again;
    try {
      env = resolveCredentialSessionEnv(db, "p1"); // the next spawn: no restart, no re-provisioning call
      status = readSecretKeyStatus(db);
      again = observeSecretKeyHealth(db);
    } finally { logs.restore(); }
    check("(D) the same rows deliver again on the next spawn", env.ALPHA_TOKEN === "sk-alpha" && env.BETA_TOKEN === "sk-beta");
    check("(D) the onset is gone", onset() === null);
    const clears = logs.lines.filter((l) => CLEAR_RE.test(l));
    check("(D) exactly ONE clear log line, counting every sealed secret as opening under the original key",
      clears.length === 1 && /(\d+) of \1 sealed secret\(s\) open with it\./.test(clears[0]) && !/don't/.test(clears[0]));
    check("(D) the status read says present with missingSince null and nothing to re-enter", status.state === "present" && status.missingSince === null && status.rows.every((r) => !r.reenter));
    check("(D) a further observe changes nothing", again.transition === null && again.missingSince === null);
    check("(D) still nothing marked undeliverable", undeliverableMarks() === 0 && undeliverableEvents() === 0);
  }

  // ===== (E) a second disappearance is a NEW episode =====
  {
    fs.rmSync(SECRET_KEY_PATH);
    const logs = captureLogs();
    let h; try { h = observeSecretKeyHealth(db, SECRET_KEY_PATH, new Date(Date.parse(firstOnset) + 60_000)); } finally { logs.restore(); }
    check("(E) the second episode raises again with its own onset", h.transition === "raised" && h.missingSince !== firstOnset && onset() === h.missingSince);
    check("(E) one raise line for it", logs.lines.filter((l) => RAISE_RE.test(l)).length === 1);
    // Raised OUTSIDE a resolve (as boot does): the spawns that follow still name their dropped rows, once.
    const spawnLogs = captureLogs();
    try { for (let i = 0; i < 3; i++) { resolveCredentialSessionEnv(db, "p1"); resolveCredentialSessionEnv(db, "p2"); } } finally { spawnLogs.restore(); }
    check("(E) a non-resolve-raised episode still logs each project's dropped rows exactly once",
      dropLinesFor(spawnLogs.lines, "p1").length === 1 && dropLinesFor(spawnLogs.lines, "p2").length === 1);
  }

  // ===== (W) a WRONG key closes the episode but never claims the secrets read again =====
  {
    fs.writeFileSync(SECRET_KEY_PATH, crypto.randomBytes(32)); // another machine's key: right shape, wrong bytes
    const logs = captureLogs();
    let h, status, env;
    try { h = observeSecretKeyHealth(db); status = readSecretKeyStatus(db); env = resolveCredentialSessionEnv(db, "p1"); } finally { logs.restore(); }
    const clears = logs.lines.filter((l) => CLEAR_RE.test(l));
    check("(W) the episode closes (the file is present)", h.transition === "cleared" && onset() === null && status.missingSince === null);
    check("(W) the clear line counts 0 opening and N not opening, gives no re-enter instruction (Settings owns that list), never 'read again'",
      clears.length === 1 && / 0 of (\d+) sealed secret\(s\) open with it, \1 don't open\.$/.test(clears[0]) && !/re-enter/i.test(clears[0]) && !logs.lines.some((l) => READ_AGAIN_RE.test(l)));
    const reenterable = status.rows.filter((r) => r.reenterable);
    check("(W) every reenterable row stays flagged re-enter", reenterable.length >= 4 && reenterable.every((r) => r.reenter));
    check("(W) the rows still don't deliver under the wrong key", !("ALPHA_TOKEN" in env));
    fs.rmSync(SECRET_KEY_PATH);
    observeSecretKeyHealth(db); // the key is missing again: a new episode, for the fresh-key case below
  }

  // ===== (F) fresh key while missing: rows KEPT and flagged re-enter, never deleted; the episode clears =====
  {
    const logs = captureLogs();
    let r, env;
    try {
      r = startFreshKey(db, "start a fresh key");
      env = resolveCredentialSessionEnv(db, "p1");
    } finally { logs.restore(); }
    check("(F) the fresh key started", r.ok === true && fs.existsSync(SECRET_KEY_PATH));
    check("(F) no sealed row was deleted", db.listSealedSecretRows().length === sealedBefore && deliveredRows() === deliveredBefore);
    const flagged = r.ok ? r.status.rows.filter((x) => x.reenterable) : [];
    check("(F) every reenterable row is flagged re-enter", flagged.length >= 4 && flagged.every((x) => x.reenter));
    check("(F) the episode is closed: missingSince null, onset gone", r.ok && r.status.missingSince === null && onset() === null);
    check("(F) the dead rows still don't deliver under the new key, and are still not marked undeliverable",
      !("ALPHA_TOKEN" in env) && undeliverableMarks() === 0);
  }

  // ===== (G) a stale onset with nothing sealed left is closed quietly =====
  {
    const db2 = new Db(path.join(tmpHome, "empty.db"));
    db2.setMeta(SECRET_KEY_MISSING_SINCE_META, firstOnset);
    const kp = path.join(tmpHome, "nokey", "secret.key");
    const h = observeSecretKeyHealth(db2, kp);
    check("(G) nothing sealed: the stale onset is deleted and no episode is reported", h.missingSince === null && db2.getMeta(SECRET_KEY_MISSING_SINCE_META) === undefined);
    db2.close();
  }

  // ===== (H) card ffd3b52e: a PRESENT-but-unreadable key (wrong-length, read-error) is an episode too =====
  // Each reason: raised ONCE (many spawns/observes/status reads), the drop line says unreadable and names the
  // reason, nothing leaks a path or key bytes, the key file is never touched, and a valid key clears it.
  {
    const validKey = fs.readFileSync(SECRET_KEY_PATH); // the fresh key (F) started
    deliverCredential("p1", "q9", "DELTA_TOKEN", "sk-delta"); // sealed under the valid key
    const heal = () => { try { fs.rmSync(SECRET_KEY_PATH, { recursive: true, force: true }); } catch { /* ignore */ } fs.writeFileSync(SECRET_KEY_PATH, validKey); };
    const cases = [
      { reason: "wrong-length", raiseRe: /\[secret-key\] secret\.key is the wrong length while/, dropRe: /undeliverable: secret key unreadable \(secret\.key is the wrong length\)/,
        break: () => fs.writeFileSync(SECRET_KEY_PATH, Buffer.alloc(7, 9)) },
      { reason: "read-error", raiseRe: /\[secret-key\] secret\.key is unreadable \(an I\/O error on read\) while/, dropRe: /undeliverable: secret key unreadable \(an I\/O error reading secret\.key\)/,
        break: () => { fs.rmSync(SECRET_KEY_PATH); fs.mkdirSync(SECRET_KEY_PATH); } }, // a DIRECTORY at the key path: EISDIR on read
    ];
    for (const c of cases) {
      check(`(H:${c.reason}) precondition: valid key, no episode`, onset() === null && observeSecretKeyHealth(db).unusable === null);
      c.break();
      const st0 = secretKeyFileState(SECRET_KEY_PATH);
      console.log(`INFO  (H:${c.reason}) secretKeyFileState -> state=${st0.state} code=${st0.code}`);
      check(`(H:${c.reason}) the break is classified unreadable`, st0.state === "unreadable" && (c.reason === "wrong-length" ? st0.code === "WRONG_LENGTH" : st0.code !== "WRONG_LENGTH"));
      const logs = captureLogs();
      const envs = []; let observed = [], status, p2n = 0;
      try {
        for (let i = 0; i < 4; i++) envs.push(resolveCredentialSessionEnv(db, "p1"));
        observed.push(observeSecretKeyHealth(db), observeSecretKeyHealth(db));
        status = readSecretKeyStatus(db);
        for (let i = 0; i < 3; i++) { resolveCredentialSessionEnv(db, "p2"); p2n++; }
      } finally { logs.restore(); }
      const since = onset();
      check(`(H:${c.reason}) an onset and the reason are stored`, typeof since === "string" && db.getMeta(SECRET_KEY_UNUSABLE_REASON_META) === c.reason);
      check(`(H:${c.reason}) raised exactly ONCE across 7 resolves + 2 observes + a status read`,
        logs.lines.filter((l) => c.raiseRe.test(l)).length === 1 && observed.every((o) => o.transition === null && o.unusable?.since === since));
      check(`(H:${c.reason}) status.unusable carries the reason and onset; missingSince stays null`,
        status.state === "unreadable" && status.unusable?.reason === c.reason && status.unusable?.since === since && status.missingSince === null);
      check(`(H:${c.reason}) ONE dropped-rows line per project, naming the unreadable reason (not the generic per-row decrypt failure)`,
        dropLinesUnreadable(logs.lines, "p1", c.dropRe).length === 1 && dropLinesUnreadable(logs.lines, "p2", c.dropRe).length === 1 && !logs.lines.some((l) => /failed to decrypt stored credential/.test(l)));
      check(`(H:${c.reason}) the rows are still dropped per spawn and never marked undeliverable`,
        envs.every((e) => !("ALPHA_TOKEN" in e) && !("DELTA_TOKEN" in e)) && undeliverableMarks() === 0 && undeliverableEvents() === 0);
      // PRIVACY: no key-directory path, no key bytes, in any log, meta value or status response.
      const surfaces = [...logs.lines, JSON.stringify(status), String(db.getMeta(SECRET_KEY_MISSING_SINCE_META)), String(db.getMeta(SECRET_KEY_UNUSABLE_REASON_META))].join("\n");
      check(`(H:${c.reason}) PRIVACY: no resolved path (tmp home, key path, os tmpdir) in any log, meta value or status`,
        !surfaces.includes(tmpHome) && !surfaces.includes(path.resolve(tmpHome)) && !surfaces.includes(SECRET_KEY_PATH) && !surfaces.includes(os.tmpdir()) && !surfaces.includes("loom-secret-key-health"));
      check(`(H:${c.reason}) PRIVACY: no key bytes in any of them`, !surfaces.includes(validKey.toString("hex")) && !surfaces.includes(validKey.toString("base64")));
      check(`(H:${c.reason}) the key path was never replaced or minted`, c.reason === "wrong-length" ? fs.readFileSync(SECRET_KEY_PATH).length === 7 : fs.statSync(SECRET_KEY_PATH).isDirectory());
      // CLEAR: a valid key returns.
      heal();
      const clogs = captureLogs();
      let ch, again, env;
      try { env = resolveCredentialSessionEnv(db, "p1"); ch = observeSecretKeyHealth(db); again = observeSecretKeyHealth(db); status = readSecretKeyStatus(db); } finally { clogs.restore(); }
      check(`(H:${c.reason}) cleared by itself: onset and reason gone, status.unusable null, ONE clear line`,
        onset() === null && db.getMeta(SECRET_KEY_UNUSABLE_REASON_META) === undefined && status.unusable === null && ch.unusable === null && again.transition === null
        && clogs.lines.filter((l) => CLEAR_RE.test(l)).length === 1);
      check(`(H:${c.reason}) a row sealed under the valid key delivers again with no restart`, env.DELTA_TOKEN === "sk-delta");
    }
    // (H3) a reason change inside ONE episode: the change line is logged exactly once, a further observe is a
    // no-op, and each project gets a NEW drop line naming the new reason (the dedupe key carries the reason).
    {
      const CHANGE_RE = /\[secret-key\] secret\.key is now the wrong length/;
      fs.rmSync(SECRET_KEY_PATH);
      const l1 = captureLogs();
      let r1; try { r1 = resolveCredentialSessionEnv(db, "p1"); } finally { l1.restore(); }
      const since = onset();
      check("(H3) precondition: a MISSING episode is open and p1 logged its 'missing' drop line", typeof since === "string" && dropLinesFor(l1.lines, "p1").length === 1);
      fs.writeFileSync(SECRET_KEY_PATH, Buffer.alloc(6, 3)); // missing -> wrong-length, same episode
      const l2 = captureLogs();
      let a, b, c, st;
      try {
        a = observeSecretKeyHealth(db); // the change
        b = observeSecretKeyHealth(db); // a second observe after the change
        resolveCredentialSessionEnv(db, "p1"); resolveCredentialSessionEnv(db, "p1");
        c = observeSecretKeyHealth(db); st = readSecretKeyStatus(db);
      } finally { l2.restore(); }
      const wl = /undeliverable: secret key unreadable \(secret\.key is the wrong length\)/;
      check("(H3) the change is a 'changed' transition on the SAME onset", a.transition === "changed" && a.unusable?.reason === "wrong-length" && a.unusable?.since === since && onset() === since);
      check("(H3) a second observe after the reason change returns transition null (and so does a third)", b.transition === null && c.transition === null);
      check("(H3) the 'secret.key is now ...' change line is logged EXACTLY once", l2.lines.filter((l) => CHANGE_RE.test(l)).length === 1);
      check("(H3) the reason change logs a NEW per-project drop line naming the new reason, once across two spawns",
        dropLinesUnreadable(l2.lines, "p1", wl).length === 1 && !l2.lines.some((l) => DROP_RE.test(l)));
      check("(H3) status carries the new reason on the unchanged onset", st.unusable?.reason === "wrong-length" && st.unusable?.since === since);
      heal();
      observeSecretKeyHealth(db);
      check("(H3) cleanup: a valid key clears the episode", onset() === null);
    }

    // (H2) a TRANSIENT unreadable key (cleared before the episode observe) still leaves ONE path-free trace line.
    {
      deliverCredential("p2", "q10", "EPS_TOKEN", "sk-eps");
      fs.writeFileSync(SECRET_KEY_PATH, Buffer.alloc(5, 1)); // wrong length while the rows are decrypted
      const racing = new Proxy(db, {
        get(target, prop) {
          const v = target[prop];
          if (prop !== "listCredentialSessionEnvSources") return typeof v === "function" ? v.bind(target) : v;
          return (pid) => {
            const rows = target.listCredentialSessionEnvSources(pid);
            // After the LAST row has been decrypted, the valid key comes back, before the episode observe.
            rows[Symbol.iterator] = function* () { yield* Array.prototype.values.call(this); heal(); };
            return rows;
          };
        },
      });
      const logs = captureLogs();
      let env; try { env = resolveCredentialSessionEnv(racing, "p2"); } finally { logs.restore(); }
      const traces = logs.lines.filter((l) => /undeliverable: secret key unreadable \(secret\.key is the wrong length\)/.test(l) && l.includes("for project p2 "));
      check("(H2) the transient dropped the credential (it was undecryptable at decrypt time)", !("EPS_TOKEN" in env));
      check("(H2) no episode was opened (the key was valid again at the observe)", onset() === null);
      check("(H2) exactly ONE trace line names the dropped var and the reason class", traces.length === 1 && traces[0].includes("EPS_TOKEN") && !traces[0].includes("sk-eps"));
      check("(H2) the trace line is path-free", traces.length === 1 && !traces[0].includes(tmpHome) && !traces[0].includes(os.tmpdir()));
    }

    // Nothing sealed: an unreadable key strands nothing, so it is not an episode (parity with a missing key).
    const db3 = new Db(path.join(tmpHome, "empty3.db"));
    const dirKey = path.join(tmpHome, "dirkey", "secret.key");
    fs.mkdirSync(dirKey, { recursive: true });
    const h3 = observeSecretKeyHealth(db3, dirKey);
    check("(H) nothing sealed + unreadable key: no episode, nothing stored", h3.unusable === null && h3.transition === null && db3.getMeta(SECRET_KEY_MISSING_SINCE_META) === undefined);
    db3.close();
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a missing secret.key over sealed rows raises one non-sticky episode (once, not per spawn; survives a restart), clears by itself when the file returns with the same rows delivering again, re-raises on a second loss, never claims 'read again' for a wrong key, and a fresh key keeps every row flagged re-enter (card 832463ae)."
  : `\n❌ ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
