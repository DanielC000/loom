// Card 77a5b637: the profile routes driven against the reference TS daemon and a candidate over the same slice fixture, compared on the raw response text
// (key order, formatting). Folded: the ids and `createdAt`/`updatedAt` of rows a request created, and nothing else.
// Usage: node judge/runs/77a5b637/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// Both daemons start on a copy of the slice database with the SAME planted rows: two non-bundled profiles with fixed ids, both agents bound to the first.
// Compared with a difference, by design (cutover-notes, 77a5b637 D3): the list rows of the 13 profiles the fixture seeded under bundled names. The reference reads them as
// `bundled: true` plus `customized`/`updateAvailable`, the candidate has no catalogue yet, so those three keys are stripped from those rows and every other field is compared.
// NOT compared: a custom codex provider bound to a stored Connection (the fixture holds none; the route tests cover the binding).
// After the run each daemon's `profile_grant_reach` event rows are read from its database and compared (id and time dropped).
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
const { alphaAgentId: AGENT_A } = ids;
const GHOST = "00000000-0000-4000-8000-000000000000";
const PA = "77a5b637-0000-4000-8000-00000000000a"; // planted, role worker, bound to both slice agents
const PR = "77a5b637-0000-4000-8000-00000000000b"; // planted, restrictedTools, unbound
const PX = "77a5b637-0000-4000-8000-00000000000c"; // planted, role auditor (carry-forward only), unbound
const PLANTED_NAMES = ["slice-planted-a", "slice-planted-r", "slice-planted-x"];

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  const dbPath = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), dbPath);
  const { DatabaseSync } = await import("node:sqlite");
  let db = new DatabaseSync(dbPath);
  const plant = db.prepare("INSERT INTO profiles (id, name, role, description, restricted_tools, skills, model) VALUES (?, ?, ?, ?, ?, ?, ?)");
  plant.run(PA, PLANTED_NAMES[0], "worker", "planted a", 0, '["alpha"]', "m1");
  plant.run(PR, PLANTED_NAMES[1], null, "planted r", 1, null, null);
  plant.run(PX, PLANTED_NAMES[2], "auditor", "planted x", 0, null, null);
  db.prepare("UPDATE agents SET profile_id = ? WHERE profile_id IS NULL").run(PA);
  db.close();
  await d.start();
  const started = new Date().toISOString();
  const created = [];
  const rows = [];
  const bundled = new Set((await bundledNames(dbPath)));
  const fold = (text) => {
    let out = text.split(d.root).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<new${n}>`); });
    return out.replace(/"(createdAt|updatedAt)":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g, (m, k, t) => (t >= started ? `"${k}":"<now>"` : m));
  };
  // The rows the fixture seeded under bundled names keep every field but the three the candidate has no catalogue for (D3), in the same order.
  const withoutBundled = (text) => {
    try {
      const list = JSON.parse(text);
      if (!Array.isArray(list)) return text;
      return JSON.stringify(list.map((p) => {
        if (!bundled.has(p.name)) return p;
        const { bundled: _b, customized: _c, updateAvailable: _u, ...rest } = p;
        return rest;
      }));
    } catch { return text; }
  };
  try {
    const api = new Api(d);
    const json = { "content-type": "application/json" };
    const row = (name, r, { list = false } = {}) => {
      if ((r.status === 201) && r.json?.id) created.push(r.json.id);
      rows.push([`${name} -> ${r.status}`, fold(list ? withoutBundled(r.text) : r.text)]);
    };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { authorization: `Bearer ${d.token}`, ...headers }, body });
      rows.push([`${name} -> ${res.status}`, fold(await res.text())]);
    };
    const noSecret = { headers: {}, auth: false };
    const P = "/api/profiles";

    // reads
    row("GET profiles (planted, bundled state stripped)", await api.get(P), { list: true });
    row("GET planted a", await api.get(`${P}/${PA}`));
    row("GET planted r", await api.get(`${P}/${PR}`));
    row("GET unknown", await api.get(`${P}/${GHOST}`));
    row("GET unknown without the secret (reads are open on loopback)", await api.req("GET", `${P}/${GHOST}`, undefined, noSecret));

    // create: shapes
    row("POST minimal", await api.post(P, { name: "slice-min" }));
    row("POST full", await api.post(P, { name: "slice-full", role: "worker", description: "d", allowDelta: ["Bash(ls)"], skills: ["a", "b"], model: "m", icon: "i", browserTesting: true, documentConversion: true, vaultWrite: true, restrictedTools: true, noCommit: true }));
    row("POST claude harness", await api.post(P, { name: "slice-claude", harness: "claude" }));
    row("POST codex harness with a built-in provider", await api.post(P, { name: "slice-codex", role: "worker", harness: "codex", codexProvider: { id: "ollama" } }));
    row("POST null members", await api.post(P, { name: "slice-nulls", role: null, skills: null, model: null, icon: null, codexProvider: null }));
    row("POST empty skills", await api.post(P, { name: "slice-empty-skills", skills: [] }));
    row("POST assistant states restrictedTools", await api.post(P, { name: "slice-assistant", role: "assistant", restrictedTools: false }));
    row("GET profiles (after creates)", await api.get(P), { list: true });
    // create: refusals in order
    for (const [label, body] of [
      ["no members", {}], ["name blank", { name: "" }], ["name number", { name: 3 }], ["array body", [1]], ["unknown member", { name: "x", bogus: 1 }], ["two unknown members", { name: "x", bogus: 1, other: 2 }],
      ["connections key", { name: "x", connections: [] }], ["both retired keys", { name: "x", capabilities: [], connections: [] }],
      ["bad role", { name: "x", role: "boss" }], ["role run", { name: "x", role: "run" }], ["role null and bad types", { name: "x", role: null, browserTesting: "yes", allowDelta: [1] }],
      ["harness null", { name: "x", harness: null }], ["harness gemini", { name: "x", harness: "gemini" }], ["description null", { name: "x", description: null }],
      ["auditor role", { name: "x", role: "auditor" }], ["workspace-auditor role", { name: "x", role: "workspace-auditor" }],
      ["assistant without restrictedTools", { name: "x", role: "assistant" }],
      ["codex with restrictedTools", { name: "x", harness: "codex", restrictedTools: true }],
      ["codex with browserTesting", { name: "x", harness: "codex", browserTesting: true }],
      ["codex with documentConversion", { name: "x", harness: "codex", documentConversion: true }],
      ["codex with both stdio flags and a manager role", { name: "x", harness: "codex", browserTesting: true, documentConversion: true, role: "manager" }],
      ["codex with the manager role", { name: "x", harness: "codex", role: "manager" }],
      ["codex with the setup role", { name: "x", harness: "codex", role: "setup" }],
      ["provider without codex", { name: "x", codexProvider: { id: "ollama" } }],
      ["provider with claude", { name: "x", harness: "claude", codexProvider: { id: "ollama" } }],
      ["provider unknown member", { name: "x", harness: "codex", codexProvider: { id: "ollama", extra: 1 } }],
      ["provider bad id", { name: "x", harness: "codex", codexProvider: { id: "Bad Id" } }],
      ["provider reserved openai", { name: "x", harness: "codex", codexProvider: { id: "openai" } }],
      ["provider builtin with a url", { name: "x", harness: "codex", codexProvider: { id: "ollama", baseUrl: "https://h.test" } }],
      ["provider builtin with an empty url", { name: "x", harness: "codex", codexProvider: { id: "ollama", baseUrl: "" } }],
      ["provider custom without a connection", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://h.test/v1" } }],
      ["provider url with a query", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://h.test/v1?q=1", connectionId: "c" } }],
      ["provider url with a bare question mark", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://h.test/v1?", connectionId: "c" } }],
      ["provider url with a fragment", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://h.test/v1#f", connectionId: "c" } }],
      ["provider url with credentials", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://u:p@h.test/v1", connectionId: "c" } }],
      ["provider url plain http", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "http://h.test/v1", connectionId: "c" } }],
      ["provider url percent", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://h.test/%41", connectionId: "c" } }],
      ["provider url with a space", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://h.test/a b", connectionId: "c" } }],
      ["provider url not absolute", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "/v1", connectionId: "c" } }],
      ["provider url too long", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: `https://h.test/${"a".repeat(512)}`, connectionId: "c" } }],
      ["provider on loopback http, connection missing", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "http://localhost:11434/v1", connectionId: "ghost" } }],
      ["provider connection missing", { name: "x", harness: "codex", codexProvider: { id: "acme", baseUrl: "https://h.test/v1", connectionId: "ghost" } }],
    ]) row(`POST refused: ${label}`, await api.post(P, body));
    await rawRow("POST no body", "POST", P);
    await rawRow("POST text/plain body", "POST", P, { headers: { "content-type": "text/plain" }, body: "abc" });
    row("POST without the secret", await api.req("POST", P, { name: "x" }, noSecret));
    row("GET profiles (after the refused creates)", await api.get(P), { list: true });

    // edit
    const one = created[0];
    row("PUT unknown with a bad body (404 first)", await api.put(`${P}/${GHOST}`, { name: "" }));
    const echo = (await api.get(`${P}/${one}`)).json ?? {};
    row("PUT a GET row straight back with the computed keys", await api.put(`${P}/${one}`, { ...echo, grantReach: { addedKeys: ["role"] }, customized: true, updateAvailable: false }));
    row("PUT description only", await api.put(`${P}/${one}`, { description: "edited" }));
    row("PUT empty patch", await api.put(`${P}/${one}`, {}));
    row("PUT rename", await api.put(`${P}/${one}`, { name: "slice-min-renamed" }));
    row("PUT null clears", await api.put(`${P}/${PA}`, { model: null, skills: null, icon: null }));
    row("PUT restore planted a", await api.put(`${P}/${PA}`, { model: "m1", skills: ["alpha"] }));
    row("PUT harness null refused", await api.put(`${P}/${one}`, { harness: null }));
    row("PUT claude harness", await api.put(`${P}/${one}`, { harness: "claude" }));
    row("PUT unknown member", await api.put(`${P}/${one}`, { bogus: 1 }));
    row("PUT codex with restrictedTools refused", await api.put(`${P}/${one}`, { harness: "codex", restrictedTools: true }));
    row("PUT role to assistant without restrictedTools", await api.put(`${P}/${one}`, { role: "assistant" }));
    row("PUT role to assistant stating restrictedTools", await api.put(`${P}/${one}`, { role: "assistant", restrictedTools: true }));
    row("PUT an unrelated edit to the assistant", await api.put(`${P}/${one}`, { description: "again" }));
    row("PUT planted auditor role unchanged", await api.put(`${P}/${PX}`, { description: "still editable" }));
    row("PUT planted auditor role changed", await api.put(`${P}/${PX}`, { role: "worker" }));
    row("PUT planted auditor role cleared", await api.put(`${P}/${PX}`, { role: null }));
    row("PUT role into auditor", await api.put(`${P}/${one}`, { role: "auditor" }));
    row("PUT array body", await api.req("PUT", `${P}/${one}`, [1, 2]));
    await rawRow("PUT text/plain body", "PUT", `${P}/${one}`, { headers: { "content-type": "text/plain" }, body: "ab" });
    row("PUT without the secret", await api.req("PUT", `${P}/${one}`, { description: "x" }, noSecret));
    // edit: the reach (both slice agents are bound to planted a)
    row("PUT planted a: vaultWrite on (reach of two agents)", await api.put(`${P}/${PA}`, { vaultWrite: true }));
    row("PUT planted a: vaultWrite again (no reach)", await api.put(`${P}/${PA}`, { vaultWrite: true }));
    row("PUT planted a: browserTesting and allowDelta on", await api.put(`${P}/${PA}`, { browserTesting: true, allowDelta: ["Bash(ls)"] }));
    row("PUT planted a: a second allowDelta entry", await api.put(`${P}/${PA}`, { allowDelta: ["Bash(ls)", "Bash(pwd)"] }));
    row("PUT planted a: an entry removed (no reach)", await api.put(`${P}/${PA}`, { allowDelta: ["Bash(ls)"] }));
    row("PUT planted a: role change (reach with roleChange)", await api.put(`${P}/${PA}`, { role: "manager" }));
    row("PUT planted a: back to worker", await api.put(`${P}/${PA}`, { role: "worker" }));
    row("PUT planted a: restrictedTools on (narrowing, no reach)", await api.put(`${P}/${PA}`, { restrictedTools: true }));
    row("PUT planted a: restrictedTools off (reach)", await api.put(`${P}/${PA}`, { restrictedTools: false }));
    row("PUT planted a: codex harness (reach)", await api.put(`${P}/${PA}`, { harness: "codex", browserTesting: false, documentConversion: false }));
    row("PUT planted a: built-in provider (reach)", await api.put(`${P}/${PA}`, { codexProvider: { id: "ollama" } }));
    row("PUT planted a: same provider (no reach)", await api.put(`${P}/${PA}`, { codexProvider: { id: "ollama" } }));
    row("PUT planted a: another built-in provider (reach)", await api.put(`${P}/${PA}`, { codexProvider: { id: "lmstudio" } }));
    row("PUT planted a: provider cleared", await api.put(`${P}/${PA}`, { codexProvider: null }));
    row("PUT planted a: harness back to claude", await api.put(`${P}/${PA}`, { harness: "claude" }));
    row("GET planted a (after the edits)", await api.get(`${P}/${PA}`));

    // bad bodies
    for (const [method, p] of [["POST", P], ["PUT", `${P}/${one}`], ["DELETE", `${P}/${one}`]]) {
      for (const [label, body, headers] of [["malformed JSON", "{nope", json], ["empty JSON body", "", json], ["text/xml", "<a/>", { "content-type": "text/xml" }]]) {
        await rawRow(`${method} ${p.replace(one, "<profile>")}, ${label}`, method, p, { headers, body });
      }
    }

    // delete
    row("DELETE unknown", await api.del(`${P}/${GHOST}`));
    row("DELETE a plain created profile", await api.del(`${P}/${created[1]}`));
    row("DELETE it again (idempotent)", await api.del(`${P}/${created[1]}`));
    row("DELETE planted r (restrictedTools, no agents: a reach of none)", await api.del(`${P}/${PR}`));
    row("DELETE planted a (role and bound agents: a reach of two)", await api.del(`${P}/${PA}`));
    row("DELETE planted x without the secret", await api.req("DELETE", `${P}/${PX}`, undefined, noSecret));
    row("DELETE planted x (no widening)", await api.del(`${P}/${PX}`));
    row("GET planted a (deleted)", await api.get(`${P}/${PA}`));
    row("GET profiles (final, bundled state stripped)", await api.get(P), { list: true });
    db = new DatabaseSync(dbPath, { readOnly: true });
    const events = db.prepare("SELECT kind, manager_session_id, detail_json FROM orchestration_events WHERE kind = 'profile_grant_reach' ORDER BY seq").all();
    db.close();
    rows.push(["profile_grant_reach events", fold(JSON.stringify(events.map((e) => [e.kind, e.manager_session_id, e.detail_json])))]);
  } finally {
    await d.stop();
  }
  return rows;
}

async function bundledNames(dbPath) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const names = db.prepare("SELECT name FROM profiles").all().map((r) => r.name).filter((n) => !PLANTED_NAMES.includes(n));
  db.close();
  return names;
}

const referenceCmd = defaultDaemonCommand();
console.log(`reference argv: ${JSON.stringify(referenceCmd.map((a) => path.basename(a)))}
candidate argv: ${JSON.stringify(candidateCmd.map((a) => path.basename(a)))}`);
const reference = await drive(referenceCmd);
const candidate = await drive(candidateCmd);
if (process.argv.includes("--perturb-body")) candidate[3][1] += " perturbed";
const result = compareRaw(reference, candidate);
console.log(result.report.join("\n"));
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB with planted profiles): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
