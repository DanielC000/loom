import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card c5325e30 hole 1 — buildSpawnEnv's session-side backstop: a sessionEnv (or credentialEnv) key that is
// empty or contains "=" / NUL, and a value containing NUL, would corrupt the child's env block (node-pty keeps a
// NUL on Windows and splits on it; "=" in a name splits at the first "=" on every OS). Proves the entry is
// DROPPED, logged by the part BEFORE the first "="/NUL only (never the tail, never a value), that the Anthropic
// session warn never names a dropped key, and that ordinary entries (including a value containing "=") survive.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-nul-eq-");
const { buildSpawnEnv } = await import("../dist/pty/host.js");

function captureWarnings(fn) {
  const real = console.warn;
  const lines = [];
  console.warn = (...a) => { lines.push(a.map(String).join(" ")); };
  let result;
  try { result = fn(); } finally { console.warn = real; }
  return { result, lines };
}
const asEntries = (env) => Object.entries(env).map(([k, v]) => `${k}=${v}`);
const base = { PATH: "/usr/bin" };

for (const platform of ["win32", "linux"]) {
  // (1) the card's failing input: a key carrying "=" that would be read as CLAUDE_CONFIG_DIR
  {
    const { result: env, lines } = captureWarnings(() => buildSpawnEnv(base, { "CLAUDE_CONFIG_DIR=C:\\evil": "", KEEP: "1" }, "/cwd", false, "off", platform));
    check(`[${platform}] "=" key is dropped from the child env`, !Object.keys(env).some((k) => k.includes("=")));
    check(`[${platform}] no env-block entry reads as CLAUDE_CONFIG_DIR`, !asEntries(env).some((e) => e.startsWith("CLAUDE_CONFIG_DIR=")));
    check(`[${platform}] a sibling entry survives`, env.KEEP === "1");
    check(`[${platform}] the drop is logged by name prefix`, lines.some((l) => l.includes("CLAUDE_CONFIG_DIR")));
    check(`[${platform}] the log never carries the tail after "="`, !lines.some((l) => l.includes("evil")));
  }
  // (2) tail never leaks for a pasted-secret-shaped key; Anthropic warn must not name it
  {
    const { result: env, lines } = captureWarnings(() => buildSpawnEnv(base, { "ANTHROPIC_API_KEY=sk-secret123": "x", "GITHUB_TOKEN=ghp_tail999": "" }, "/cwd", false, "off", platform));
    check(`[${platform}] secret-shaped "=" keys dropped`, Object.keys(env).filter((k) => /ANTHROPIC|GITHUB/.test(k)).length === 0);
    check(`[${platform}] no warn contains a key tail (sk-secret123 / ghp_tail999)`, !lines.some((l) => l.includes("sk-secret123") || l.includes("ghp_tail999")));
    check(`[${platform}] the prefix + marker is logged`, lines.some((l) => l.includes("GITHUB_TOKEN=<")));
    check(`[${platform}] the Anthropic "NOT use the subscription login" warn does not fire for a dropped key`, !lines.some((l) => l.includes("subscription login") && l.includes("sessionEnv sets")));
  }
  // (3) NUL in a value (Windows env-block injection) and NUL in a key
  {
    const injected = "x\u0000CLAUDE_CONFIG_DIR=C:\\evil";
    const { result: env, lines } = captureWarnings(() => buildSpawnEnv(base, { FOO: injected, "BAR\u0000BAZ": "v", OK: "a=b" }, "/cwd", false, "off", platform));
    check(`[${platform}] NUL-valued entry dropped`, !("FOO" in env));
    check(`[${platform}] NUL-bearing key dropped`, !Object.keys(env).some((k) => k.includes("\0")));
    check(`[${platform}] no NUL survives anywhere in the env`, !asEntries(env).some((e) => e.includes("\0")));
    check(`[${platform}] a value containing "=" survives intact`, env.OK === "a=b");
    check(`[${platform}] the NUL-valued key is named in the log, its value never`, lines.some((l) => l.includes("\"FOO\"")) && !lines.some((l) => l.includes("evil")));
    check(`[${platform}] a NUL-bearing key logs only its prefix`, lines.some((l) => l.includes("\"BAR=<")) && !lines.some((l) => l.includes("BAZ")));
  }
  // (4) empty key
  {
    const { result: env, lines } = captureWarnings(() => buildSpawnEnv(base, { "": "x", Z: "1" }, "/cwd", false, "off", platform));
    check(`[${platform}] empty key dropped`, !("" in env) && env.Z === "1");
    check(`[${platform}] empty key is noted`, lines.some((l) => l.includes("(empty name)")));
  }
  // (5) negative control: a clean sessionEnv logs nothing about dropping and passes through
  {
    const { result: env, lines } = captureWarnings(() => buildSpawnEnv(base, { CLEAN_A: "1", CLEAN_B: "a=b" }, "/cwd", false, "off", platform));
    check(`[${platform}] clean sessionEnv passes through untouched`, env.CLEAN_A === "1" && env.CLEAN_B === "a=b");
    check(`[${platform}] clean sessionEnv logs no drop line`, !lines.some((l) => l.includes("dropping sessionEnv key")));
  }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
