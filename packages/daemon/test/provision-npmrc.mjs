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
for (const line of ["script-shell=made-up-shell", "  script-shell = made-up-shell", "script-shell[]=x", "﻿script-shell=x",
  "script-shell", "[env]", "[made-up]", '"script-shel\\u006c"=x', "'script-shell'=x", "script-shell ; why=1",
  "script-shell\\=x", "script-shell#why"]) {
  const { mid, worktree } = fixture("yarn");
  const file = put(mid, ".npmrc", `fund=false\n//r.example.test/:_authToken=${SECRET}\n${line}\n`);
  const answer = await plan(worktree, "yarn");
  check(`above: ${JSON.stringify(line)} refuses yarn, naming the file`,
    answer.action === "refuse" && answer.reason.includes(file));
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
  scrub("a\u202eb\u2028c\u2029d\u2066e\u001bf") === "abcdef");

// --- one plain answer, or none ---
for (const [printed, expected] of [
  ["undefined\n", ""], ["", ""], ["\r\n\r\n", ""], ["../x\r\n", "../x"], ["custom_modules\n", "custom_modules"],
  ["Installing config dependencies...\nundefined\n", ""], ["Installing config dependencies...\n../x\n", "../x"],
  ["C:\\Program Files\\x\r\n", "C:\\Program Files\\x"], ["/a folder/x\n", "/a folder/x"], ["~/x\n", "~/x"],
  ["../x\nUpdate available! 1.0.0 -> 2.0.0.\n", null], ["../x\n╭───╮\n│ Update │\n╰───╯\n", null],
  ["╭───╮\n│ Update │\n╰───╯\n../x\n", null], ["[WARN] something is off\n", null], ["two words\n", null],
  ["a\u202eb\n", null], ["a\u001b[5Ab\n", null], [`${"x".repeat(2001)}\n`, null],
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
  for (const value of ["..", "../x", "a/../../x", path.join(root, "vs"), path.parse(worktree).root, "~", "~/vs"]) {
    check(`outside: ${JSON.stringify(value)}`, !(await stays(value)));
  }
  check("yarn takes `~` literally, as a folder of that name", await stays("~/vs", "yarn"));
  const inHome = await staysInWorktree("~/wt/vs", "pnpm", worktree, envFor(path.dirname(worktree)));
  check("pnpm's `~` is the child's home folder", inHome);
  check("pnpm's `~` with no home to expand it counts as outside", !(await staysInWorktree("~/vs", "pnpm", worktree, {})));
  {
    // a folder on a stalled drive: the look never returns, and the budget still ends the wait
    const real = fs.promises.lstat;
    fs.promises.lstat = (file, ...rest) => (String(file).endsWith("stalled-folder") ? new Promise(() => {}) : real(file, ...rest));
    const alive = setInterval(() => {}, 1000);
    try {
      const reason = await askedSettingsReason("pnpm", undefined, worktree, env,
        async () => ({ ok: true, stdout: "stalled-folder\n" }), 200);
      check("a folder that cannot be looked at within the budget refuses, naming the key",
        reason?.includes("could not be checked") === true && reason.includes("`modules-dir`"));
    } finally {
      clearInterval(alive);
      fs.promises.lstat = real;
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
  check("pnpm is asked for both folders, the isolating argument before the command", pnpm.reason === null
    && pnpm.commands.join() === "pnpm --ignore-workspace config get modules-dir,pnpm --ignore-workspace config get virtual-store-dir");
  // a dropped question must fail here and go on, not crash the checks after it
  check("the questions share one budget", pnpm.asked[1]?.left < pnpm.asked[0]?.left && pnpm.asked[0]?.left <= 60_000);
  check("waiting on them is said in the log", pnpm.logged.some((line) => line.includes("provision:ASK")));
  const spent = await askWith("pnpm", {}, { budget: 20, take: 60 });
  check("a spent budget refuses without asking on", spent.commands.length === 1
    && spent.reason?.includes("did not answer within the 20ms") === true);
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
    ["yarn", "yarn-offline-mirror", "config get yarn-offline-mirror"]]) {
    const out = await askWith(manager, { [command]: { ok: true, stdout: "../made-up-outside\n" } });
    check(`${manager}: a ${key} that leads outside refuses, naming the key and what to do, not the value`,
      out.reason?.includes(`\`${key}\``) && out.reason.includes("remove or change") && !out.reason.includes("made-up-outside"));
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
    && run.length === 3);
  // the exact runs, in order: the other stand-ins answer these without logging them, so only this sees one
  // dropped, added or moved behind the install
  const iso = manager === "pnpm" ? "--ignore-workspace " : "";
  const expected = (manager === "pnpm"
    ? ["config get modules-dir", "config get virtual-store-dir", "install --frozen-lockfile --prefer-offline"]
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
  let alive = false;
  try { process.kill(first.pid, 0); alive = true; } catch { /* gone */ }
  check("a question that hangs is killed with its tree at the budget, and no install runs",
    !alive && Date.now() - started < 30_000 && calls(worktree).length === 1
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

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
