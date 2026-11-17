// Hermetic test for scripts/check-release-ci.mjs polling (card 31e4c443): the release job must WAIT for
// the released commit's in-flight ci.yml run instead of refusing, and still fail closed on everything
// that is not a completed `success`. NO real network: the script is spawned as a child process against a
// loopback stub of the GitHub runs API (LOOM_CI_API_BASE), inside a throwaway git repo whose `origin`
// is a github.com URL (only parsed, never contacted). Poll timeout/interval are shrunk via env so each
// case runs in about a second. A unit section also drives waitForCiGreenForSha with injected sleep/now.
// Not covered: the real GitHub API shape beyond the fields the script reads (status/conclusion/html_url).
// Run directly: node packages/daemon/test/check-release-ci.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { waitForCiGreenForSha } from "../../../scripts/lib/ci-gate.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(here, "../../../scripts/check-release-ci.mjs");

// --- throwaway repo with a github-looking origin and one commit ---
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crc-"));
const git = (...a) => execFileSync("git", a, { cwd: tmp, encoding: "utf8" }).trim();
git("init", "-q");
git("remote", "add", "origin", "https://github.com/acme/widgets.git");
fs.writeFileSync(path.join(tmp, "f.txt"), "x");
git("add", "f.txt");
git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
const SHA = git("rev-parse", "HEAD");

// --- stub GitHub runs API: each request pops the next scripted response (last one repeats) ---
function startStub(script) {
  let i = 0;
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const step = script[Math.min(i++, script.length - 1)];
    res.writeHead(step.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(step.body ?? { workflow_runs: step.run ? [{ html_url: "https://stub/run/1", ...step.run }] : [] }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}` })));
}

function runScript(base, { timeoutMs = 4000, intervalMs = 50 } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, LOOM_CI_API_BASE: base, LOOM_CI_POLL_TIMEOUT_MS: String(timeoutMs), LOOM_CI_POLL_INTERVAL_MS: String(intervalMs) };
    delete env.LOOM_SKIP_CI_CHECK;
    delete env.GITHUB_TOKEN; delete env.GH_TOKEN;
    const child = spawn(process.execPath, [SCRIPT, "--sha", SHA], { cwd: tmp, env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

async function scenario(name, script, opts, expectCode, expectRe, expectHitsMin) {
  const { server, hits, base } = await startStub(script);
  const { code, out } = await runScript(base, opts);
  server.close();
  check(`${name}: exit ${expectCode}`, code === expectCode);
  check(`${name}: output matches ${expectRe}`, expectRe.test(out));
  if (expectHitsMin) check(`${name}: polled at least ${expectHitsMin}x (got ${hits.length})`, hits.length >= expectHitsMin);
  return { out, hits };
}

await scenario("in_progress -> success passes",
  [{ run: { status: "in_progress" } }, { run: { status: "queued" } }, { run: { status: "completed", conclusion: "success" } }],
  {}, 0, /is green/, 3);
await scenario("in_progress -> failure fails",
  [{ run: { status: "in_progress" } }, { run: { status: "completed", conclusion: "failure" } }],
  {}, 1, /RED/, 2);
await scenario("never completes -> fails at timeout",
  [{ run: { status: "in_progress" } }],
  { timeoutMs: 400, intervalMs: 50 }, 1, /timed out/, 3);
await scenario("no run -> fails closed (no polling)",
  [{ run: null }],
  {}, 1, /no ci\.yml run found/, 1);
await scenario("429 rate limit then success passes",
  [{ status: 429, body: {} }, { run: { status: "completed", conclusion: "success" } }],
  {}, 0, /is green/, 2);
await scenario("hard 404 fails immediately",
  [{ status: 404, body: {} }],
  {}, 1, /404/, 1);

// completed but cancelled must not pass
await scenario("completed cancelled fails",
  [{ run: { status: "completed", conclusion: "cancelled" } }],
  {}, 1, /RED/, 1);

// --- unit: injected clock, no real waiting ---
{
  let t = 0; const sleeps = [];
  const runs = [{ status: "in_progress" }, { status: "in_progress" }, { status: "completed", conclusion: "success" }];
  let n = 0;
  const r = await waitForCiGreenForSha({
    owner: "a", repo: "b", sha: SHA, workflowFile: "ci.yml", timeoutMs: 1000, intervalMs: 100,
    nowImpl: () => t, sleepImpl: async (ms) => { sleeps.push(ms); t += ms; },
    fetchImpl: async () => ({ ok: true, json: async () => ({ workflow_runs: [runs[Math.min(n++, 2)]] }) }),
  });
  check("unit: pass after two waits of the interval", r.ok === true && sleeps.length === 2 && sleeps.every((s) => s === 100));
}
{
  let t = 0; let calls = 0;
  const r = await waitForCiGreenForSha({
    owner: "a", repo: "b", sha: SHA, workflowFile: "ci.yml", timeoutMs: 250, intervalMs: 100,
    nowImpl: () => t, sleepImpl: async (ms) => { t += ms; },
    fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ workflow_runs: [{ status: "queued" }] }) }; },
  });
  check("unit: never-completing run -> ok:false timedOut after bounded polls", r.ok === false && r.timedOut === true && calls === 4);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
