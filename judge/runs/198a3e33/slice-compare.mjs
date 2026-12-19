// Card 198a3e33: the API key routes driven against the reference TS daemon and a candidate over the same slice fixture, compared on the raw response text
// (key order, formatting). Folded: the ids of created keys, the one-time plaintext down to its shape (`lrk_<id>.` and the length and alphabet of the secret),
// and `createdAt`/`rotatedAt` stamps made after the daemon started.
// EXPECTED-DIFF rows (a self-check kept for the next known deviation; there are none now, card eb30b066 made the `1e400` cap rows ordinary ones): a row named
// `EXPECTED-DIFF ...` is taken out of the raw comparison and must DIFFER between the two daemons; if it comes out equal the run exits 1.
// Usage: node judge/runs/198a3e33/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// The fixture holds no endpoint agent, so each daemon's copy of the database gets the SAME three planted agents before it starts.
// NOT compared, by design: POST /api/keys/:id/kill (not ported, cutover-notes D3), and the order of two keys created in one millisecond.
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
const { alphaProjectId: ALPHA, betaProjectId: BETA } = ids;

// [id, project, endpoint]
const PLANTED = [["ep", ALPHA, 1], ["plain", ALPHA, 0], ["foreign", BETA, 1]];

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  const dbPath = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), dbPath);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  const base = db.prepare("SELECT * FROM agents LIMIT 1").get();
  const cols = Object.keys(base);
  const insert = db.prepare(`INSERT INTO agents (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`);
  for (const [id, project, endpoint] of PLANTED) {
    const row = { ...base, id, project_id: project, name: id, endpoint };
    insert.run(...cols.map((c) => row[c]));
  }
  db.close();
  await d.start();
  const started = new Date().toISOString();
  const created = [];
  const rows = [];
  const fold = (text) => {
    let out = text.replace(/"plaintext":"lrk_([^."]*)\.([^"]*)"/g, (m, id, secret) =>
      `"plaintext":"lrk_${id}.<secret len=${secret.length} ${/^[A-Za-z0-9_-]+$/.test(secret) ? "base64url" : "other"}>"`);
    out = out.split(d.root).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<key${n}>`); });
    return out.replace(/"(createdAt|rotatedAt)":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g, (m, k, t) => (t >= started ? `"${k}":"<now>"` : m));
  };
  try {
    const api = new Api(d);
    const json = { "content-type": "application/json" };
    const row = (name, r) => {
      const made = r.status === 201 ? r.json?.key?.id : undefined;
      if (made) created.push(made);
      rows.push([`${name} -> ${r.status}`, fold(r.text)]);
    };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { authorization: `Bearer ${d.token}`, ...headers }, body });
      const text = await res.text();
      if (res.status === 201) created.push(JSON.parse(text).key.id);
      rows.push([`${name} -> ${res.status}`, fold(text)]);
    };
    const noSecret = { headers: {}, auth: false };
    const K = `/api/projects/${ALPHA}/keys`;
    const GHOST = "00000000-0000-4000-8000-000000000000";

    row("GET keys (empty)", await api.get(K));
    row("GET keys of an unknown project", await api.get(`/api/projects/${GHOST}/keys`));
    row("POST key to an unknown project, bad body (404 first)", await api.post(`/api/projects/${GHOST}/keys`, { status: "gone" }));
    const allBad = { status: "gone", endpointAgentIds: ["plain"], caps: { dailyTokenCap: -1 } };
    for (const [label, body] of [
      ["status, allowlist and caps all bad", allBad],
      ["status null", { status: null }], ["status number", { status: 5 }], ["status wrong case", { status: "Active" }],
      ["allowlist not an array", { endpointAgentIds: "ep" }], ["allowlist null", { endpointAgentIds: null }], ["allowlist with a number", { endpointAgentIds: [1] }],
      ["allowlist not an array and caps bad", { endpointAgentIds: "ep", caps: { dailyTokenCap: -1 } }],
      ["non-endpoint agent and bad caps", { endpointAgentIds: ["plain"], caps: { maxConcurrentRuns: "x" } }],
      ["unknown agent after a good one", { endpointAgentIds: ["ep", "ghost", "plain"], caps: { maxConcurrentRuns: "x" } }],
      ["another project's endpoint agent", { endpointAgentIds: ["foreign"] }],
      ["caps negative", { caps: { maxConcurrentRuns: -1 } }], ["caps string", { caps: { dailyTokenCap: "5" } }], ["caps true", { caps: { dailySpendCap: true } }],
      ["caps array member", { caps: { dailySpendCap: [1] } }], ["caps two bad (first field named)", { caps: { dailySpendCap: -2, maxConcurrentRuns: -1 } }],
    ]) row(`POST key refused: ${label}`, await api.post(K, body));
    row("GET keys (nothing stored by the refusals)", await api.get(K));
    row("POST key, name and allowlist and caps", await api.post(K, { name: "ci", endpointAgentIds: ["ep"], caps: { dailySpendCap: 1.5, maxConcurrentRuns: 2 } }));
    row("POST key, no members", await api.post(K, {}));
    row("POST key, name number", await api.post(K, { name: 5 }));
    row("POST key, name null", await api.post(K, { name: null }));
    row("POST key, name array", await api.post(K, { name: [1, [2, 3]] }));
    row("POST key, name object", await api.post(K, { name: { a: 1 } }));
    row("POST key, caps not an object", await api.post(K, { caps: 5 }));
    row("POST key, caps null", await api.post(K, { caps: null }));
    row("POST key, status revoked and zero cap", await api.post(K, { status: "revoked", caps: { maxConcurrentRuns: 0, dailyTokenCap: 1e3 } }));
    row("POST key, array body", await api.post(K, ["x"]));    row("POST key without the secret", await api.req("POST", K, { name: "x" }, noSecret));
    row("GET keys (all created)", await api.get(K));
    row("GET keys of the other project", await api.get(`/api/projects/${BETA}/keys`));
    row("GET keys without the secret (reads are open on loopback)", await api.req("GET", K, undefined, noSecret));
    await rawRow("HEAD keys", "HEAD", K);

    const one = created[0] ?? GHOST;
    const E = (id) => `/api/keys/${id}`;
    row("POST edit unknown key with a bad body (404 first)", await api.post(E(GHOST), { status: "gone", endpointAgentIds: ["plain"] }));
    for (const [label, body] of [
      ["allowlist, caps and status all bad", { name: "x", endpointAgentIds: ["plain"], caps: { dailyTokenCap: -1 }, status: "gone" }],
      ["caps and status bad", { name: "x", caps: { dailyTokenCap: -1 }, status: "gone" }],
      ["status bad", { name: "x", status: "gone" }], ["status null", { status: null }],
      ["allowlist null", { endpointAgentIds: null }], ["another project's agent", { endpointAgentIds: ["foreign"] }],
      ["caps string", { caps: { dailyTokenCap: "9" } }],
    ]) row(`POST edit refused: ${label}`, await api.post(E(one), body));
    row("GET keys (nothing changed by the refused edits)", await api.get(K));
    row("POST edit, empty patch", await api.post(E(one), {}));
    row("POST edit, name number is ignored and caps replaced as a set", await api.post(E(one), { name: 5, caps: { maxConcurrentRuns: 3 } }));
    row("POST edit, allowlist and status", await api.post(E(one), { endpointAgentIds: ["ep"], status: "paused" }));
    row("POST edit, caps null and an empty allowlist", await api.post(E(one), { caps: null, endpointAgentIds: [] }));
    row("POST edit, rename", await api.post(E(one), { name: "renamed", status: "active" }));
    row("POST edit without the secret", await api.req("POST", E(one), { name: "x" }, noSecret));
    row("POST rotate", await api.post(`${E(one)}/rotate`));
    row("POST rotate unknown", await api.post(`${E(GHOST)}/rotate`));
    row("POST rotate without the secret", await api.req("POST", `${E(one)}/rotate`, {}, noSecret));
    row("GET keys (after the edits and the rotation)", await api.get(K));
    for (const [method, p] of [["POST", K], ["POST", E(one)], ["POST", `${E(one)}/rotate`], ["DELETE", E(one)]]) {
      for (const [label, body, headers] of [["malformed JSON", "{nope", json], ["empty JSON body", "", json], ["text/xml", "<a/>", { "content-type": "text/xml" }]]) {
        await rawRow(`${method} ${p.replace(one, "<key>")}, ${label}`, method, p, { headers, body });
      }
    }
    row("GET keys (after the bad bodies)", await api.get(K));
    for (const literal of ["1e400", "-1e400"]) {
      for (const field of ["maxConcurrentRuns", "dailyTokenCap", "dailySpendCap"]) {
        await rawRow(`POST edit, cap ${field} ${literal}`, "POST", E(one), { headers: json, body: `{"caps":{"${field}":${literal}}}` });
      }
      await rawRow(`POST key, name ${literal}`, "POST", K, { headers: json, body: `{"name":${literal}}` });
    }
    await rawRow("POST key, name [1e400,2]", "POST", K, { headers: json, body: '{"name":[1e400,2]}' });
    for (const id of created.slice(-3)) await api.del(E(id));
    row("DELETE key without the secret", await api.req("DELETE", E(one), undefined, noSecret));
    row("DELETE key", await api.del(E(one)));
    row("DELETE key again", await api.del(E(one)));
    row("DELETE unknown key", await api.del(E(GHOST)));
    row("POST rotate a deleted key", await api.post(`${E(one)}/rotate`));
    row("GET keys (after the delete)", await api.get(K));
    // Card eb30b066: a literal too large for a double is Infinity to the reference, so the caps refuse it; a name of it is the text "Infinity".
    for (const literal of ["1e400", "-1e400"]) {
      for (const field of ["maxConcurrentRuns", "dailyTokenCap", "dailySpendCap"]) {
        await rawRow(`POST key, cap ${field} ${literal}`, "POST", K, { headers: json, body: `{"caps":{"${field}":${literal}}}` });
      }
    }
  } finally {
    await d.stop();
  }
  return rows;
}

const referenceCmd = defaultDaemonCommand();
console.log(`reference argv: ${JSON.stringify(referenceCmd.map((a) => path.basename(a)))}
candidate argv: ${JSON.stringify(candidateCmd.map((a) => path.basename(a)))}`);
const expectedDiff = (row) => row[0].startsWith("EXPECTED-DIFF");
const [referenceAll, candidateAll] = [await drive(referenceCmd), await drive(candidateCmd)];
const [reference, candidate] = [referenceAll, candidateAll].map((rows) => rows.filter((row) => !expectedDiff(row)));
const [referenceDiff, candidateDiff] = [referenceAll, candidateAll].map((rows) => rows.filter(expectedDiff));
if (process.argv.includes("--perturb-body")) candidate[3][1] += " perturbed";
const stillDifferent = referenceDiff.every((row, n) => row[0] !== candidateDiff[n]?.[0] || row[1] !== candidateDiff[n]?.[1]);
console.log(`EXPECTED-DIFF rows (card eb30b066): ${referenceDiff.length}, each differs: ${stillDifferent}`);
for (const [n, row] of referenceDiff.entries()) console.log(`  reference ${row[0]} ${row[1]}\n  candidate ${candidateDiff[n]?.[0]} ${candidateDiff[n]?.[1]}`);
if (!stillDifferent) {
  console.log("an EXPECTED-DIFF row came out equal (or missing): the deviation it marked is gone, so make it an ordinary row");
  process.exit(1);
}
const result = compareRaw(reference, candidate);
console.log(result.report.join("\n"));
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB with planted agents): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
