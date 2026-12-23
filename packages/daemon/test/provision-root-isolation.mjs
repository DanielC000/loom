import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A worktree's dependency install must stay inside the worktree (card 4339f94a). npm, pnpm and yarn search
// UPWARD for their own root, and install and DELETE there while exiting 0.
//
// HERMETIC: fake managers on PATH, no network, no particular manager needed. Each fake copies the upward
// search measured with real npm 10.9.2, pnpm 10.32.1 and yarn 1.22.22: it picks a root, installs there,
// prunes `node_modules/keepme` there, and honours the variables and the rc setting that move an install.
// So a failure here is damage to the parent folder, not only a different argv.
// NOT covered: what a real manager does (card 4339f94a's report carries those runs).
// Run: 1) pnpm build, 2) node packages/daemon/test/provision-root-isolation.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "loom-provroot-"));
process.env.LOOM_HOME = path.join(base, "lh");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

// yarn's user-level rc files are read from these, so point them all at an empty home of this test's own.
const home = path.join(base, "home");
fs.mkdirSync(home, { recursive: true });
for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CONFIG_HOME", "PREFIX"]) process.env[key] = home;

const { provisionWorktreeDeps } = await import("../dist/git/worktrees.js");
const { planProvision, provisionEnv, PROVISION_PLAN_TIMEOUT_MS } = await import("../dist/git/provision-root.js");
const { yarnUserRcFiles } = await import("../dist/git/provision-yarnrc.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
// planProvision never rejects; one that escapes is reported and the checks after it still run.
process.on("unhandledRejection", (err) => check(`no unhandled rejection (${err?.message})`, false));

const FAKE = `
import fs from "node:fs";
import path from "node:path";
const [name, ...argv] = process.argv.slice(2);
// the exact questions asked before an install (provision-npmrc.mjs covers them); any other run is logged below
const question = name + " " + argv.filter((arg, i) => i > 0 || arg !== "--ignore-workspace").join(" ");
if (question === "yarn --version") { console.log("1.22.22"); process.exit(0); }
if (["pnpm config get modules-dir", "pnpm config get virtual-store-dir", "pnpm config get lockfile-dir", "pnpm config get workspace-dir", "yarn config get yarn-offline-mirror"].includes(question)) {
  console.log("undefined");
  process.exit(0);
}
const cwd = process.cwd();
const isolated = argv[0] === "--ignore-workspace";
const command = argv[isolated ? 1 : 0];
const seen = ["YARN_YARN_OFFLINE_MIRROR", "YARN_CACHE_FOLDER", "NPM_CONFIG_WORKSPACE_DIR"].filter((k) => process.env[k]);
fs.appendFileSync(path.join(cwd, "calls.log"), [name, ...argv].join(" ") + "\\n");
fs.writeFileSync(path.join(cwd, "env.log"), seen.join(" "));
const manifest = (d) => { try { return JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")); } catch { return null; } };
const up = [];
for (let d = cwd; path.dirname(d) !== d; d = path.dirname(d)) up.push(d);
let root = cwd;
if (name === "pnpm") {
  const workspaceFile = (d) => fs.statSync(path.join(d, "pnpm-workspace.yaml"), { throwIfNoEntry: false })?.isFile();
  if (!isolated) root = up.find(workspaceFile) ?? cwd;
  if (process.env.NPM_CONFIG_WORKSPACE_DIR) root = process.env.NPM_CONFIG_WORKSPACE_DIR;
} else {
  // yarn 1 looks no further than a worktree whose own \`workspaces\` holds a packages ARRAY
  const own = manifest(cwd)?.workspaces;
  const stays = name === "yarn" && (Array.isArray(own) || Array.isArray(own?.packages));
  root = (stays ? cwd : up.slice(1).find((d) => manifest(d)?.workspaces)) ?? (manifest(cwd) ? cwd : up.find(manifest) ?? cwd);
}
if (command === "build" || command === "run") {
  fs.writeFileSync(path.join(root, "built.txt"), "1");
  process.exit(0);
}
let modules = path.join(root, "node_modules");
if (name === "yarn") {
  const rcDir = up.slice(1).find((d) => fs.existsSync(path.join(d, ".yarnrc")));
  const moved = rcDir && /^--modules-folder "(.+)"/m.exec(fs.readFileSync(path.join(rcDir, ".yarnrc"), "utf8"));
  if (moved) modules = path.join(rcDir, moved[1]);
  // the offline mirror is pruned of what this project does not use (\`yarn-offline-mirror-pruning\`)
  const mirror = process.env.YARN_YARN_OFFLINE_MIRROR;
  if (mirror) for (const f of fs.readdirSync(mirror)) fs.rmSync(path.join(mirror, f), { recursive: true });
}
fs.rmSync(path.join(modules, "keepme"), { recursive: true, force: true });
const members = [root];
const packages = path.join(root, "packages");
if (!argv.includes("--workspaces=false") && fs.existsSync(packages)) {
  for (const m of fs.readdirSync(packages)) members.push(path.join(packages, m));
}
for (const dep of members.flatMap((d) => Object.keys(manifest(d)?.dependencies ?? {}))) {
  fs.mkdirSync(path.join(modules, dep), { recursive: true });
  fs.writeFileSync(path.join(modules, dep, "package.json"), JSON.stringify({ name: dep }));
}
`;

const bin = path.join(base, "bin dir");
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, "fake.mjs"), FAKE);
for (const name of ["npm", "pnpm", "yarn"]) {
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} "$@"\n`, { mode: 0o755 });
  }
}
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
for (const key of Object.keys(process.env)) {
  if (/^(yarn_|npm_config_workspace_dir$)/i.test(key)) delete process.env[key];
}

const put = (dir, rel, content) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};
const INSTALL = {
  pnpm: "pnpm install --frozen-lockfile --prefer-offline",
  npm: "npm ci",
  yarn: "yarn install --immutable",
};
const LOCKFILE = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json", yarn: "yarn.lock" };

/** A parent folder holding a project of its own, and a worktree under it. */
function fixture(name) {
  const parent = path.join(base, name);
  const worktree = path.join(parent, "worktrees", "wt");
  fs.mkdirSync(worktree, { recursive: true });
  put(parent, "node_modules/keepme/package.json", { name: "keepme" });
  return { parent, worktree };
}
function project(worktree, manager, manifest = {}) {
  put(worktree, LOCKFILE[manager], "");
  put(worktree, "package.json", { name: "wt", dependencies: { wdep: "file:./vendor/wdep" }, ...manifest });
}
/** Every path under the parent outside `worktrees/`, with a content hash. */
function snapshot(parent) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (dir === parent && e.name === "worktrees") continue;
      if (e.isDirectory()) { out.push(`${full}/`); walk(full); }
      else out.push(`${full} ${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(parent);
  return out.join("\n");
}
const calls = (worktree) => {
  try { return fs.readFileSync(path.join(worktree, "calls.log"), "utf8").trim().split("\n"); } catch { return []; }
};
const installed = (worktree, dep) => fs.existsSync(path.join(worktree, "node_modules", dep, "package.json"));

async function run(worktree) {
  const lines = [];
  const { log, error } = console;
  console.log = console.error = (...args) => { lines.push(args.join(" ")); };
  try {
    await provisionWorktreeDeps(worktree);
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines.join("\n");
}

try {
  // --- a lockfile with no package.json: nothing to provision ---
  for (const manager of ["pnpm", "npm", "yarn"]) {
    const { parent, worktree } = fixture(`nomanifest-${manager}`);
    put(parent, "package.json", { name: "outer" });
    put(worktree, LOCKFILE[manager], "");
    const before = snapshot(parent);
    const log = await run(worktree);
    check(`no package.json (${manager}): the parent is byte-identical`, snapshot(parent) === before);
    check(`no package.json (${manager}): nothing ran`, calls(worktree).length === 0);
    check(`no package.json (${manager}): logged SKIPPED with the reason`,
      log.includes("[worktree:provision:SKIPPED]") && log.includes("no package.json"));
  }

  // --- pnpm under a workspace above ---
  {
    const { parent, worktree } = fixture("pnpm-above");
    put(parent, "pnpm-workspace.yaml", "packages: []\n");
    project(worktree, "pnpm");
    const before = snapshot(parent);
    await run(worktree);
    check("pnpm under a workspace above: the parent is byte-identical", snapshot(parent) === before);
    check("pnpm under a workspace above: --ignore-workspace goes before the command",
      calls(worktree).join() === "pnpm --ignore-workspace install --frozen-lockfile --prefer-offline");
    check("pnpm under a workspace above: the worktree got its dependency", installed(worktree, "wdep"));
  }

  // --- npm and yarn under `workspaces` above: nothing runs, and it is a visible failure ---
  const refused = [
    ["npm, plain worktree", "npm", {}, { name: "outer", workspaces: ["worktrees/*"] }],
    ["npm, worktree is its own root", "npm", { workspaces: ["packages/*"] }, { name: "outer", workspaces: ["worktrees/*"] }],
    ["npm, unreadable package.json above", "npm", {}, "not json"],
    ["yarn, plain worktree", "yarn", {}, { name: "outer", workspaces: ["worktrees/*"] }],
  ];
  for (const [label, manager, manifest, outer] of refused) {
    const { parent, worktree } = fixture(`refused-${label.replace(/[^a-z]+/g, "-")}`);
    put(parent, "package.json", outer);
    project(worktree, manager, manifest);
    const before = snapshot(parent);
    const log = await run(worktree);
    check(`${label}: the parent is byte-identical`, snapshot(parent) === before);
    check(`${label}: nothing ran`, calls(worktree).length === 0);
    check(`${label}: logged FAILED with the reason`,
      log.includes("[worktree:provision:FAILED]") && log.includes("declares workspaces"));
  }

  // --- yarn under an rc above that moves the install ---
  {
    const { parent, worktree } = fixture("yarn-rc");
    put(parent, ".yarnrc", "--modules-folder \"./node_modules\"\n");
    project(worktree, "yarn");
    const before = snapshot(parent);
    const log = await run(worktree);
    check("yarn under a moving rc: the parent is byte-identical", snapshot(parent) === before);
    check("yarn under a moving rc: nothing ran", calls(worktree).length === 0);
    check("yarn under a moving rc: the failure names the file and the key",
      log.includes("a .yarnrc above the worktree sets `--modules-folder`"));
  }

  // --- the walk follows the RESOLVED path too: the workspace is above the link's target only ---
  {
    const { parent, worktree } = fixture("linked");
    put(parent, "package.json", { name: "outer", workspaces: ["worktrees/*"] });
    project(worktree, "npm");
    const link = path.join(base, "elsewhere");
    fs.symlinkSync(worktree, link, "junction");
    const before = snapshot(parent);
    const log = await run(link);
    check("linked worktree path: the parent of the target is byte-identical", snapshot(parent) === before);
    check("linked worktree path: nothing ran", calls(worktree).length === 0 && log.includes("declares workspaces"));
    fs.rmSync(link, { recursive: true, force: true });
  }

  // --- variables that move an install out of the worktree are withheld ---
  for (const [manager, variable] of [["yarn", "YARN_YARN_OFFLINE_MIRROR"], ["pnpm", "NPM_CONFIG_WORKSPACE_DIR"]]) {
    const { parent, worktree } = fixture(`env-${manager}`);
    project(worktree, manager);
    put(parent, "mirror/other-project-1.0.0.tgz", "another project's offline tarball");
    process.env[variable] = manager === "yarn" ? path.join(parent, "mirror") : parent;
    process.env.YARN_CACHE_FOLDER = path.join(base, "yarn-cache");
    const before = snapshot(parent);
    await run(worktree);
    delete process.env[variable];
    delete process.env.YARN_CACHE_FOLDER;
    check(`${variable}: the parent is byte-identical`, snapshot(parent) === before);
    check(`${variable}: withheld from the child, a harmless YARN_ setting passes`,
      fs.readFileSync(path.join(worktree, "env.log"), "utf8") === "YARN_CACHE_FOLDER");
  }

  // --- the ordinary case, under a plain parent project: unchanged commands, root AND member installed ---
  for (const manager of ["npm", "pnpm", "yarn"]) {
    const { parent, worktree } = fixture(`ordinary-${manager}`);
    put(parent, "package.json", { name: "outer" });
    project(worktree, manager, manager === "pnpm" ? {} : { workspaces: ["packages/*"] });
    if (manager === "pnpm") put(worktree, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    put(worktree, "packages/m/package.json", { name: "m", dependencies: { mdep: "file:../../vendor/mdep" } });
    const before = snapshot(parent);
    await run(worktree);
    const build = manager === "npm" ? "npm run build --if-present" : `${manager} build`;
    check(`ordinary ${manager} monorepo: root and member dependencies installed`,
      installed(worktree, "wdep") && installed(worktree, "mdep"));
    check(`ordinary ${manager} monorepo: the same install and build commands as before`,
      calls(worktree).join("|") === `${INSTALL[manager]}|${build}`);
    check(`ordinary ${manager} monorepo: the parent is byte-identical`, snapshot(parent) === before);
  }
  // --- a DIRECTORY standing where a manifest is expected: the managers walk past it ---
  {
    const { parent, worktree } = fixture("dir-package-json");
    put(parent, "package.json", { name: "outer" });
    put(worktree, "package-lock.json", "");
    put(worktree, "package.json/keep", "x");
    const before = snapshot(parent);
    const log = await run(worktree);
    check("a package.json DIRECTORY: the parent is byte-identical", snapshot(parent) === before);
    check("a package.json DIRECTORY: nothing ran, logged SKIPPED",
      calls(worktree).length === 0 && log.includes("[worktree:provision:SKIPPED]"));
  }
  {
    const { parent, worktree } = fixture("dir-pnpm-workspace");
    put(parent, "pnpm-workspace.yaml", "packages: []\n");
    project(worktree, "pnpm");
    put(worktree, "pnpm-workspace.yaml/keep", "x");
    const before = snapshot(parent);
    await run(worktree);
    check("a pnpm-workspace.yaml DIRECTORY in the worktree: the parent is byte-identical", snapshot(parent) === before);
    check("a pnpm-workspace.yaml DIRECTORY in the worktree does not suppress --ignore-workspace",
      calls(worktree).join() === "pnpm --ignore-workspace install --frozen-lockfile --prefer-offline");
  }
  {
    const { parent, worktree } = fixture("dir-lockfile");
    put(parent, "package.json", { name: "outer" });
    project(worktree, "yarn");
    fs.rmSync(path.join(worktree, "yarn.lock"));
    put(worktree, "yarn.lock/keep", "x");
    await run(worktree);
    check("a lockfile DIRECTORY is not a lockfile: nothing ran", calls(worktree).length === 0);
  }

  // --- yarn's own-root exemption: only a packages ARRAY keeps yarn in the worktree ---
  const outer = { name: "outer", workspaces: ["worktrees/*"] };
  const shapes = [
    ["array", ["packages/*"], true],
    ["object with a packages array", { packages: ["packages/*"] }, true],
    ["packages string", { packages: "packages/*" }, false],
    ["packages null", { packages: null }, false],
    ["nohoist only", { nohoist: ["x"] }, false],
  ];
  for (const [label, field, stays] of shapes) {
    const { parent, worktree } = fixture(`own-${label.replace(/[^a-z]+/g, "-")}`);
    put(parent, "package.json", outer);
    project(worktree, "yarn", { private: true, workspaces: field });
    const before = snapshot(parent);
    await run(worktree);
    check(`yarn own root, ${label}: the parent is byte-identical`, snapshot(parent) === before);
    check(`yarn own root, ${label}: ${stays ? "installs" : "refused"}`, installed(worktree, "wdep") === stays);
  }

  // --- an ordinary pnpm monorepo UNDER a parent workspace keeps its own: no flag, members installed ---
  {
    const { parent, worktree } = fixture("pnpm-mono-under-workspace");
    put(parent, "pnpm-workspace.yaml", "packages: []\n");
    project(worktree, "pnpm");
    put(worktree, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    put(worktree, "packages/m/package.json", { name: "m", dependencies: { mdep: "file:../../vendor/mdep" } });
    const before = snapshot(parent);
    await run(worktree);
    check("pnpm monorepo under a parent workspace: no --ignore-workspace",
      calls(worktree).join("|") === "pnpm install --frozen-lockfile --prefer-offline|pnpm build");
    check("pnpm monorepo under a parent workspace: root and member installed",
      installed(worktree, "wdep") && installed(worktree, "mdep") && snapshot(parent) === before);
  }

  // --- the planner itself ---
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, PREFIX: home };
  const plan = (worktree, manager, childEnv = env) => planProvision(worktree, manager, childEnv);
  {
    const { parent, worktree } = fixture("plan-parent-dir-workspace");
    put(parent, "pnpm-workspace.yaml/keep", "x");
    project(worktree, "pnpm");
    check("a pnpm-workspace.yaml DIRECTORY above is no workspace: no flag",
      (await plan(worktree, "pnpm")).isolationArg === undefined);
  }
  {
    // the workspace is above the path AS GIVEN only; the link's target is under a plain folder
    const { parent, worktree } = fixture("plan-as-given");
    const { parent: claiming } = fixture("plan-as-given-claiming");
    put(claiming, "package.json", outer);
    put(parent, "package.json", { name: "plain" });
    project(worktree, "npm");
    const link = path.join(claiming, "worktrees", "linked");
    fs.symlinkSync(worktree, link, "junction");
    check("the walk above the path AS GIVEN counts too", (await plan(link, "npm")).action === "refuse");
    check("…and the target alone is not claimed", (await plan(worktree, "npm")).action === "run");
    fs.rmSync(link, { recursive: true, force: true });
  }
  {
    const { parent } = fixture("plan-deep");
    put(parent, "package.json", outer);
    const deep = path.join(parent, "worktrees", "a", "b", "c", "wt");
    project(deep, "npm");
    check("a workspace five levels up refuses npm", (await plan(deep, "npm")).action === "refuse");
  }
  const above = [
    ["the object form of workspaces", { name: "outer", workspaces: { packages: ["x"] } }, "refuse", "refuse"],
    ["a package.json over the size cap", JSON.stringify({ name: "o", pad: "x".repeat(4 * 1024 * 1024) }), "refuse", "refuse"],
    ["a package.json that is not UTF-8", Buffer.from([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]), "refuse", "refuse"],
    // npm walks past a directory; yarn reads it, so what it declares is unknown
    ["a package.json DIRECTORY", null, "run", "refuse"],
  ];
  for (const [index, [label, content, npm, yarn]] of above.entries()) {
    const { parent, worktree } = fixture(`plan-above-${index}`);
    if (content === null) put(parent, "package.json/keep", "x");
    else if (Buffer.isBuffer(content)) fs.writeFileSync(path.join(parent, "package.json"), content);
    else put(parent, "package.json", content);
    project(worktree, "npm");
    check(`above: ${label} → npm ${npm}`, (await plan(worktree, "npm")).action === npm);
    check(`above: ${label} → yarn ${yarn}`, (await plan(worktree, "yarn")).action === yarn);
  }

  // --- variables: the filters are case-insensitive ---
  {
    const kept = Object.keys(provisionEnv({
      yarn_yarn_offline_mirror: "x", Yarn_Path: "x", npm_config_workspace_dir: "x", Npm_Config_Workspace_Dir: "x",
      yarn_cache_folder: "x",
    }, "linux")); // no win32-only addition among the keys
    check("YARN_ and workspace_dir are filtered in any case", kept.join() === "yarn_cache_folder");
  }

  // --- yarn's user-level rc files, named by the CHILD's environment ---
  const harmful = "--modules-folder \"./elsewhere\"\n";
  const userLevel = [
    [".yarn/config"], [".config/yarn"], [".config/yarn/config"], [".yarnrc"], ["prefix/etc/yarnrc"],
    process.platform === "win32" ? ["lad/Yarn/Config"] : ["xdg/yarn"],
  ];
  for (const [index, [rel]] of userLevel.entries()) {
    const { worktree } = fixture(`plan-user-${index}`);
    project(worktree, "yarn");
    const userHome = path.join(base, `user-home-${index}`);
    const childEnv = {
      HOME: userHome, USERPROFILE: userHome, PREFIX: path.join(userHome, "prefix"),
      LOCALAPPDATA: path.join(userHome, "lad"), XDG_CONFIG_HOME: path.join(userHome, "xdg"),
    };
    fs.mkdirSync(userHome, { recursive: true });
    check(`user-level ${rel}: nothing there → run`, (await plan(worktree, "yarn", childEnv)).action === "run");
    put(userHome, rel, harmful);
    const answer = await plan(worktree, "yarn", childEnv);
    check(`user-level ${rel}: refused, naming the key`,
      answer.action === "refuse" && answer.reason.includes("user-level") && answer.reason.includes("--modules-folder"));
    check(`user-level ${rel}: npm does not read it`, (await plan(worktree, "npm", childEnv)).action === "run");
    fs.writeFileSync(path.join(userHome, rel), "registry \"https://registry.invalid/\"\n");
    check(`user-level ${rel}: a harmless setting → run`, (await plan(worktree, "yarn", childEnv)).action === "run");
  }
  {
    const { worktree } = fixture("plan-user-dir");
    project(worktree, "yarn");
    const userHome = path.join(base, "user-home-dir");
    put(userHome, ".config/yarn/link/keep", "x");
    check("a ~/.config/yarn DIRECTORY refuses nothing",
      (await plan(worktree, "yarn", { HOME: userHome, USERPROFILE: userHome, PREFIX: home })).action === "run");
  }
  {
    const linux = yarnUserRcFiles({ HOME: "/h", XDG_CONFIG_HOME: "/x", PREFIX: "/p" }, "/w", "linux", "/usr/bin/node", 1000);
    check("linux list", linux.join() === ["/etc/yarn/config", "/etc/yarnrc", "/x/yarn", "/h/.config/yarn/config",
      "/h/.config/yarn", "/h/.yarn/config", "/h/.yarnrc", "/h/.yarnrc.yml", "/p/etc/yarnrc"].join());
    const root = yarnUserRcFiles({ HOME: "/root", DESTDIR: "/d" }, "/w", "linux", "/usr/bin/node", 0);
    check("linux as root: /usr/local/share, and the node prefix under DESTDIR",
      root.includes("/usr/local/share/.yarnrc") && root.includes("/usr/local/share/.config/yarn")
      && root.includes("/d/usr/etc/yarnrc"));
    const win = yarnUserRcFiles({ UserProfile: "C:\\h", LocalAppData: "C:\\l" }, "C:\\w", "win32", "C:\\node\\node.exe", undefined);
    check("windows list, variables named in any case, XDG and /etc not read",
      win.join() === ["C:\\l\\Yarn\\Config", "C:\\h\\.config\\yarn\\config", "C:\\h\\.config\\yarn", "C:\\h\\.yarn\\config",
        "C:\\h\\.yarnrc", "C:\\h\\.yarnrc.yml", "C:\\node\\etc\\yarnrc"].join());
  }

  // --- the planner's time bound and its two read slots, with a faked stalled or slow stat ---
  // The clock is mocked, so the planner's bounds pass only when this test ticks them: however slow the host,
  // no real read is marked hung and no walk runs out of time. A read is held by a latch, never by a delay, and
  // each part ends by waiting for both slots to be free, so one failure does not spread into the next.
  const { mock } = await import("node:test");
  const { gatedReader } = await import("../dist/git/provision-reads.js");
  const realSetTimeout = setTimeout;
  const realClearTimeout = clearTimeout;
  /** Only so that a plan or a slot that never comes fails a check instead of hanging the file. Once one has
   *  run out the file has failed, and the later waits are short. */
  let patience = 30_000;
  const backstop = (promise, otherwise) => {
    let timer;
    const never = new Promise((resolve) => {
      timer = realSetTimeout(() => { patience = 1_000; resolve(otherwise); }, patience);
    });
    return Promise.race([promise, never]).finally(() => realClearTimeout(timer));
  };
  /** One turn of the event loop: every promise step already due has run after it. */
  const turn = () => new Promise(setImmediate);
  const fsp = (await import("node:fs/promises")).default;
  const real = { stat: fsp.stat, lstat: fsp.lstat, realpath: fsp.realpath };
  /** Every stat is recorded; one for which `rule` answers a promise waits for it first. */
  function fakeStat(rule = () => undefined) {
    const calls = [];
    fsp.stat = (file, ...rest) => {
      calls.push(String(file));
      const wait = rule(String(file));
      return wait ? wait.then(() => real.stat(file, ...rest)) : real.stat(file, ...rest);
    };
    return calls;
  }
  const latch = () => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
  };
  /** A plan that never answers must fail a check, not hang the file. */
  const answered = (planned) => backstop(planned, { action: "never", reason: "" });
  /** `answer` is undefined until the plan has answered. */
  const watch = (planned) => {
    const seen = { planned };
    planned.then((answer) => { seen.answer = answer; });
    return seen;
  };
  /** Both read slots are free: the gate has let two reads of this test's own be in flight at once. */
  function slotsFree() {
    const probe = gatedReader(1_000_000_000, () => false, () => {});
    const both = async () => {
      for (;;) {
        const inside = latch();
        let count = 0;
        const hold = () => { if (++count === 2) inside.release(); return inside.promise; };
        try {
          await Promise.all([probe(path.join(base, "slot-a"), hold), probe(path.join(base, "slot-b"), hold)]);
          return true;
        } catch {
          // both slots hold a hung read: ask again once they have had time to return
          inside.release();
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
      }
    };
    return backstop(both(), false);
  }
  const drained = async (part) => check(`after ${part}: both read slots are free`, await slotsFree());
  const npmProject = (name) => {
    const made = fixture(name);
    project(made.worktree, "npm");
    return made.worktree;
  };

  check("the default bound is ten seconds", PROVISION_PLAN_TIMEOUT_MS === 10_000);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    {
      const worktree = npmProject("plan-once");
      const calls = fakeStat();
      await plan(worktree, "npm");
      check("each package.json above is looked at once", calls.length > 1 && new Set(calls).size === calls.length);
    }

    // one hung read: its worktree is refused, the others go on being planned
    const stuck = latch();
    const [hung1, hung2, hung3] = ["plan-hung-one", "plan-hung-two", "plan-hung-three"].map(npmProject);
    const healthy = npmProject("plan-healthy");
    const stuckManifests = new Set([hung1, hung2, hung3].map((w) => path.join(w, "package.json")));
    let calls = fakeStat((file) => (stuckManifests.has(file) ? stuck.promise : undefined));
    const touched = (worktree) => calls.filter((file) => file === path.join(worktree, "package.json")).length;
    {
      const first = watch(planProvision(hung1, "npm", env, 200));
      const second = watch(planProvision(hung1, "npm", env, 200));
      await turn();
      check("while a read is held the event loop runs, and neither plan answers before its bound",
        !first.answer && !second.answer);
      mock.timers.tick(200);
      const both = await Promise.all([answered(first.planned), answered(second.planned)]);
      check("a hung read is answered with a refusal naming its folder",
        both.every((p) => p.action === "refuse" && p.reason.includes(hung1)));
      check("two plans of one bad worktree start ONE read there", touched(hung1) === 1);
      const retry = await answered(planProvision(hung1, "npm", env, 200));
      check("a retry is refused, naming the folder, with no second read",
        retry.action === "refuse" && retry.reason.includes(`a read in ${hung1} has stalled`) && touched(hung1) === 1);
      check("a healthy worktree is planned while one read is hung", (await answered(plan(healthy, "npm"))).action === "run");
    }
    // two hung reads: the limit
    {
      const second = watch(planProvision(hung2, "npm", env, 200));
      // the third plan's own bound ends after the second read's, so it is that read which answers it
      mock.timers.tick(1);
      const third = watch(planProvision(hung3, "npm", env, 200));
      mock.timers.tick(199);
      await turn();
      check("only two reads are ever hung: the third worktree is not touched", touched(hung2) === 1 && touched(hung3) === 0);
      check("…and each refusal names a folder that stalled",
        second.answer?.action === "refuse" && second.answer.reason.includes(hung2)
        && third.answer?.action === "refuse" && /a read in .*plan-hung-(one|two).* has stalled/.test(third.answer.reason));
      const before = calls.length;
      const refused = await answered(plan(healthy, "npm"));
      check("at the limit a new plan refuses at once, naming a stalled folder, reading nothing",
        refused.action === "refuse" && /a read in .*plan-hung-(one|two).* has stalled/.test(refused.reason) && calls.length === before);
    }
    // recovery, without a restart
    stuck.release();
    await drained("the hung reads return");
    check("once a hung read returns, other worktrees are planned again", (await answered(plan(healthy, "npm"))).action === "run");
    check("…and so is its own folder", (await answered(plan(hung1, "npm"))).action === "run");

    // a slow project beside a healthy one: each of its reads is held until this test lets it go
    {
      const slowRoot = path.join(base, "plan-slow");
      const slow = path.join(slowRoot, ...Array.from({ length: 12 }, (_, i) => `d${i}`), "wt");
      project(slow, "npm");
      const held = [];
      let started = latch();
      let holding = true;
      fsp.stat = (file, ...rest) => {
        if (!holding || !String(file).startsWith(slowRoot + path.sep)) return real.stat(file, ...rest);
        const hold = latch();
        const done = hold.promise.then(() => real.stat(file, ...rest));
        held.push({ release: hold.release, done });
        started.release();
        return done;
      };
      const late = watch(planProvision(slow, "npm", env, 300));
      const beside = await answered(planProvision(healthy, "npm", env, 300));
      check("a healthy worktree does not wait for a slow one", beside.action === "run" && !late.answer);
      // 150 of 300 on the first read and 150 on the second: the walk runs out of time, neither read is hung
      mock.timers.tick(150);
      started = latch();
      held[0]?.release();
      await backstop(started.promise);
      mock.timers.tick(150);
      await turn();
      check("the slow walk is refused at its bound, naming where it was", late.answer?.action === "refuse"
        && late.answer.reason.includes("within 300ms") && late.answer.reason.includes(slowRoot));
      held[1]?.release();
      await backstop(held[1]?.done.catch(() => {})); // there is no such file
      await turn();
      check("an abandoned walk starts no further read", held.length === 2);
      holding = false; // a walk that wrongly goes on must not stay parked on a slot
      for (const read of held) read.release();
      await drained("the slow walk");
    }

    // a walk that throws frees everything
    {
      const thrower = npmProject("plan-throws");
      fakeStat();
      const thrown = await answered(planProvision(thrower, "yarn", { ...env, HOME: 5, USERPROFILE: 5 }));
      check("a walk that throws is a refusal", thrown.action === "refuse" && thrown.reason.includes("could not be checked"));
      check("…and the next plan is healthy", (await answered(plan(healthy, "npm"))).action === "run");
      await drained("a walk that throws");
    }

    // control characters from a folder name never reach the reason
    {
      const odd = path.join(base, "plan-\u0007odd", "wt");
      const held = latch();
      fakeStat((file) => (file.startsWith(odd) ? held.promise : undefined));
      const first = planProvision(odd, "npm", env, 100);
      mock.timers.tick(100);
      const refused = await answered(first);
      const again = await answered(planProvision(odd, "npm", env, 100));
      check("the stalled folder is named without control characters",
        [refused, again].every((p) => p.reason.includes("plan-odd") && !p.reason.includes("\u0007")));
      held.release();
      await drained("the oddly named folder");
    }

    // a stat that fails for another reason than absence, above the worktree
    for (const [code, expected] of [["EACCES", ["--ignore-workspace", "refuse", "refuse"]], ["ENOTDIR", ["none", "run", "run"]]]) {
      const { parent, worktree } = fixture(`plan-stat-${code.toLowerCase()}`);
      project(worktree, "pnpm");
      const failing = (name) => {
        fsp.stat = (file, ...rest) => (String(file) === path.join(parent, name)
          ? Promise.reject(Object.assign(new Error(code), { code }))
          : real.stat(file, ...rest));
      };
      failing("pnpm-workspace.yaml");
      check(`${code} on a pnpm-workspace.yaml above → ${expected[0]}`,
        ((await answered(plan(worktree, "pnpm"))).isolationArg ?? "none") === expected[0]);
      failing("package.json");
      check(`${code} on a package.json above → npm ${expected[1]}`, (await answered(plan(worktree, "npm"))).action === expected[1]);
      failing(".yarnrc");
      check(`${code} on a .yarnrc above → yarn ${expected[2]}`, (await answered(plan(worktree, "yarn"))).action === expected[2]);
    }
  } finally {
    Object.assign(fsp, real);
    mock.timers.reset();
  }

  // --- a linked manifest and a linked rc file are read through the link ---
  {
    const { parent, worktree } = fixture("plan-linked-files");
    project(worktree, "yarn");
    put(base, "link-targets/manifest.json", { name: "plain" });
    put(base, "link-targets/yarnrc", "registry \"https://registry.invalid/\"\n");
    const links = new Map();
    for (const [name, target] of [["package.json", "manifest.json"], [".yarnrc", "yarnrc"]]) {
      const link = path.join(parent, name);
      const to = path.join(base, "link-targets", target);
      try {
        fs.symlinkSync(to, link, "file");
      } catch {
        // this host refuses file links, and a junction cannot make a FILE a link: fake one in `fsp`
        links.set(link, to);
      }
    }
    fsp.stat = (file, ...rest) => real.stat(links.get(String(file)) ?? file, ...rest);
    fsp.realpath = (file, ...rest) => real.realpath(links.get(String(file)) ?? file, ...rest);
    fsp.lstat = async (file, ...rest) => (links.has(String(file))
      ? { isSymbolicLink: () => true, isFile: () => false, size: 0 }
      : real.lstat(file, ...rest));
    try {
      check("a linked package.json above is read through the link", (await plan(worktree, "npm")).action === "run");
      check("a linked .yarnrc above is read through the link", (await plan(worktree, "yarn")).action === "run");
    } finally {
      Object.assign(fsp, real);
    }
  }

  // --- user-level .yarnrc.yml is YAML; home variables that are relative or empty ---
  {
    const { worktree } = fixture("plan-user-yml");
    project(worktree, "yarn");
    const userHome = path.join(base, "user-home-yml");
    const childEnv = { HOME: userHome, USERPROFILE: userHome, PREFIX: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home };
    put(userHome, ".yarnrc.yml", "enableTelemetry: false\n");
    check("~/.yarnrc.yml is read as YAML: a harmless key runs", (await plan(worktree, "yarn", childEnv)).action === "run");
    put(userHome, ".yarnrc.yml", "yarnPath: x\n");
    check("~/.yarnrc.yml: a harmful key refuses", (await plan(worktree, "yarn", childEnv)).action === "refuse");

    const list = (childVars, uid = 1000) => yarnUserRcFiles(childVars, "/w", "linux", "/usr/bin/node", uid);
    const own = path.posix.resolve("/w", path.posix.join(os.homedir(), ".yarnrc"));
    check("a relative HOME is resolved against the worktree", list({ HOME: "rel" }).includes("/w/rel/.yarnrc"));
    check("an empty HOME is unset, never the worktree's own files",
      list({ HOME: "" }).includes(own) && !list({ HOME: "" }).includes("/w/.yarnrc"));
    check("root with HOME unset reads os.homedir() as well as /usr/local/share",
      list({}, 0).includes(own) && list({}, 0).includes("/usr/local/share/.yarnrc"));
  }

  // --- after the install: the worktree's manifest is read bounded, and lockfiles are stat'd off the event loop ---
  for (const manager of ["pnpm", "npm"]) {
    const { worktree } = fixture(`dir-lockfile-${manager}`);
    project(worktree, manager);
    fs.rmSync(path.join(worktree, LOCKFILE[manager]));
    put(worktree, `${LOCKFILE[manager]}/keep`, "x");
    await run(worktree);
    check(`a ${manager} lockfile DIRECTORY is not a lockfile: nothing ran`, calls(worktree).length === 0);
  }
  {
    const worktree = npmProject("big-own-manifest");
    put(worktree, "package.json", JSON.stringify({ workspaces: ["packages/*"], pad: "x".repeat(4 * 1024 * 1024) }));
    const statted = [];
    fsp.stat = (file, ...rest) => { statted.push(String(file)); return real.stat(file, ...rest); };
    let built = false;
    try {
      await provisionWorktreeDeps(worktree, {
        provision: async () => ({ ok: true }),
        build: async () => { built = true; return { ok: true }; },
      });
    } finally {
      Object.assign(fsp, real);
    }
    check("a package.json over the size cap is not read after the install: no build", !built);
    check("the lockfile is stat'd asynchronously", statted.includes(path.join(worktree, "package-lock.json")));
  }
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
