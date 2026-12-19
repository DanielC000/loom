import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1)
// Card ec605505 — every Loom-spawned session (claude via createPty, codex via createCodexPty, ANY role: buildSpawnEnv
// takes no role) carries GIT_OPTIONAL_LOCKS=0, so a read-only `git status` run by the agent or by a harness child
// can never leave a stale 0-byte index.lock when killed mid-refresh.
// ⛔ Loom must NOT add GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n: simple-git refuses any explicit env
// carrying GIT_CONFIG_COUNT ("Use of "GIT_CONFIG_COUNT" is not permitted without enabling allowUnsafeConfigEnvCount"),
// so every daemon-code / user-tooling simple-git call run from an agent shell with `{...process.env}` would throw.
// Hermetic: git + fs only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpawnEnv } from "../dist/pty/host.js";

let fails = 0;
async function t(name, fn) { try { await fn(); console.log("PASS", name); } catch (e) { fails++; console.log("FAIL", name, "-", e.message); } }
const gitCfgKeys = (env) => Object.keys(env).filter((k) => /^GIT_CONFIG_(COUNT|KEY_|VALUE_)/i.test(k));

// ---- (1) the computed env ----
await t("base env carries GIT_OPTIONAL_LOCKS=0", () => {
  assert.equal(buildSpawnEnv({ PATH: "x" }, {}, "/w", false, "off", "linux").GIT_OPTIONAL_LOCKS, "0");
});
await t("codex-mode env (openAi scrub) carries it too", () => {
  assert.equal(buildSpawnEnv({ OPENAI_API_KEY: "k" }, {}, "/w", false, "scrub", "linux").GIT_OPTIONAL_LOCKS, "0");
});
await t("a project sessionEnv GIT_OPTIONAL_LOCKS override still wins (set before the merge)", () => {
  assert.equal(buildSpawnEnv({}, { GIT_OPTIONAL_LOCKS: "1" }, "/w", false, "off", "linux").GIT_OPTIONAL_LOCKS, "1");
});
await t("REGRESSION GUARD: Loom adds NO GIT_CONFIG_COUNT/KEY_n/VALUE_n of its own (simple-git refuses GIT_CONFIG_COUNT)", () => {
  for (const platform of ["linux", "win32"]) for (const openAi of ["off", "scrub"]) {
    const env = buildSpawnEnv({ PATH: "x" }, {}, "/w", false, openAi, platform);
    assert.deepEqual(gitCfgKeys(env), [], `${platform}/${openAi}`);
  }
});
await t("a daemon-env / sessionEnv-supplied GIT_CONFIG_* passes through untouched (not appended to, not stripped)", () => {
  const inherited = buildSpawnEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: "12" }, {}, "/w", false, "off", "linux");
  assert.deepEqual([inherited.GIT_CONFIG_COUNT, inherited.GIT_CONFIG_KEY_0, inherited.GIT_CONFIG_VALUE_0, inherited.GIT_CONFIG_KEY_1], ["1", "core.abbrev", "12", undefined]);
  const session = buildSpawnEnv({}, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "1" }, "/w", false, "off", "linux");
  assert.deepEqual([session.GIT_CONFIG_COUNT, session.GIT_CONFIG_KEY_0, session.GIT_CONFIG_KEY_1], ["1", "a.b", undefined]);
});
await t("host.ts: createPty and createCodexPty both assemble the child env with buildSpawnEnv (no per-role fork)", () => {
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "pty", "host.ts"), "utf8");
  const calls = src.match(/= buildSpawnEnv\(process\.env,/g) ?? [];
  assert.equal(calls.length, 2, `expected exactly 2 call sites (claude + codex), found ${calls.length}`);
  const at = src.indexOf("export function buildSpawnEnv(");
  assert.doesNotMatch(src.slice(at, at + 400), /role/i, "buildSpawnEnv must stay role-independent");
});

// ---- (2) real git: what GIT_OPTIONAL_LOCKS=0 does and does not stop on a stat-stale index ----
const root = mkdtempSync(path.join(os.tmpdir(), "loom-ec6-"));
try {
  const baseEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "..", "none-gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of Object.keys(baseEnv)) if (/^GIT_(OPTIONAL_LOCKS|CONFIG_(COUNT|KEY_|VALUE_))/i.test(k)) delete baseEnv[k];
  const git = (...a) => { const r = spawnSync("git", a, { cwd: root, env: baseEnv, stdio: "pipe" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); };
  git("init", "-q", ".");
  git("config", "user.name", "t"); git("config", "user.email", "t@t");
  mkdirSync(path.join(root, "d"));
  for (let i = 0; i < 300; i++) writeFileSync(path.join(root, "d", `f${i}.txt`), `line ${i}\n`);
  git("add", "-A"); git("commit", "-qm", "init");
  const gitdir = path.join(root, ".git"), lock = path.join(gitdir, "index.lock");
  let events = 0;
  const w = watch(gitdir, (_e, n) => { if (n === "index.lock") events++; });
  const stale = () => { const n = new Date(); for (const f of readdirSync(path.join(root, "d"))) utimesSync(path.join(root, "d", f), n, n); };
  const run = async (args, env) => { stale(); events = 0; spawnSync("git", args, { cwd: root, env, stdio: "ignore" }); await new Promise((r) => setTimeout(r, 250)); return events > 0; };
  const built = { ...baseEnv, ...buildSpawnEnv({}, {}, root, false, "off") };
  delete built.GIT_PAGER; delete built.PAGER;
  const attempts = 5;
  const hits = { statusPlain: 0, statusBuilt: 0, diffPlain: 0, diffBuilt: 0 };
  for (let i = 0; i < attempts; i++) {
    if (await run(["status", "--short"], baseEnv)) hits.statusPlain++;
    if (await run(["status", "--short"], built)) hits.statusBuilt++;
    if (await run(["diff", "--name-only"], baseEnv)) hits.diffPlain++;
    if (await run(["diff", "--name-only"], built)) hits.diffBuilt++;
  }
  w.close();
  console.log(`MEASURED (index.lock creations / ${attempts}): status plain=${hits.statusPlain} built=${hits.statusBuilt}; diff --name-only plain=${hits.diffPlain} built(GIT_OPTIONAL_LOCKS=0 only)=${hits.diffBuilt}`);
  await t(`positive control: unprotected \`git status\` on a stat-stale index takes index.lock (${hits.statusPlain}/${attempts})`, () => assert.ok(hits.statusPlain >= 1, "watcher/stale-stat setup cannot see a lock — the negative check below would be vacuous"));
  await t(`built env (GIT_OPTIONAL_LOCKS=0): \`git status\` takes no index.lock (${hits.statusBuilt}/${attempts})`, () => assert.equal(hits.statusBuilt, 0));
  // Deliberately NOT asserted: whether porcelain `git diff` is covered by GIT_OPTIONAL_LOCKS=0 alone — recorded in the
  // MEASURED line above and in docs/decisions/ec605505-*.md (git-version dependent; do not pin it here).
  await t("no stale index.lock left behind", () => assert.equal(existsSync(lock), false));
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (fails) { console.log(`${fails} FAILED`); process.exit(1); }
console.log("ALL PASS");
