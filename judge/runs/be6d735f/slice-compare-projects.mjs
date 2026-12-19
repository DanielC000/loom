// Card be6d735f: the session-free project list, archive, restore, purge, link and vault-reader calls, driven against the reference TS daemon and a
// candidate over the same slice fixture, compared on the raw response text (key order, formatting) with only ids, timestamps and the daemon's own paths folded.
// PLANTED: before each daemon starts, the second fixture project's vault_path is pointed at a vault directory this script builds under the daemon's temp root.
// Usage: node judge/runs/be6d735f/slice-compare-projects.mjs --candidate "<JUDGE_DAEMON_CMD form>"
// NOT compared, by design (cutover-notes): a repeated `path` query value (the reference throws and answers 500, Rust refuses with 400) and the vault WRITE verbs (P8-9).
// The reference always runs `defaultDaemonCommand()` (the frozen TS daemon), never `daemonCommand()`: a JUDGE_DAEMON_CMD in the environment must not turn this into a self-compare. Both argv are printed.
// `--perturb-body` changes ONE candidate row's body (same status) and must exit 1: the control that the compare can fail on a body alone.
// Exit 0: every row RAW-EQUAL (status, body and the vault headers); 1: a difference; 2: harness error.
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
const GHOST = "00000000-0000-4000-8000-000000000000";
const HEADERS = ["content-type", "content-length", "x-content-type-options", "content-security-policy", "content-disposition", "vary"];

function plantVault(root) {
  const vault = path.join(root, "vault");
  fs.mkdirSync(path.join(vault, "sub", "inner"), { recursive: true });
  for (const d of [".git", ".obsidian", "node_modules"]) { fs.mkdirSync(path.join(vault, d)); fs.writeFileSync(path.join(vault, d, "x.md"), "x"); }
  fs.writeFileSync(path.join(vault, "note.md"), "# note\né中\n");
  fs.writeFileSync(path.join(vault, "sub", "deep.txt"), "deep");
  fs.writeFileSync(path.join(vault, "sub", "inner", "a.json"), '{"a":1}');
  for (const [name, body] of [["pic.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>"], ["doc.pdf", "%PDF-1.4"], ["img.png", "PNGDATA"], ["page.html", "<h1>x</h1>"], ["blob.bin", "BIN"], ["UPPER.MD", "up"]]) fs.writeFileSync(path.join(vault, name), body);
  fs.writeFileSync(path.join(root, "outside.txt"), "outside secret");
  fs.mkdirSync(path.join(root, "outside-dir"));
  fs.writeFileSync(path.join(root, "outside-dir", "secret.txt"), "dir secret");
  fs.mkdirSync(path.join(root, "vault-x"));
  fs.writeFileSync(path.join(root, "vault-x", "secret.txt"), "sibling secret");
  fs.symlinkSync(path.join(root, "outside-dir"), path.join(vault, "escape-dir"), "dir");
  fs.symlinkSync(path.join(root, "outside.txt"), path.join(vault, "escape-file.txt"));
  fs.symlinkSync(path.join(vault, "sub"), path.join(vault, "inside-dir"), "dir");
  const huge = fs.openSync(path.join(vault, "huge.bin"), "w"); fs.ftruncateSync(huge, 50 * 1024 * 1024 + 1); fs.closeSync(huge);
  const edge = fs.openSync(path.join(vault, "edge.bin"), "w"); fs.ftruncateSync(edge, 50 * 1024 * 1024); fs.closeSync(edge);
  return vault;
}

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  const dbPath = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), dbPath);
  const vault = plantVault(d.root);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE projects SET vault_path = ? WHERE id = ?").run(vault, BETA);
  const reservedId = db.prepare("SELECT id FROM projects WHERE reserved = 1").get()?.id;
  if (!reservedId) throw new Error("the fixture has no reserved project");
  db.close();
  await d.start();
  const rows = [];
  const fold = (text) => text.split(d.root).join("<root>").split(JSON.stringify(d.root).slice(1, -1)).join("<root>").replace(/"backup":"[^"]*"/g, '"backup":"<snapshot>"');
  try {
    const api = new Api(d);
    const row = (name, r) => rows.push([`${name} -> ${r.status}`, fold(r.text)]);
    const as = (headers) => ({ headers, auth: false });
    const secret = { authorization: `Bearer ${d.token}` };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { ...secret, ...headers }, body });
      rows.push([`${name} -> ${res.status}`, fold(await res.text())]);
    };
    const headRow = async (name, method, p, extra = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { ...secret, ...extra } });
      const text = await res.text();
      rows.push([`${name} -> ${res.status}`, fold(HEADERS.map((h) => `${h}: ${res.headers.get(h) ?? "-"}`).join("\n") + (method === "GET" ? `\nbody: ${text.length > 200 ? `${text.length} chars` : text}` : `\nbody: ${text.length} chars`))]);
    };
    const json = { "content-type": "application/json" };

    row("GET projects", await api.get("/api/projects"));
    row("GET projects archived (none)", await api.get("/api/projects/archived"));
    rows.push(["HEAD projects", String((await fetch(`${d.base}/api/projects`, { method: "HEAD", headers: secret })).status)]);
    row("GET project-links (fresh)", await api.get("/api/project-links"));

    row("POST link, A and B", await api.post("/api/project-links", { projectA: BETA, projectB: ALPHA }));
    row("POST link again, same order", await api.post("/api/project-links", { projectA: BETA, projectB: ALPHA }));
    row("POST link again, reversed", await api.post("/api/project-links", { projectA: ALPHA, projectB: BETA }));
    row("POST link, self", await api.post("/api/project-links", { projectA: ALPHA, projectB: ALPHA }));
    row("POST link, unknown A", await api.post("/api/project-links", { projectA: GHOST, projectB: ALPHA }));
    row("POST link, unknown B", await api.post("/api/project-links", { projectA: ALPHA, projectB: GHOST }));
    row("POST link, both unknown and equal", await api.post("/api/project-links", { projectA: GHOST, projectB: GHOST }));
    row("POST link, empty strings", await api.post("/api/project-links", { projectA: "", projectB: ALPHA }));
    row("POST link, empty both", await api.post("/api/project-links", { projectA: "", projectB: "" }));
    row("POST link, number", await api.post("/api/project-links", { projectA: 5, projectB: ALPHA }));
    row("POST link, missing B", await api.post("/api/project-links", { projectA: ALPHA }));
    row("POST link, empty object", await api.post("/api/project-links", {}));
    row("POST link, no secret", await api.req("POST", "/api/project-links", { projectA: ALPHA, projectB: BETA }, as({})));
    for (const [label, body] of [["[1]", "[1]"], ['"x"', '"x"'], ["null", "null"], ["an empty body", ""], ["malformed JSON", "{nope"]]) await rawRow(`POST link, body ${label}`, "POST", "/api/project-links", { headers: json, body });
    await rawRow("POST link, text/plain", "POST", "/api/project-links", { headers: { "content-type": "text/plain" }, body: "x" });
    const links = (await api.get("/api/project-links")).json;
    row("GET project-links", await api.get("/api/project-links"));
    row("DELETE link", await api.del(`/api/project-links/${(links[0]?.id ?? "none")}`));
    row("DELETE link again", await api.del(`/api/project-links/${(links[0]?.id ?? "none")}`));
    for (const [label, body, type] of [["malformed JSON", "{nope", "application/json"], ["an empty JSON body", "", "application/json"], ["text/xml", "<a/>", "text/xml"]]) {
      const h = { "content-type": type };
      await rawRow(`DELETE link, ${label}`, "DELETE", "/api/project-links/nope", { headers: h, body });
      await rawRow(`DELETE project, ${label}`, "DELETE", `/api/projects/${BETA}`, { headers: h, body });
      await rawRow(`POST restore, ${label}`, "POST", `/api/projects/${BETA}/restore`, { headers: h, body });
      await rawRow(`DELETE permanent, ${label}`, "DELETE", `/api/projects/${BETA}/permanent`, { headers: h, body });
    }
    row("DELETE link unknown", await api.del("/api/project-links/nope"));
    row("DELETE link, no secret", await api.req("DELETE", "/api/project-links/nope", undefined, as({})));
    row("GET project-links (after)", await api.get("/api/project-links"));

    row("DELETE project unknown", await api.del(`/api/projects/${GHOST}`));
    row("DELETE project reserved", await api.del(`/api/projects/${reservedId}`));
    row("DELETE project, no secret", await api.req("DELETE", `/api/projects/${BETA}`, undefined, as({})));
    row("POST restore unknown", await api.post(`/api/projects/${GHOST}/restore`, {}));
    row("GET purge-preview unknown", await api.get(`/api/projects/${GHOST}/purge-preview`));
    row("GET purge-preview reserved", await api.get(`/api/projects/${reservedId}/purge-preview`));
    row("GET purge-preview, not archived", await api.get(`/api/projects/${BETA}/purge-preview`));
    row("POST purge, not archived", await api.post(`/api/projects/${BETA}/purge`, { confirmName: "beta" }));
    row("DELETE permanent unknown", await api.del(`/api/projects/${GHOST}/permanent`));
    row("DELETE permanent reserved", await api.del(`/api/projects/${reservedId}/permanent`));
    row("POST purge reserved", await api.post(`/api/projects/${reservedId}/purge`, { confirmName: "x" }));
    row("DELETE project alpha (fixture sessions)", await api.del(`/api/projects/${ALPHA}`));
    row("DELETE permanent alpha (fixture sessions)", await api.del(`/api/projects/${ALPHA}/permanent`));

    // the vault reader, on the planted vault of the second project
    const v = `/api/projects/${BETA}/vault`;
    const q = (rel) => `${v}/file?path=${encodeURIComponent(rel)}`;
    const r = (rel) => `${v}/raw?path=${encodeURIComponent(rel)}`;
    row("GET vault tree", await api.get(v));
    row("GET vault tree, unknown project", await api.get(`/api/projects/${GHOST}/vault`));
    row("GET vault file, unknown project", await api.get(`/api/projects/${GHOST}/vault/file?path=a`));
    row("GET vault raw, unknown project", await api.get(`/api/projects/${GHOST}/vault/raw?path=a`));
    row("GET vault file", await api.get(q("note.md")));
    row("GET vault file, nested", await api.get(q("sub/inner/a.json")));
    row("GET vault file, dot segments", await api.get(q("sub/./../note.md")));
    row("GET vault file, missing", await api.get(q("nope.md")));
    row("GET vault file, a directory", await api.get(q("sub")));
    row("GET vault file, empty path", await api.get(q("")));
    row("GET vault file, no path", await api.get(`${v}/file`));
    for (const [label, rel] of [["parent", "../outside.txt"], ["deep parent", "sub/../../outside.txt"], ["sibling prefix", "../vault-x/secret.txt"], ["out and back in", "../vault/note.md"], ["deep out and back in", "sub/../../vault/note.md"], ["two parents", "../../x"], ["absolute", path.join(d.root, "outside.txt")], ["dir link out", "escape-dir/secret.txt"], ["file link out", "escape-file.txt"]]) {
      row(`GET vault file, ${label}`, await api.get(q(rel)));
      row(`GET vault raw, ${label}`, await api.get(r(rel)));
    }
    row("GET vault file, link inside the vault", await api.get(q("inside-dir/deep.txt")));
    row("GET vault raw, no path", await api.get(`${v}/raw`));
    row("GET vault raw, empty path", await api.get(r("")));
    row("GET vault raw, a directory", await api.get(r("sub")));
    row("GET vault raw, missing", await api.get(r("nope.png")));
    for (const name of ["note.md", "pic.svg", "doc.pdf", "img.png", "page.html", "blob.bin", "sub/inner/a.json", "huge.bin", "edge.bin"]) {
      await headRow(`GET vault raw ${name}`, "GET", r(name));
      await headRow(`HEAD vault raw ${name}`, "HEAD", r(name));
    }
    await headRow("GET vault raw pdf as a document", "GET", r("doc.pdf"), { "sec-fetch-dest": "document" });
    await headRow("GET vault raw pdf as an object", "GET", r("doc.pdf"), { "sec-fetch-dest": "object" });
    await headRow("HEAD vault raw missing", "HEAD", r("nope.png"));
    await headRow("HEAD vault raw traversal", "HEAD", r("../outside.txt"));
    row("GET vault raw UPPER.MD in another case", await api.get(r("upper.md")));
    rows.push(["vault tree, no secret", String((await fetch(`${d.base}${v}`)).status)]);

    row("GET projects archived", await api.get("/api/projects/archived"));
    row("DELETE project beta (archive)", await api.del(`/api/projects/${BETA}`));
    row("DELETE project beta again", await api.del(`/api/projects/${BETA}`));
    row("GET projects (after archive)", await api.get("/api/projects"));
    row("GET projects archived (after archive)", await api.get("/api/projects/archived"));
    row("POST restore beta", await api.post(`/api/projects/${BETA}/restore`, {}));
    row("POST restore beta again", await api.post(`/api/projects/${BETA}/restore`, {}));
    row("GET projects archived (after restore)", await api.get("/api/projects/archived"));
    row("DELETE project beta (archive, 2)", await api.del(`/api/projects/${BETA}`));
    row("GET purge-preview", await api.get(`/api/projects/${BETA}/purge-preview`));
    row("GET purge-preview, no secret", await api.req("GET", `/api/projects/${BETA}/purge-preview`, undefined, as({})));
    const name = (await api.get("/api/projects/archived")).json.find((p) => p.id === BETA).name;
    row("POST purge, no body", await api.req("POST", `/api/projects/${BETA}/purge`, undefined));
    row("POST purge, wrong name", await api.post(`/api/projects/${BETA}/purge`, { confirmName: "nope" }));
    row("POST purge, name with a trailing space", await api.post(`/api/projects/${BETA}/purge`, { confirmName: `${name} ` }));
    row("POST purge, name in another case", await api.post(`/api/projects/${BETA}/purge`, { confirmName: name.toUpperCase() }));
    row("POST purge, name a number", await api.post(`/api/projects/${BETA}/purge`, { confirmName: 5 }));
    row("POST purge, name null", await api.post(`/api/projects/${BETA}/purge`, { confirmName: null }));
    row("POST purge, empty object", await api.post(`/api/projects/${BETA}/purge`, {}));
    for (const [label, body] of [["[1]", "[1]"], ["null", "null"], ["malformed JSON", "{nope"]]) await rawRow(`POST purge, body ${label}`, "POST", `/api/projects/${BETA}/purge`, { headers: json, body });
    row("POST purge, no secret", await api.req("POST", `/api/projects/${BETA}/purge`, { confirmName: name }, as({})));
    row("POST purge", await api.post(`/api/projects/${BETA}/purge`, { confirmName: name }));
    row("GET purge-preview (after)", await api.get(`/api/projects/${BETA}/purge-preview`));
    row("POST purge again", await api.post(`/api/projects/${BETA}/purge`, { confirmName: name }));
    row("DELETE permanent (after purge)", await api.del(`/api/projects/${BETA}/permanent`));
    row("GET projects (after purge)", await api.get("/api/projects"));
    row("GET projects archived (after purge)", await api.get("/api/projects/archived"));
    row("GET project-links (after purge)", await api.get("/api/project-links"));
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
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
