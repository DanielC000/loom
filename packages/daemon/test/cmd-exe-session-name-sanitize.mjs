import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card b8b9ab8b — on a .cmd/.bat claude bin the `-n <name>` argument is sanitized so a session named with
// cmd.exe metacharacters can still spawn; a non-.cmd bin keeps the name byte-identical; a hostile NON-name
// argument on a .cmd bin is still refused. Pure functions only: nothing is spawned.
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-cmd-sname-");
const { engineSessionNameArg, buildSpawnArgs, preflightWindowsCommandLine } = await import("../dist/pty/host.js");

const CMD = "C:\\npm\\claude.cmd";
const base = { settingsPath: "C:\\s\\x.json", mode: "acceptEdits", mcpServers: {}, mcpConfigPath: "C:\\s\\m.json" };
const argsFor = (bin, name) => buildSpawnArgs({ ...base, sessionName: engineSessionNameArg(name, bin) });
const nameOf = (args) => args[args.indexOf("-n") + 1];

for (const name of ["R&D", "50%", "a\"b", "x^y|z", "a<b>c", "f(x)", "l1\nl2"]) {
  const args = argsFor(CMD, name);
  check(`.cmd: ${JSON.stringify(name)} spawns without refusal`, preflightWindowsCommandLine(CMD, args).ok === true);
  check(`.cmd: ${JSON.stringify(name)} -n value has no refused character`, !/["%&|<>^()\r\n]/.test(nameOf(args)));
}
check("trailing-dot .cmd bin (same predicate) is sanitized", engineSessionNameArg("R&D", "C:\\npm\\claude.cmd. ") === "R_D");
check("a spaced name keeps its words", engineSessionNameArg("R & D team", CMD) === "R _ D team");
check("a clean name is unchanged on .cmd", engineSessionNameArg("Dev worker", CMD) === "Dev worker");

for (const bin of ["C:\\bin\\claude.exe", "C:\\bin\\claude", "/usr/bin/claude"]) {
  for (const name of ["R&D", "50%", "a\"b", "x^y|z"]) {
    check(`${bin}: ${JSON.stringify(name)} is byte-identical`, engineSessionNameArg(name, bin) === name);
  }
}

// Positive control: the refusal is intact for a non-name argument, and for an UNsanitized name.
{
  const args = buildSpawnArgs({ ...base, model: "x&calc", sessionName: engineSessionNameArg("R&D", CMD) });
  check("hostile --model on a .cmd bin is still refused", preflightWindowsCommandLine(CMD, args).ok === false);
  const raw = buildSpawnArgs({ ...base, sessionName: "R&D" });
  check("an unsanitized `R&D` name IS refused (proves the sanitizer is what makes it pass)", preflightWindowsCommandLine(CMD, raw).ok === false);
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
