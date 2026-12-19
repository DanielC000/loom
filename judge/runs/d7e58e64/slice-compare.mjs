// Card d7e58e64: the profile list state and the four bundled-profile routes (reset, update-diff, merge-preview, adopt) driven against the reference TS daemon and a
// candidate over the same slice fixture, compared on the raw response text (key order, formatting). Folded: the ids of rows a request created and the daemon's root path.
// Usage: node judge/runs/d7e58e64/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// Both daemons start on a copy of the slice database from which every profile row is replaced by ONE planted row per bundled name (read from the byte-checked catalogue golden,
// crates/loom-contract/tests/bundled_profiles.json), so every list row carries a REAL customization state (nothing is stripped). The base snapshots and a few edits are planted
// through the database between requests, as judge/scenarios/b1-rest-r7-profiles.mjs does. After the run each daemon's `profile_grant_reach` event rows and every base snapshot
// column are read from its database and compared too (the snapshot text proves the catalogue's key order and bytes against the reference's `JSON.stringify`).
// NOT compared: the text of a JSON.parse SyntaxError for an unparseable snapshot (V8's own wording; the candidate's differs, the 500 shape is the same): that row compares status only.
// The reference always runs `defaultDaemonCommand()` (the frozen TS daemon). `--perturb-body` changes ONE candidate row and must exit 1.
// Exit 0: every row RAW-EQUAL; 1: a difference; 2: harness error.
import fs from "node:fs";
import path from "node:path";
import { DaemonProcess, JUDGE_ROOT, defaultDaemonCommand, parseCommand, tempDir } from "../../lib/daemon.mjs";
import { Api } from "../../lib/client.mjs";
import { compareRaw, rawText } from "../../lib/raw-compare.mjs";

const i = process.argv.indexOf("--candidate");
if (i < 0 || !process.argv[i + 1]) { console.error("--candidate is required"); process.exit(2); }
const candidateCmd = parseCommand(process.argv[i + 1]);
const fixtureDir = path.join(JUDGE_ROOT, "fixtures", "slice");
const GOLDEN = path.join(JUDGE_ROOT, "..", "crates", "loom-contract", "tests", "bundled_profiles.json");
const CATALOGUE = JSON.parse(fs.readFileSync(GOLDEN, "utf8")).map((text) => JSON.parse(text));
const GHOST = "00000000-0000-4000-8000-000000000000";
const idOf = (n) => `d7e58e64-0000-4000-8000-${(0x100000000000 + n).toString(16)}`;
const PROBE = Object.fromEntries(CATALOGUE.map((c, n) => [c.name, idOf(n + 1)]));
const CUSTOM = idOf(0x80);
const P = "/api/profiles";
const old = (name, role, description, icon = null, more = {}) => ({ name, role, description, allowDelta: [], skills: null, model: null, icon, ...more });

async function drive(cmd) {
  const { DatabaseSync } = await import("node:sqlite");
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  const dbPath = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), dbPath);
  const withDb = (fn) => {
    const db = new DatabaseSync(dbPath);
    try { db.exec("PRAGMA busy_timeout = 5000"); return fn(db); } finally { db.close(); }
  };
  withDb((db) => {
    db.exec("DELETE FROM profiles");
    const plant = db.prepare("INSERT INTO profiles (id, name, role, description, base_snapshot) VALUES (?, ?, ?, ?, ?)");
    for (const c of CATALOGUE) plant.run(PROBE[c.name], c.name, null, "scrambled", JSON.stringify({}));
    plant.run(CUSTOM, "slice-custom", "worker", "custom", null);
    db.prepare("UPDATE agents SET profile_id = ?").run(PROBE["QA Tester"]);
  });
  const set = (name, columns) => withDb((db) => {
    const keys = Object.keys(columns);
    db.prepare(`UPDATE profiles SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => columns[k]), PROBE[name]);
  });
  const plantBase = (name, snapshot) => set(name, { base_snapshot: snapshot === null ? null : typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot) });
  await d.start();
  const created = [];
  const rows = [];
  const fold = (text) => {
    let out = text.split(d.root).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<new${n}>`); });
    return out;
  };
  try {
    const api = new Api(d);
    const row = (name, r, { statusOnly = false } = {}) => {
      if (r.status === 201 && r.json?.id) created.push(r.json.id);
      rows.push([`${name} -> ${r.status}`, statusOnly ? "<status only>" : fold(r.text)]);
    };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { authorization: `Bearer ${d.token}`, ...headers }, body });
      rows.push([`${name} -> ${res.status}`, fold(await res.text())]);
    };
    const noSecret = { headers: {}, auth: false };
    const at = (name, tail = "") => `${P}/${PROBE[name]}${tail}`;

    // 1. the catalogue: every bundled name, base snapshot `{}` (all defaults), so the diff lists every shipped field and a reset answers the whole shipped row
    row("GET profiles (every bundled name, base {}, scrambled rows)", await api.get(P));
    for (const c of CATALOGUE) {
      row(`GET update-diff ${c.name}`, await api.get(at(c.name, "/update-diff")));
      row(`GET merge-preview ${c.name}`, await api.get(at(c.name, "/merge-preview")));
    }
    for (const c of CATALOGUE) row(`POST reset ${c.name}`, await api.post(at(c.name, "/reset"), {}));
    row("GET profiles (after every reset: all pristine)", await api.get(P));
    rows.push(["base snapshots after the resets", withDb((db) => JSON.stringify(db.prepare("SELECT id, base_snapshot FROM profiles ORDER BY id").all()))]);
    for (const c of CATALOGUE) row(`GET update-diff ${c.name} (pristine)`, await api.get(at(c.name, "/update-diff")));

    // 2. the state matrix on Dev
    const state =async (label) => row(`GET Dev (${label})`, await api.get(at("Dev")));
    await state("pristine");
    set("Dev", { icon: "🔧" });
    await state("customized only");
    plantBase("Dev", old("Dev", "worker", "OLD"));
    await state("customized and an update");
    set("Dev", { icon: null });
    await state("an update only");
    row("GET update-diff Dev (description changed)", await api.get(at("Dev", "/update-diff")));
    plantBase("Dev", null);
    await state("base unset reads as shipped");
    for (const [label, snapshot] of [["null", "null"], ["a string", '"x"'], ["an array", "[]"], ["a number", "5"]]) {
      plantBase("Dev", snapshot);
      await state(`snapshot ${label}`);
      row(`GET profiles (snapshot ${label})`, await api.get(P));
      row(`GET update-diff Dev (snapshot ${label})`, await api.get(at("Dev", "/update-diff")));
      row(`GET merge-preview Dev (snapshot ${label})`, await api.get(at("Dev", "/merge-preview")));
      row(`POST adopt Dev (snapshot ${label})`, await api.post(at("Dev", "/adopt"), {}));
      row(`POST reset Dev (snapshot ${label})`, await api.post(at("Dev", "/reset"), {}));
      plantBase("Dev", null);
    }
    plantBase("Dev", "{");
    row("GET Dev (unparseable snapshot)", await api.get(at("Dev")), { statusOnly: true });
    plantBase("Dev", null);

    // 3. refusals: unknown, user-made, no update, in the reference's order
    for (const [tail, method] of [["/update-diff", "GET"], ["/merge-preview", "GET"], ["/adopt", "POST"], ["/reset", "POST"]]) {
      for (const [who, target] of [["unknown", GHOST], ["user-made", CUSTOM]]) {
        row(`${method} ${tail} ${who}`, method === "GET" ? await api.get(`${P}/${target}${tail}`) : await api.post(`${P}/${target}${tail}`, {}));
      }
    }
    row("GET merge-preview Dev (no update)", await api.get(at("Dev", "/merge-preview")));
    row("POST adopt Dev (no update)", await api.post(at("Dev", "/adopt"), {}));
    row("GET user-made after the refused resets", await api.get(`${P}/${CUSTOM}`));
    rows.push(["user-made snapshot after the refused adopt and reset", withDb((db) => JSON.stringify(db.prepare("SELECT base_snapshot FROM profiles WHERE id = ?").all(CUSTOM)))]);

    // 4. a clean adopt keeps the user's edit and takes the shipped change
    set("Dev", { description: "OLD", icon: "🔧" });
    plantBase("Dev", old("Dev", "worker", "OLD"));
    row("GET merge-preview Dev (clean)", await api.get(at("Dev", "/merge-preview")));
    row("POST adopt Dev (clean)", await api.post(at("Dev", "/adopt"), {}));
    rows.push(["Dev snapshot after the clean adopt", withDb((db) => JSON.stringify(db.prepare("SELECT base_snapshot FROM profiles WHERE id = ?").all(PROBE.Dev)))]);
    row("POST adopt Dev (repeat)", await api.post(at("Dev", "/adopt"), {}));

    // 5. a conflict: unresolved in every body shape, then each side, then a repeat
    const conflict = async (label) => {
      set("Bugfix", { description: "MINE" });
      plantBase("Bugfix", old("Bugfix", "worker", "OLD"));
      row(`GET merge-preview Bugfix (${label})`, await api.get(at("Bugfix", "/merge-preview")));
    };
    await conflict("conflict");
    for (const [label, body] of [["no body", {}], ["empty resolutions", { resolutions: {} }], ["bad choice", { resolutions: { description: "other" } }], ["number choice", { resolutions: { description: 5 } }], ["null choice", { resolutions: { description: null } }], ["unrelated field", { resolutions: { icon: "mine" } }], ["string resolutions", { resolutions: "mine" }], ["array resolutions", { resolutions: ["mine"] }], ["null resolutions", { resolutions: null }]]) {
      row(`POST adopt Bugfix (${label})`, await api.post(at("Bugfix", "/adopt"), body));
    }
    row("POST adopt Bugfix (null body)", await api.req("POST", at("Bugfix", "/adopt"), null));
    row("POST adopt Bugfix (string body)", await api.req("POST", at("Bugfix", "/adopt"), "mine"));
    rows.push(["Bugfix after the refused adopts", withDb((db) => JSON.stringify(db.prepare("SELECT description, base_snapshot FROM profiles WHERE id = ?").all(PROBE.Bugfix)))]);
    row("POST adopt Bugfix (mine)", await api.post(at("Bugfix", "/adopt"), { resolutions: { description: "mine" } }));
    await conflict("conflict again");
    row("POST adopt Bugfix (shipped)", await api.post(at("Bugfix", "/adopt"), { resolutions: { description: "shipped" } }));
    rows.push(["Bugfix snapshot after the adopts", withDb((db) => JSON.stringify(db.prepare("SELECT base_snapshot FROM profiles WHERE id = ?").all(PROBE.Bugfix)))]);

    // 6. several conflicts at once: the unresolved list keeps the conflict order
    set("Code Reviewer", { description: "MINE", icon: "x", model: "m-mine" });
    plantBase("Code Reviewer", old("Code Reviewer", "worker", "OLD", "y", { model: "m-base", noCommit: true }));
    row("GET merge-preview Code Reviewer (three conflicts)", await api.get(at("Code Reviewer", "/merge-preview")));
    row("POST adopt Code Reviewer (one choice)", await api.post(at("Code Reviewer", "/adopt"), { resolutions: { icon: "shipped" } }));
    row("POST adopt Code Reviewer (all choices)", await api.post(at("Code Reviewer", "/adopt"), { resolutions: { description: "mine", icon: "shipped", model: "mine" } }));

    // 7. the reach of a reset and an adopt: the slice agents are bound to QA Tester
    set("QA Tester", { browser_testing: 0, vault_write: 1 });
    row("POST reset QA Tester (re-adds browserTesting, clears vaultWrite: a reach of the bound agents)", await api.post(at("QA Tester", "/reset"), {}));
    set("QA Tester", { browser_testing: 0, description: "OLD" });
    plantBase("QA Tester", old("QA Tester", "worker", "OLD", "🧪"));
    row("POST adopt QA Tester (adds browserTesting: a reach)", await api.post(at("QA Tester", "/adopt"), {}));
    set("QA Tester", { browser_testing: 1, document_conversion: 1, no_commit: 1, harness: "codex" });
    row("POST reset QA Tester (narrowing only: no reach)", await api.post(at("QA Tester", "/reset"), {}));
    set("QA Tester", { role: "manager" });
    row("POST reset QA Tester (a role change is a reach)", await api.post(at("QA Tester", "/reset"), {}));

    // 8. a reset puts every shipped field back, including the ones an entry omits
    set("Companion", { restricted_tools: 0, browser_testing: 1, document_conversion: 1, vault_write: 1, no_commit: 1, allow_delta: '["Bash(ls)"]', skills: "[]", model: "m", harness: "codex", codex_provider: '{"id":"ollama"}' });
    row("GET Companion (heavily edited)", await api.get(at("Companion")));
    row("GET update-diff Companion (heavily edited)", await api.get(at("Companion", "/update-diff")));
    row("POST reset Companion", await api.post(at("Companion", "/reset"), {}));

    // 9. a REST-created profile with a bundled name reads as bundled; the reads of every other state
    row("POST profile named like a bundled one", await api.post(P, { name: "Web Designer", role: "worker" }));
    row("GET the created Web Designer", await api.get(`${P}/${created[0]}`));
    row("GET update-diff the created Web Designer", await api.get(`${P}/${created[0]}/update-diff`));
    row("POST reset the created Web Designer", await api.post(`${P}/${created[0]}/reset`, {}));
    row("DELETE the created Web Designer", await api.del(`${P}/${created[0]}`));
    row("PUT a GET row of a bundled profile straight back", await api.put(at("Planning & Triage"), { ...(await api.get(at("Planning & Triage"))).json }));

    // 10. bad bodies and the secret
    for (const tail of ["/reset", "/adopt"]) {
      for (const [label, body, headers] of [["malformed JSON", "{nope", { "content-type": "application/json" }], ["empty JSON body", "", { "content-type": "application/json" }], ["text/xml", "<a/>", { "content-type": "text/xml" }]]) {
        await rawRow(`POST ${tail} on a bundled profile, ${label}`, "POST", at("Orchestrator", tail), { headers, body });
      }
      row(`POST ${tail} without the secret`, await api.req("POST", at("Orchestrator", tail), {}, noSecret));
    }
    row("GET update-diff without the secret (reads are open on loopback)", await api.req("GET", at("Orchestrator", "/update-diff"), undefined, noSecret));
    row("GET merge-preview without the secret", await api.req("GET", at("Orchestrator", "/merge-preview"), undefined, noSecret));
    row("GET profiles (final)", await api.get(P));

    const events = withDb((db) => db.prepare("SELECT kind, manager_session_id, detail_json FROM orchestration_events WHERE kind = 'profile_grant_reach' ORDER BY seq").all());
    rows.push(["profile_grant_reach events", fold(JSON.stringify(events.map((e) => [e.kind, e.manager_session_id, e.detail_json])))]);
  } finally {
    await d.stop();
  }
  return rows;
}

const referenceCmd = defaultDaemonCommand();
console.log(`reference argv: ${JSON.stringify(referenceCmd.map((a) => path.basename(a)))}
candidate argv: ${JSON.stringify(candidateCmd.map((a) => path.basename(a)))}`);
const reference = await drive(referenceCmd);
const candidate = await drive(candidateCmd);
if (process.argv.includes("--perturb-body")) candidate[3][1] += " perturbed";
const result = compareRaw(reference, candidate);
console.log(result.report.join("\n"));
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB with one planted row per bundled name): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
