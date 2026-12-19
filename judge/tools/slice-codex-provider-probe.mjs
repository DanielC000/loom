// Seeds sessions with a valid, a malformed and a present-null codex provider into both daemons' copy of the slice fixture and prints what
// GET /api/sessions returns for each. Shows the wire shape of `codexProvider` side by side; it asserts nothing.
// Usage: node judge/tools/slice-codex-provider-probe.mjs --candidate "<JUDGE_DAEMON_CMD form>"
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { DaemonProcess, JUDGE_ROOT, parseCommand, tempDir } from "../lib/daemon.mjs";
import { Api } from "../lib/client.mjs";

const i = process.argv.indexOf("--candidate");
if (i < 0 || !process.argv[i + 1]) { console.error("--candidate is required"); process.exit(2); }
const fixtureDir = path.join(JUDGE_ROOT, "fixtures", "slice");
const ids = JSON.parse(fs.readFileSync(path.join(fixtureDir, "ids.json"), "utf8"));
const CASES = {
  valid: '{"id":"x","baseUrl":"https://h","connectionId":"c"}',
  "valid, keys reordered": '{"connectionId":"c","id":"x"}',
  malformed: "oops",
  "present null": '{"id":"x","baseUrl":null}',
  empty: "",
};

async function run(label, cmd) {
  const d = new DaemonProcess();
  if (cmd) d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  const db = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), db);
  const Database = createRequire(path.join(JUDGE_ROOT, "..", "packages", "daemon", "package.json"))("better-sqlite3");
  const seed = new Database(db);
  const base = seed.prepare("SELECT * FROM sessions WHERE id = ?").get(ids.alphaSessionId);
  const cols = Object.keys(base);
  Object.keys(CASES).forEach((name, n) => {
    const row = { ...base, id: `probe-${n}`, codex_provider: CASES[name], engine_session_id: null, process_state: "exited" };
    seed.prepare(`INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => row[c]));
  });
  seed.close();
  if (cmd) fs.writeFileSync(path.join(d.root, "h", "slice-mcp-tokens.json"), JSON.stringify({ [ids.alphaSessionId]: "slice-judge-token" }));
  if (cmd) d.extraEnv.LOOM_TEST = "1"; // the static MCP token file is read in test mode only (card 63f8207b)
  await d.start();
  try {
    const r = await new Api(d).get("/api/sessions");
    const rows = r.json ?? [];
    return Object.keys(CASES).map((name, n) => {
      const s = rows.find((x) => x.id === `probe-${n}`);
      return s === undefined ? "(session missing from the list)" : "codexProvider" in s ? JSON.stringify(s.codexProvider) : "(key absent)";
    });
  } finally {
    await d.stop();
  }
}

const ref = await run("reference", null);
const cand = await run("candidate", parseCommand(process.argv[i + 1]));
for (const [n, name] of Object.keys(CASES).entries()) {
  console.log(`${ref[n] === cand[n] ? "SAME     " : "DIFFERENT"} ${name} (stored ${JSON.stringify(CASES[name])})`);
  console.log(`    reference: ${ref[n]}`);
  console.log(`    candidate: ${cand[n]}`);
}
