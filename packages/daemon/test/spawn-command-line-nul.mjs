import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card c5325e30 hole 3 — a NUL in any argv element truncates the Windows command line at CreateProcessW, losing
// every later argument (--disallowedTools, --strict-mcp-config, --mcp-config). preflightWindowsCommandLine must
// refuse it, naming the argument INDEX only, never its content; clean argv is unaffected.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-argv-nul-");
const { preflightWindowsCommandLine, buildSpawnArgs } = await import("../dist/pty/host.js");

const bin = "C:\\bin\\claude.exe";
check("clean argv is ok (negative control)", preflightWindowsCommandLine(bin, ["--model", "opus", "--strict-mcp-config"]).ok === true);

const r = preflightWindowsCommandLine(bin, ["--model", "opus\u0000SECRETTAIL", "--disallowedTools", "X"]);
check("a NUL in an argument is refused", r.ok === false);
check("the message names the argument index", !r.ok && r.message.includes("argument #2"));
check("the message never echoes the argument content", !r.ok && !r.message.includes("SECRETTAIL") && !r.message.includes("opus"));

const rb = preflightWindowsCommandLine("C:\\bin\\cl\u0000aude.exe", ["--x"]);
check("a NUL in the executable path is refused", rb.ok === false && rb.message.includes("executable"));

// end to end through the REAL argv builder: a profile model of `opus\0` must be caught
const args = buildSpawnArgs({ settingsPath: "C:\\s.json", mode: "acceptEdits", mcpServers: {}, mcpConfigPath: "C:\\m.json", model: "opus\u0000", disallowedTools: ["AskUserQuestion"] });
check("buildSpawnArgs carries the NUL through (so the preflight is the only line of defence)", args.some((a) => a.includes("\0")));
check("the preflight refuses the real builder's argv", preflightWindowsCommandLine(bin, args).ok === false);

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
