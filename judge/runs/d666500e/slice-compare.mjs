// Card d666500e: the preset prompt, preset suggestion and archived-session routes driven against the reference TS daemon and a candidate over the same
// slice fixture, compared on the raw response text (key order, formatting). Folded: the ids and `createdAt`/`updatedAt` of the rows a request created, and nothing else.
// Usage: node judge/runs/d666500e/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// The fixture holds no archived session, so each daemon's copy of the database gets the SAME planted sessions, one spawn event and one transcript snapshot before it starts.
// NOT compared, by design (cutover-notes, d666500e): a fractional or huge `limit`/`offset` (the reference hands a float to SQLite and fails; the candidate truncates).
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
const ids = JSON.parse(fs.readFileSync(path.join(fixtureDir, "ids.json"), "utf8"));
const { alphaProjectId: ALPHA, betaProjectId: BETA, alphaSessionId: BASE } = ids;

// [id, role, archived_at, parent_session_id]
const PLANTED = [
  ["arch-1", "worker", "2026-01-01T00:00:01.000Z", "parent-x"],
  ["arch-2", "manager", "2026-01-01T00:00:02.000Z", null],
  ["arch-3", "worker", "2026-01-01T00:00:03.000Z", "parent-y"],
  ["arch-4", null, "2026-01-01T00:00:04.000Z", null],
  ["arch-5", "setup", "2026-01-01T00:00:05.000Z", null],
];

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h", "archives", ALPHA), { recursive: true });
  const dbPath = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), dbPath);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  const base = db.prepare("SELECT * FROM sessions WHERE id = ?").get(BASE);
  const cols = Object.keys(base);
  const insert = db.prepare(`INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`);
  PLANTED.forEach(([id, role, at, parent], n) => {
    const row = { ...base, id, role, archived_at: at, parent_session_id: parent, process_state: "exited", engine_session_id: null };
    if (n === 3) row.project_id = BETA, row.agent_id = db.prepare("SELECT id FROM agents WHERE project_id = ?").get(BETA).id;
    insert.run(...cols.map((c) => row[c]));
  });
  db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, kind, worker_session_id, seq) VALUES (?, ?, ?, ?, ?, ?)")
    .run("ev-1", "2026-01-01T00:00:00.000Z", "original-manager", "spawn_worker", "arch-1", 1);
  db.close();
  fs.writeFileSync(path.join(d.root, "h", "archives", ALPHA, "arch-2.jsonl"), "{}\n");
  await d.start();
  const started = new Date().toISOString();
  const created = [];
  const rows = [];
  const fold = (text) => {
    let out = text.split(d.root).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<new${n}>`); });
    return out.replace(/"(createdAt|updatedAt)":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g, (m, k, t) => (t >= started ? `"${k}":"<now>"` : m));
  };
  try {
    const api = new Api(d);
    const json = { "content-type": "application/json" };
    const row = (name, r) => {
      if ((r.status === 201) && r.json?.id) created.push(r.json.id);
      rows.push([`${name} -> ${r.status}`, fold(r.text)]);
    };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { authorization: `Bearer ${d.token}`, ...headers }, body });
      rows.push([`${name} -> ${res.status}`, fold(await res.text())]);
    };
    const noSecret = { headers: {}, auth: false };
    const P = "/api/preset-prompts";
    const S = "/api/preset-prompt-suggestions";
    const GHOST = "00000000-0000-4000-8000-000000000000";

    // presets: reads, the happy shapes, every refusal in order
    row("GET presets (empty)", await api.get(P));
    row("POST preset, label trimmed and prompt kept", await api.post(P, { label: "  Go  ", prompt: "  keep my spaces  " }));
    row("POST preset, second appends", await api.post(P, { label: "two", prompt: "do two" }));
    row("POST preset, bounds are inclusive", await api.post(P, { label: "l".repeat(200), prompt: "p".repeat(10000) }));
    for (const [label, body] of [
      ["no members", {}], ["label number", { label: 3, prompt: "p" }], ["label null", { label: null, prompt: "p" }], ["label blank", { label: " \t", prompt: "p" }],
      ["label BOM only", { label: "\ufeff", prompt: "p" }], ["label NEL only", { label: "\u0085", prompt: "p" }], ["label 201 long", { label: "l".repeat(201), prompt: "p" }],
      ["label 101 emoji (202 units)", { label: "\u{1F600}".repeat(101), prompt: "p" }], ["prompt missing", { label: "l" }], ["prompt blank", { label: "l", prompt: "   " }],
      ["prompt 10001 long", { label: "l", prompt: "p".repeat(10001) }], ["array body", ["l", "p"]],
    ]) row(`POST preset refused: ${label}`, await api.post(P, body));
    row("POST preset without the secret", await api.req("POST", P, { label: "l", prompt: "p" }, noSecret));
    row("GET presets (after creates)", await api.get(P));
    const one = created[0];
    row("PUT unknown preset with a bad body (404 first)", await api.put(`${P}/${GHOST}`, { label: 3 }));
    row("PUT label and position", await api.put(`${P}/${one}`, { label: " New ", position: 5.5 }));
    row("PUT prompt only", await api.put(`${P}/${one}`, { prompt: "  other  " }));
    row("PUT empty patch", await api.put(`${P}/${one}`, {}));
    row("PUT unknown member ignored", await api.put(`${P}/${one}`, { color: "red" }));
    row("PUT negative integer position", await api.put(`${P}/${one}`, { position: -2 }));
    row("PUT integral float position", await api.put(`${P}/${one}`, { position: 2.0 }));
    for (const [label, body] of [
      ["label blank (before the bad prompt and position)", { label: "", prompt: "", position: "x" }], ["label null", { label: null }], ["prompt blank", { prompt: "", position: "x" }],
      ["position string", { position: "1" }], ["position null", { position: null }], ["position true", { position: true }], ["position array", { position: [1] }],
    ]) row(`PUT refused: ${label}`, await api.put(`${P}/${one}`, body));
    await rawRow("PUT position 1e999 (Infinity)", "PUT", `${P}/${one}`, { headers: json, body: '{"position":1e999}' });
    row("PUT without the secret", await api.req("PUT", `${P}/${one}`, { label: "x" }, noSecret));
    row("GET presets (ordered by position)", await api.get(P));
    row("DELETE preset", await api.del(`${P}/${created[1]}`));
    row("DELETE preset again (no 404)", await api.del(`${P}/${created[1]}`));
    row("DELETE unknown preset", await api.del(`${P}/${GHOST}`));
    for (const [method, p] of [["POST", P], ["PUT", `${P}/${one}`], ["DELETE", `${P}/${one}`], ["POST", S], ["POST", `${S}/${GHOST}/adopt`], ["POST", `${S}/${GHOST}/dismiss`]]) {
      for (const [label, body, headers] of [["malformed JSON", "{nope", json], ["empty JSON body", "", json], ["text/xml", "<a/>", { "content-type": "text/xml" }]]) {
        await rawRow(`${method} ${p.replace(one, "<preset>")}, ${label}`, method, p, { headers, body });
      }
    }
    row("GET presets (after the bad bodies)", await api.get(P));

    // suggestions
    row("GET suggestions (empty)", await api.get(S));
    row("POST suggestion with a rationale", await api.post(S, { label: "  Ship it ", prompt: "run the release", rationale: "  you keep typing it  " }));
    row("POST suggestion rationale null", await api.post(S, { label: "l", prompt: "second", rationale: null }));
    row("POST suggestion rationale blank", await api.post(S, { label: "l", prompt: "third", rationale: "   " }));
    row("POST suggestion no rationale", await api.post(S, { label: "l", prompt: "fourth" }));
    row("POST suggestion deduped against a suggestion", await api.post(S, { label: "x", prompt: "  run the release  " }));
    row("POST suggestion deduped against a preset", await api.post(S, { label: "x", prompt: "do two" }));
    row("POST suggestion whose prompt ends in a newline (stored as written)", await api.post(S, { label: "l", prompt: "line\n" }));
    row("POST suggestion of the same text trimmed (TS stores a second one)", await api.post(S, { label: "l", prompt: "line" }));
    for (const [label, body] of [
      ["no members", {}], ["label only bad rationale", { rationale: 1 }], ["prompt missing", { label: "l", rationale: 1 }], ["rationale number", { label: "l", prompt: "p", rationale: 1 }],
      ["rationale 2001 long", { label: "l", prompt: "p", rationale: "r".repeat(2001) }], ["label blank", { label: " ", prompt: "p" }],
    ]) row(`POST suggestion refused: ${label}`, await api.post(S, body));
    row("POST suggestion rationale exactly 2000", await api.post(S, { label: "l", prompt: "edge", rationale: "r".repeat(2000) }));
    row("POST suggestion without the secret", await api.req("POST", S, { label: "l", prompt: "p" }, noSecret));
    row("GET suggestions (pending)", await api.get(S));
    const list = (await api.get(S)).json ?? [];
    const sid = (n) => list[n]?.id ?? GHOST;
    row("POST adopt a suggestion", await api.post(`${S}/${sid(0)}/adopt`));
    row("POST adopt it again", await api.post(`${S}/${sid(0)}/adopt`));
    row("POST dismiss an adopted suggestion", await api.post(`${S}/${sid(0)}/dismiss`));
    row("POST dismiss a suggestion", await api.post(`${S}/${sid(1)}/dismiss`));
    row("POST dismiss it again", await api.post(`${S}/${sid(1)}/dismiss`));
    row("POST adopt a dismissed suggestion", await api.post(`${S}/${sid(1)}/adopt`));
    row("POST adopt unknown", await api.post(`${S}/${GHOST}/adopt`));
    row("POST dismiss unknown", await api.post(`${S}/${GHOST}/dismiss`));
    row("POST adopt without the secret", await api.req("POST", `${S}/${sid(2)}/adopt`, {}, noSecret));
    row("POST suggestion of a dismissed text is still deduped", await api.post(S, { label: "l", prompt: list[1]?.prompt ?? "x" }));
    row("GET suggestions (after adopt and dismiss)", await api.get(S));
    row("GET presets (after adopt)", await api.get(P));

    // archived sessions
    const A = "/api/archived-sessions";
    row("GET archived (all)", await api.get(A));
    row("GET archived limit=2", await api.get(`${A}?limit=2`));
    row("GET archived limit=2&offset=2", await api.get(`${A}?limit=2&offset=2`));
    row("GET archived limit=1e0", await api.get(`${A}?limit=1e0`));
    row("GET archived limit=0 (clamped to 1)", await api.get(`${A}?limit=0`));
    row("GET archived limit=1e9 (clamped to 500)", await api.get(`${A}?limit=1e9`));
    for (const q of ["limit=", "limit=abc", "limit=-5", "limit=Infinity", "limit=1&limit=2", "offset=-1", "offset=abc", "offset=9", "limit=%20"]) row(`GET archived ?${q}`, await api.get(`${A}?${q}`));
    for (const q of ["role=worker", "role=manager", "role=setup", "role=nonsense", "role=", "role=manager&role=worker", "role=worker&limit=1"]) row(`GET archived ?${q}`, await api.get(`${A}?${q}`));
    for (const q of ["q=arch-3", "q=ARCH", "q=manager", "q=Alpha", "q=%25", "q=_", "q=%20%20", "q=nothing-matches", "q=worker&limit=1"]) row(`GET archived ?${q}`, await api.get(`${A}?${q}`));
    for (const id of ["arch-1", "arch-2", "arch-3", "arch-4", GHOST, BASE]) row(`GET archived session ${id === GHOST ? "unknown" : id === BASE ? "(live)" : id}`, await api.get(`${A}/${encodeURIComponent(id)}`));
    row("GET project archive (alpha)", await api.get(`/api/projects/${ALPHA}/archive`));
    row("GET project archive (beta)", await api.get(`/api/projects/${BETA}/archive`));
    row("GET project archive limit=1&offset=1", await api.get(`/api/projects/${ALPHA}/archive?limit=1&offset=1`));
    for (const q of ["q=arch", "q=worker", "q=alpha", "q=%20", "limit=0", "limit=1e9", "offset=-3", "limit=1&limit=2"]) row(`GET project archive ?${q}`, await api.get(`/api/projects/${ALPHA}/archive?${q}`));
    row("GET project archive of an unknown project", await api.get(`/api/projects/${GHOST}/archive`));
    row("GET archived without the secret (reads are open on loopback)", await api.req("GET", A, undefined, noSecret));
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
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB with planted archived sessions): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
