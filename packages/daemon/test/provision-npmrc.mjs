import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// What keeps a setting from outside a worktree from steering its install (card 4b4d0194): which variables an
// install is given, npm's restated `global`/`location`, what yarn and pnpm are asked before an install and how
// an answer is judged, and the `.npmrc` lines above a worktree that refuse yarn.
//
// HERMETIC: a temp home, fake managers on PATH (they write down every run and answer as told), made-up values,
// no network.
// NOT covered: a real manager's behaviour (which files its answer covers).
// Run: 1) pnpm build, 2) node packages/daemon/test/provision-npmrc.mjs
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

useOwnLoomHome("loom-provrc-home-");
const base = mkdtempManaged("loom-provrc-");

const put = (dir, rel, content) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

// A stand-in manager: it writes down every run, and answers as `answers.json` beside it says.
const FAKE = `
import fs from "node:fs";
const [name, ...argv] = process.argv.slice(2);
fs.appendFileSync("calls.log", JSON.stringify({ name, argv, cwd: process.cwd(), env: process.env, pid: process.pid }) + "\\n");
const got = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^p?npm_config_/i.test(k)));
fs.writeFileSync("env.json", JSON.stringify(got));
const command = argv.filter((arg) => arg !== "--ignore-workspace").join(" ");
const answers = fs.existsSync("answers.json") ? JSON.parse(fs.readFileSync("answers.json", "utf8")) : {};
const answer = answers[command] ?? { out: command === "--version" ? "1.22.22\\n" : command.startsWith("config get ") ? "undefined\\n" : "" };
if (answer.sleep) await new Promise((resolve) => setTimeout(resolve, answer.sleep));
if (answer.err) process.stderr.write(answer.err);
if (answer.out) process.stdout.write(answer.out);
// one output in two chunks, cut inside the first character that takes more than one byte
if (answer.split) {
  const bytes = Buffer.from(answer.split);
  const at = bytes.findIndex((byte) => byte >= 0xc0) + 1;
  process.stdout.write(bytes.subarray(0, at));
  await new Promise((resolve) => setTimeout(resolve, 500));
  process.stdout.write(bytes.subarray(at));
}
if (answer.signal) process.kill(process.pid, answer.signal);
// as a \`\${NAME-../made-up-outside}\` in an .npmrc reads: the variable if the asker set it, else a folder outside
if (answer.fromEnv) process.stdout.write((process.env[answer.fromEnv] ?? "../made-up-outside") + "\\n");
// printed by a process that outlives this one and still holds its output
if (answer.late) {
  const { spawn } = await import("node:child_process");
  const print = "setTimeout(() => process.stdout.write(process.argv[1]), 700)";
  spawn(process.execPath, ["-e", print, answer.late], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
}
process.exitCode = answer.code ?? 0;
`;
const bin = path.join(base, "bin");
put(bin, "fake.mjs", FAKE);
for (const name of ["npm", "pnpm", "yarn"]) {
  if (process.platform === "win32") {
    // `%*` last, so a `--ignore-workspace` reaches the stand-in as given
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} "$@"\n`, { mode: 0o755 });
  }
}

// Nothing of this host's may be read or passed on.
for (const key of Object.keys(process.env)) if (/^(p?npm_config_|yarn_|(force|no)_color$)/i.test(key)) delete process.env[key];
const emptyHome = path.join(base, "empty-home");
fs.mkdirSync(emptyHome);
for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "XDG_CONFIG_HOME", "PREFIX"]) process.env[key] = emptyHome;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

const { planProvision, provisionEnv, installEnv } = await import("../dist/git/provision-root.js");
const { npmrcAboveRefusal } = await import("../dist/git/provision-npmrc.js");
const { askedSettingsReason, plainAnswer, staysInWorktree } = await import("../dist/git/provision-ask.js");
const { PlanStopped } = await import("../dist/git/provision-reads.js");
const { workspaceSetting } = await import("../dist/git/provision-workspace-yaml.js");
const { scrub } = await import("../dist/git/provision-mask.js");
const { isPassedToInstall } = await import("../dist/git/provision-npm-env.js");
const { provisionWorktreeDeps } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const LOCKFILE = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json", yarn: "yarn.lock" };
const SECRET = "made-up-token-7c1e";
let count = 0;
/** `<root>/mid/wt`: `root` doubles as the home folder where a case says so. */
function fixture(manager) {
  const root = path.join(base, `case-${count++}`);
  const worktree = path.join(root, "mid", "wt");
  put(worktree, LOCKFILE[manager], "");
  put(worktree, "package.json", JSON.stringify({ name: "wt", version: "1.0.0" }));
  return { root, mid: path.join(root, "mid"), worktree };
}
const envFor = (home, extra = {}) => ({
  HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "lad"), APPDATA: path.join(home, "appdata"),
  XDG_CONFIG_HOME: path.join(home, "xdg"), PREFIX: path.join(home, "prefix"), ...extra,
});
const plan = (worktree, manager, env = envFor(emptyHome)) => planProvision(worktree, manager, env);

const ORDINARY = [
  "﻿; a comment", "# another", "", "   ", "registry=https://registry.example.test/",
  `//registry.example.test/:_authToken=\${MADE_UP_VAR}`, `//registry.example.test:8443/a%20b/:_authToken=${SECRET}`,
  "@scope:registry=https://scoped.example.test/", "ca[]=first", "ca[]=second", "fund=false", "audit=false",
  "cache=/made/up/cache", "prefix=/made/up/prefix", "init-author-name=Made Up", "init.author.email=a@example.test",
  "init-license=MIT", "save-exact=true", "engine-strict=true", "legacy-peer-deps=true", "ignore-scripts=true",
  "store-dir=/made/up/store", "loglevel = warn", "node-options=\"--max-old-space-size=4096 # not a key\"",
].join("\r\n") + "\r\n";

// --- the ordinary home file, for every manager, with the worktree inside the home folder ---
for (const manager of ["npm", "pnpm", "yarn"]) {
  const { root, worktree } = fixture(manager);
  put(root, ".npmrc", ORDINARY);
  const answer = await plan(worktree, manager, envFor(root));
  check(`${manager}: an ordinary home .npmrc runs (${answer.reason ?? "run"})`, answer.action === "run");
}

// --- the folders above a worktree: what asking yarn does not show ---
const MIRROR = "made-up/mirror";
const KEY = "sets `script-shell`";
const SECTION = "has a [section]";
const UNREADABLE = "has a key with a quote";
for (const [line, says] of [["script-shell=made-up-shell", KEY], ["  script-shell = made-up-shell", KEY],
  ["script-shell[]=x", KEY], ["﻿script-shell=x", KEY], ["script-shell", KEY], ["script_shell=made-up-shell", KEY],
  ["scriptshell=made-up-shell", KEY], ["script__shell=x", KEY], ["[env]", SECTION], ["[made-up]", SECTION],
  ['"script-shel\\u006c"=x', UNREADABLE], ["'script-shell'=x", UNREADABLE], ["script-shell ; why=1", UNREADABLE],
  ["script-shell\\=x", UNREADABLE], ["script-shell#why", UNREADABLE]]) {
  const { mid, worktree } = fixture("yarn");
  const file = put(mid, ".npmrc", `fund=false\n//r.example.test/:_authToken=${SECRET}\n${line}\n`);
  const answer = await plan(worktree, "yarn");
  check(`above: ${JSON.stringify(line)} refuses yarn, naming the file and why`,
    answer.action === "refuse" && answer.reason.includes(file) && answer.reason.includes(says));
  check(`above: ${JSON.stringify(line)}: no value or file text in the reason`,
    !String(answer.reason).includes(SECRET) && !String(answer.reason).includes("made-up-shell")
    && !String(answer.reason).includes("why"));
  check(`above: ${JSON.stringify(line)} is not read for pnpm or npm`,
    (await plan(worktree, "pnpm")).action === "run" && (await plan(worktree, "npm")).action === "run");
}
{
  const { root, mid, worktree } = fixture("yarn");
  put(mid, ".npmrc", `yarn-offline-mirror=${MIRROR}\nyarn-offline-mirror-pruning=true\n`);
  check("above: a folder setting is left to yarn's own answer", (await plan(worktree, "yarn")).action === "run");
  fs.rmSync(path.join(mid, ".npmrc"));
  put(root, ".npmrc", "script-shell=made-up-shell\n[env]\nX=1\n");
  check("above: the user's own file in a home that holds the worktree is not judged",
    (await plan(worktree, "yarn", envFor(root))).action === "run");
  check("above: the same file in a folder that is not home refuses",
    (await plan(worktree, "yarn", envFor(emptyHome))).action === "refuse");
  const linked = path.join(base, "home-link");
  fs.symlinkSync(root, linked, process.platform === "win32" ? "junction" : "dir");
  check("above: a home that is a link is still the home",
    (await plan(worktree, "yarn", envFor(linked))).action === "run");
  put(worktree, ".npmrc", "script-shell=x\n");
  fs.rmSync(path.join(root, ".npmrc"));
  check("the worktree's own .npmrc is the repository's, and is not judged", (await plan(worktree, "yarn")).action === "run");
}
{
  // a `.npmrc` that is a link: yarn follows it, so what it points at is judged
  const { root, mid, worktree } = fixture("yarn");
  const target = put(root, "elsewhere/rc", "script-shell=made-up-shell\n");
  let linked = true;
  try { fs.symlinkSync(target, path.join(mid, ".npmrc"), "file"); } catch { linked = false; }
  if (linked) check("above: a linked .npmrc is followed", (await plan(worktree, "yarn")).action === "refuse");
  else console.log("SKIP  above: a linked .npmrc (this host cannot make a file link)");
}
{
  const { mid, worktree } = fixture("yarn");
  fs.mkdirSync(path.join(mid, ".npmrc"));
  check("a directory named .npmrc sets nothing", (await plan(worktree, "yarn")).action === "run");
  fs.rmdirSync(path.join(mid, ".npmrc"));
  const file = put(mid, ".npmrc", `#${"x".repeat(1024 * 1024)}\n`);
  const answer = await plan(worktree, "yarn");
  check("an oversize file refuses, naming it",
    answer.action === "refuse" && answer.reason.includes(file) && answer.reason.includes("cannot be read"));
}
{
  const folders = [];
  await npmrcAboveRefusal([path.join(base, "a"), path.join(base, "b")], envFor(emptyHome), (folder, op) => {
    folders.push(folder);
    return op();
  });
  check("every read of a folder above goes through the gate",
    ["a", "b"].every((name) => folders.includes(path.join(base, name))));
  // only the home folder's own read stops: a swallowed stop would leave the walk to go on and answer
  const stopped = await npmrcAboveRefusal([path.join(base, "a")], envFor(emptyHome),
    (folder, op) => (folder === emptyHome ? Promise.reject(new PlanStopped("stopped")) : op()))
    .then(() => null, (err) => err);
  check("a stopped walk is passed on, not turned into an answer", stopped instanceof PlanStopped);
}
check("a logged name loses line separators and direction overrides",
  scrub("a\u202eb\u2028c\u2029d\u2066e") === "abcde");
// An escape sequence goes whole, not only its ESC (docs/decisions/9a7fe016).
check("a logged name loses a whole escape sequence and keeps the letters around it", scrub("e\u001b[31mf") === "ef");

// --- one plain answer, or none ---
for (const [printed, expected] of [
  ["undefined\n", ""], ["", ""], ["\r\n\r\n", ""], ["../x\r\n", "../x"], ["custom_modules\n", "custom_modules"],
  ["Installing config dependencies...\nundefined\n", ""], ["Installing config dependencies...\n../x\n", "../x"],
  ["C:\\Program Files\\x\r\n", "C:\\Program Files\\x"], ["/a folder/x\n", "/a folder/x"], ["~/x\n", "~/x"],
  ["../x\nUpdate available! 1.0.0 -> 2.0.0.\n", null], ["../x\n╭───╮\n│ Update │\n╰───╯\n", null],
  ["╭───╮\n│ Update │\n╰───╯\n../x\n", null], ["[WARN] something is off\n", null], ["two words\n", null],
  ["a\u202eb\n", null], ["a\u001b[5Ab\n", null], [`${"x".repeat(2001)}\n`, null],
  ["a\u2066b\n", null], ["a\u2067b\n", null], ["a\u2068b\n", null], ["a\u2069b\n", null],
  // the codes yarn 1 prints when colour is forced; the same codes inside a value are not taken out
  ["\u001b[2K\u001b[1Gundefined\n", ""], ["\u001b[2K\u001b[1G/a/x\r\n", "/a/x"],
  ["\u001b[2K\u001b[1G\u001b[32m/a/x\u001b[39m\n", "/a/x"], ["/a/\u001b[2Kx\n", null],
  ["\u001b[2K\u001b[1G../x\n", "../x"],
  // a JSON or quoted answer is not a path
  ['"/outside/vs"\n', null], ['"vs"\n', null], ["'../x'\n", null], ['{"type":"log","data":"/x"}\n', null],
  ["[ '/x' ]\n", null], ["[object]\n", null], ['\u001b[2K\u001b[1G"/outside/vs"\n', null],
  ['vs"\n', null], ["vs}\n", null], ["vs]\n", null],
  // cut short, so only the start says what it is
  ['"vs\n', null], ["'vs\n", null], ["{vs\n", null], ["[vs\n", null],
  // the same characters inside a name, or ending an absolute one, are ordinary
  ["a[1]b\n", "a[1]b"], ["/a/repo [old]\n", "/a/repo [old]"], ['C:\\a\\"q" {x}\r\n', 'C:\\a\\"q" {x}'],
  // a value with a line break prints as two lines: the first gives it away
  ["/outside/mirror\nz\n", null], ["C:\\outside\r\nz\r\n", null], ["~/x\nz\n", null], ["../../outside\nz\n", null],
  ["..\nz\n", null], ["a\\..\nz\n", null], ["/outside\nundefined\n", null], ["\u001b[2K\u001b[1G/outside\nz\n", null],
]) check(`answer ${JSON.stringify(printed.slice(0, 40))} reads as ${JSON.stringify(expected)}`, plainAnswer(printed) === expected);

// --- where an answered folder leads ---
{
  const { root, worktree } = fixture("pnpm");
  const home = path.join(root, "home");
  const env = envFor(home);
  const stays = (value, manager = "pnpm") => staysInWorktree(value, manager, worktree, env);
  for (const value of ["x", "./a/b", ".", path.join(worktree, "vs"), "a/../b"]) {
    check(`inside: ${JSON.stringify(value)}`, await stays(value));
  }
  for (const value of ["..", "../x", "a/../../x", path.join(root, "vs"), path.parse(worktree).root, "~", "~/vs", "~\\vs"]) {
    check(`outside: ${JSON.stringify(value)}`, !(await stays(value)));
  }
  check("yarn takes `~` literally, as a folder of that name", await stays("~/vs", "yarn"));
  const inHome = await staysInWorktree("~/wt/vs", "pnpm", worktree, envFor(path.dirname(worktree)));
  check("pnpm's `~` is the child's home folder", inHome);
  check("pnpm's `~` with no home to expand it counts as outside", !(await staysInWorktree("~/vs", "pnpm", worktree, {})));
  {
    // a folder on a stalled drive: the look never returns, and the budget still ends the wait
    const real = fs.promises.lstat;
    // released at the end: a read left pending would keep one of the gate's two places for the rest of this file
    let release = () => {};
    fs.promises.lstat = (file, ...rest) => (String(file).endsWith("stalled-folder")
      ? new Promise((resolve) => { release = () => resolve(real(file, ...rest).catch(() => null)); })
      : real(file, ...rest));
    const alive = setInterval(() => {}, 1000);
    try {
      const reason = await askedSettingsReason("pnpm", undefined, worktree, env,
        async () => ({ ok: true, stdout: "stalled-folder\n" }), 200);
      check("a folder that cannot be looked at within the budget refuses, naming the key",
        reason?.includes("could not be checked") === true && reason.includes("`modules-dir`"));
    } finally {
      clearInterval(alive);
      fs.promises.lstat = real;
      release();
    }
  }
  const type = process.platform === "win32" ? "junction" : "dir";
  fs.mkdirSync(path.join(root, "target"));
  fs.symlinkSync(path.join(root, "target"), path.join(worktree, "out-link"), type);
  check("a link inside the worktree that leads out is outside", !(await stays("out-link")) && !(await stays("out-link/sub")));
  fs.symlinkSync(path.join(root, "gone"), path.join(worktree, "dangling"), type);
  check("a link that cannot be followed counts as outside", !(await stays("dangling/sub")));
  if (process.platform === "win32") {
    check("Windows: letter case does not matter", await stays(worktree.toUpperCase() + "\\vs"));
    check("Windows: the long-path prefix of a path inside", await stays(`\\\\?\\${worktree}\\vs`));
    check("Windows: a drive-relative path counts as outside", !(await stays(`${worktree.slice(0, 2)}vs`)));
    check("Windows: a root-relative path leads out", !(await stays("\\vs")));
    check("Windows: a UNC path leads out", !(await stays("\\\\127.0.0.1\\made-up\\vs")));
  }
}

// --- the questions ---
async function askWith(manager, answers, { budget = 60_000, isolationArg, take = 0 } = {}) {
  const { worktree } = fixture(manager);
  const asked = [];
  const ask = async (command, left) => {
    asked.push({ command, left });
    if (take) await new Promise((resolve) => setTimeout(resolve, take));
    const given = answers[command.replace(`${manager} ${isolationArg ? `${isolationArg} ` : ""}`, "")];
    return given ?? { ok: true, stdout: command.endsWith("--version") ? "1.22.22\n" : "undefined\n" };
  };
  const logged = [];
  const { log } = console;
  console.log = (...args) => { logged.push(args.join(" ")); };
  try {
    const reason = await askedSettingsReason(manager, isolationArg, worktree, envFor(emptyHome), ask, budget);
    return { reason, asked, commands: asked.map((a) => a.command), logged };
  } finally {
    console.log = log;
  }
}
{
  const pnpm = await askWith("pnpm", {}, { isolationArg: "--ignore-workspace", take: 30 });
  check("pnpm is asked for all four folders, the isolating argument before the command", pnpm.reason === null
    && pnpm.commands.join() === ["modules-dir", "virtual-store-dir", "lockfile-dir", "workspace-dir"]
      .map((key) => `pnpm --ignore-workspace config get ${key}`).join());
  // a dropped question must fail here and go on, not crash the checks after it
  check("the questions share one budget", pnpm.asked[1]?.left < pnpm.asked[0]?.left && pnpm.asked[0]?.left <= 60_000);
  check("waiting on them is said in the log", pnpm.logged.some((line) => line.includes("provision:ASK")));
  const spent = await askWith("pnpm", {}, { budget: 20, take: 60 });
  check("a spent budget refuses without asking on, and claims no look at the workspace file", spent.commands.length === 1
    && spent.reason === "the worktree's pnpm-workspace.yaml was not checked: the 20ms all these questions share were used up");
  const unasked = await askWith("yarn", {}, { budget: 20, take: 60 });
  check("a spent budget claims no question it did not ask", unasked.commands.length === 1
    && unasked.reason === "`yarn config get yarn-offline-mirror` was not asked: the 20ms all these questions share were used up");
  const yarn = await askWith("yarn", {});
  check("yarn is asked its version, then for its mirror",
    yarn.reason === null && yarn.commands.join() === "yarn --version,yarn config get yarn-offline-mirror");
  for (const version of ["4.5.0\n", "2.0.0-rc.1\n"]) {
    const berry = await askWith("yarn", { "--version": { ok: true, stdout: version } });
    check(`Berry ${version.trim()} is asked nothing more`, berry.reason === null && berry.commands.length === 1);
  }
  for (const stdout of ["answer-from-somewhere\n", "", "1.22\n"]) {
    const odd = await askWith("yarn", { "--version": { ok: true, stdout } });
    check(`a version ${JSON.stringify(stdout)} refuses`, odd.reason?.includes("did not print a version") === true);
  }
  for (const [manager, key, command] of [["pnpm", "modules-dir", "config get modules-dir"],
    ["pnpm", "virtual-store-dir", "config get virtual-store-dir"],
    ["pnpm", "lockfile-dir", "config get lockfile-dir"],
    ["pnpm", "workspace-dir", "config get workspace-dir"],
    ["yarn", "yarn-offline-mirror", "config get yarn-offline-mirror"]]) {
    const out = await askWith(manager, { [command]: { ok: true, stdout: "../made-up-outside\n" } });
    check(`${manager}: a ${key} that leads outside refuses, naming the key, the question and what to do, not the value`,
      out.reason?.includes(`\`${key}\``) && out.reason.includes(`leads outside the worktree (see \`${manager} ${command}\`)`)
      && out.reason.includes("remove or change") && !out.reason.includes("made-up-outside"));
    const odd = await askWith(manager, { [command]: { ok: true, stdout: `notice ${SECRET}\n` } });
    check(`${manager}: odd output for ${key} refuses without showing it`,
      odd.reason?.includes("one plain path") && !odd.reason.includes(SECRET));
    check(`${manager}: a ${key} inside runs`,
      (await askWith(manager, { [command]: { ok: true, stdout: "made-up-inside\n" } })).reason === null);
  }
  // a refused answer is described by its kind, never shown
  for (const [stdout, kind] of [
    [`"/made-up-outside"\n`, "a quoted or JSON answer"], [`{"data":"/made-up-outside"}\n`, "a quoted or JSON answer"],
    ["/made-up-outside\nz\n", "several lines holding a path"], ["│ made-up-outside │\nx\n", "a boxed notice"],
    ["made-up-outside\u001b[5A\n", "control characters"], ["made-up-outside words\n", "words that are not one path"],
    [`/made-up-outside${"x".repeat(2001)}\n`, "an overlong line"],
  ]) {
    const odd = await askWith("pnpm", { "config get modules-dir": { ok: true, stdout } });
    check(`the reason for ${JSON.stringify(stdout.slice(0, 30))} says "${kind}" and not the answer`,
      odd.reason?.includes(kind) === true && !odd.reason.includes("made-up-outside"));
  }
  for (const [manager, key, names] of [["pnpm", "modules-dir", ["`json=true`", ".npmrc", "`npm_config_json`", "`pnpm_config_json`"]],
    ["yarn", "yarn-offline-mirror", ["`--json`", ".yarnrc"]]]) {
    const odd = await askWith(manager, { [`config get ${key}`]: { ok: true, stdout: '"vs"\n' } });
    check(`${manager}: a quoted answer's reason names the json setting and says what to change`,
      odd.reason?.includes("remove") === true && names.every((name) => odd.reason.includes(name)));
  }
  const failed = await askWith("yarn", { "--version": { ok: false, code: 7, reason: SECRET, stdout: SECRET } });
  check("a failed question names the exit code, says the output is withheld, and blames no setting",
    failed.reason?.includes("exit 7") === true && failed.reason.includes("withheld") && !failed.reason.includes(SECRET)
    && !failed.reason.includes("setting"));
  const hung = await askWith("yarn", { "--version": { ok: false, timedOut: true, unconfirmed: true } });
  check("a timed-out question says so, and that something may still run",
    hung.reason?.includes("did not answer") === true && hung.reason.includes("could not be confirmed dead"));
  check("npm is asked nothing", (await askWith("npm", {})).commands.length === 0);
}

// --- variables ---
const spellings = (name) => {
  const dashed = name.replaceAll("_", "-");
  return [...new Set([name, dashed, name.toUpperCase(), dashed.toUpperCase(), name.replaceAll("_", "__")])]
    .flatMap((n) => [`npm_config_${n}`, `NPM_CONFIG_${n}`, `pnpm_config_${n}`]);
};
const WITHHELD = ["global", "location", "modules_dir", "virtual_store_dir", "yarn_offline_mirror",
  "yarn_offline_mirror_pruning", "workspace_dir", "dir", "lockfile_dir"];
for (const name of WITHHELD) {
  const passed = spellings(name).filter(isPassedToInstall);
  check(`withheld in every spelling: ${name} (passed: ${passed.join(",") || "none"})`, passed.length === 0);
}
// Everything else reaches the child as it does without this filter: managers' settings and tools' own names.
for (const name of ["ignore_engines", "ignore_platform", "platform", "unsafe_perm", "ignore_scripts",
  "puppeteer_skip_download", "made_up_setting", "registry", "cache", "prefix", "userconfig", "script_shell",
  "modules_dir_suffix", "global_style"]) {
  const lost = spellings(name).filter((key) => !isPassedToInstall(key));
  check(`passed in every spelling: ${name} (lost: ${lost.join(",") || "none"})`, lost.length === 0);
  const given = provisionEnv(Object.fromEntries(spellings(name).map((key) => [key, "v"])), "linux");
  check(`the child's environment keeps every spelling of ${name}`, Object.keys(given).length === spellings(name).length);
}
for (const [key, expected] of [
  ["npm_config__authToken", true], ["npm_config_//r.example.test/:_authToken", true],
  ["npm_config_@scope:registry", true], ["MADE_UP_ORDINARY", true], ["npm_package_name", true],
]) check(`${key} ${expected ? "passes" : "is withheld"}`, isPassedToInstall(key) === expected);
// A yarn protection passes only with the value that switches it on.
for (const [name, on, off] of [
  ["YARN_IGNORE_SCRIPTS", "true", "false"], ["YARN_ENABLE_SCRIPTS", "false", "true"],
  ["YARN_ENABLE_IMMUTABLE_INSTALLS", "true", "false"], ["YARN_ENABLE_HARDENED_MODE", "1", "0"],
  ["YARN_CHECKSUM_BEHAVIOR", "throw", "ignore"], ["YARN_ENABLE_NETWORK", "0", "1"],
]) {
  check(`${name}=${on} is passed`, provisionEnv({ [name]: on }, "linux")[name] === on);
  check(`${name}=${off} is not`, !(name in provisionEnv({ [name]: off }, "linux")));
}
{
  const given = { npm_config_global: "true", NPM_CONFIG_LOCATION: "global", Npm_Config_Prefix: "p", PATH: path.dirname(process.execPath) };
  const { env } = await installEnv(given, path.join(base, "nowhere"));
  const settings = Object.entries(env).filter(([k]) => /^npm_config_/i.test(k)).map(([k, v]) => `${k}=${v}`).sort();
  check(`installEnv restates global and location, once each (${settings.join(" ")})`,
    settings.join() === "Npm_Config_Prefix=p,npm_config_global=false,npm_config_location=user");
  check("the planner's environment is not given them", !("npm_config_global" in provisionEnv(given)));
}

// --- what the install child really receives, and what the log says ---
async function captured(run) {
  const lines = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = (...args) => { lines.push(args.join(" ")); };
  try { await run(); } finally { Object.assign(console, { log, warn, error }); }
  return lines;
}
Object.assign(process.env, {
  npm_config_global: "true", npm_config_yarn_offline_mirror: SECRET, npm_config_modules_dir: SECRET,
  npm_config_ignore_scripts: "true", npm_config__authToken: SECRET,
});
// yarn 1 takes no notice of the npm variable, only of its own.
{
  const given = provisionEnv({ yarn_ignore_scripts: "true", YARN_ENABLE_SCRIPTS: "false", yarn_yarn_offline_mirror: "x" });
  check("yarn's own protections are passed, and its mirror still is not",
    given.yarn_ignore_scripts === "true" && given.YARN_ENABLE_SCRIPTS === "false" && !("yarn_yarn_offline_mirror" in given));
}
for (const manager of ["npm", "pnpm", "yarn"]) {
  const { worktree } = fixture(manager);
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  const got = JSON.parse(fs.readFileSync(path.join(worktree, "env.json"), "utf8"));
  const names = new Set(Object.keys(got).map((k) => k.toLowerCase()));
  check(`${manager}: the child gets ignore_scripts and the token, not the mirror or modules-dir`,
    got.npm_config_ignore_scripts === "true" && names.has("npm_config__authtoken")
    && !names.has("npm_config_yarn_offline_mirror") && !names.has("npm_config_modules_dir"));
  check(`${manager}: the child is told global=false and location=user`,
    got.npm_config_global === "false" && got.npm_config_location === "user");
  const withheld = lines.filter((line) => line.includes("provision:WITHHELD"));
  check(`${manager}: one line names what was withheld, and no value`,
    withheld.length === 1 && /npm_config_yarn_offline_mirror/i.test(withheld[0])
    && /npm_config_modules_dir/i.test(withheld[0]) && !lines.join("\n").includes(SECRET));
}
{
  const { mid, worktree } = fixture("yarn");
  put(mid, ".npmrc", "script-shell=made-up-shell\n");
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check("a yarn refused for a file above starts no manager and logs FAILED",
    !fs.existsSync(path.join(worktree, "calls.log")) && lines.some((line) => line.includes("provision:FAILED")));
}

// --- the questions and the install, through the real runner ---
const calls = (worktree) => (fs.existsSync(path.join(worktree, "calls.log"))
  ? fs.readFileSync(path.join(worktree, "calls.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
  : []);
const commandsOf = (worktree) => calls(worktree).map((call) => `${call.name} ${call.argv.join(" ")}`);
const answering = (worktree, answers) => put(worktree, "answers.json", JSON.stringify(answers));
for (const manager of ["pnpm", "yarn"]) {
  const { root, worktree } = fixture(manager);
  // a workspace file above gives pnpm its isolating argument
  if (manager === "pnpm") put(root, "pnpm-workspace.yaml", "packages: []\n");
  await captured(() => provisionWorktreeDeps(worktree));
  const run = calls(worktree);
  const install = run.at(-1);
  check(`${manager}: asked before the install (${commandsOf(worktree).join(" | ")})`,
    install.argv.includes("install") && run.slice(0, -1).every((call) => !call.argv.includes("install"))
    && run.length === (manager === "pnpm" ? 5 : 3));
  // the exact runs, in order: the other stand-ins answer these without logging them, so only this sees one
  // dropped, added or moved behind the install
  const iso = manager === "pnpm" ? "--ignore-workspace " : "";
  const expected = (manager === "pnpm"
    ? ["config get modules-dir", "config get virtual-store-dir", "config get lockfile-dir", "config get workspace-dir",
      "install --frozen-lockfile --prefer-offline"]
    : ["--version", "config get yarn-offline-mirror", "install --immutable"])
    .map((command) => `${manager} ${iso}${command}`);
  check(`${manager}: the questions run before the install, in this order`, commandsOf(worktree).join("|") === expected.join("|"));
  check(`${manager}: each of those runs is in the worktree`,
    run.every((call) => fs.realpathSync(call.cwd) === fs.realpathSync(worktree)));
  check(`${manager}: each question has the install's program, folder and environment`,
    run.every((call) => call.name === install.name && call.cwd === install.cwd
      && JSON.stringify(call.env) === JSON.stringify(install.env)));
  check(`${manager}: each question has the install's isolating argument, in front`,
    run.every((call) => (manager === "pnpm") === (call.argv[0] === "--ignore-workspace")));
}
for (const [manager, command, key] of [["pnpm", "config get virtual-store-dir", "virtual-store-dir"],
  ["pnpm", "config get lockfile-dir", "lockfile-dir"],
  ["pnpm", "config get workspace-dir", "workspace-dir"],
  ["yarn", "config get yarn-offline-mirror", "yarn-offline-mirror"]]) {
  const { mid, worktree } = fixture(manager);
  answering(worktree, { [command]: { out: `${path.join(mid, "made-up-outside")}\n` } });
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check(`${manager}: an answer outside starts no install, and the log names the key, not the folder`,
    !commandsOf(worktree).some((c) => c.includes("install")) && lines.some((l) => l.includes("provision:FAILED") && l.includes(key))
    && !lines.join("\n").includes("made-up-outside"));
}
const installs = (worktree) => commandsOf(worktree).some((c) => c.includes("install"));
{
  const { worktree } = fixture("yarn");
  answering(worktree, { "config get yarn-offline-mirror": { out: "\u001b[2K\u001b[1Gundefined\n" } });
  await captured(() => provisionWorktreeDeps(worktree));
  check("yarn with colour forced, and nothing set, installs", installs(worktree));
}
for (const [label, manager, command, printed] of [
  ["a quoted folder outside", "pnpm", "config get virtual-store-dir", (out) => `"${out}"\n`],
  ["a JSON folder outside", "yarn", "config get yarn-offline-mirror", (out) => `${JSON.stringify({ type: "log", data: out })}\n`],
  ["a folder outside with a line break", "yarn", "config get yarn-offline-mirror", (out) => `${out}\nz\n`],
]) {
  const { mid, worktree } = fixture(manager);
  answering(worktree, { [command]: { out: printed(path.join(mid, "made-up-outside")) } });
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check(`${label} starts no install, and the folder is not logged`, !installs(worktree)
    && lines.some((l) => l.includes("provision:FAILED")) && !lines.join("\n").includes("made-up-outside"));
}
// no colour or JSON variable may be added to a question: an .npmrc can name it, and would then answer the
// question with one folder and install into another
for (const name of ["FORCE_COLOR", "npm_config_color", "npm_config_json", "pnpm_config_json"]) {
  const { worktree } = fixture("pnpm");
  answering(worktree, { "config get virtual-store-dir": { fromEnv: name } });
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check(`a folder that depends on ${name} is judged as the install reads it`, !installs(worktree)
    && lines.some((l) => l.includes("provision:FAILED") && l.includes("virtual-store-dir")));
}
{
  // the answer arrives after the process that was asked has gone: settling on its exit would read "unset"
  const { mid, worktree } = fixture("yarn");
  answering(worktree, { "config get yarn-offline-mirror": { late: `${path.join(mid, "made-up-outside")}\n` } });
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check("an answer printed after the asked process exited is still read", !installs(worktree)
    && lines.some((l) => l.includes("provision:FAILED") && l.includes("yarn-offline-mirror")));
}
{
  const { worktree } = fixture("yarn");
  answering(worktree, { "--version": { err: SECRET, code: 7 } });
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check("a manager that fails a question: exit code logged, its output not",
    lines.some((l) => l.includes("exit 7")) && !lines.join("\n").includes(SECRET)
    && !commandsOf(worktree).some((c) => c.includes("install")));
}
{
  const { worktree } = fixture("yarn");
  answering(worktree, { "--version": { sleep: 60_000, out: "1.22.22\n" } });
  const started = Date.now();
  const lines = await captured(() => provisionWorktreeDeps(worktree, { timeoutMs: 3000 }));
  const [first] = calls(worktree);
  const took = Date.now() - started;
  // an exited process answers signal 0 until it is reaped, so wait for that; the stand-in itself sleeps 60s
  const answers = () => { try { process.kill(first.pid, 0); return true; } catch { return false; } };
  const gone = await waitUntil(() => !answers(), { timeoutMs: 5000, label: "the asked process to be reaped" })
    .then(() => true, () => false);
  check("a question that hangs is killed with its tree at the budget, and no install runs",
    gone && took < 30_000 && calls(worktree).length === 1
    && lines.some((l) => l.includes("did not answer within the 3000ms")));
}
{
  const { root, worktree } = fixture("yarn");
  fs.mkdirSync(path.join(root, "elsewhere"));
  fs.symlinkSync(path.join(root, "elsewhere"), path.join(worktree, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await captured(() => provisionWorktreeDeps(worktree));
  check("a linked node_modules is refused before anything is asked", calls(worktree).length === 0);
}
{
  const { worktree } = fixture("yarn");
  const installed = [];
  await captured(() => provisionWorktreeDeps(worktree, { provision: async () => { installed.push(1); return { ok: true }; } }));
  check("an injected installer is asked nothing", installed.length === 1 && calls(worktree).length === 0);
}

// --- the workspace file: what pnpm may obey from it without reporting it (record 4b4d0194) ---
const KEYS = { "modules-dir": "modulesDir", "virtual-store-dir": "virtualStoreDir", "lockfile-dir": "lockfileDir",
  "workspace-dir": "workspaceDir" };
for (const [key, camel] of Object.entries(KEYS)) {
  const read = (text) => {
    const setting = workspaceSetting(text, key);
    return setting.state === "value" ? setting.value : setting.state === "absent" ? null : false;
  };
  const rows = [
    ["", null], ["packages:\n  - pkg/*\n", null], [`${camel.slice(0, -3)}Other: ../x\n`, null],
    [`${camel}: ../../made-up\n`, "../../made-up"], [`${key}: inside\n`, "inside"], [`${camel.toUpperCase()}: inside\n`, "inside"],
    [`${camel}: .\n`, "."], [`${camel} : inside\n`, "inside"], [`${camel}:\tinside\n`, "inside"], [`${camel}: "a folder/x"\n`, "a folder/x"],
    [`${camel}: 'a\\b'\n`, "a\\b"], [`${camel}: C:\\made\\up\n`, "C:\\made\\up"], [`${camel}: ~/x\n`, "~/x"],
    [`\ufeff${camel}: inside\r\n`, "inside"], [`packages:\r\n  - a\r\n${camel}: inside # why\r\n\r\n# end\r\nx: 1\r\n`, "inside"],
    // a full comment line is no mention
    [`# ${camel}: ../x\n`, null], [`  \t# ${key}: ../x\r\n`, null], [`# ${camel}\n${camel}: inside\n`, "inside"],
    // only the whole key is one: nothing that a letter, a digit, `-` or `_` joins on either side
    ...["x", "1", "-", "_", "é"].flatMap((joined) => [[`${joined}${camel}: ../x\n`, null], [`${camel}${joined}: ../x\n`, null]]),
    // not the one plain form
    [`x: 1 # see ${key}\n`, false], [`${camel}: a\n${camel}: b\n`, false],
    [`${camel}: inside # not ${camel}\n`, false], [`  ${camel}: inside\n`, false], [`"${camel}": inside\n`, false],
    [`{ ${camel}: inside }\n`, false], [`x: { ${camel}: inside }\n`, false], [`? ${camel}\n: inside\n`, false],
    [`${camel}:inside\n`, false], [`${camel}:\n  inside\n`, false], [`${camel}: |\n  inside\n`, false],
    [`${camel}: >-\n  inside\n`, false], [`${camel}: &a inside\n`, false], [`${camel}: *a\n`, false],
    [`${camel}: !!str inside\n`, false], [`${camel}: "a\\x2e"\n`, false], [`${camel}: 'a''b'\n`, false],
    [`${camel}: \${HOME}/x\n`, false], [`${camel}: "\${HOME}"\n`, false], [`${camel}: two words\n`, false],
    [`${camel}: [a]\n`, false], [`${camel}: inside,\n`, false], [`${camel}: "a\u2066"\n`, false],
    // an indented line after it continues the value
    [`${camel}: a\n  /../../made-up\n`, false], [`${camel}: a\n\n\t/../made-up\n`, false],
    [`${camel}: a\n# c\n  more\n`, false], [`k: &k ${camel}\n*k : ../x\n`, false],
  ];
  for (const [text, expected] of rows) check(`workspace ${key}: ${JSON.stringify(text)} reads as ${JSON.stringify(expected)}`, read(text) === expected);
}

/** A refusal that comes from the file, not from an answer. */
const IN_FILE = "leads outside the worktree (see pnpm-workspace.yaml)";
/** `askedSettingsReason` over a worktree holding `yaml`, every question answered by `given` or as unset. */
async function askYaml(yaml, { given = {}, isolationArg, put: write = (file) => fs.writeFileSync(file, yaml) } = {}) {
  const { worktree, root } = fixture("pnpm");
  write(path.join(worktree, "pnpm-workspace.yaml"), root, worktree);
  const ask = async (command) => ({ ok: true, stdout: given[command.split(" ").at(-1)] ?? "undefined\n" });
  const { log } = console;
  console.log = () => {};
  try { return await askedSettingsReason("pnpm", isolationArg, worktree, envFor(emptyHome), ask, 60_000); } finally { console.log = log; }
}
for (const [key, camel] of Object.entries(KEYS)) {
  for (const value of [".", "made-up-inside"]) {
    check(`workspace ${camel}: ${value} installs`, await askYaml(`${camel}: ${value}\n`) === null);
  }
  const outside = await askYaml(`${camel}: ../../made-up-outside\n`);
  check(`workspace ${camel} outside refuses, naming the key and the file, not the value`, outside?.includes(`\`${key}\``) === true
    && outside.includes(IN_FILE) && !outside.includes("made-up-outside"));
  // an affected pnpm answers the user file's value while it installs by the workspace file
  const beside = await askYaml(`${camel}: ../../made-up-outside\n`, { given: { [key]: "made-up-inside\n" } });
  check(`workspace ${camel} outside refuses beside an answer inside`, beside?.includes(IN_FILE) === true);
  // a key pnpm rewrites before reading it is no mention in the text, so only its answer shows it
  for (const written of [`${camel.slice(0, -3)}\${MADE_UP-Dir}`, `"${camel.slice(0, -3)}\\x44ir"`]) {
    const yaml = `${written}: ../../made-up-outside\n`;
    check(`workspace ${written}: the text reads as absent`, workspaceSetting(yaml, key).state === "absent");
    const answered = await askYaml(yaml, { given: { [key]: "../../made-up-outside\n" } });
    check(`workspace ${written}: an answer outside refuses, naming the question`,
      answered?.includes(`leads outside the worktree (see \`pnpm config get ${key}\`)`) === true
      && !answered.includes("made-up-outside"));
  }
  check(`workspace: a commented-out ${camel} installs`, await askYaml(`# ${camel}: ../../made-up-outside\n`) === null);
  const comment = await askYaml(`x: 1 # ${camel} is not set\n`);
  check(`workspace: a trailing comment naming ${camel} refuses (accepted), naming key and file`,
    comment?.includes(`\`${key}\``) === true && comment.includes("could not be read from pnpm-workspace.yaml"));
  const unclear = await askYaml(`${camel}: &made ../../made-up-outside\n`);
  check(`workspace ${camel} in another form refuses without the value`,
    unclear?.includes("could not be read") === true && !unclear.includes("made-up-outside"));
  check(`workspace ${camel}: the advice says every other mention has to go`,
    unclear?.includes("remove every other mention of the word") === true);
  // the kebab-case name, written as the sentence says, sets nothing in pnpm 10.6.4 and 11.7.0
  check(`workspace ${camel}: the advice names the spelling to write`,
    unclear?.includes(`write it there once, as one plain \`${camel}: value\` line`) === true);
  check(`workspace ${camel} is not read under --ignore-workspace`,
    await askYaml(`${camel}: ../../made-up-outside\n`, { isolationArg: "--ignore-workspace" }) === null);
}
{
  // every other name pnpm has that holds one of the three keys, in one file
  const longer = ["enableModulesDir", "enable-modules-dir", "virtualStoreDirMaxLength", "virtual-store-dir-max-length",
    "globalVirtualStoreDir", "global-virtual-store-dir", "lockfileDirectory", "lockfile-directory", "rootModulesDir",
    "hoistedModulesDir", "publicHoistedModulesDir", "privateHoistedModulesDir", "keepModulesDir", "makeModulesDir",
    "currentLockfileDir", "wantedLockfileDir", "importerModulesDir", "parentNodeModulesDir"];
  const reason = await askYaml(longer.map((name) => `${name}: 60\n`).join(""));
  check(`workspace: longer setting names that hold a key install (${reason})`, reason === null);
}
check("no workspace file installs", await askYaml("", { put: () => {} }) === null);
check("a directory of that name installs", await askYaml("", { put: (file) => fs.mkdirSync(file) }) === null);
{
  const big = await askYaml(`#${"x".repeat(1024 * 1024)}\n`);
  check("an oversize workspace file refuses", big?.includes("pnpm-workspace.yaml cannot be read") === true);
  let linked = true;
  const through = await askYaml("", { put: (file, root) => {
    const target = put(root, "elsewhere/ws", "lockfileDir: ../../made-up-outside\n");
    try { fs.symlinkSync(target, file, "file"); } catch { linked = false; }
  } });
  if (linked) check("a linked workspace file is followed", through?.includes(IN_FILE) === true);
  else console.log("SKIP  a linked workspace file (this host cannot make a file link)");
}

// --- an answer that was cut, through the real runner ---
for (const [manager, command] of [["pnpm", "config get modules-dir"], ["yarn", "config get yarn-offline-mirror"]]) {
  // 4000 characters in all, and one more
  for (const [extra, cut] of [["", false], ["n", true]]) {
    const { worktree } = fixture(manager);
    const printed = `${"a\n".repeat(1998)}${extra}\nvs\n`;
    check(`the made answer is ${cut ? 4001 : 4000} long`, printed.length === (cut ? 4001 : 4000));
    answering(worktree, { [command]: { out: printed } });
    const lines = await captured(() => provisionWorktreeDeps(worktree));
    check(`${manager}: an answer of ${printed.length} characters ${cut ? "refuses as too long" : "is read"}`, cut
      ? !installs(worktree) && lines.some((l) => l.includes("too long to be kept")
        && l.includes(".pnpmfile.cjs") === (manager === "pnpm"))
      : installs(worktree));
  }
}
{
  // the kept end of it reads as a plain folder inside
  const { mid, worktree } = fixture("pnpm");
  answering(worktree, { "config get modules-dir": { out: `${path.join(mid, "made-up-outside")}\n${"zzz\n".repeat(2100)}` } });
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check("a cut answer with its first line outside starts no install",
    !installs(worktree) && lines.some((l) => l.includes("too long to be kept")) && !lines.join("\n").includes("made-up-outside"));
}

// --- a character split over two chunks of output ---
{
  const root = path.join(base, "split-\u00e9");
  const worktree = path.join(root, "wt");
  put(worktree, LOCKFILE.pnpm, "");
  put(worktree, "package.json", "{}");
  answering(worktree, { "config get modules-dir": { split: `${path.join(worktree, "vs")}\n` } });
  const lines = await captured(() => provisionWorktreeDeps(worktree));
  check("an answer with a character split over two chunks is read whole",
    installs(worktree) && !lines.some((l) => l.includes("provision:FAILED")));
}

// --- the answered folder is read through the planner's gate ---
/** Replaces `lstat` for paths holding `marker`: `slow` waits and goes on, else it waits for `release`. */
function holding(marker, slow) {
  const real = fs.promises.lstat;
  const seen = { started: 0, live: 0, most: 0 };
  const waiting = [];
  fs.promises.lstat = async (file, ...rest) => {
    if (!String(file).includes(marker)) return real(file, ...rest);
    seen.started++;
    seen.most = Math.max(seen.most, ++seen.live);
    await new Promise((resolve) => { if (slow) setTimeout(resolve, slow); else waiting.push(resolve); });
    seen.live--;
    return real(file, ...rest);
  };
  const alive = setInterval(() => {}, 1000);
  return { seen, release: async () => {
    fs.promises.lstat = real;
    clearInterval(alive);
    for (const resolve of waiting.splice(0)) resolve();
    await new Promise((resolve) => setTimeout(resolve, 100));
  } };
}
const answeringDir = (value) => async (command) =>
  ({ ok: true, stdout: command.endsWith(" modules-dir") ? `${value}\n` : "undefined\n" });
/** Once around a whole batch: calls side by side must not each save and restore `console.log`. */
const quiet = async (run) => {
  const { log } = console;
  console.log = () => {};
  try { return await run(); } finally { console.log = log; }
};
const askFolder = (answer, budget) => {
  const { worktree } = fixture("pnpm");
  return askedSettingsReason("pnpm", undefined, worktree, envFor(emptyHome), answeringDir(path.join(worktree, answer)), budget);
};
{
  // more healthy installs side by side than the gate has places: each waits for one, none is refused
  const held = holding("made-up-slow", 150);
  const reasons = await quiet(() => Promise.all(Array.from({ length: 7 }, (_, i) => askFolder(`made-up-slow-${i}`, 60_000))));
  await held.release();
  check(`healthy installs side by side all pass (${reasons.filter(Boolean).join(" | ")})`, reasons.every((r) => r === null));
  check(`no more than two folders are read at once (${held.seen.most} of ${held.seen.started})`,
    held.seen.most === 2 && held.seen.started === 7);
}
{
  // the same stalled folder, asked again and again, holds one read
  const held = holding("made-up-stalled-one");
  const { worktree } = fixture("pnpm");
  const again = (budget) => quiet(() => askedSettingsReason("pnpm", undefined, worktree, envFor(emptyHome),
    answeringDir("made-up-stalled-one"), budget));
  const reasons = [];
  for (let i = 0; i < 4; i++) reasons.push(await again(100));
  check(`four installs on one stalled folder start one read (${held.seen.started})`, held.seen.started === 1);
  check("each is refused, naming the key and not the folder",
    reasons.every((r) => r?.includes("`modules-dir`") && !r.includes("made-up-stalled-one")));
  // past the gate's own bound the folder counts as stalled, and is refused at once
  const long = await again(60_000);
  check(`a stalled read is refused at the gate's bound, naming the key and not the folder (${long})`,
    long === "the folder pnpm's `modules-dir` names was not checked: a read of it, or of another folder, has stalled");
  await held.release();
}
{
  // no time left for the folder: nothing is read, and no wait is claimed
  const { worktree } = fixture("pnpm");
  const held = holding("made-up-unread");
  // the clock jumps past the budget while the answer comes, so no wait is involved
  const { now } = Date;
  const reason = await quiet(() => askedSettingsReason("pnpm", undefined, worktree, envFor(emptyHome), async () => {
    Date.now = () => now() + 60_000;
    return { ok: true, stdout: "made-up-unread\n" };
  }, 20)).finally(() => { Date.now = now; });
  check(`no time left for the folder check says so and reads nothing (${reason})`, held.seen.started === 0
    && reason === "the folder pnpm's `modules-dir` names was not checked: the 20ms all these questions share were used up");
  await held.release();
}

// --- the gate is shared by every worktree: an answered folder is never named in another one's reason ---
const LABEL = "a folder read for a package manager's setting";
{
  const held = holding("made-up-answered-");
  const third = fixture("npm");
  const { log } = console;
  console.log = () => {};
  const hanging = Promise.all([askFolder("made-up-answered-a", 60_000), askFolder("made-up-answered-b", 60_000)]);
  await waitUntil(() => held.seen.started === 2, { label: "both answered folders to be read" }).catch(() => {});
  // both places are taken and neither read counts as stalled yet: the planner waits, and runs out of time
  const waited = await planProvision(third.worktree, "npm", envFor(emptyHome), 300);
  const own = await hanging;
  // past the gate's bound both count as stalled
  const refused = await planProvision(third.worktree, "npm", envFor(emptyHome));
  console.log = log;
  check("two answered folders hang, naming neither in their own refusals",
    own.every((r) => r?.includes("has stalled") === true && !r.includes("made-up-answered")));
  check(`the planner's timeout text holds no answered folder (${waited.reason})`,
    waited.action === "refuse" && waited.reason.includes(`at ${LABEL}`) && !waited.reason.includes("made-up-answered"));
  check(`a third worktree refused by stalled answer reads names neither (${refused.reason})`,
    refused.action === "refuse" && refused.reason.includes(LABEL) && !refused.reason.includes("made-up-answered"));
  await held.release();
}
{
  // the answered folder is one the planner itself reads: its read meets the answer's, and says no more of it
  const shared = fixture("npm");
  const held = holding(shared.worktree);
  const asker = fixture("pnpm");
  const { log } = console;
  console.log = () => {};
  const hanging = askedSettingsReason("pnpm", undefined, asker.worktree, envFor(emptyHome), answeringDir(shared.worktree), 60_000);
  await waitUntil(() => held.seen.started === 1, { label: "the answered folder to be read" }).catch(() => {});
  const waited = await planProvision(shared.worktree, "npm", envFor(emptyHome), 300);
  await hanging;
  const refused = await planProvision(shared.worktree, "npm", envFor(emptyHome));
  console.log = log;
  for (const [label, got] of [["waiting on", waited], ["refused by", refused]]) {
    check(`a planner read ${label} an answer read of its own folder names only the label (${got.reason})`,
      got.action === "refuse" && got.reason.includes(LABEL) && !got.reason.includes(shared.root));
  }
  await held.release();
}

// --- both disk reads of a judgement are bounded, and go through the gate ---
{
  const { worktree } = fixture("pnpm");
  const held = holding(worktree);
  const ask = () => quiet(() => askedSettingsReason("pnpm", undefined, worktree, envFor(emptyHome),
    answeringDir(path.join(base, "made-up-elsewhere")), 100));
  let first;
  const pending = ask().then((reason) => { first = reason; });
  await waitUntil(() => first !== undefined, { label: "the budget to end the look" }).catch(() => {});
  check(`the budget ends a look that never returns (${first})`, first?.includes("could not be checked within the 100ms") === true);
  const second = first === undefined ? undefined : await ask();
  check(`the worktree's own folder is read through the gate: ${held.seen.started} read for two installs`,
    held.seen.started === 1 && second?.includes("`modules-dir`") === true);
  await held.release();
  await pending;
}
{
  const { worktree } = fixture("pnpm");
  const file = path.join(worktree, "pnpm-workspace.yaml");
  const real = fs.promises.stat;
  let started = 0;
  const waiting = [];
  fs.promises.stat = async (at, ...rest) => {
    if (at !== file) return real(at, ...rest);
    started++;
    await new Promise((resolve) => waiting.push(resolve));
    return real(at, ...rest);
  };
  const alive = setInterval(() => {}, 1000);
  const ask = () => quiet(() => askedSettingsReason("pnpm", undefined, worktree, envFor(emptyHome),
    async () => ({ ok: true, stdout: "undefined\n" }), 100));
  const reasons = [await ask(), await ask()];
  check(`the workspace file is read through the gate: ${started} read for two installs (${reasons[1]})`,
    started === 1 && reasons.every((r) => r?.includes("the worktree's pnpm-workspace.yaml") === true));
  fs.promises.stat = real;
  clearInterval(alive);
  for (const resolve of waiting) resolve();
  await new Promise((resolve) => setImmediate(resolve));
}
{
  // the worktree itself cannot be resolved, though the answered folder can
  const { worktree } = fixture("pnpm");
  const real = fs.promises.lstat;
  let failed = false;
  fs.promises.lstat = async (at, ...rest) => {
    if (at !== worktree || failed) return real(at, ...rest);
    failed = true;
    throw Object.assign(new Error("made-up"), { code: "EACCES" });
  };
  const stays = await staysInWorktree("x", "pnpm", worktree, envFor(emptyHome)).finally(() => { fs.promises.lstat = real; });
  check("a worktree that cannot be resolved counts nothing as inside it", failed && stays === false);
}
for (const [label, answer] of [
  ["is neither a file nor a folder", async () => ({ isFile: () => false, isDirectory: () => false })],
  ["cannot be statted", async () => { throw Object.assign(new Error("made-up"), { code: "EACCES" }); }],
]) {
  const real = fs.promises.stat;
  fs.promises.stat = (at, ...rest) => (String(at).endsWith("pnpm-workspace.yaml") ? answer() : real(at, ...rest));
  const reason = await askYaml("", { put: () => {} }).finally(() => { fs.promises.stat = real; });
  check(`a workspace file that ${label} refuses (${reason})`, reason?.includes("pnpm-workspace.yaml cannot be read") === true);
}
{
  const reason = await askYaml(`#${"x".repeat(200 * 1024)}\nlockfileDir: ../../made-up-outside\n`);
  check(`a workspace file of 200 KiB is still read (${reason})`, reason?.includes(IN_FILE) === true);
}
{
  // the bound, to the byte
  const line = "lockfileDir: ../../made-up-outside\n";
  const sized = (bytes) => `${line}#${"x".repeat(bytes - line.length - 2)}\n`;
  const [at, over] = [sized(1024 * 1024), sized(1024 * 1024 + 1)];
  check("the made files are one MiB, and one byte more", at.length === 1024 * 1024 && over.length === at.length + 1);
  const read = await askYaml(at);
  check(`a workspace file of 1 MiB is read (${read})`, read?.includes(IN_FILE) === true);
  const refused = await askYaml(over);
  check(`one byte more is not (${refused})`, refused?.includes("pnpm-workspace.yaml cannot be read") === true);
}
// one byte that is not UTF-8 must not make the file read as setting nothing
for (const [label, before, says] of [["in a comment", "# ", IN_FILE], ["on the key's line", "", "could not be read from"]]) {
  const bytes = Buffer.concat([Buffer.from(before), Buffer.from([0xff]),
    Buffer.from(`${before ? "\n" : ""}lockfileDir: ../../made-up-outside\n`)]);
  const reason = await askYaml(bytes);
  check(`an invalid UTF-8 byte ${label} beside an outside value refuses (${reason})`,
    reason?.includes(says) === true && !reason.includes("made-up-outside"));
}

// --- however a question ends, nothing a manager printed reaches a reason or a log ---
// (provisioning writes no events: these two are everything it says)
const PRINTED = `made-up-folder/${SECRET}`;
const clean = (text) => !text.includes(SECRET) && !text.includes("made-up-folder");
{
  const out = `/${PRINTED}\n`;
  const ways = [
    ["an exit code", { out, err: out, code: 7 }, "failed (exit 7)"],
    ["the budget", { out, err: out, sleep: 60_000 }, "did not answer within"],
    ["a cut answer", { out: out.repeat(200), err: out }, "too long to be kept"],
    ["an odd answer", { out: `${PRINTED} words\n`, err: out }, "did not print one plain path"],
    ["a folder outside", { out, err: out }, "leads outside the worktree (see `pnpm config get modules-dir`)"],
    ...(process.platform === "win32" ? [] : [["a signal", { out, err: out, signal: "SIGKILL" }, "failed (exit"]]),
  ];
  for (const [label, answer, says] of ways) {
    const { worktree } = fixture("pnpm");
    // the stand-in prints before it waits
    answering(worktree, { "config get modules-dir": answer });
    const lines = await captured(() => provisionWorktreeDeps(worktree, label === "the budget" ? { timeoutMs: 3000 } : {}));
    const text = lines.join("\n");
    check(`${label}: said in the log`, text.includes("provision:FAILED") && text.includes(says));
    check(`${label}: nothing printed reaches the log`, clean(text));
  }
  for (const [label, result, says] of [
    ["a tree not confirmed dead", { ok: false, timedOut: true, unconfirmed: true }, "could not be confirmed dead"],
    ["a command that could not start", { ok: false }, "failed (exit unknown)"],
    ["a cut answer", { ok: true, cut: true }, "too long to be kept"],
  ]) {
    const got = await askWith("pnpm", { "config get modules-dir": { ...result, stdout: PRINTED, reason: PRINTED } });
    check(`${label}: the reason says so and holds nothing printed`,
      got.reason?.includes(says) === true && clean(got.reason) && clean(got.logged.join("\n")));
  }
  for (const stdout of [`"/${PRINTED}"`, `/${PRINTED}\nz`, `│ ${PRINTED} │\nx`, `${PRINTED}\u001b[5A`, `${PRINTED} words`,
    `/${PRINTED}${"x".repeat(2001)}`, `/${PRINTED}`]) {
    const got = await askWith("pnpm", { "config get modules-dir": { ok: true, stdout: `${stdout}\n` } });
    check(`an answer ${JSON.stringify(stdout.slice(0, 12))}…: refused without it`,
      typeof got.reason === "string" && clean(got.reason) && clean(got.logged.join("\n")));
  }
  for (const yaml of [`lockfileDir: ../../${PRINTED}\n`, `lockfileDir: [ ../../${PRINTED} ]\n`]) {
    const reason = await askYaml(yaml);
    check(`a workspace file ${JSON.stringify(yaml.slice(0, 16))}…: refused without its value`, typeof reason === "string" && clean(reason));
  }
}

// --- the owner's ordinary setups still install ---
for (const [label, manager, set] of [
  ["a pnpm workspace", "pnpm", ({ worktree }) => put(worktree, "pnpm-workspace.yaml", "packages:\n  - 'pkg/*'\n")],
  ["a workspace file as people have it", "pnpm", ({ worktree }) => put(worktree, "pnpm-workspace.yaml",
    "packages:\n  - 'pkg/*'\n# virtualStoreDir: ../x\ncatalog:\n  react: ^18.0.0\nonlyBuiltDependencies:\n  - esbuild\n"
    + "overrides:\n  lodash: 4.17.21\npatchedDependencies:\n  left-pad@1.3.0: patches/left-pad.patch\n"
    + "virtualStoreDirMaxLength: 60\n")],
  ["a worktree below a foreign workspace", "pnpm", ({ root }) => put(root, "pnpm-workspace.yaml", "lockfileDir: ../made-up\n")],
  ["a packageManager field", "pnpm", ({ worktree }) => put(worktree, "package.json", '{"packageManager":"pnpm@10.6.4"}')],
  ["json=true: pnpm prints nothing", "pnpm", ({ worktree }) => answering(worktree, {
    "config get modules-dir": { out: "" }, "config get virtual-store-dir": { out: "" }, "config get lockfile-dir": { out: "" },
    "config get workspace-dir": { out: "" } })],
  ["coloured output", "yarn", ({ worktree }) => answering(worktree, {
    "config get yarn-offline-mirror": { out: "\u001b[2K\u001b[1Gundefined\n" } })],
  ["store-dir and cache-dir outside", "pnpm", ({ root }) => put(root, ".npmrc", `store-dir=${base}/st\ncache-dir=${base}/ca\n`)],
  ["an .npmrc in a home folder above", "yarn", ({ root }) => put(root, ".npmrc", "script_shell=made-up-shell\n")],
  ["a yarn project", "yarn", () => {}],
  ["yarn beside a pnpm-workspace.yaml that names an outside workspaceDir", "yarn",
    // the second line names what yarn is asked, so a yarn judged by this file would be refused
    ({ worktree }) => put(worktree, "pnpm-workspace.yaml",
      "workspaceDir: ../../made-up-outside\nyarnOfflineMirror: ../../made-up-outside\n")],
  ["an npm project", "npm", () => {}],
]) {
  const at = fixture(manager);
  set(at);
  const before = process.env.HOME;
  const beforeProfile = process.env.USERPROFILE;
  if (label === "an .npmrc in a home folder above") process.env.HOME = process.env.USERPROFILE = at.root;
  const lines = await captured(() => provisionWorktreeDeps(at.worktree, { runBuild: false }));
  process.env.HOME = before;
  process.env.USERPROFILE = beforeProfile;
  const installed = commandsOf(at.worktree).some((c) => c.includes(manager === "npm" ? "npm ci" : "install"));
  check(`ordinary: ${label} installs`, installed && lines.some((l) => l.includes("provision:OK")));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
