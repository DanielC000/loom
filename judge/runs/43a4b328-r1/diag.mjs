import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { createRequire } from "node:module";
const W = process.env.LOOM_WORKTREE;
const pty = createRequire(path.join(W, "packages", "daemon", "package.json"))("node-pty");
const fake = path.join(W, "judge", "fixtures", "fake-claude.mjs");
const N = Number(process.argv[2] ?? 10), LEN = Number(process.argv[3] ?? 9000);
for (let n = 0; n < N; n++) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcd-")); const LOG = path.join(dir, "fake.log");
  fs.writeFileSync(path.join(dir, "daemon.pid"), String(process.pid));
  const ev = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const term = pty.spawn(process.execPath, [fake], { cwd: dir, cols: 120, rows: 30, env: { ...process.env, JUDGE_FAKE_CLAUDE_LOG: LOG, CLAUDE_CONFIG_DIR: path.join(dir, "cfg"), JUDGE_FAKE_SESSIONSTART_DELAY_MS: "0" } });
  let out = ""; term.onData((d) => (out += d));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 300 && !out.includes("> "); i++) await sleep(50);
  const t0 = Date.now(); const bytes = "L".repeat(LEN) + "\r";
  term.write(bytes);
  let ok = false;
  for (let i = 0; i < 300; i++) { if (ev().some((e) => e.ev === "prompt")) { ok = true; break; } await sleep(50); }
  const raws = ev().filter((e) => e.ev === "stdin-raw");
  const total = raws.reduce((a, e) => a + e.chunk.length, 0);
  console.log(JSON.stringify({ n, ok, ms: Date.now() - t0, writeLen: bytes.length, rawChunks: raws.length, rawTotal: total, sizes: raws.map((e) => e.chunk.length).slice(0, 40), dt: raws.slice(0, 40).map((e) => e.t - raws[0].t), firstRaw: raws[0] ? raws[0].t - t0 : null, hasCR: raws.some((e) => e.chunk.includes("\r")), tailEvents: ev().slice(-4).map((e) => e.ev) }));
  fs.rmSync(path.join(dir, "daemon.pid"), { force: true }); await sleep(800); try { term.kill(); } catch {}
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.exit(0);
