import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 725bd13b — a `.cmd`/`.bat` claude bin is run by cmd.exe, which re-parses the command line while node-pty
// quotes only on space/tab. Layer 1: preflightWindowsCommandLine refuses any cmd.exe metacharacter in an argument
// of a .cmd/.bat bin (index + class only, never the value); an .exe is never refused. Layer 2: validateProfile
// rejects a hostile `model` for every writer. Pure functions only: nothing is spawned.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-cmd-metachar-");
const host = await import("../dist/pty/host.js");
const { preflightWindowsCommandLine, buildSpawnArgs, LOOM_PASTED_CONTENT_SYSTEM_PROMPT, disallowedToolsForSpawn } = host;
const { validateProfile, PROFILE_MODEL_RE } = await import("../dist/profiles/validate.js");
const { CODEX_MODEL_ID_RE } = await import("../dist/pty/codex-host.js");

// ---- Layer 1 -------------------------------------------------------------------------------------------------
const hostile = {
  "ampersand": "x&calc", "pipe": "x|y", "less-than": "x<y", "greater-than": "x>y", "caret": "a^b",
  "percent": "%COMSPEC%", "double-quote": "x\" & calc & \"", "isolated double-quote": "x\"y", "LF": "x\ncalc", "CR": "x\rcalc",
};
for (const bin of ["C:\\npm\\claude.cmd", "C:\\npm\\CLAUDE.CMD", "C:\\npm\\claude.bat", "C:\\npm\\claude.Bat"]) {
  check(`${bin}: clean argv is ok (control)`, preflightWindowsCommandLine(bin, ["--model", "claude-opus-4-8[1m]", "--strict-mcp-config"]).ok === true);
  for (const [cls, val] of Object.entries(hostile)) {
    const r = preflightWindowsCommandLine(bin, ["--model", val, "--strict-mcp-config"]);
    check(`${bin}: ${cls} refused`, r.ok === false);
    check(`${bin}: ${cls} message names the index, never the value`, !r.ok && r.message.includes("argument #2") && !r.message.includes(val.replace(/[\r\n]/g, "")) && !r.message.includes("calc"));
  }
}
// Win32 path normalization strips trailing dots/spaces from the final component, so these still run via cmd.exe.
for (const bin of ["C:\\npm\\claude.cmd.", "C:\\npm\\claude.CMD ", "C:\\npm\\claude.cmd. .", "C:\\npm\\claude.bat. "]) {
  check(`${JSON.stringify(bin)}: clean argv is ok (control)`, preflightWindowsCommandLine(bin, ["--model", "claude-opus-4-8[1m]"]).ok === true);
  for (const [cls, val] of Object.entries(hostile)) {
    const r = preflightWindowsCommandLine(bin, ["--model", val, "--strict-mcp-config"]);
    check(`${JSON.stringify(bin)}: ${cls} refused`, r.ok === false);
  }
}
{
  const a = preflightWindowsCommandLine("C:\\npm\\claude.cmd", ["a&b"]);
  const b = preflightWindowsCommandLine("C:\\npm\\claude.cmd. .", ["a&b"]);
  check("trailing dot/space refusal message is byte-identical to the plain .cmd one", !a.ok && !b.ok && a.message === b.message);
}
for (const bin of ["C:\\bin\\claude.exe", "C:\\bin\\claude", "C:\\bin\\claude.cmd.exe", "C:\\bin\\claude.cmdx", "C:\\bin\\claude.cmdx. ", "C:\\bin\\claude.exe. "]) {
  for (const [cls, val] of Object.entries(hostile)) {
    check(`${bin}: ${cls} is NOT refused (non-batch bin)`, preflightWindowsCommandLine(bin, ["--model", val]).ok === true);
  }
}
// the metacharacter in the FIRST argument is index 1 (bin is not counted)
check("first argument is reported as #1", (() => { const r = preflightWindowsCommandLine("C:\\npm\\claude.cmd", ["a&b"]); return !r.ok && r.message.includes("argument #1"); })());

// ---- Stateful scan (CR probe shapes; Lead ruling on 725bd13b) -----------------------------------------------
const CMD = "C:\\npm\\claude.cmd";
const pf = (args) => preflightWindowsCommandLine(CMD, args);
const refused = (args) => pf(args).ok === false;
check("`Bob!` (a bang in a home path) is NOT refused: delayed expansion substitutes, never executes", !refused(["--settings", "C:\\Users\\Bob!\\s.json"]));
check("bare `!` is NOT refused", !refused(["--model", "a!b"]));
check("spaced `R & D` path passes (windowsCommandLine wraps it, so & is inside quotes)", !refused(["--settings", "C:\\Users\\R & D\\s.json"]));
check("spaced path with ^ passes", !refused(["--settings", "C:\\Users\\R ^ D\\s.json"]));
check("spaced path with | < > passes", !refused(["--settings", "C:\\Users\\a | b < c > d\\s.json"]));
check("unspaced `R&D` path refuses", refused(["--settings", "C:\\Users\\R&D\\s.json"]));
check("unspaced path with ^ | < > each refuse", ["^", "|", "<", ">"].every((c) => refused(["--settings", `C:\\Users\\a${c}b\\s.json`])));
check("`50%off` refuses (% expands even inside quotes)", refused(["--settings", "C:\\Users\\50%off\\s.json"]));
check("a spaced path holding % ALSO refuses", refused(["--settings", "C:\\Users\\50 %off\\s.json"]));
check("a spaced path holding a double quote refuses", refused(["--settings", "C:\\Users\\a \"b\\s.json"]));
check("an empty argument (quoted as \"\") does not unbalance the scan: a later unspaced & still refuses", refused(["--x", "", "a&b"]) && !refused(["--x", "", "a b"]));
// (a `"` inside a value is refused anywhere, so quote state can only come from node-pty's own wrapping of a
// spaced argument; the cases below exercise exactly that, in ONE argv)
check("ONE argv: a spaced `x & y` passes, and adding the same text unspaced (`x&y`) to it refuses", !refused(["--a", "x & y", "--b", "p q"]) && refused(["--a", "x & y", "--b", "x&y"]));
check("a spaced operator after a closed quoted arg is still quoted", !refused(["--a", "x y", "--b", "p & q"]));
check("a bare operator after a closed quoted arg still refuses", refused(["--a", "x y", "--b", "p&q"]));
check("a quote-bearing value is refused wherever it sits in the argv", refused(["--a", "say \"hi", "b c"]));
// spaced bin: windowsCommandLine wraps it, which must not flip the scan's parity for the arguments after it
{
  const SP = "C:\\Program Files\\nodejs\\claude.cmd";
  const spf = (args) => preflightWindowsCommandLine(SP, args);
  check("spaced bin: a clean argv passes", spf(["--model", "opus", "--settings", "C:\\a b\\s.json"]).ok === true);
  check("spaced bin: an unspaced `&` still refuses", spf(["--model", "x&y"]).ok === false);
  check("spaced bin: a spaced `&` argument still passes", spf(["--settings", "C:\\R & D\\s.json"]).ok === true);
  check("spaced bin: an unspaced `)` still refuses", spf(["--model", "x)y"]).ok === false);
}
// `( )` outside quotes: a pnpm block-form shim expands %* inside `IF ... ( ... ) ELSE ( ... %* )`
check("unspaced `)` refuses", refused(["--model", "x)y"]) && refused(["--model", ")"]));
check("unspaced `(` refuses", refused(["--model", "x(y"]) && refused(["--model", "("]));
check("pnpm-shape payload as the LAST argv element refuses", refused(["--strict-mcp-config", "--mcp-config", "C:\\m.json", "x),else,(echo.INJECTED)"]));
check("pnpm-shape payload with a space (quoted by node-pty) passes the scan", !refused(["--mcp-config", "x ), else, (echo INJECTED)"]));
check("a spaced `Program Files (x86)` path passes", !refused(["--settings", "C:\\Program Files (x86)\\loom\\s.json"]));
check("an unspaced path with parentheses refuses", refused(["--settings", "C:\\Users\\a(b)\\s.json"]));
// Documentation check (NOT a negative control): the first version tested each argument against this character
// set, which would refuse every one of these legitimate shapes; the stateful scan passes them.
const perArgRe = /[&|<>^%!"\r\n]/;
const passingShapes = [["C:\\Users\\R & D\\s.json"], ["C:\\Users\\Bob!\\s.json"], ["C:\\Users\\a ^ b | c\\s.json"]];
check("(documentation) a per-argument character test would refuse each of these passing shapes", passingShapes.every((a) => a.some((x) => perArgRe.test(x))));
check("the stateful scan passes each of them", passingShapes.every((a) => !refused(["--settings", ...a])));
// message: names the immediately preceding known VALUE-taking flag, never a value, never a profile hint
{
  const r = pf(["--model", "x&secretvalue", "--strict-mcp-config"]);
  check("message names the preceding --flag", !r.ok && r.message.includes("--model") && r.message.includes("argument #2"));
  check("message never contains the value", !r.ok && !r.message.includes("secretvalue"));
  check("message no longer suggests a profile's model", !r.ok && !/profile/i.test(r.message));
  const v = pf(["--disallowedTools", "A", "B&C", "--strict-mcp-config"]);
  check("a later variadic value names no flag (positional attribution)", !v.ok && !v.message.includes("--disallowedTools") && v.message.includes("argument #3"));
  const u = pf(["--unknown-flag", "a&b"]);
  check("an unknown preceding token is never quoted", !u.ok && !u.message.includes("--unknown-flag"));
  const b = pf(["--strict-mcp-config", "a&b"]);
  check("a preceding BOOLEAN flag is not named", !b.ok && !b.message.includes("--strict-mcp-config") && b.message.includes("argument #2"));
  const f = pf(["--fork-session", "a&b"]);
  check("--fork-session (boolean) is not named either", !f.ok && !f.message.includes("--fork-session"));
}

// The real argv a legitimate spawn carries must pass on a .cmd (this is what the Windows fake-claude `.cmd` judge
// wrappers and every real npm-global install hand over). Cover every role and the restricted/mount unions.
const roles = [undefined, "worker", "manager", "platform", "setup", "auditor", "workspace-auditor", "assistant", "run"];
let cleanAll = true;
for (const role of roles) {
  for (const restricted of [false, true]) {
    const dis = disallowedToolsForSpawn(role, restricted, true, true, ["image-gen"]);
    const args = buildSpawnArgs({
      resumeId: "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d", fork: true, forkSessionId: "11111111-2222-4333-8444-555555555555",
      settingsPath: "C:\\Users\\x\\.loom\\settings\\s.json", mode: "acceptEdits", mcpServers: {},
      mcpConfigPath: "C:\\Users\\x\\.loom\\mcp\\s.json", model: "claude-opus-4-8[1m]", disallowedTools: dis, sessionName: "loom-proj-dev-fix-bug",
    });
    const r = preflightWindowsCommandLine("C:\\npm\\claude.cmd", args);
    if (!r.ok) { cleanAll = false; console.log("   refused:", role, restricted, r.message); }
  }
}
check("a real argv (every role, restricted, fork/resume, -n, model) passes on a .cmd", cleanAll);
check("the fixed system prompt carries no cmd metacharacter", !/[&|<>^%!"\r\n]/.test(LOOM_PASTED_CONTENT_SYSTEM_PROMPT));
// The inline --mcp-config JSON form contains `"`; it is reachable only without an mcpToken (test-only override).
const inline = buildSpawnArgs({ settingsPath: "C:\\s.json", mode: "acceptEdits", mcpServers: { a: { type: "http" } } });
check("the inline --mcp-config JSON form IS refused on a .cmd (accepted: test-only shape)", preflightWindowsCommandLine("C:\\npm\\claude.cmd", inline).ok === false);
check("the inline --mcp-config JSON form is fine on an .exe", preflightWindowsCommandLine("C:\\bin\\claude.exe", inline).ok === true);
// end to end through the real builder with a hostile profile model
const evil = buildSpawnArgs({ settingsPath: "C:\\s.json", mode: "acceptEdits", mcpServers: {}, mcpConfigPath: "C:\\m.json", model: "x&calc" });
check("real builder + hostile model on a .cmd is refused", preflightWindowsCommandLine("C:\\npm\\claude.cmd", evil).ok === false);
check("real builder + hostile model on an .exe is not refused", preflightWindowsCommandLine("C:\\bin\\claude.exe", evil).ok === true);

// ---- Layer 2 -------------------------------------------------------------------------------------------------
for (const [cls, val] of Object.entries(hostile)) {
  check(`validateProfile rejects model with ${cls}`, validateProfile({ name: "p", model: val }).ok === false);
}
check("validateProfile still rejects model with a bang (charset stays narrow even though layer 1 allows `!`)", validateProfile({ name: "p", model: "a!b" }).ok === false);
check("validateProfile accepts `+` (superset of CODEX_MODEL_ID_RE)", validateProfile({ name: "p", model: "gpt-5.1-codex+x" }).ok === true);
check("PROFILE_MODEL_RE is a superset of CODEX_MODEL_ID_RE on a probe set", ["gpt-5-codex", "a+b", "o3@2025", "x/y:z.w_v-u"].every((m) => CODEX_MODEL_ID_RE.test(m) && PROFILE_MODEL_RE.test(m)));
for (const val of ["has space", "tab\tx", "x\u0000y", "-leading", "é", "a".repeat(201), "x;y", "x'y", "x`y", "x$y", "x(y)", "x*y"]) {
  check(`validateProfile rejects model ${JSON.stringify(val.length > 20 ? val.slice(0, 10) + "…" : val)}`, validateProfile({ name: "p", model: val }).ok === false);
}
const real = [
  "opus", "sonnet", "haiku", "opusplan", "claude-opus-4-8", "claude-opus-4-8[1m]", "claude-sonnet-5", "claude-sonnet-4-5",
  "claude-haiku-4-5-20251001", "gpt-5-codex", "gpt-some-thing", "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
  "anthropic.claude-3-5-sonnet-20241022-v2:0", "claude-opus-4@20250514", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4",
  "sonnet[1m]", "a".repeat(200),
];
for (const val of real) check(`validateProfile accepts model ${val.length > 40 ? val.slice(0, 20) + "…" : val}`, validateProfile({ name: "p", model: val }).ok === true);
check("validateProfile accepts model null", validateProfile({ name: "p", model: null }).ok === true);
check("validateProfile accepts model omitted", validateProfile({ name: "p" }).ok === true);
check("validateProfile accepts model empty string (engine default)", validateProfile({ name: "p", model: "" }).ok === true);
check("the error names the model field", (() => { const r = validateProfile({ name: "p", model: "x&calc" }); return !r.ok && /model/.test(r.error); })());
check("PROFILE_MODEL_RE is exported and matches a real id", PROFILE_MODEL_RE.test("claude-opus-4-8[1m]"));

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
