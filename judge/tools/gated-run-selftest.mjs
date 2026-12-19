#!/usr/bin/env node
// Self-test of tools/gated-run.mjs and tools/scrub-log.mjs: the RAM line comes first, the child's output reaches the log only scrubbed (a UTF-16LE wsl.exe
// warning included, on every exit path), output that still names the host is refused, the exit code propagates, both timeouts and a runner signal clean up,
// and with scrubbing swapped for a pass-through the leak check goes red.
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MIN_KB, REMOTE_MIN_KB, REMOTE_PROBE_TIMEOUT_MS, exitStatus, gatedRun, parse, remoteScrubEnv } from "./gated-run.mjs";

let failures = 0;
const t = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const tool = path.join(here, "gated-run.mjs");
const scrubLog = path.join(here, "scrub-log.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gated-st-"));
const logOf = (n) => path.join(tmp, n);
const read = (f) => fs.readFileSync(f, "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fake = "some.owner";
const scrubOpts = { home: `C:\\Users\\${fake}`, user: fake, ci: false, wsl: false };
const wslLine = `wsl: Unbekannter Schl\u00fcssel \u201ewsl2.pageReporting\u201c in C:\\Users\\${fake}\\.wslconfig:6\n`;
const child = (src, ...rest) => ({ cmd: process.execPath, args: ["-e", src, ...rest] });
const emit16 = `process.stdout.write(Buffer.from(process.argv[1], "utf16le")); process.stderr.write("err-line\\n"); process.exit(7);`;
const hangAfterPrinting = `process.stdout.write(process.argv[1]); if (process.argv[2]) require("fs").writeFileSync(process.argv[2], "x"); setInterval(() => {}, 1000)`;
const base = { minKb: 1000, pollMs: 5, readFree: () => 123456, scrubOpts, tmpRoot: tmp };
const freeLabel = process.platform === "win32" ? "FreePhysicalMemory" : "MemAvailable";
const leftovers = () => fs.readdirSync(tmp).filter((n) => n.startsWith("gated-run-"));
const until = async (cond) => { for (const stop = Date.now() + 15_000; !cond(); await sleep(10)) if (Date.now() > stop) throw new Error("timed out waiting for an observable event"); };

try {
  const log = logOf("ok.txt");
  const code = await gatedRun({ ...base, log, ...child(emit16, wslLine) });
  const text = read(log);
  t("the child's exit code is returned", code === 7);
  t(`the RAM reading is the log's first line, labelled ${freeLabel} on this host`, text.split("\n")[0].startsWith(`RAM-GATE ${freeLabel}=123456KB min=1000KB waited=`));
  t("a UTF-16LE home-path line is decoded and scrubbed in the log", text.includes("in <home>\\.wslconfig:6") && !text.includes(fake));
  t("stderr lands in the log and EXIT=<code> is the last line", text.includes("err-line") && text.endsWith("EXIT=7\n"));
  t("the temp dir is removed after a normal run", leftovers().length === 0);

  const leak = logOf("leak.txt");
  await gatedRun({ ...base, log: leak, scrub: (b) => b.toString("utf16le"), check: () => false, ...child(emit16, wslLine) });
  t("control: with scrubbing and the leak check swapped out the same run leaks the name", read(leak).includes(fake));

  const refused = logOf("refused.txt");
  const cr = await gatedRun({ ...base, log: refused, scrub: (b) => b.toString("utf16le"), ...child(emit16, wslLine) });
  t("a pass-through scrub with the real leak check is refused: SCRUB-REFUSED, no name, run exits 211, the command's own EXIT still logged", cr === 211 && /\nSCRUB-REFUSED: /.test(read(refused)) && !read(refused).includes(fake) && read(refused).endsWith("EXIT=7\n"));
  const bare = logOf("bare.txt");
  const cb = await gatedRun({ ...base, log: bare, ...child(`console.log("by " + process.argv[1] + " today")`, fake) });
  t("a bare user name that no path scrub touches is refused too", cb === 211 && !read(bare).includes(fake) && /SCRUB-REFUSED/.test(read(bare)));

  const wslOpts = { home: "/home/fakewsl", user: "fakewsl", ci: false, wsl: true, winUsers: ["fakewin"] };
  const wslLog = logOf("wsl.txt");
  const cw = await gatedRun({ ...base, scrubOpts: wslOpts, log: wslLog, ...child(`console.log("PATH=" + process.argv[1] + " by " + process.argv[2])`, "/mnt/c/Users/fakewin/bin:C:\\USERS\\FAKEWIN\\x", "fakewsl") });
  t("a WSL run scrubs the Windows user's path forms and leaves the Linux user's bare name alone", cw === 0 && read(wslLog).includes("PATH=<home>/bin:<home>\\x by fakewsl") && !/fakewin/i.test(read(wslLog)));
  const wslBare = logOf("wsl-bare.txt");
  const cwb = await gatedRun({ ...base, scrubOpts: wslOpts, log: wslBare, ...child(`console.log("by " + process.argv[1])`, "fakewin") });
  t("a WSL run that prints the Windows user's bare name is refused", cwb === 211 && /SCRUB-REFUSED/.test(read(wslBare)) && !/fakewin/i.test(read(wslBare)));
  const warned = logOf("warned.txt");
  await gatedRun({ ...base, scrubOpts: { ...wslOpts, winUsers: [] }, log: warned, ...child("0") });
  const wl = read(warned).split("\n");
  t("a WSL run whose Windows user could not be derived logs a SCRUB-WARNING line right after the RAM-GATE line, naming nobody", wl[0].startsWith("RAM-GATE ") && wl[1].startsWith("SCRUB-WARNING: ") && !read(warned).includes("fakewsl"));
  t("no warning line when the Windows user is known or the host is not WSL", !read(wslLog).includes("SCRUB-WARNING") && !text.includes("SCRUB-WARNING"));
  const winHost = { home: "C:\\Users\\fakewin", user: "fakewin", ci: true, wsl: false, winUsers: [] };
  const asks = [];
  const wslRun = (state, homes = []) => () => { asks.push(state); return { state, homes }; };
  const printHome = child(`console.log("cwd " + process.argv[1] + " by fakewsl")`, "/home/fakewsl/proj");
  const homeLog = logOf("linux-home.txt");
  const ch = await gatedRun({ ...base, scrubOpts: { ...winHost, wslRun: wslRun("ok", ["/home/fakewsl"]) }, log: homeLog, ...printHome });
  t("a Windows-side run scrubs a WSL /home/<user> path and leaves the bare name alone", ch === 0 && read(homeLog).includes("cwd <home>/proj by fakewsl") && !read(homeLog).includes("/home/fakewsl") && !read(homeLog).includes("SCRUB-WARNING"));
  const homeLog16 = logOf("linux-home16.txt");
  await gatedRun({ ...base, scrubOpts: { ...winHost, wslRun: wslRun("ok", ["/home/fakewsl"]) }, log: homeLog16, ...child(emit16, "tee /home/fakewsl/x\r\n") });
  t("a UTF-16LE WSL /home/<user> line is scrubbed too", read(homeLog16).includes("tee <home>/x") && !read(homeLog16).includes("fakewsl"));
  const unscrubbed = logOf("linux-home-unscrubbed.txt");
  const cu = await gatedRun({ ...base, scrubOpts: { ...winHost, wslRun: wslRun("ok", []) }, log: unscrubbed, ...printHome });
  t("control: with no derived WSL home the same line is written unscrubbed (the scrub is what hides it)", cu === 0 && read(unscrubbed).includes("/home/fakewsl/proj"));
  const failedLog = logOf("linux-failed.txt");
  await gatedRun({ ...base, scrubOpts: { ...winHost, wslRun: wslRun("failed") }, log: failedLog, ...printHome });
  const fl = read(failedLog).split("\n");
  t("a failed WSL derivation logs a name-free SCRUB-WARNING before the output", fl[0].startsWith("RAM-GATE ") && fl[1].startsWith("SCRUB-WARNING: ") && fl[2].startsWith("cwd ") && !fl[1].includes("fakewsl"));
  const absentLog = logOf("linux-absent.txt");
  await gatedRun({ ...base, scrubOpts: { ...winHost, wslRun: wslRun("absent") }, log: absentLog, ...printHome });
  t("an absent wsl.exe logs no warning", !read(absentLog).includes("SCRUB-WARNING"));
  asks.length = 0;
  await gatedRun({ ...base, scrubOpts: { ...winHost, wslRun: wslRun("failed") }, log: logOf("no-home.txt"), ...child(`console.log("no path here")`) });
  t("a run whose output mentions no /home/ path never asks wsl.exe and logs no warning", asks.length === 0 && !read(logOf("no-home.txt")).includes("SCRUB-WARNING"));
  const exits87 = logOf("exits87.txt");
  const c87 = await gatedRun({ ...base, log: exits87, ...child("process.exit(211)") });
  t("a command that itself exits 211 is told apart from a refusal by its log (no SCRUB-REFUSED line)", c87 === 211 && !/SCRUB-REFUSED/.test(read(exits87)) && read(exits87).endsWith("EXIT=211\n"));

  const low = logOf("low.txt");
  const marker = logOf("ran.txt");
  const c3 = await gatedRun({ ...base, log: low, readFree: () => 5, waitMs: 30, ...child(`require("fs").writeFileSync(process.argv[1], "x")`, marker) });
  t("memory that never clears exits 3 without running the command", c3 === 3 && /^GATE-TIMEOUT free=5KB min=1000KB/.test(read(low)) && !fs.existsSync(marker));

  const slow = logOf("slow.txt");
  const c124 = await gatedRun({ ...base, log: slow, runMs: 2000, ...child(hangAfterPrinting, `${scrubOpts.home}\\x ${wslLine}`) });
  t("a command that outlives --run-s is killed and the run exits 124", c124 === 124 && read(slow).includes("RUN-TIMEOUT") && read(slow).endsWith("EXIT=124\n"));
  t("the output printed before the timeout is in the log, scrubbed", read(slow).includes("<home>\\x") && read(slow).includes("in <home>\\.wslconfig:6") && !read(slow).includes(fake));
  t("the temp dir is removed after a timeout", leftovers().length === 0);

  const sig = logOf("sig.txt");
  const signals = new EventEmitter();
  const started = logOf("started.txt");
  const pending = gatedRun({ ...base, log: sig, signals, runMs: 20_000, ...child(hangAfterPrinting, `${scrubOpts.home}\\x\n`, started) });
  await until(() => fs.existsSync(started));
  signals.emit("SIGTERM");
  const csig = await pending;
  t("a SIGTERM to the runner kills the command, scrubs and appends what it printed, and exits 128+15", csig === 143 && read(sig).includes("<home>\\x") && !read(sig).includes(fake) && read(sig).includes("RUN-INTERRUPTED by SIGTERM") && read(sig).endsWith("EXIT=143 SIGNAL=SIGTERM\n"));
  t("the temp dir is removed and the signal handlers are detached after an interrupt", leftovers().length === 0 && signals.eventNames().length === 0);
  const sig2 = logOf("sig2.txt");
  const done = await gatedRun({ ...base, log: sig2, signals, ...child("0") });
  t("handlers are detached after a normal run too", done === 0 && signals.eventNames().length === 0);

  t("exitStatus reports 128+N for a signal kill and keeps a plain code", exitStatus(null, "SIGKILL").code === 128 + os.constants.signals.SIGKILL && exitStatus(null, "SIGTERM").signal === "SIGTERM" && exitStatus(3, null).code === 3 && exitStatus(0, null).code === 0 && exitStatus(null, null).code === 1);
  if (process.platform !== "win32") {
    const killed = logOf("killed.txt");
    const ck = await gatedRun({ ...base, log: killed, ...child(`process.kill(process.pid, "SIGKILL")`) });
    t("a command killed by a signal logs EXIT=<128+N> and the signal name", ck === 137 && read(killed).endsWith("EXIT=137 SIGNAL=SIGKILL\n"));
  } else console.log("SKIP  a signal-killed child (Windows reports no signals); the exitStatus unit above covers the mapping");

  const cli = logOf("cli.txt");
  const realUser = os.userInfo().username;
  const clir = spawnSync(process.execPath, [tool, "--min-kb", "1", cli, "--", process.execPath, "-e", `process.stdout.write(Buffer.from(process.argv[1], "utf16le")); process.exit(5)`, `C:\\Users\\${realUser}\\x ${os.homedir()}\n`], { encoding: "utf8" });
  const clitext = read(cli);
  t("the CLI propagates the command's exit code and scrubs the real home out of a UTF-16LE line", clir.status === 5 && clitext.includes("<home>") && !clitext.includes(realUser) && clitext.endsWith("EXIT=5\n"));
  const usage = (...argv) => spawnSync(process.execPath, [tool, ...argv], { encoding: "utf8" }).status;
  t("the CLI refuses a missing command, an unknown flag, a --flag=value token and a second positional with exit 2", [[cli], ["--bogus", cli, "--", "x"], ["--min-kb=1", cli, "--", "x"], [cli, "extra", "--", "x"], ["--min-kb", cli, "--", "x"]].every((a) => usage(...a) === 2));
  t("parse accepts the documented shape", parse(["--run-s", "5", "log", "--", "cmd", "-a"])?.runMs === 5000 && parse(["log", "--", "cmd", "--flag=1"])?.args.join() === "--flag=1");

  t("--remote lowers the local RAM gate to the remote floor unless --min-kb is given, and a plain run keeps the default", parse(["--remote", "box", "log", "--", "c"])?.minKb === REMOTE_MIN_KB && parse(["--remote", "box", "--min-kb", "9", "log", "--", "c"])?.minKb === 9 && parse(["log", "--", "c"])?.minKb === DEFAULT_MIN_KB);
  t("--remote needs a host name", parse(["--remote", "log", "--", "c"]) === null && parse(["--remote"]) === null);
  const HOST = "192.0.2.7";
  // a made-up user name stands for the box's; the real one is never written here
  const BOX_USER = "quentin";
  const LOGIN = `/home/boxuser\n${BOX_USER}\n`;
  const ssh = (status, stdout, named = { status: 0, stdout: `hostname ${HOST}\n` }) => { const run = (cmd, a, opts) => { if (a.includes("-G")) { run.seenG = [cmd, ...a]; return named; } run.seen = [cmd, ...a]; run.opts = opts; return { status, stdout }; }; return run; };
  const env = remoteScrubEnv("box", ssh(0, LOGIN));
  t("remoteScrubEnv switches wsl.exe off and names exactly the host's home as the extra homes", env?.JUDGE_WSL_EXE === "none" && env.JUDGE_SCRUB_EXTRA_HOMES === "/home/boxuser");
  const cliRun = (extra, args) => spawnSync(process.execPath, [...args], { encoding: "utf8", env: { ...process.env, JUDGE_SCRUB_EXTRA_HOMES: extra }, timeout: 60000 });
  const noLog = logOf("mangled.txt");
  const g1 = cliRun("C:/Program Files/Git/home/someone", [tool, "--min-kb", "1", noLog, "--", process.execPath, "-e", "1"]);
  const g2 = cliRun("/home/ok,C:\\x\\home\\someone", [tool, "--min-kb", "1", noLog, "--", process.execPath, "-e", "1"]);
  const g3 = cliRun("C:/Program Files/Git/home/someone", [tool, "--remote", "no-such-host.invalid", noLog, "--", process.execPath, "-e", "1"]);
  const s1 = cliRun("C:/Program Files/Git/home/someone", [scrubLog, noLog]);
  t("gated-run and scrub-log refuse, exit 2, a JUDGE_SCRUB_EXTRA_HOMES that Git Bash rewrote to a drive path or a backslash path, writing no log and not echoing the value", [g1, g2, g3, s1].every((r) => r.status === 2 && /MSYS2_ENV_CONV_EXCL/.test(r.stderr) && !r.stderr.includes("someone")) && !fs.existsSync(noLog));
  const okRun = cliRun("/home/someone", [tool, "--min-kb", "1", logOf("posix-ok.txt"), "--", process.execPath, "-e", "1"]);
  t("a POSIX JUDGE_SCRUB_EXTRA_HOMES is accepted", okRun.status === 0);
  const probe = ssh(0, LOGIN);
  remoteScrubEnv("box", probe);
  t("remoteScrubEnv asks over ssh with BatchMode, a connect timeout and an overall timeout", probe.seen.join(" ").includes("BatchMode=yes -o ConnectTimeout=10 -- box") && probe.opts.timeout === REMOTE_PROBE_TIMEOUT_MS);
  t("remoteScrubEnv refuses a host whose home cannot be read: ssh failed, a timeout (no status), no absolute home", [ssh(255, ""), () => ({ status: null, error: { code: "ETIMEDOUT" } }), ssh(0, "banner text\n")].every((run) => remoteScrubEnv("box", run) === null));
  const refusedCli = spawnSync(process.execPath, [tool, "--remote", "no-such-host.invalid", logOf("refused-remote.txt"), "--", process.execPath, "-e", "1"], { encoding: "utf8", timeout: 60000 });
  t("the CLI refuses a --remote host it cannot read the home of, with exit 2 and no log written", refusedCli.status === 2 && /cannot read \$HOME on/.test(refusedCli.stderr) && !fs.existsSync(logOf("refused-remote.txt")));

  const khWord = ["Permanently", "added"].join(" ");
  const kh = (h) => `Warning: ${khWord} '${h}' (ED25519) to the list of known hosts.`;
  const hostEnv = remoteScrubEnv("box", ssh(0, LOGIN), { JUDGE_SCRUB_EXTRA_HOSTS: "198.51.100.4" });
  t("remoteScrubEnv adds the host's address from `ssh -G` to the caller's extra hosts", hostEnv?.JUDGE_SCRUB_EXTRA_HOSTS === `198.51.100.4,${HOST}`);
  const echoed = remoteScrubEnv("box", ssh(0, LOGIN, { status: 0, stdout: "hostname box\n" }), {});
  t("remoteScrubEnv: an alias ssh echoes back (not configured) adds no host and does not refuse", echoed?.JUDGE_SCRUB_EXTRA_HOSTS === "" && echoed.JUDGE_SCRUB_EXTRA_HOMES === "/home/boxuser");
  const echoOf = (dest) => remoteScrubEnv(dest, ssh(0, LOGIN, { status: 0, stdout: `hostname ${dest}\n` }), {})?.JUDGE_SCRUB_EXTRA_HOSTS;
  t("remoteScrubEnv: a destination that IS an address or a dotted name is echoed back by ssh -G and still scrubbed (ssh's own error lines name it)", echoOf("192.0.2.50") === "192.0.2.50" && echoOf("box.example.test") === "box.example.test" && echoOf("2001:db8::7") === "2001:db8::7" && echoOf("box") === "");
  const namedAs = (stdout) => remoteScrubEnv("box.lan", ssh(0, LOGIN, { status: 0, stdout }), {});
  t("remoteScrubEnv: a trailing-dot name from ssh -G is kept without the dot, so gated-run, scrub-log and collect all see the one value", namedAs("hostname laptop.lan.\n")?.JUDGE_SCRUB_EXTRA_HOSTS === "laptop.lan");
  t("remoteScrubEnv refuses (null, so exit 2) a derived hostname that is no IP address or host name, rather than dropping it silently", ["hostname 192.0.2.999\n", "hostname bad_host!\n", "hostname 0x7f000001\n", "hostname laptop.lan..\n"].every((out) => namedAs(out) === null));
  t("remoteScrubEnv: the echoed destination is merged with the caller's list, once", remoteScrubEnv("192.0.2.50", ssh(0, LOGIN, { status: 0, stdout: "hostname 192.0.2.50\n" }), { JUDGE_SCRUB_EXTRA_HOSTS: "198.51.100.4,192.0.2.50" }).JUDGE_SCRUB_EXTRA_HOSTS === "198.51.100.4,192.0.2.50");
  t("remoteScrubEnv refuses a host whose address `ssh -G` cannot name: ssh failed, no hostname line", [{ status: 255, stdout: "" }, { status: 0, stdout: "port 22\n" }, { status: null, error: { code: "ETIMEDOUT" } }].every((named) => remoteScrubEnv("box", ssh(0, LOGIN, named), {}) === null));
  const quiet = ssh(0, LOGIN);
  remoteScrubEnv("box", quiet);
  t("both ssh calls of remoteScrubEnv carry -o LogLevel=ERROR", quiet.seen.join(" ").includes("-o LogLevel=ERROR") && quiet.seenG.join(" ").includes("-o LogLevel=ERROR") && quiet.seenG.includes("-G"));
  // the box's login user: read with the home in ONE ssh call, merged with ssh -G's user and the caller's list, and every home-refusal of before kept
  const inner = ssh(0, LOGIN);
  const counted = (run) => { const w = (c, a, o) => { if (!a.includes("-G")) w.calls++; return run(c, a, o); }; w.calls = 0; return w; };
  const one = counted(inner);
  remoteScrubEnv("box", one);
  t("remoteScrubEnv reads the home and the login user in one ssh call: `echo $HOME; id -un`", one.calls === 1 && inner.seen.at(-1) === "echo $HOME; id -un");
  const names = (env, stdoutG = `hostname ${HOST}\n`, callerEnv = {}) => remoteScrubEnv("box", ssh(0, LOGIN, { status: 0, stdout: stdoutG }), callerEnv)?.JUDGE_SCRUB_BARE_NAMES?.split(",").sort().join(",");
  t("remoteScrubEnv names the login user (id -un) as JUDGE_SCRUB_BARE_NAMES", names() === BOX_USER);
  t("remoteScrubEnv adds ssh -G's user (a safety net) and the caller's list, lower-cased and once", names(undefined, `hostname ${HOST}\nuser Wanda\n`, { JUDGE_SCRUB_BARE_NAMES: `Alma,${BOX_USER}` }) === `alma,${BOX_USER},wanda`);
  t("remoteScrubEnv: a user line of ssh -G that is no usable name is ignored, never fatal", names(undefined, `hostname ${HOST}\nuser ab\n`) === BOX_USER);
  const bad = [["a banner for the home", "banner text\n"], ["no user line", "/home/boxuser\n"], ["an empty user line", "/home/boxuser\n\n"], ["a third line", `/home/boxuser\n${BOX_USER}\nextra\n`], ["a relative home", `boxuser\n${BOX_USER}\n`], ["a home with a space", `/home/box user\n${BOX_USER}\n`], ["a home with a comma", `/home/box,user\n${BOX_USER}\n`], ["a user under three characters", "/home/boxuser\nab\n"], ["a user with a space", "/home/boxuser\nquen tin\n"], ["the user first, then the home", `${BOX_USER}\n/home/boxuser\n`]];
  t("remoteScrubEnv refuses (null, so exit 2) every login output that is not exactly an absolute home line then a usable user name: " + bad.map(([w]) => w).join("; "), bad.every(([, out]) => remoteScrubEnv("box", ssh(0, out)) === null));
  t("remoteScrubEnv accepts CRLF line endings and no trailing newline, and refuses a failed or timed-out probe", remoteScrubEnv("box", ssh(0, `/home/boxuser\r\n${BOX_USER}`))?.JUDGE_SCRUB_BARE_NAMES === BOX_USER && remoteScrubEnv("box", ssh(255, LOGIN)) === null && remoteScrubEnv("box", () => ({ status: null, error: { code: "ETIMEDOUT" }, stdout: LOGIN })) === null);
  const userLog = logOf("user.txt");
  const userOpts = { ...scrubOpts, bareNames: [BOX_USER] };
  const cUser = await gatedRun({ ...base, scrubOpts: userOpts, log: userLog, ...child('console.log("owner " + process.argv[1] + ", " + process.argv[1].toUpperCase())', BOX_USER) });
  t("gated-run replaces the box user's name in the child's output by <user>, whole words in any case, and exits 0", cUser === 0 && read(userLog).includes("owner <user>, <user>\n") && !read(userLog).toLowerCase().includes(BOX_USER));
  const splitLog = logOf("user-split.txt");
  const cSplit = await gatedRun({ ...base, scrubOpts: userOpts, log: splitLog, ...child("console.log(process.argv[1].slice(0, 4)); console.log(process.argv[1].slice(4))", BOX_USER) });
  t("gated-run refuses a user name that survives (split across two lines): exit 211, a category in the log, never the name", cSplit === 211 && /SCRUB-REFUSED: another machine's user name survived/.test(read(splitLog)) && !read(splitLog).toLowerCase().includes(BOX_USER));
  const idStub = logOf("ssh-id-stub.mjs");
  fs.writeFileSync(idStub, `if (process.argv.includes("-G")) { console.log("hostname ${HOST}"); console.log("user wanda"); } else { if (process.env.STUB_ID === "fail") process.exit(255); console.log("/home/stubbox"); console.log("${BOX_USER}"); }\n`);
  const remoteLog = logOf("remote-e2e.txt");
  const remoteArgs = (log) => [tool, "--remote", "judgebox-stub", "--min-kb", "1", log, "--", process.execPath, "-e", 'console.log("owner " + process.argv.slice(1).join(" "))', BOX_USER, "wanda", HOST, "/home/stubbox"];
  const rr = spawnSync(process.execPath, remoteArgs(remoteLog), { encoding: "utf8", env: { ...process.env, LOOM_SSH_RUN_STUB: idStub, JUDGE_SCRUB_EXTRA_HOSTS: "", JUDGE_SCRUB_BARE_NAMES: "" } });
  t("gated-run --remote derives the box user over ssh and scrubs it, with the address and the home, from the child's output", rr.status === 0 && read(remoteLog).includes("owner <user> <user> <host> <home>\n") && !read(remoteLog).includes(BOX_USER), rr.stderr);
  const rrFailLog = logOf("remote-id-fail.txt");
  const rrFail = spawnSync(process.execPath, remoteArgs(rrFailLog), { encoding: "utf8", env: { ...process.env, LOOM_SSH_RUN_STUB: idStub, STUB_ID: "fail", JUDGE_SCRUB_EXTRA_HOSTS: "", JUDGE_SCRUB_BARE_NAMES: "" } });
  t("gated-run --remote refuses, exit 2 and no log, when the login probe fails (the user could not be derived), and does not echo the name", rrFail.status === 2 && /cannot read \$HOME on/.test(rrFail.stderr) && !fs.existsSync(rrFailLog) && !rrFail.stderr.includes(BOX_USER));
  const rrBadLog = logOf("remote-bad-names.txt");
  const rrBad = spawnSync(process.execPath, remoteArgs(rrBadLog), { encoding: "utf8", env: { ...process.env, LOOM_SSH_RUN_STUB: idStub, JUDGE_SCRUB_EXTRA_HOSTS: "", JUDGE_SCRUB_BARE_NAMES: `${BOX_USER} wanda` } });
  t("gated-run refuses a malformed JUDGE_SCRUB_BARE_NAMES with exit 2, no log, and without echoing it", rrBad.status === 2 && /JUDGE_SCRUB_BARE_NAMES/.test(rrBad.stderr) && !rrBad.stderr.includes(BOX_USER) && !fs.existsSync(rrBadLog));
  const hostLog = logOf("host.txt");
  const hostScrub = { ...scrubOpts, hosts: [HOST] };
  const cHost = await gatedRun({ ...base, scrubOpts: hostScrub, log: hostLog, ...child(`console.log("connect " + process.argv[1] + " ok")`, HOST) });
  t("gated-run scrubs an extra host's address out of the child's output", cHost === 0 && read(hostLog).includes("connect <host> ok") && !read(hostLog).includes(HOST));
  const khLog = logOf("kh.txt");
  const cKh = await gatedRun({ ...base, scrubOpts: hostScrub, log: khLog, ...child(`console.error(process.argv[1])`, kh(HOST)) });
  t("gated-run refuses output carrying the known-hosts warning for a configured address: exit 211, neither the address nor the warning in the log", cKh === 211 && /SCRUB-REFUSED/.test(read(khLog)) && !read(khLog).includes(HOST) && !read(khLog).includes(khWord));
  const khName = logOf("kh-name.txt");
  const cKhName = await gatedRun({ ...base, log: khName, ...child(`console.error(process.argv[1])`, kh("box.example.test")) });
  t("gated-run refuses the warning for a host name with no extra hosts configured", cKhName === 211 && /SCRUB-REFUSED/.test(read(khName)) && !read(khName).includes(khWord));
  const unrelated = logOf("added.txt");
  const cAdded = await gatedRun({ ...base, log: unrelated, ...child(`console.log("3 files added")`) });
  t("control: an unrelated line containing 'added' is kept and the run exits 0", cAdded === 0 && read(unrelated).includes("3 files added"));

  const mk = (name, bytes) => { const f = logOf(name); fs.writeFileSync(f, bytes); return f; };
  const clean = mk("sl-clean.txt", Buffer.from(`ok ${os.homedir()}\n`));
  const dirty = mk("sl-dirty.txt", Buffer.from(`C:\\Users\\${realUser.slice(0, 2)}\n${realUser.slice(2)}\\x\n`));
  const sl = spawnSync(process.execPath, [scrubLog, clean, dirty], { encoding: "utf8" });
  t("scrub-log scrubs a clean-able file, replaces a file that still leaks (a path split across two lines) with SCRUB-REFUSED, and exits 1", sl.status === 1 && read(clean) === "ok <home>\n" && /^SCRUB-REFUSED: [^\n]*\n$/.test(read(dirty)) && !read(dirty).includes(realUser));
  t("scrub-log with no arguments exits 2", spawnSync(process.execPath, [scrubLog], { encoding: "utf8" }).status === 2);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) { console.error(`${failures} gated-run selftest failure(s)`); process.exit(1); }
console.log("gated-run selftest ok");
