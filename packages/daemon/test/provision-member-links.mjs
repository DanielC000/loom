import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// No install runs while a linked `node_modules` is anywhere in a worktree, or a link leads out of it
// (card ba498d47), whatever the manifest says, and also when the tree cannot be checked in full.
//
// HERMETIC: fake managers on PATH that only note they ran, no network. File system failures are injected.
// NOT covered: what a real manager reads as a member or writes (the card's reports carry those runs).
// Run: 1) pnpm build, 2) node packages/daemon/test/provision-member-links.mjs
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-provmem-home-");
const base = mkdtempManaged("loom-provmem-");

const bin = path.join(base, "bin");
fs.mkdirSync(bin);
for (const name of ["npm", "pnpm", "yarn"]) {
  if (process.platform === "win32") fs.writeFileSync(path.join(bin, `${name}.cmd`), "@echo ran>>calls.log\r\n");
  else fs.writeFileSync(path.join(bin, name), "#!/bin/sh\necho ran >>calls.log\n", { mode: 0o755 });
}
const home = path.join(base, "home");
fs.mkdirSync(home);
for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CONFIG_HOME", "PREFIX"]) process.env[key] = home;
for (const key of Object.keys(process.env)) {
  if (/^(yarn_|npm_config_workspace_dir$)/i.test(key)) delete process.env[key];
}
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;

const { provisionWorktreeDeps } = await import("../dist/git/worktrees.js");
const { linkedInstallReason, LINK_WALK_MAX_DIRS, LINK_WALK_TIMEOUT_MS } = await import("../dist/git/provision-links.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const put = (dir, rel, content) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const isLink = (file) => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };

const LOCKFILE = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json", yarn: "yarn.lock" };
const WORKSPACES = JSON.stringify({ name: "wt", private: true, workspaces: ["packages/*"] });
const PLAIN = JSON.stringify({ name: "wt", private: true });

let n = 0;
/** A worktree with the given files; `links` maps a path in it to a folder outside holding `keep.txt`. */
function worktree(manager, files = { "package.json": WORKSPACES }, links = []) {
  const dir = path.join(base, `w${++n}`);
  put(dir, LOCKFILE[manager], "");
  for (const [rel, content] of Object.entries({ "package.json": PLAIN, ...files })) put(dir, rel, content);
  const targets = links.map((rel, at) => {
    const target = path.join(base, `t${n}-${at}`);
    put(target, "keep.txt", "keep");
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, rel), "junction");
    return target;
  });
  return { dir, targets };
}
async function run(dir) {
  const lines = [];
  const { log, error } = console;
  console.log = console.error = (...args) => { lines.push(args.join(" ")); };
  try {
    await provisionWorktreeDeps(dir, { build: async () => ({ ok: true }) });
  } finally {
    Object.assign(console, { log, error });
  }
  return { log: lines.join("\n"), ran: read(path.join(dir, "calls.log")) !== "" };
}
async function refused(label, manager, fixture, named) {
  const { log, ran } = await run(fixture.dir);
  check(`${label}: nothing ran, logged FAILED naming ${named}`,
    !ran && log.includes("[worktree:provision:FAILED]") && log.includes(named));
}

// --- member patterns a reading of the manifest got wrong: the tree is walked, so none of them matters ---
for (const [pattern, member] of [
  ["{pk/a,q/b}", "pk/a"], [".*/a", ".hidden/a"], ["!!pk/*", "pk/m"], ["/pk/*", "pk/m"], ["x/../pk/*", "pk/m"], ["!(zz)/a", "pk/a"],
]) {
  for (const manager of ["npm", "yarn"]) {
    const fixture = worktree(manager, { "package.json": JSON.stringify({ private: true, workspaces: [pattern] }) }, [`${member}/node_modules`]);
    await refused(`${manager}, pattern ${pattern}`, manager, fixture, `${member}/node_modules is a symlink or junction`);
    check(`${manager}, pattern ${pattern}: the link stays`, isLink(path.join(fixture.dir, member, "node_modules")));
  }
}
for (const [label, yaml] of [
  ["a flow map after ---", "---\n{packages: ['pk/*']}\n"],
  ["a comment before a flow map", "# c\n{packages: ['pk/*']}\n"],
  ["an indented root", "  packages:\n    - 'pk/*'\n"],
  ["an escaped key", "\"pack\\u0061ges\":\n  - 'pk/*'\n"],
  ["a ? key", "? packages\n: - 'pk/*'\n"],
  ["a merge key", "base: &b\n  packages: ['pk/*']\n<<: *b\n"],
  ["a tag", "!!str packages:\n  - 'pk/*'\n"],
]) {
  const fixture = worktree("pnpm", { "pnpm-workspace.yaml": yaml }, ["pk/m/node_modules"]);
  await refused(`pnpm, ${label}`, "pnpm", fixture, "pk/m/node_modules is a symlink or junction");
}

// --- the tree is walked whatever the manifest says ---
for (const manager of ["pnpm", "npm", "yarn"]) {
  const fixture = worktree(manager, {}, ["deep/er/node_modules"]);
  await refused(`${manager}, no workspaces declared`, manager, fixture, "deep/er/node_modules is a symlink or junction");
  const local = worktree(manager, { "package.json": JSON.stringify({ dependencies: { local: "file:./local" } }) }, ["local"]);
  await refused(`${manager}, a local file: dependency that is a link out`, manager, local, "local is a symlink or junction to a directory");
}

// --- a linked directory that leads out refuses, under every manager ---
for (const rel of ["packages/m", "packages"]) {
  for (const manager of ["pnpm", "npm", "yarn"]) {
    const fixture = worktree(manager, { "package.json": WORKSPACES, "pnpm-workspace.yaml": "packages:\n  - packages/*\n" }, [rel]);
    await refused(`${manager}, ${rel} a link out of the worktree`, manager, fixture, `${rel} is a symlink or junction to a directory`);
  }
}
const junction = (dir, rel, target) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.symlinkSync(target, path.join(dir, rel), "junction");
};
{
  const inside = worktree("npm", { "lib/a/index.js": "", "node_modules/pkg/index.js": "" });
  junction(inside.dir, "alias", path.join(inside.dir, "lib"));
  junction(inside.dir, "dangling", path.join(base, "nothing-there"));
  junction(inside.dir, "into-modules", path.join(inside.dir, "node_modules", "pkg"));
  junction(inside.dir, "modules-alias", path.join(inside.dir, "node_modules"));
  check("a link that stays in the worktree, its node_modules included, or leads nowhere: installs",
    (await run(inside.dir)).ran);
  check("and installs a second time", (await run(inside.dir)).ran);
}
{
  // what a link into node_modules leads to is walked too: the walk would not otherwise see it
  const hidden = worktree("npm", { "node_modules/held/index.js": "" }, ["node_modules/held/node_modules"]);
  check("a linked node_modules inside node_modules, with no link leading there, is not looked at",
    (await linkedInstallReason(hidden.dir)) === null);
  junction(hidden.dir, "packages/held", path.join(hidden.dir, "node_modules", "held"));
  const reason = await linkedInstallReason(hidden.dir);
  check(`the same one, reached by a link into node_modules, refuses (${reason})`,
    reason === "node_modules/held/node_modules is a symlink or junction; it is left in place");
  const out = worktree("npm", { "node_modules/held/index.js": "" }, ["node_modules/held/sub"]);
  junction(out.dir, "packages/held", path.join(out.dir, "node_modules", "held"));
  check("and a directory link leading out from there refuses",
    (await linkedInstallReason(out.dir))?.includes("node_modules/held/sub is a symlink or junction to a directory") === true);
}
{
  const git = worktree("npm", { ".git/inner/x": "" }, [".git/inner/node_modules"]);
  check(".git is not entered: a linked node_modules in it does not refuse", (await linkedInstallReason(git.dir)) === null);
  junction(git.dir, "into-git", path.join(git.dir, ".git", "inner"));
  check("a link into .git refuses", (await linkedInstallReason(git.dir))?.startsWith("into-git is a symlink or junction") === true);
}
{
  const beside = worktree("npm");
  const dots = path.join(base, "..x");
  fs.mkdirSync(dots, { recursive: true });
  junction(beside.dir, "to-dots", dots);
  check("a folder named ..x beside the worktree is outside", (await linkedInstallReason(beside.dir))?.startsWith("to-dots is") === true);
  const within = worktree("npm", { "..x/keep": "" });
  junction(within.dir, "to-dots", path.join(within.dir, "..x"));
  check("a folder named ..x inside it is inside", (await linkedInstallReason(within.dir)) === null);
}
if (process.platform !== "linux") {
  const fixture = worktree("npm", {}, ["pk/Node_Modules"]);
  check("a linked Node_Modules is a linked node_modules here",
    (await linkedInstallReason(fixture.dir))?.includes("pk/Node_Modules is a symlink or junction; it is left in place") === true);
} else {
  console.log("NOT APPLICABLE  the case of node_modules (this file system tells cases apart)");
}

// --- a linked FILE ---
let fileLinks = true;
{
  const probe = path.join(base, "file-link-probe");
  try {
    fs.symlinkSync(path.join(base, "nothing-there"), probe, "file");
  } catch {
    fileLinks = false;
  }
}
const OUTSIDE_FILE = path.join(base, "outside-file");
fs.writeFileSync(OUTSIDE_FILE, "keep");
const ROOT_NAMES = [
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock",
  "pnpm-workspace.yaml", ".yarnrc", ".yarnrc.yml",
];
// A DANGLING directory link needs no privilege and only the root check refuses it: the walk allows it.
for (const name of ROOT_NAMES) {
  const fixture = worktree("npm");
  fs.rmSync(path.join(fixture.dir, name), { force: true });
  junction(fixture.dir, name, path.join(base, "not-there", name));
  check(`${name} a dangling link leading outside refuses`,
    (await linkedInstallReason(fixture.dir))
      === `${name} is a link that leads outside the worktree or into .git; remove it or point it inside the worktree`);
}
{
  const kept = worktree("npm");
  junction(kept.dir, "yarn.lock", path.join(kept.dir, "not-yet"));
  check("a dangling root link that stays inside does not refuse", (await linkedInstallReason(kept.dir)) === null);
  const chain = worktree("npm", { "node_modules/x": "" });
  junction(chain.dir, "node_modules/hop", path.join(base, "not-there", "end"));
  junction(chain.dir, "yarn.lock", path.join(chain.dir, "node_modules", "hop"));
  check("a root link that leads outside through a second link refuses",
    (await linkedInstallReason(chain.dir))?.startsWith("yarn.lock is a link that leads outside") === true);
}
if (fileLinks) {
  for (const [state, target] of [["existing", OUTSIDE_FILE], ["missing", path.join(base, "not-there-file")]]) {
    const fixture = worktree("npm");
    fs.rmSync(path.join(fixture.dir, "package-lock.json"));
    fs.symlinkSync(target, path.join(fixture.dir, "package-lock.json"), "file");
    check(`REAL FILE LINK: package-lock.json to an ${state} file outside refuses`,
      (await linkedInstallReason(fixture.dir))?.startsWith("package-lock.json is a link that leads outside") === true);
  }
  const elsewhere = worktree("npm", { "docs/x": "" });
  fs.symlinkSync(OUTSIDE_FILE, path.join(elsewhere.dir, "docs", "linked"), "file");
  check("REAL FILE LINK: a linked file elsewhere in the tree does not refuse", (await linkedInstallReason(elsewhere.dir)) === null);
  const within = worktree("npm", { "real-lock": "" });
  fs.rmSync(path.join(within.dir, "package-lock.json"));
  fs.symlinkSync(path.join(within.dir, "real-lock"), path.join(within.dir, "package-lock.json"), "file");
  check("REAL FILE LINK: a root link to a file inside does not refuse", (await linkedInstallReason(within.dir)) === null);
} else {
  console.log("NOT RUN  this host refuses to create file links: no root file or linked file was tried with a real one");
  // stand-in for "the link leads to a file": a junction whose target is reported not to be a directory
  const elsewhere = worktree("npm", {}, ["docs/linked"]);
  const stat = fs.promises.stat;
  fs.promises.stat = async (file, ...rest) => (String(file) === fs.realpathSync.native(elsewhere.targets[0])
    ? { isDirectory: () => false } : stat(file, ...rest));
  try {
    check("SIMULATED: a linked file elsewhere in the tree does not refuse", (await linkedInstallReason(elsewhere.dir)) === null);
  } finally {
    fs.promises.stat = stat;
  }
}

// --- it fails closed ---
const fsp = fs.promises;
const real = { lstat: fsp.lstat, readdir: fsp.readdir };
const denied = () => Object.assign(new Error("denied"), { code: "EPERM" });
{
  const fixture = worktree("npm", { "package.json": WORKSPACES, "pk/m/node_modules/x": "" });
  fsp.lstat = (file, ...rest) => (String(file).endsWith(path.join("pk", "m", "node_modules")) ? Promise.reject(denied()) : real.lstat(file, ...rest));
  try {
    await refused("a node_modules that cannot be checked", "npm", fixture, "pk/m/node_modules could not be checked (EPERM)");
  } finally {
    Object.assign(fsp, real);
  }
}
{
  const fixture = worktree("npm", { "package.json": WORKSPACES, "locked/x": "" });
  fsp.readdir = (file, ...rest) => (String(file).endsWith("locked") ? Promise.reject(denied()) : real.readdir(file, ...rest));
  try {
    await refused("a directory that cannot be listed", "npm", fixture, "locked could not be listed (EPERM)");
  } finally {
    Object.assign(fsp, real);
  }
}
{
  const fixture = worktree("npm", { "package.json": WORKSPACES, "a/b/c/d": "" });
  // the root, a, a/b, a/b/c: four directories
  check("the directory bound: exactly enough passes", (await linkedInstallReason(fixture.dir, { maxDirs: 4 })) === null);
  const over = await linkedInstallReason(fixture.dir, { maxDirs: 3 });
  check(`the directory bound: one short refuses, naming it and the number reached (${over})`,
    over?.includes("more than 3 directories") === true && over.includes("(3 listed)"));
  fsp.readdir = () => new Promise(() => {});
  try {
    const slow = await linkedInstallReason(fixture.dir, { timeoutMs: 200 });
    check(`the time bound: a listing that never returns refuses, naming it and the number reached (${slow})`,
      slow?.includes("within 200ms") === true && slow.includes("(1 directories started)"));
  } finally {
    Object.assign(fsp, real);
  }
  check("the default bounds are 50000 directories and 15s", LINK_WALK_MAX_DIRS === 50_000 && LINK_WALK_TIMEOUT_MS === 15_000);
  const timer = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return timer(fn, ms, ...rest); };
  try {
    await linkedInstallReason(fixture.dir);
  } finally {
    globalThis.setTimeout = timer;
  }
  check("a call with no bounds runs under the default time bound", delays.includes(15_000));
}
// --- a link that cannot be resolved for another reason than being dangling ---
{
  const loop = worktree("npm");
  junction(loop.dir, "a", path.join(loop.dir, "b"));
  junction(loop.dir, "b", path.join(loop.dir, "a"));
  const reason = await linkedInstallReason(loop.dir);
  check(`links that lead to each other refuse (${reason})`, /^[ab] is a link that could not be checked \(ELOOP\)$/.test(reason ?? ""));
  const fixture = worktree("npm", { "lib/x": "" });
  junction(fixture.dir, "alias", path.join(fixture.dir, "lib"));
  const realpath = fsp.realpath;
  fsp.realpath = (file, ...rest) => (String(file).endsWith("alias") ? Promise.reject(denied()) : realpath(file, ...rest));
  try {
    await refused("a link that cannot be resolved", "npm", fixture, "alias is a link that could not be checked (EPERM)");
  } finally {
    fsp.realpath = realpath;
  }
}
// --- nothing goes on after the answer ---
{
  const fixture = worktree("npm", { "lib/x": "" });
  for (let i = 0; i < 6; i++) junction(fixture.dir, `alias${i}`, path.join(fixture.dir, "lib"));
  const { realpath, stat } = fsp;
  let resolutions = 0;
  fsp.realpath = (file, ...rest) => {
    if (path.basename(String(file)).startsWith("alias")) resolutions++;
    return realpath(file, ...rest);
  };
  // the first link's `stat` is held until the walk has answered, then settles with no further I/O of its own
  let release;
  const held = new Promise((done) => { release = done; });
  let holding = false;
  fsp.stat = (file, ...rest) => {
    if (path.basename(String(file)) !== "lib") return stat(file, ...rest);
    holding = true;
    return held;
  };
  try {
    const answer = await linkedInstallReason(fixture.dir, { timeoutMs: 1000 });
    release({ isDirectory: () => true });
    // had the loop gone on, its next resolution would start in the promise jobs that run before this
    await new Promise((done) => setImmediate(done));
    check(`after the answer no further entry is looked at (${resolutions} of 6)`,
      holding && answer?.includes("within 1000ms") === true && resolutions === 1);
  } finally {
    fsp.realpath = realpath;
    fsp.stat = stat;
  }
}

// --- ordinary trees without a link are NOT refused ---
for (const manager of ["pnpm", "npm", "yarn"]) {
  const files = { "package.json": WORKSPACES, "pnpm-workspace.yaml": "packages:\n  - packages/*\n" };
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 5; j++) files[`packages/p${i}/src/d${j}/index.js`] = "";
    files[`packages/p${i}/node_modules/dep/package.json`] = "{}";
  }
  const { dir } = worktree(manager, files);
  // pnpm's own links: inside a real node_modules, so not looked at
  fs.mkdirSync(path.join(dir, "node_modules", ".pnpm", "dep"), { recursive: true });
  fs.symlinkSync(path.join(dir, "node_modules", ".pnpm", "dep"), path.join(dir, "node_modules", "dep"), "junction");
  fs.symlinkSync(path.join(base, "home"), path.join(dir, "packages", "p0", "node_modules", "linked-dep"), "junction");
  check(`${manager}: a monorepo with populated member node_modules and links inside them installs`, (await run(dir)).ran);
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
