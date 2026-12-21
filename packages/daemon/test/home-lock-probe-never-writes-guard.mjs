// Card 35625b35 — source-text guard: the two probes that connect to the home-lock / start-guard pipe as a CLIENT
// (probeOwner in src/home-lock.ts, legacyGuardHeld in bin/lib/start-guard.mjs) must never WRITE to that socket.
// libuv opens a pipe client without SECURITY_SQOS_PRESENT; a pipe-name squatter can only impersonate a client that
// has sent it data, and home-lock-pipe-impersonation.mjs measured both probes as CANNOT_IMPERSONATE only because
// they never write. Record: docs/decisions/35625b35-home-lock-probes-never-write-to-the-pipe.md.
//
// Scans the COMMENT-STRIPPED body of each probe (a comment saying "never .write(" must not trip it). Banned in a
// body: `.write(`, `.writev(`, `.end(<any argument>)`, `.cork(`, `.uncork(`, `.pipe(`, `pipeline(`, and ANY use of
// the connected socket's variable other than the allowed forms below. The variable is discovered from the
// `<name> = net.connect(` declaration, never assumed.
//   ALLOWED uses of the socket variable: its declaration, and `<sock>.on(`, `<sock>.once(`, `<sock>.setEncoding(`,
//   `<sock>.destroy(`. Anything else (passing it to a function, aliasing it, any other method) is a violation.
// KNOWN BLIND SPOT: a write reached through a deeper helper or an alias that the allowed forms do not catch
// (e.g. an event listener whose callback receives the socket via a closure over something other than the variable,
// or a helper module the probe imports). The measurement test (home-lock-pipe-impersonation.mjs) is the behavioural
// backstop for those.
// Reads real src text (comment-stripped), so it is a member of CHANGED_TS_TEXT_SCANNER_REPO_PATHS.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./_strip-comments.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const ALLOWED_SOCKET_METHODS = ["on", "once", "setEncoding", "destroy"];

/** The text of `function <name>(` up to its column-0 closing brace, from comment-stripped source (null if absent). */
export function functionBody(strippedSource, name) {
  const m = new RegExp(`^(?:export\\s+)?function\\s+${name}\\s*\\(`, "m").exec(strippedSource);
  if (!m) return null;
  const rest = strippedSource.slice(m.index);
  const end = rest.search(/\r?\n\}/);
  return end < 0 ? null : rest.slice(0, end + 2);
}

/** Violations found in one probe body (an array of human-readable strings; empty = clean). */
export function violations(body) {
  const v = [];
  const conn = [...body.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*net\.connect\(/g)];
  if (conn.length !== 1) { v.push(`expected exactly one \`<name> = net.connect(\` declaration, found ${conn.length}`); return v; }
  const sock = conn[0][1];
  const banned = [
    [/\.write\s*\(/, ".write("], [/\.writev\s*\(/, ".writev("], [/\.cork\s*\(/, ".cork("], [/\.uncork\s*\(/, ".uncork("],
    [/\.pipe\s*\(/, ".pipe("], [/\bpipeline\s*\(/, "pipeline("], [/\.end\s*\(\s*[^\s)]/, ".end(<argument>)"],
  ];
  for (const [re, label] of banned) if (re.test(body)) v.push(`uses ${label}`);
  // Every occurrence of the socket variable must be its declaration or an allowed listener/destroy call.
  const allowedForms = new RegExp(`(?:const|let|var)\\s+${sock}\\s*=\\s*net\\.connect\\(|\\b${sock}\\.(?:${ALLOWED_SOCKET_METHODS.join("|")})\\s*\\(`, "g");
  const residue = body.replace(allowedForms, "");
  if (new RegExp(`\\b${sock}\\b`).test(residue)) v.push(`the socket variable \`${sock}\` is used other than as its declaration or ${ALLOWED_SOCKET_METHODS.map((m) => `.${m}(`).join(" / ")} (passed to a function, aliased, or another method)`);
  return v;
}

// ── instrument self-test: it must flag each known-bad shape and pass a known-good one ──
const GOOD = `function probe(endpoint, t) {\n  const sock = net.connect(endpoint);\n  sock.setEncoding("utf8");\n  sock.on("data", (d) => { buf += d; });\n  sock.once("connect", () => { sock.destroy(); });\n}\n`;
check("control: a connect-and-read probe is clean", violations(GOOD).length === 0);
for (const [label, extra] of [
  ["sock.write(", `sock.write("x");`],
  ["sock.end(<argument>)", `sock.end("x");`],
  ["sock.cork(", `sock.cork();`],
  ["sock.pipe(", `sock.pipe(other);`],
  ["pipeline(", `pipeline(src, sock, cb);`],
  ["passing the socket to a helper", `helper(sock);`],
  ["aliasing the socket", `const s2 = sock;`],
  ["another method on the socket", `sock.setNoDelay(true);`],
]) check(`control: ${label} is flagged`, violations(GOOD.replace(/\n\}\n$/, `\n  ${extra}\n}\n`)).length > 0);
check("control: a body with no net.connect is flagged (the scanner must not pass vacuously)", violations(`function probe(e) {\n  doNothing();\n}\n`).length > 0);
check("control: a comment mentioning .write( is NOT a violation once stripped", violations(functionBody(stripComments(`// never .write(\nfunction probe(e) {\n  const sock = net.connect(e);\n  /* sock.write("x") */ sock.destroy();\n}\n`), "probe")).length === 0);

// ── the real probes ──
const TARGETS = [
  { file: path.join(here, "..", "src", "home-lock.ts"), fn: "probeOwner" },
  { file: path.join(here, "..", "..", "..", "bin", "lib", "start-guard.mjs"), fn: "legacyGuardHeld" },
];
for (const { file, fn } of TARGETS) {
  const body = functionBody(stripComments(fs.readFileSync(file, "utf8")), fn);
  check(`${path.basename(file)}: ${fn} located (non-empty body)`, body !== null && body.length > 40);
  const found = body === null ? ["not located"] : violations(body);
  check(`${path.basename(file)}: ${fn} never writes to its socket${found.length ? ` — ${found.join("; ")}` : ""}`, found.length === 0);
}

process.exit(failures ? 1 : 0);
