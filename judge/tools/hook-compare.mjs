// Drives the reference TS daemon and a candidate daemon with the same hook-route and fleet-route requests that need no live session, and diffs status,
// content type and body text. Usage: node judge/tools/hook-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>"
// Exit 0: every case agrees; 1: a difference; 2: harness error. Each daemon runs in its own hermetic LOOM_HOME (never a real ~/.loom).
import net from "node:net";
import { DaemonProcess, parseCommand, tempDir } from "../lib/daemon.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { value: ["--candidate"], usage: 'usage: node judge/tools/hook-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>"' });
const at = process.argv.indexOf("--candidate");
if (at < 0 || !process.argv[at + 1]) { console.error("--candidate is required"); process.exit(2); }

const LIMIT = 1024 * 1024;
const hook = JSON.stringify({ sessionId: "no-such-session", token: "t", hook: { hook_event_name: "Stop" } });
const bytes = (s) => new TextEncoder().encode(s);
const JSON_CT = { "content-type": "application/json" };

const cases = [
  ["POST hook, invalid JSON", "POST", "/internal/hook", JSON_CT, "{not json"],
  ["POST hook, empty JSON body", "POST", "/internal/hook", JSON_CT, ""],
  ["POST hook, __proto__ key", "POST", "/internal/hook", JSON_CT, '{"__proto__":{"x":1}}'],
  ["POST hook, nested __proto__ key", "POST", "/internal/hook", JSON_CT, '{"a":{"__proto__":1}}'],
  ["POST hook, constructor.prototype key", "POST", "/internal/hook", JSON_CT, '{"hook":{"tool_input":{"constructor":{"prototype":1}}}}'],
  ["POST hook, \\u-escaped __proto__ key", "POST", "/internal/hook", JSON_CT, '{"\\u005f_proto__":1}'],
  ["POST hook, __proto__ as a value", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"hook_event_name":"UserPromptSubmit","prompt":"__proto__"}}'],
  ["POST hook, __proto__ as a tool pattern", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"hook_event_name":"PreToolUse","tool_name":"Grep","tool_input":{"pattern":"__proto__"}}}'],
  ["POST hook, constructor without prototype", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"constructor":{"x":1}}}'],
  ["POST hook, lone high surrogate escape", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"prompt":"half \\ud83d"}}'],
  ["POST hook, lone low surrogate escape", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"prompt":"half \\ude00"}}'],
  ["POST hook, escaped backslash before u", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"prompt":"\\\\ud83d"}}'],
  ["POST hook, leading byte order mark", "POST", "/internal/hook", JSON_CT, bytes(String.fromCharCode(0xfeff) + hook)],
  ["POST hook, invalid UTF-8", "POST", "/internal/hook", JSON_CT, new Uint8Array([...bytes('{"sessionId":"s","token":"t","hook":{"p":"'), 0xff, ...bytes('"}}')])],
  ["POST hook, malformed number past a double (empty fraction)", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"n":1.e400}}'],
  ["POST hook, malformed number past a double (leading zero)", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"n":01e400}}'],
  ["POST hook, malformed number past a double (no integer part)", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"n":-.5e400}}'],
  ["POST hook, lone surrogate escape in a key", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"a\\ud83db":1}}'],
  ["POST hook, number past a double", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s","token":"t","hook":{"n":1e400}}'],
  ["POST hook, nesting 200 deep", "POST", "/internal/hook", JSON_CT, `{"sessionId":"s","token":"t","hook":${"[".repeat(200)}${"]".repeat(200)}}`],
  ["POST hook, text/plain", "POST", "/internal/hook", { "content-type": "text/plain" }, hook],
  ["POST hook, no content type, a body", "POST", "/internal/hook", {}, bytes(hook)],
  ["POST hook, no content type, no body", "POST", "/internal/hook", {}, undefined],
  ["POST hook, application/xml", "POST", "/internal/hook", { "content-type": "application/xml" }, hook],
  ["POST hook, invalid content type", "POST", "/internal/hook", { "content-type": "not a type" }, hook],
  ["POST hook, null", "POST", "/internal/hook", JSON_CT, "null"],
  ["POST hook, empty object", "POST", "/internal/hook", JSON_CT, "{}"],
  ["POST hook, session only", "POST", "/internal/hook", JSON_CT, '{"sessionId":"s"}'],
  ["POST hook, unknown session", "POST", "/internal/hook", JSON_CT, hook],
  ["POST hook, unknown session, charset parameter", "POST", "/internal/hook", { "content-type": "application/json; charset=utf-8" }, hook],
  ["POST hook, just under the limit", "POST", "/internal/hook", JSON_CT, JSON.stringify({ sessionId: "s", token: "t", hook: { a: 1 }, pad: "x".repeat(LIMIT - 200) })],
  ["POST hook, over the limit", "POST", "/internal/hook", JSON_CT, JSON.stringify({ pad: "x".repeat(LIMIT) })],
  ["GET hook", "GET", "/internal/hook", {}, undefined],
  ["GET fleet, no upgrade", "GET", "/ws/fleet", {}, undefined],
  ["HEAD fleet, no upgrade", "HEAD", "/ws/fleet", {}, undefined],
];

const KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const UPGRADE = { connection: "Upgrade", upgrade: "websocket" };
const rawCases = [
  ["upgrade, no key", { ...UPGRADE, "sec-websocket-version": "13" }],
  ["upgrade, malformed key", { ...UPGRADE, "sec-websocket-version": "13", "sec-websocket-key": "short" }],
  ["upgrade, no version", { ...UPGRADE, "sec-websocket-key": KEY }],
  ["upgrade, unsupported version", { ...UPGRADE, "sec-websocket-key": KEY, "sec-websocket-version": "12" }],
  ["upgrade header without a connection upgrade", { connection: "close", upgrade: "websocket", "sec-websocket-key": KEY, "sec-websocket-version": "13" }],
  ["connection upgrade without the websocket upgrade header", { connection: "Upgrade", "sec-websocket-key": KEY, "sec-websocket-version": "13" }],
  ["connection upgrade with another upgrade header", { connection: "Upgrade", upgrade: "h2c", "sec-websocket-key": KEY, "sec-websocket-version": "13" }],
  ["upgrade, version 8", { ...UPGRADE, "sec-websocket-key": KEY, "sec-websocket-version": "8" }],
];

// Cases where the candidate differs from the reference on purpose, each named in docs/cutover-notes.md. A listed case that now agrees fails the run, so the list cannot rot.
const KNOWN_DEVIATIONS = new Set(["POST hook, nesting 200 deep", "upgrade, version 8"]);
const connection = (value) => (value === "close" ? "close" : "-");

/** A request written to the socket as is, so headers `fetch` forbids can be sent. Answers the status line, two headers and the body text. */
function raw(base, headers) {
  const { hostname, port } = new URL(base);
  const request = `GET /ws/fleet HTTP/1.1\r\nhost: ${hostname}:${port}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: hostname, port: Number(port) }, () => socket.write(request));
    let text = "";
    const done = () => {
      socket.destroy();
      const [head, ...rest] = text.split("\r\n\r\n");
      const lines = head.split("\r\n");
      const header = (name) => lines.find((l) => l.toLowerCase().startsWith(`${name}:`))?.split(":").slice(1).join(":").trim() ?? "-";
      resolve(`${lines[0]} | ${header("content-type")} | ${connection(header("connection"))} | ${header("sec-websocket-version")} | ${JSON.stringify(rest.join("\r\n\r\n"))}`);
    };
    socket.setTimeout(3000, done);
    socket.on("data", (d) => { text += d; });
    socket.on("end", done);
    socket.on("error", reject);
  });
}

async function drive(cmd) {
  const d = new DaemonProcess();
  if (cmd) d.cmd = cmd;
  d.root = tempDir("lj-");
  d.extraEnv.LOOM_TEST = "1";
  await d.start();
  try {
    const out = [];
    for (const [name, method, path, headers, body] of cases) {
      const r = await fetch(`${d.base}${path}`, { method, headers, body });
      out.push([name, `${r.status} | ${r.headers.get("content-type") ?? "-"} | ${connection(r.headers.get("connection"))} | ${JSON.stringify(await r.text())}`]);
    }
    for (const [name, headers] of rawCases) out.push([name, await raw(d.base, headers)]);
    return out;
  } finally {
    await d.stop();
  }
}

let reference, candidate;
try {
  reference = await drive(null);
  candidate = await drive(parseCommand(process.argv[at + 1]));
} catch (e) {
  console.error(`hook-compare: ${e.stack ?? e}`);
  process.exit(2);
}
let differ = 0;
let known = 0;
for (const [i, [name, ref]] of reference.entries()) {
  const same = ref === candidate[i][1];
  const expected = KNOWN_DEVIATIONS.has(name);
  if (same === expected) differ++;
  else if (expected) known++;
  const label = same ? (expected ? "STALE " : "EQUAL ") : expected ? "KNOWN " : "DIFFER";
  console.log(`${label}  ${name}\n        reference: ${ref}${same ? "" : `\n        candidate: ${candidate[i][1]}`}`);
}
console.log(`hook-compare: ${reference.length - differ - known} of ${reference.length} cases agree, ${known} known deviations, ${differ} unexpected`);
process.exit(differ ? 1 : 0);
