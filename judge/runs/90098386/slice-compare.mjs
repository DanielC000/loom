// Card 90098386: the agent lists and the five agent writes driven against the reference TS daemon and a candidate over the same slice fixture, compared on the
// raw response text (key order, formatting). Folded: the ids of agents a request created, the daemon's root path, and nothing else.
// Usage: node judge/runs/90098386/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// Both daemons start on a copy of the slice database with the SAME planted rows: three connections (global, alpha's, beta's), three profiles (plain worker, a vaultWrite
// manager, a codex worker), a live and an exited session of one planted agent (planted after the start). After the run each daemon's `agent_profile_rebind` event rows are read from its database.
// NOT compared: `promptWarning` (the candidate does not produce it yet, cutover-notes 90098386); the sessions list of an agent (the sessions routes card).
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
const ALPHA = ids.alphaProjectId;
const BETA = ids.betaProjectId;
const GHOST = "00000000-0000-4000-8000-000000000000";
const C_GLOBAL = "90098386-0000-4000-8000-0000000000c1";
const C_ALPHA = "90098386-0000-4000-8000-0000000000c2";
const C_BETA = "90098386-0000-4000-8000-0000000000c3";
const P_PLAIN = "90098386-0000-4000-8000-0000000000a1";
const P_WRITER = "90098386-0000-4000-8000-0000000000a2";
const P_CODEX = "90098386-0000-4000-8000-0000000000a3";
const PLANTED_AGENT = "90098386-0000-4000-8000-0000000000b1";

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  const dbPath = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), dbPath);
  const { DatabaseSync } = await import("node:sqlite");
  let db = new DatabaseSync(dbPath);
  const conn = db.prepare("INSERT INTO connections (id, name, host, auth_scheme, secret_blob, created_at, project_id) VALUES (?, ?, 'api.test', 'api-key', 'blob', '2026-01-01T00:00:00.000Z', ?)");
  conn.run(C_GLOBAL, "slice-global", null);
  conn.run(C_ALPHA, "slice-alpha-conn", ALPHA);
  conn.run(C_BETA, "slice-beta-conn", BETA);
  const prof = db.prepare("INSERT INTO profiles (id, name, role, description, vault_write, harness) VALUES (?, ?, ?, ?, ?, ?)");
  prof.run(P_PLAIN, "slice-plain", "worker", "plain", 0, null);
  prof.run(P_WRITER, "slice-writer", "manager", "writer", 1, null);
  prof.run(P_CODEX, "slice-codex", "worker", "codex", 0, "codex");
  db.prepare("INSERT INTO agents (id, project_id, name, position) VALUES (?, ?, 'slice-planted', 5)").run(PLANTED_AGENT, ALPHA);
  const home = db.prepare("SELECT id FROM projects WHERE reserved = 1 AND name = 'Platform'").get()?.id;
  db.close();
  await d.start();
  // After the start: the reference's boot marks a session that has no process as exited, and the candidate has no session boot yet.
  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  const sess = db.prepare("INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state) VALUES (?, ?, ?, '/c', 't', 't', ?)");
  sess.run("90098386-0000-4000-8000-0000000000e1", ALPHA, PLANTED_AGENT, "live");
  sess.run("90098386-0000-4000-8000-0000000000e2", ALPHA, PLANTED_AGENT, "exited");
  db.close();
  const created = [];
  const rows = [];
  const fold = (text) => {
    let out = text.split(d.root).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<new${n}>`); });
    return out;
  };
  try {
    const api = new Api(d);
    const json = { "content-type": "application/json" };
    const row = (name, r) => {
      if (r.status === 201 && r.json?.id) created.push(r.json.id);
      rows.push([`${name} -> ${r.status}`, fold(r.text)]);
    };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { authorization: `Bearer ${d.token}`, ...headers }, body });
      rows.push([`${name} -> ${res.status}`, fold(await res.text())]);
    };
    const noSecret = { headers: {}, auth: false };
    const A = "/api/agents";
    const inProject = (p) => `/api/projects/${p}/agents`;
    const make = async (name, body = {}) => {
      const r = await api.post(inProject(ALPHA), { name, ...body });
      row(`POST create ${name}`, r);
      return r.json?.id;
    };

    // reads
    row("GET all agents", await api.get(A));
    row("GET alpha agents", await api.get(inProject(ALPHA)));
    row("GET beta agents", await api.get(inProject(BETA)));
    row("GET unknown project agents", await api.get(inProject(GHOST)));
    row("GET all agents without the secret", await api.req("GET", A, undefined, noSecret));

    // create
    const one = await make("slice-one");
    await make("  slice-two  ", { startupPrompt: "a\u0001b\u001b[0mc" });
    await make("slice-three", { startupPrompt: null });
    row("POST create in the project with no agents yet", await api.post(inProject(BETA), { name: "slice-first-in-beta" }));
    for (const [label, p, body] of [
      ["unknown project and no name", inProject(GHOST), {}], ["no members", inProject(ALPHA), {}], ["name blank", inProject(ALPHA), { name: "" }], ["name number", inProject(ALPHA), { name: 3 }],
      ["name null", inProject(ALPHA), { name: null }], ["name spaces", inProject(ALPHA), { name: "   " }], ["name twin by case", inProject(ALPHA), { name: "SLICE-ONE" }],
      ["name twin by slug", inProject(ALPHA), { name: "Slice One!" }], ["prompt number after a bad name", inProject(ALPHA), { name: "", startupPrompt: 5 }],
      ["prompt number", inProject(ALPHA), { name: "slice-prompt-number", startupPrompt: 5 }], ["prompt false", inProject(ALPHA), { name: "slice-prompt-false", startupPrompt: false }],
      ["array body", inProject(ALPHA), [1]],
    ]) row(`POST create refused: ${label}`, await api.post(p, body));
    if (home) {
      row("POST create reserved name in the setup home", await api.post(inProject(home), { name: "platform" }));
      row("POST create legacy reserved name in the setup home", await api.post(inProject(home), { name: "Setup Assistant" }));
    }
    await rawRow("POST create no body", "POST", inProject(ALPHA));
    row("POST create without the secret", await api.req("POST", inProject(ALPHA), { name: "slice-x" }, noSecret));

    // edit
    row("POST edit unknown agent with a bad body", await api.post(`${A}/${GHOST}`, { name: 5 }));
    for (const [label, body] of [
      ["name number", { name: 5 }], ["name null", { name: null }], ["name blank", { name: "  " }], ["name twin", { name: "slice-planted" }], ["name slug twin", { name: "Slice Planted" }],
      ["prompt null", { startupPrompt: null }], ["profile number", { profileId: 7 }], ["profile unknown", { profileId: GHOST }], ["profile empty", { profileId: "" }],
      ["endpoint string", { endpoint: "yes" }], ["connections number", { connections: 1 }], ["connections null", { connections: null }], ["connections mixed", { connections: ["a", 1] }],
      ["capabilities object", { capabilities: {} }], ["capabilities null entry", { capabilities: [null] }], ["capabilities null connection", { capabilities: [{ slug: "gh", connectionId: null }] }],
      ["capabilities reserved", { capabilities: [{ slug: "playwright" }] }], ["capabilities first party", { capabilities: [{ slug: "loom-tasks" }] }],
      ["first bad key wins", { capabilities: 1, connections: 1, endpoint: 1, profileId: 1, startupPrompt: 1, name: 1 }],
      ["other project's connection", { connections: [C_BETA] }], ["other project's connection in a capability", { capabilities: [{ slug: "gh", connectionId: C_BETA }] }],
    ]) row(`POST edit refused: ${label}`, await api.post(`${A}/${one}`, body));
    row("POST edit with no body", await api.req("POST", `${A}/${one}`, undefined));
    await rawRow("POST edit null body", "POST", `${A}/${one}`, { headers: json, body: "null" });
    row("POST edit rename", await api.post(`${A}/${one}`, { name: "Slice-One" }));
    row("POST edit prompt and endpoint and schema", await api.post(`${A}/${one}`, { startupPrompt: "hello", endpoint: true, ioSchema: { in: 1 } }));
    await rawRow("POST edit schema numbers as JS writes them", "POST", `${A}/${one}`, { headers: json, body: '{"ioSchema":{"a":1.0,"b":1e2,"c":-0,"d":[2.50,0.1]}}' });
    row("GET alpha agents (the stored schema)", await api.get(inProject(ALPHA)));
    row("POST edit schema null clears", await api.post(`${A}/${one}`, { ioSchema: null }));
    row("POST edit unrelated keys are ignored", await api.post(`${A}/${one}`, { harness: "codex", codexProvider: { id: "x" }, browserTesting: true, vaultWrite: true, allowDelta: ["Bash(*)"], projectId: BETA, id: "z" }));
    row("POST edit whole-list grant with an unknown id", await api.post(`${A}/${one}`, { connections: [C_GLOBAL, C_ALPHA, "ghost-connection"] }));
    row("POST edit the same list again", await api.post(`${A}/${one}`, { connections: [C_GLOBAL, C_ALPHA, "ghost-connection"] }));
    row("POST edit grant list shortened", await api.post(`${A}/${one}`, { connections: [C_GLOBAL] }));
    row("POST edit capabilities", await api.post(`${A}/${one}`, { capabilities: [{ slug: "gh" }, { slug: "db", connectionId: C_GLOBAL }] }));
    row("POST edit rebind onto the plain profile", await api.post(`${A}/${one}`, { profileId: P_PLAIN }));
    row("POST edit rebind onto the writer profile (reach)", await api.post(`${A}/${one}`, { profileId: P_WRITER }));
    row("POST edit rebind onto the codex profile with capabilities", await api.post(`${A}/${one}`, { profileId: P_CODEX }));
    row("POST edit capabilities and the codex profile", await api.post(`${A}/${one}`, { capabilities: [{ slug: "gh" }], profileId: P_CODEX }));
    row("POST edit clear the profile (reach of a role)", await api.post(`${A}/${one}`, { profileId: null }));
    row("POST edit capabilities cleared", await api.post(`${A}/${one}`, { capabilities: [] }));
    row("POST edit a new connection and a widening rebind (note before reach)", await api.post(`${A}/${one}`, { connections: [C_GLOBAL, C_ALPHA], profileId: P_WRITER }));
    row("POST edit rebind onto the codex profile", await api.post(`${A}/${one}`, { profileId: P_CODEX }));
    row("POST edit capabilities on a codex agent", await api.post(`${A}/${one}`, { capabilities: [{ slug: "gh" }] }));
    row("POST edit connections on a codex agent", await api.post(`${A}/${one}`, { connections: [C_ALPHA] }));
    row("POST edit without the secret", await api.req("POST", `${A}/${one}`, { startupPrompt: "x" }, noSecret));

    // add one
    const two = await make("slice-grants");
    row("POST grant unknown agent", await api.post(`${A}/${GHOST}/connections`, { connectionId: 5 }));
    for (const [label, body] of [["no member", {}], ["empty", { connectionId: "" }], ["number", { connectionId: 5 }]]) row(`POST grant refused: ${label}`, await api.post(`${A}/${two}/connections`, body));
    row("POST grant unknown connection", await api.post(`${A}/${two}/connections`, { connectionId: GHOST }));
    row("POST grant another project's connection", await api.post(`${A}/${two}/connections`, { connectionId: C_BETA }));
    row("POST grant a global connection", await api.post(`${A}/${two}/connections`, { connectionId: C_GLOBAL }));
    row("POST grant it again", await api.post(`${A}/${two}/connections`, { connectionId: C_GLOBAL }));
    row("POST grant the project's own connection", await api.post(`${A}/${two}/connections`, { connectionId: C_ALPHA }));
    row("POST grant with no body", await api.req("POST", `${A}/${two}/connections`, undefined));
    row("POST grant without the secret", await api.req("POST", `${A}/${two}/connections`, { connectionId: C_GLOBAL }, noSecret));

    // bad bodies
    for (const [method, p] of [["POST", inProject(ALPHA)], ["POST", `${A}/${one}`], ["POST", `${A}/${one}/connections`], ["DELETE", `${A}/${two}`]]) {
      for (const [label, body, headers] of [["malformed JSON", "{nope", json], ["empty JSON body", "", json], ["text/xml", "<a/>", { "content-type": "text/xml" }]]) {
        await rawRow(`${method} ${p.replace(one, "<agent>").replace(two, "<agent>").replace(ALPHA, "<project>")}, ${label}`, method, p, { headers, body });
      }
    }

    // delete
    row("DELETE unknown agent", await api.del(`${A}/${GHOST}`));
    row("DELETE an agent with a live session", await api.del(`${A}/${PLANTED_AGENT}`));
    row("DELETE without the secret", await api.req("DELETE", `${A}/${two}`, undefined, noSecret));
    row("DELETE an idle agent", await api.del(`${A}/${two}`));
    row("DELETE it again", await api.del(`${A}/${two}`));
    row("GET alpha agents (final)", await api.get(inProject(ALPHA)));
    row("GET all agents (final)", await api.get(A));
    db = new DatabaseSync(dbPath, { readOnly: true });
    const events = db.prepare("SELECT kind, manager_session_id, detail_json FROM orchestration_events WHERE kind = 'agent_profile_rebind' ORDER BY seq").all();
    db.close();
    rows.push(["agent_profile_rebind events", fold(JSON.stringify(events.map((e) => [e.kind, e.manager_session_id, e.detail_json])))]);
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
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB with planted rows): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
