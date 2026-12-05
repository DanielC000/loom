// Card 37730ff8: the session-free gateway-token calls, driven against the reference TS daemon and a candidate over the same slice fixture,
// compared on the raw response text (key order, formatting) with only ids, timestamps and the minted secret folded.
// Usage: node judge/runs/37730ff8-a2/slice-compare-gateway-tokens.mjs --candidate "<JUDGE_DAEMON_CMD form>"
// Exit 0: every row RAW-EQUAL (status and body); 1: a difference; 2: harness error.
import fs from "node:fs";
import path from "node:path";
import { DaemonProcess, JUDGE_ROOT, parseCommand, tempDir } from "../../lib/daemon.mjs";
import { Api } from "../../lib/client.mjs";
import { compareRaw, rawText } from "../../lib/raw-compare.mjs";

const i = process.argv.indexOf("--candidate");
if (i < 0 || !process.argv[i + 1]) { console.error("--candidate is required"); process.exit(2); }
const candidateCmd = parseCommand(process.argv[i + 1]);
const fixture = path.join(JUDGE_ROOT, "fixtures", "slice", "loom.db");
const UNKNOWN = "no-such-token";
/** The minted secret differs per daemon by design; its token id is folded by the shared normaliser. */
const foldSecret = (text) => text.replace(/(lgw_[0-9a-f-]{36}\.)([A-Za-z0-9_-]+)/g, (_, head, secret) => `${head}<secret:${secret.length}>`);

async function drive(cmd) {
  const d = new DaemonProcess();
  if (cmd) d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  fs.copyFileSync(fixture, path.join(d.root, "h", "loom.db"));
  await d.start();
  const rows = [];
  try {
    const api = new Api(d);
    const row = (name, r) => rows.push([`${name} -> ${r.status}`, foldSecret(r.text)]);
    const as = (headers) => ({ headers, auth: false });
    row("GET list (fresh)", await api.get("/api/gateway-tokens"));
    const head = await fetch(`${d.base}/api/gateway-tokens`, { method: "HEAD" });
    rows.push(["HEAD list", String(head.status)]);
    row("POST create, name 5", await api.post("/api/gateway-tokens", { name: 5 }));
    row("POST create, name null", await api.post("/api/gateway-tokens", { name: null }));
    row("POST create, no secret", await api.req("POST", "/api/gateway-tokens", { name: "x" }, as({})));
    row("POST create, wrong secret", await api.req("POST", "/api/gateway-tokens", { name: "x" }, as({ authorization: "Bearer wrong" })));
    const made = await api.post("/api/gateway-tokens", { name: "slice-token" });
    row("POST create", made);
    const id = made.json.token.id;
    row("POST create, unnamed", await api.post("/api/gateway-tokens", {}));
    row("GET list", await api.get("/api/gateway-tokens"));
    row("POST edit, pause and rename", await api.post(`/api/gateway-tokens/${id}`, { status: "paused", name: "renamed" }));
    row("POST edit, unknown status", await api.post(`/api/gateway-tokens/${id}`, { status: "weird" }));
    row("POST edit, status null", await api.post(`/api/gateway-tokens/${id}`, { status: null }));
    row("POST edit, status Active", await api.post(`/api/gateway-tokens/${id}`, { status: "Active" }));
    row("POST edit, name 5", await api.post(`/api/gateway-tokens/${id}`, { name: 5 }));
    row("POST edit, empty body", await api.post(`/api/gateway-tokens/${id}`, {}));
    row("POST edit, unknown id", await api.post(`/api/gateway-tokens/${UNKNOWN}`, {}));
    row("POST edit, unknown id and bad status", await api.post(`/api/gateway-tokens/${UNKNOWN}`, { status: "weird" }));
    row("POST edit, no secret", await api.req("POST", `/api/gateway-tokens/${id}`, { status: "revoked" }, as({})));
    row("POST rotate", await api.post(`/api/gateway-tokens/${id}/rotate`, {}));
    row("POST rotate, unknown id", await api.post(`/api/gateway-tokens/${UNKNOWN}/rotate`, {}));
    row("POST edit, active again", await api.post(`/api/gateway-tokens/${id}`, { status: "active" }));
    row("POST edit, revoked", await api.post(`/api/gateway-tokens/${id}`, { status: "revoked" }));
    row("GET list (after the edits)", await api.get("/api/gateway-tokens"));
    row("DELETE, no secret", await api.req("DELETE", `/api/gateway-tokens/${id}`, undefined, as({})));
    row("DELETE", await api.del(`/api/gateway-tokens/${id}`));
    row("DELETE again", await api.del(`/api/gateway-tokens/${id}`));
    row("DELETE unknown id", await api.del(`/api/gateway-tokens/${UNKNOWN}`));
    row("GET list (after the delete)", await api.get("/api/gateway-tokens"));
    // bodies and credentials sent as raw bytes: what the body parser and the guard answer before a handler runs
    const secret = { authorization: `Bearer ${d.token}` };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers, body });
      rows.push([`${name} -> ${res.status}`, foldSecret(await res.text())]);
    };
    const json = { "content-type": "application/json", ...secret };
    for (const [verb, p] of [["POST", `/api/gateway-tokens/${UNKNOWN}`], ["POST", `/api/gateway-tokens/${UNKNOWN}/rotate`], ["DELETE", `/api/gateway-tokens/${UNKNOWN}`]]) {
      await rawRow(`${verb} ${p.split("/").slice(3).join("/")}, malformed JSON`, verb, p, { headers: json, body: "{nope" });
      await rawRow(`${verb} ${p.split("/").slice(3).join("/")}, text/plain`, verb, p, { headers: { "content-type": "text/plain", ...secret }, body: "x" });
      await rawRow(`${verb} ${p.split("/").slice(3).join("/")}, application/xml`, verb, p, { headers: { "content-type": "application/xml", ...secret }, body: "<a/>" });
    }
    await rawRow("DELETE, json content type and an empty body", "DELETE", `/api/gateway-tokens/${UNKNOWN}`, { headers: json });
    const target = (await api.post("/api/gateway-tokens", { name: "target" })).json.token.id;
    for (const [label, body] of [["[1]", "[1]"], ['"x"', '"x"'], ["null", "null"], ["an empty body", ""]]) {
      await rawRow(`POST create, body ${label}`, "POST", "/api/gateway-tokens", { headers: json, body });
      await rawRow(`POST edit, body ${label}`, "POST", `/api/gateway-tokens/${target}`, { headers: json, body });
    }
    await rawRow("POST edit, name null", "POST", `/api/gateway-tokens/${target}`, { headers: json, body: '{"name":null}' });
    await rawRow("POST create, escapes and non-ASCII in the name", "POST", "/api/gateway-tokens", { headers: json, body: JSON.stringify({ name: "q\"b\\n\n\té中😀</script>" }) });
    await rawRow("POST rotate, no secret", "POST", `/api/gateway-tokens/${target}/rotate`, { headers: { "content-type": "application/json" }, body: "{}" });
    const wrong = { "content-type": "application/json", authorization: "Bearer wrong" };
    await rawRow("POST edit, wrong secret", "POST", `/api/gateway-tokens/${target}`, { headers: wrong, body: '{"status":"revoked"}' });
    await rawRow("POST rotate, wrong secret", "POST", `/api/gateway-tokens/${target}/rotate`, { headers: wrong, body: "{}" });
    await rawRow("DELETE, wrong secret", "DELETE", `/api/gateway-tokens/${target}`, { headers: { authorization: "Bearer wrong" } });
    row("GET list (after the raw rows)", await api.get("/api/gateway-tokens"));
  } finally {
    await d.stop();
  }
  return rows;
}

const reference = await drive(null);
const candidate = await drive(candidateCmd);
const result = compareRaw(reference, candidate);
console.log(result.report.join("\n"));
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
