import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card c5325e30 — the write-time validator refuses a sessionEnv key that is empty or contains "="/NUL, and a
// value containing NUL, with an error that never echoes a value or a key's tail. (The spawn-time backstop is the
// real guarantee; this is the early, clear refusal for the routes that do validate.)
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-sev-");
const { validateProjectConfigOverride } = await import("../dist/mcp/platform.js");

const ok = validateProjectConfigOverride({ sessionEnv: { GOOD: "a=b", OTHER: "1" } });
check("a clean sessionEnv is accepted (negative control)", ok.ok === true);

const eq = validateProjectConfigOverride({ sessionEnv: { "GITHUB_TOKEN=ghp_tail999": "x" } });
check("a key containing '=' is rejected", eq.ok === false);
check("the error names the prefix and not the tail", !eq.ok && eq.error.includes("GITHUB_TOKEN") && !eq.error.includes("ghp_tail999"));

const nulKey = validateProjectConfigOverride({ sessionEnv: { "A\u0000B": "x" } });
check("a key containing NUL is rejected", nulKey.ok === false && !nulKey.error.includes("B\""));

const nulVal = validateProjectConfigOverride({ sessionEnv: { FOO: "x\u0000CLAUDE_CONFIG_DIR=C:\\evil" } });
check("a value containing NUL is rejected", nulVal.ok === false);
check("the error never echoes the value", !nulVal.ok && !nulVal.error.includes("evil"));

const empty = validateProjectConfigOverride({ sessionEnv: { "": "x" } });
check("an empty key is rejected", empty.ok === false);

// Order: the malformed check must run BEFORE the dotted-key check, whose error echoes the whole raw key.
const dotTail = validateProjectConfigOverride({ sessionEnv: { "API_KEY=sk-ant.SECRETTAIL": "x" } });
check("a key with '=' and a dotted tail is rejected", dotTail.ok === false);
check("the dotted-tail rejection never echoes the tail (malformed error wins over the dotted error)", !dotTail.ok && !dotTail.error.includes("SECRETTAIL") && !dotTail.error.includes("sk-ant") && dotTail.error.includes("API_KEY"));
const nulDot = validateProjectConfigOverride({ sessionEnv: { "A.B\u0000SECRETTAIL": "x" } });
check("a key with NUL and a dot is rejected without echoing the tail", nulDot.ok === false && !nulDot.error.includes("SECRETTAIL") && !nulDot.error.includes("\0"));
const dotOnly = validateProjectConfigOverride({ sessionEnv: { "A.B": "x" } });
check("a plain dotted key still gets the dotted error (negative control)", dotOnly.ok === false && dotOnly.error.includes("contains \".\""));

// The human-only real-home opt-in is refused in every case spelling, on every platform.
for (const spelling of ["LOOM_ALLOW_REAL_HOME_IN_SESSION", "loom_allow_real_home_in_session", "Loom_Allow_Real_Home_In_Session"]) {
  const r = validateProjectConfigOverride({ sessionEnv: { [spelling]: "1" } });
  check(`the real-home opt-in key "${spelling}" is rejected`, r.ok === false && r.error.includes(spelling));
}
// Card 4719181f: the human-only unsafe-deny-roots opt-out is refused the same way.
for (const spelling of ["LOOM_ALLOW_UNSAFE_DENY_ROOTS", "loom_allow_unsafe_deny_roots"]) {
  const r = validateProjectConfigOverride({ sessionEnv: { [spelling]: "1" } });
  check(`the unsafe-deny-roots opt-out key "${spelling}" is rejected`, r.ok === false && r.error.includes(spelling) && r.error.includes("LOOM_ALLOW_UNSAFE_DENY_ROOTS"));
}
check("an unrelated LOOM_ name is still accepted (negative control)", validateProjectConfigOverride({ sessionEnv: { LOOM_OTHER_THING: "1" } }).ok === true);

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
