// Card ff6a862a: the api-key and bearer connection routes driven against the reference TS daemon and a candidate over the same slice fixture, compared on the raw
// response text (key order, formatting). Folded: the ids of created connections and `createdAt` stamps made after the daemon started.
// EXPECTED-DIFF rows (a self-check kept for the next known deviation; there are none now, card eb30b066 made the `1e400` rows ordinary ones): a row named
// `EXPECTED-DIFF ...` is taken out of the raw comparison and must DIFFER between the two daemons; if it comes out equal the run exits 1.
// NOT compared, by design: a store or key-file fault (the candidate answers a fixed 500 where the reference answers its error text, cutover-notes), and the
// autoProvisioned=true flag (it needs a credential question row; the route tests pin it).
// Usage: node judge/runs/ff6a862a/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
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
const { alphaProjectId: ALPHA } = ids;

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), path.join(d.root, "h", "loom.db"));
  await d.start();
  const started = new Date().toISOString();
  const created = [];
  const rows = [];
  const fold = (text) => {
    let out = text.split(d.root).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<conn${n}>`); });
    return out.replace(/"createdAt":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g, (m, t) => (t >= started ? `"createdAt":"<now>"` : m));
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
    const noToken = { auth: false };
    const C = "/api/connections";
    const GHOST = "00000000-0000-4000-8000-000000000000";
    const good = (name, extra = {}) => ({ name, host: "api.example.com", authScheme: "api-key", secret: "s3cret", ...extra });

    row("GET connections (empty)", await api.get(C));
    for (const [label, body] of [
      ["non-string fields", { name: 1, host: "h", secret: "s", authScheme: "api-key" }],
      ["unknown scheme", good("a", { authScheme: "oauth2" })],
      ["ssh scheme", good("a", { authScheme: "ssh" })],
      ["unknown project", good("a", { projectId: GHOST })],
      ["project not a string", good("a", { projectId: 5 })],
      ["blank name", good("  ")],
      ["long name", good("n".repeat(201))],
      ["header on bearer", good("a", { authScheme: "bearer", apiKeyHeader: "X-Key" })],
      ["forbidden header", good("a", { apiKeyHeader: "Authorization" })],
      ["forbidden prefix", good("a", { apiKeyHeader: "Proxy-Thing" })],
      ["header not a string", good("a", { apiKeyHeader: 5 })],
      ["bad header chars", good("a", { apiKeyHeader: "X Key" })],
      ["plain flag not a boolean", good("a", { allowPlainHttp: "yes" })],
      ["url host", good("a", { host: "https://api.example.com" })],
      ["host with a path", good("a", { host: "api.example.com/x" })],
      ["host with :443", good("a", { host: "api.example.com:443" })],
      ["host with a bad port", good("a", { host: "api.example.com:99999" })],
      ["unbracketed v6", good("a", { host: "fd00::1" })],
      ["uppercase host", good("a", { host: "API.example.com" })],
      ["non-ascii host", good("a", { host: "bücher.example" })],
      ["blank secret", good("a", { secret: " " })],
      ["long secret", good("a", { secret: "s".repeat(8193) })],
      ["plain http, public ip", good("a", { host: "8.8.8.8", allowPlainHttp: true })],
      ["plain http, own port", good("a", { host: `127.0.0.1:${d.port}`, allowPlainHttp: true })],
      ["plain http, :80", good("a", { host: "192.168.1.5:80", allowPlainHttp: true })],
    ]) row(`POST refused: ${label}`, await api.post(C, body));
    row("GET connections (nothing stored by the refusals)", await api.get(C));
    row("POST api-key, trimmed fields and a header", await api.post(C, { name: " gh ", host: " api.github.com ", authScheme: "api-key", secret: " tok ", apiKeyHeader: " X-Api-Key " }));
    row("POST bearer", await api.post(C, good("bearer-one", { authScheme: "bearer", host: "svc.example.com:8443" })));
    row("POST api-key scoped to a project", await api.post(C, good("scoped", { projectId: ALPHA })));
    row("POST api-key, project null and a blank header", await api.post(C, good("global", { projectId: null, apiKeyHeader: "  " })));
    row("POST plain http on a LAN address", await api.post(C, good("lan", { host: "192.168.1.5:8080", allowPlainHttp: true })));
    row("POST duplicate name", await api.post(C, good("gh")));
    row("GET connections (all created)", await api.get(C));
    row("GET connections without the token (reads are open on loopback)", await api.req("GET", C, undefined, noToken));
    await rawRow("HEAD connections", "HEAD", C);

    const [gh, bearer, scoped, , lan] = created;
    const E = (id) => `${C}/${id}`;
    row("PATCH unknown connection", await api.patch(E(GHOST), { name: "x" }));
    for (const [label, body] of [
      ["blank name", { name: " " }], ["name not a string", { name: 5 }], ["duplicate name", { name: "bearer-one" }],
      ["unknown scheme", { authScheme: "ssh" }], ["plain flag not a boolean", { allowPlainHttp: 1 }],
      ["secret not a string", { secret: 5 }], ["secret too long", { secret: "s".repeat(8193) }],
      ["host with a scheme", { host: "https://x.example.com" }], ["host not a string", { host: 5 }], ["blank host", { host: " " }],
      ["forbidden header", { apiKeyHeader: "Host" }], ["header not a string", { apiKeyHeader: 5 }],
      ["immutable provider", { provider: "github" }], ["immutable clientId", { clientId: "x" }], ["unknown key", { flavour: 1 }],
      ["another project's id", { projectId: ALPHA }], ["plain http on a public host", { allowPlainHttp: true, host: "8.8.8.8" }],
      ["header on a bearer", { authScheme: "bearer", apiKeyHeader: "X-Key" }],
    ]) row(`PATCH refused: ${label}`, await api.patch(E(gh), body));
    row("PATCH scoped, own project id echoed", await api.patch(E(scoped), { projectId: ALPHA, name: "scoped2" }));
    row("PATCH scoped, null project id", await api.patch(E(scoped), { projectId: null }));
    row("PATCH empty patch", await api.patch(E(gh), {}));
    row("PATCH repeating the stored values", await api.patch(E(gh), { name: "gh", host: "api.github.com", allowPlainHttp: false, secret: "  ", apiKeyHeader: "X-Api-Key" }));
    row("PATCH rename and host", await api.patch(E(gh), { name: "gh2", host: "api.example.org" }));
    row("PATCH secret only", await api.patch(E(gh), { secret: "fresh" }));
    row("PATCH swap to bearer drops the header", await api.patch(E(gh), { authScheme: "bearer" }));
    row("PATCH swap back and set a header", await api.patch(E(gh), { authScheme: "api-key", apiKeyHeader: "X-Other" }));
    row("PATCH clear the header", await api.patch(E(gh), { apiKeyHeader: null }));
    row("PATCH plain http on, valid LAN host", await api.patch(E(bearer), { allowPlainHttp: true, host: "10.0.0.7:9000" }));
    row("PATCH plain http off, stored host kept (refused: not https-valid)", await api.patch(E(lan), { allowPlainHttp: false }));
    row("PATCH rename onto a name held by itself", await api.patch(E(lan), { name: "lan" }));
    row("PATCH without the token", await api.req("PATCH", E(gh), { name: "x" }, noToken));
    row("GET connections (after the edits)", await api.get(C));
    // Card eb30b066: a literal too large for a double is Infinity to the reference: a number, so neither a null (none, clear) nor a string.
    for (const literal of ["1e400", "-1e400"]) {
      for (const member of ["projectId", "apiKeyHeader"]) {
        await rawRow(`POST connection, ${member} ${literal}`, "POST", C, { headers: json, body: JSON.stringify(good("big")).replace(/}$/, `,"${member}":${literal}}`) });
      }
      await rawRow(`PATCH connection, apiKeyHeader ${literal}`, "PATCH", E(gh), { headers: json, body: `{"apiKeyHeader":${literal}}` });
    }
    row("GET connections (after the 1e400 rows)", await api.get(C));
    for (const [method, p] of [["POST", C], ["PATCH", E(gh)], ["DELETE", E(gh)]]) {
      for (const [label, body, headers] of [["malformed JSON", "{nope", json], ["empty JSON body", "", json], ["text/xml", "<a/>", { "content-type": "text/xml" }], ["array body", "[1]", json]]) {
        await rawRow(`${method} ${p.replace(gh, "<conn>")}, ${label}`, method, p, { headers, body });
      }
    }
    row("DELETE without the token", await api.req("DELETE", E(gh), undefined, noToken));
    row("DELETE connection", await api.del(E(gh)));
    row("DELETE connection again", await api.del(E(gh)));
    row("DELETE unknown connection", await api.del(E(GHOST)));
    row("GET connections (after the delete)", await api.get(C));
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
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
