import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// What a worktree's install and build scripts are given, and what is never run over (card ba498d47).
// A child never gets a Loom, model-billing or engine-credential name, its program is never looked up in the
// worktree, and a linked root `node_modules` gets nothing run or removed (members: provision-member-links.mjs).
//
// HERMETIC: fake managers on PATH (they write down the names they really received, and install through
// `node_modules`), made-up values, no network. A temp git repo for the reuse path.
// NOT covered: a real manager's behaviour.
// Run: 1) pnpm build, 2) node packages/daemon/test/provision-child-env.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-provenv-home-");
const base = mkdtempManaged("loom-provenv-");

const WITHHELD = [
  "LOOM_HOME", "LOOM_MADE_UP", "LOOM_MCP_TOKEN", "LOOM_PASS_ANTHROPIC_ENV", "LOOM_PASS_OPENAI_ENV",
  "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "AWS_BEARER_TOKEN_BEDROCK", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CLAUDECODE", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME",
];
const PASSED = [
  "NPM_TOKEN", "NODE_AUTH_TOKEN", "npm_config__authToken", "HTTPS_PROXY", "AWS_REGION",
  "MADE_UP_ORDINARY",
];
const NAMES = [...WITHHELD, ...PASSED, "PATH", "CI"];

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
fs.appendFileSync("calls.log", [name, ...argv].join(" ") + "\\n");
const phase = argv.includes("build") ? "build" : "install";
const names = ${JSON.stringify(NAMES)};
fs.writeFileSync(phase + "-env.json", JSON.stringify(names.filter((n) => process.env[n] !== undefined)));
fs.writeFileSync(phase + "-path.json", JSON.stringify({ path: process.env.PATH, noCwd: process.env.NoDefaultCurrentDirectoryInExePath ?? null }));
if (phase === "install") {
  fs.mkdirSync("node_modules/dep", { recursive: true });
  fs.writeFileSync(path.join("node_modules", "dep", "installed"), "1");
}
`;
const bin = path.join(base, "bin");
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "fake.mjs"), FAKE);
for (const name of ["npm", "pnpm", "yarn"]) {
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "fake.mjs")}" ${name} "$@"\n`, { mode: 0o755 });
  }
}

// yarn's user-level rc files are read from these, so point them all at an empty home of this test's own.
const home = path.join(base, "home");
fs.mkdirSync(home);
for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CONFIG_HOME", "PREFIX"]) process.env[key] = home;
for (const key of Object.keys(process.env)) {
  if (/^(yarn_|npm_config_workspace_dir$)/i.test(key)) delete process.env[key];
}
// Whatever this host sets, the run starts without it: the product has to supply it.
delete process.env.NoDefaultCurrentDirectoryInExePath;
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const hostPath = process.env.PATH;
const loomHome = process.env.LOOM_HOME;
for (const name of [...WITHHELD, ...PASSED]) if (name !== "LOOM_HOME") process.env[name] = "made-up";
process.env.LOOM_PASS_ANTHROPIC_ENV = "1"; // the session hatches must not reach an install
process.env.LOOM_PASS_OPENAI_ENV = "1";
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) process.env[name] = path.join(base, name.toLowerCase());

const { provisionWorktreeDeps, createWorktree, reclaimNodeModulesDir } = await import("../dist/git/worktrees.js");
const { installEnv, provisionEnv, PATH_RESOLVE_TIMEOUT_MS } = await import("../dist/git/provision-root.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const LOCKFILE = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json", yarn: "yarn.lock" };
const MARKER = { pnpm: ".modules.yaml", npm: ".package-lock.json", yarn: ".yarn-integrity" };
const put = (dir, rel, content) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
/** A workspace-root project, so a successful install is followed by a build. */
function project(dir, manager) {
  put(dir, LOCKFILE[manager], "");
  put(dir, "package.json", JSON.stringify({ name: "wt", private: true, workspaces: ["packages/*"] }));
  if (manager === "pnpm") put(dir, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  return dir;
}
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map((rel) => {
    const file = path.join(dir, String(rel));
    return fs.statSync(file).isFile() ? `${rel} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}` : `${rel}/`;
  }).join("\n");
}
const isLink = (file) => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };
async function captured(run) {
  const lines = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = (...args) => { lines.push(args.join(" ")); };
  try {
    return { result: await run(), log: lines.join("\n") };
  } finally {
    Object.assign(console, { log, warn, error });
  }
}

// --- what the install and build children really receive ---
for (const manager of ["pnpm", "npm", "yarn"]) {
  const dir = project(path.join(base, `env-${manager}`), manager);
  await captured(() => provisionWorktreeDeps(dir));
  for (const phase of ["install", "build"]) {
    const got = new Set(JSON.parse(read(path.join(dir, `${phase}-env.json`)) || "[]").map((n) => n.toUpperCase()));
    const leaked = WITHHELD.filter((n) => got.has(n));
    const lost = [...PASSED, "PATH", "CI"].filter((n) => !got.has(n.toUpperCase()));
    check(`${manager} ${phase}: the child ran and got no Loom or billing name (leaked: ${leaked.join(",") || "none"})`,
      got.size > 0 && leaked.length === 0);
    check(`${manager} ${phase}: registry tokens, proxy, PATH and ordinary names arrive (lost: ${lost.join(",") || "none"})`,
      lost.length === 0);
  }
  // the stand-in logs whatever it does not answer, so a question nobody expects shows here
  const ran = read(path.join(dir, "calls.log")).trim().split("\n");
  check(`${manager}: only installs and builds were logged (${ran.join(" | ")})`,
    ran.every((line) => /^(?:npm (?:ci|install|run build --if-present)|pnpm (?:install --frozen-lockfile --prefer-offline|build)|yarn (?:install --immutable|build))$/.test(line)));
}

// --- the filter's case rule follows the platform's ---
{
  const mixed = { Loom_Home: "x", claudecode: "x", anthropic_api_key: "x", openai_api_key: "x", Keep: "x" };
  check("win32: every spelling of a withheld name is dropped",
    Object.keys(provisionEnv(mixed, "win32")).join() === "Keep,NoDefaultCurrentDirectoryInExePath");
  check("posix: LOOM_ and CLAUDECODE are case-sensitive, the billing names are not",
    Object.keys(provisionEnv(mixed, "linux")).join() === "Loom_Home,claudecode,Keep");
}

// --- PATH: only absolute entries reach the child, under one spelling ---
{
  const win = (value) => provisionEnv({ PATH: value }, "win32").PATH;
  const kept = ["C:\\a", "d:/b", "\\\\server\\share", "\\\\?\\C:\\c", "\"C:\\x;y\"", "\"C:\\q\""];
  const dropped = ["", ".", "..\\up", "rel", "C:foo", "C:", "\\root", "/root", "\"rel\"", "%VAR%\\bin"];
  check("win32: drive and UNC entries are kept as written", win(kept.join(";")) === kept.join(";"));
  check("win32: empty, relative, drive-relative and root-relative entries are dropped",
    win([...dropped, "C:\\a", ...dropped].join(";")) === "C:\\a");
  check("win32: an entry with an unmatched quote is dropped with what it swallows", win("C:\\a;\"C:\\b;.;C:\\c") === "C:\\a");
  check("win32: nothing absolute leaves an empty PATH, never the original", win(".;rel;") === "");
  const posix = provisionEnv({ PATH: ".::rel:/usr/bin:~/x:/bin" }, "linux");
  check("posix: only entries that start with / are kept", posix.PATH === "/usr/bin:/bin");
  check("posix: no NoDefaultCurrentDirectoryInExePath", !("NoDefaultCurrentDirectoryInExePath" in posix));
  const several = provisionEnv({ path: "C:\\low", Path: "C:\\mid", PATH: "C:\\up;." }, "win32");
  check("win32: of several spellings one is left, the one Node's spawn picks",
    Object.keys(several).join() === "PATH,NoDefaultCurrentDirectoryInExePath" && several.PATH === "C:\\up");
  const replaced = provisionEnv({ NODEFAULTCURRENTDIRECTORYINEXEPATH: "" }, "win32");
  check("win32: another spelling of NoDefaultCurrentDirectoryInExePath is replaced",
    Object.entries(replaced).join() === "NoDefaultCurrentDirectoryInExePath,1");
}

// --- a program committed in the worktree is never the one that runs; with no absolute PATH nothing runs ---
for (const manager of ["pnpm", "npm", "yarn"]) {
  const plant = (dir) => {
    if (process.platform === "win32") put(dir, `${manager}.cmd`, "@echo ran>>planted.log\r\n");
    else fs.writeFileSync(path.join(dir, manager), "#!/bin/sh\necho ran >>planted.log\n", { mode: 0o755 });
  };
  const dir = project(path.join(base, `planted-${manager}`), manager);
  plant(dir);
  process.env.PATH = [".", "", hostPath].join(path.delimiter);
  await captured(() => provisionWorktreeDeps(dir));
  const got = JSON.parse(read(path.join(dir, "install-path.json")) || "{}");
  check(`${manager}: the committed program did not run, the one on PATH did`,
    read(path.join(dir, "planted.log")) === "" && read(path.join(dir, "calls.log")) !== "");
  check(`${manager}: the child's PATH holds no relative or empty entry`,
    !!got.path && got.path.split(path.delimiter).every((entry) => path.isAbsolute(entry.replaceAll("\"", ""))));
  check(`${manager}: the child is told not to search its directory (win32)`,
    process.platform === "win32" ? got.noCwd === "1" : got.noCwd === null);

  const bare = project(path.join(base, `nopath-${manager}`), manager);
  plant(bare);
  process.env.PATH = ["."].join(path.delimiter);
  const { log } = await captured(() => provisionWorktreeDeps(bare));
  process.env.PATH = hostPath;
  check(`${manager}, nothing absolute on PATH: nothing ran at all`,
    read(path.join(bare, "planted.log")) === "" && read(path.join(bare, "calls.log")) === "");
  check(`${manager}, nothing absolute on PATH: logged FAILED with the reason`,
    log.includes("[worktree:provision:FAILED]") && log.includes("no absolute entry"));
}

// --- a PATH entry inside the worktree is dropped, as written or through a link ---
for (const manager of ["pnpm", "npm", "yarn"]) {
  for (const way of ["as written", "through a link"]) {
    const dir = project(path.join(base, `inpath-${manager}-${way.replaceAll(" ", "")}`), manager);
    const tools = path.join(dir, "tools");
    fs.mkdirSync(tools);
    if (process.platform === "win32") put(tools, `${manager}.cmd`, "@echo ran>>planted.log\r\n");
    else fs.writeFileSync(path.join(tools, manager), "#!/bin/sh\necho ran >>planted.log\n", { mode: 0o755 });
    let entry = tools;
    if (way === "through a link") {
      entry = path.join(base, `alias-${manager}`);
      fs.symlinkSync(tools, entry, "junction");
    }
    process.env.PATH = [entry, hostPath].join(path.delimiter);
    await captured(() => provisionWorktreeDeps(dir));
    process.env.PATH = hostPath;
    check(`${manager}, a PATH entry inside the worktree ${way}: its program did not run`,
      read(path.join(dir, "planted.log")) === "" && read(path.join(dir, "calls.log")) !== "");
    const got = JSON.parse(read(path.join(dir, "install-path.json")) || "{}");
    check(`${manager}, a PATH entry inside the worktree ${way}: the child's PATH lost it`,
      !!got.path && !got.path.split(path.delimiter).includes(entry) && got.path.split(path.delimiter).includes(bin));
  }
}
{
  const worktree = path.join(base, "env-worktree");
  fs.mkdirSync(path.join(worktree, "sub"), { recursive: true });
  const beside = `${worktree}-beside`;
  const entries = [worktree, path.join(worktree, "sub"), path.join(worktree, "not-there-yet"), beside, bin];
  const { env, refusal } = await installEnv({ PATH: entries.join(path.delimiter) }, worktree);
  check("installEnv: the worktree and what is under it go, a sibling that shares its name as a prefix stays",
    env.PATH === [beside, bin].join(path.delimiter) && refusal === null);

  const dots = path.join(base, "..x");
  fs.mkdirSync(path.join(worktree, "..x"), { recursive: true });
  fs.mkdirSync(dots, { recursive: true });
  const named = await installEnv({ PATH: [path.join(worktree, "..x"), dots].join(path.delimiter) }, worktree);
  check("installEnv: a folder named ..x goes inside the worktree and stays beside it", named.env.PATH === dots);

  const all = await installEnv({ PATH: [worktree, path.join(worktree, "sub")].join(path.delimiter) }, worktree);
  check(`installEnv: a PATH wholly inside the worktree is a refusal (${all.refusal})`,
    all.env.PATH === "" && all.refusal?.startsWith("PATH holds no absolute entry") === true);

  if (process.platform === "win32") {
    // not there, so no realpath restores its spelling: only the case rule can place it
    const shouted = path.join(worktree.toUpperCase(), "NOT-THERE");
    const folded = await installEnv({ PATH: [shouted, bin].join(";") }, worktree);
    check("win32: an entry that differs from the worktree only in case is dropped", folded.env.PATH === bin);
    const quotedIn = `"${path.join(worktree, "a;b")}"`;
    const quotedOut = `"${path.join(base, "c;d")}"`;
    const quoted = await installEnv({ PATH: [quotedIn, quotedOut, `"${bin}"`].join(";") }, worktree);
    check("win32: a quoted entry with a ; is judged whole: inside goes, outside stays as written",
      quoted.env.PATH === [quotedOut, `"${bin}"`].join(";"));
  }

  const realpath = fs.promises.realpath;
  const slow = path.join(base, "slow-entry");
  const denied = path.join(base, "denied-entry");
  fs.promises.realpath = (file, ...rest) => {
    if (String(file) === slow) return new Promise(() => {});
    if (String(file) === denied) return Promise.reject(Object.assign(new Error("denied"), { code: "EPERM" }));
    return realpath(file, ...rest);
  };
  try {
    const one = await installEnv({ PATH: [denied, bin].join(path.delimiter) }, worktree);
    check("installEnv: an entry that cannot be resolved is dropped", one.env.PATH === bin && one.refusal === null);
    const none = await installEnv({ PATH: denied }, worktree);
    check("installEnv: nothing left after it says PATH holds no absolute entry",
      none.refusal?.startsWith("PATH holds no absolute entry") === true);
    const stalled = await installEnv({ PATH: [slow, bin].join(path.delimiter) }, worktree, process.platform, 200);
    check("installEnv: an entry that never resolves drops only itself", stalled.env.PATH === bin);
    const onlyStalled = await installEnv({ PATH: slow }, worktree, process.platform, 200);
    check(`installEnv: nothing left for want of time says so (${onlyStalled.refusal})`,
      onlyStalled.refusal?.includes("1 PATH entries could not be resolved within 200ms") === true);
  } finally {
    fs.promises.realpath = realpath;
  }
  check("installEnv: the one bound for a whole PATH is 10s", PATH_RESOLVE_TIMEOUT_MS === 10_000);

  // the bound is shared: a slow answer past the old 2s per entry is still taken
  fs.promises.realpath = async (file, ...rest) => {
    if (String(file) === slow) await new Promise((done) => setTimeout(done, 2500));
    return realpath(file, ...rest);
  };
  try {
    const patient = await installEnv({ PATH: slow }, worktree);
    check("installEnv: an entry that takes 2.5s is kept", patient.env.PATH === slow);
  } finally {
    fs.promises.realpath = realpath;
  }
}

// --- a linked node_modules: nothing runs, nothing is written through it, the link stays ---
for (const manager of ["pnpm", "npm", "yarn"]) {
  for (const target of ["a folder", "nothing"]) {
    const dir = project(path.join(base, `link-${manager}-${target.replace(" ", "")}`), manager);
    const outside = path.join(base, `outside-${manager}-${target.replace(" ", "")}`);
    put(outside, "keep.txt", "keep");
    put(outside, MARKER[manager], "");
    fs.symlinkSync(outside, path.join(dir, "node_modules"), "junction");
    if (target === "nothing") fs.rmSync(outside, { recursive: true });
    const before = target === "nothing" ? "" : snapshot(outside);
    const { log } = await captured(() => provisionWorktreeDeps(dir));
    check(`${manager}, linked to ${target}: no program ran`, read(path.join(dir, "calls.log")) === "");
    check(`${manager}, linked to ${target}: its target is unchanged`,
      target === "nothing" ? !fs.existsSync(outside) : snapshot(outside) === before);
    check(`${manager}, linked to ${target}: the link is left in place`, isLink(path.join(dir, "node_modules")));
    check(`${manager}, linked to ${target}: logged FAILED with the reason`,
      log.includes("[worktree:provision:FAILED]") && log.includes("symlink or junction"));
  }
  const dir = project(path.join(base, `real-${manager}`), manager);
  put(dir, "node_modules/old.txt", "old");
  await captured(() => provisionWorktreeDeps(dir));
  check(`${manager}, a real node_modules directory still installs (control)`,
    fs.existsSync(path.join(dir, "node_modules", "dep", "installed")));
}

// --- the reuse path: a link with the completion marker behind it is not intact ---
{
  const repo = path.join(base, "repo");
  project(repo, "pnpm");
  put(repo, ".gitignore", "node_modules\n");
  execSync("git init -q", { cwd: repo });
  commitAll(repo, "init", "-c user.email=provenv@loom -c user.name=provenv");
  let installs = 0;
  const deps = {
    provision: async (dir) => { installs++; put(dir, "node_modules/.modules.yaml", ""); return { ok: true }; },
    build: async () => ({ ok: true }),
  };
  const create = () => captured(() => createWorktree(repo, "projEnv", "linked-reuse-1111", deps));
  const { result: { worktreePath } } = await create();
  await create();
  check("reuse with an intact real node_modules: no reinstall (control)", installs === 1);
  const modules = path.join(worktreePath, "node_modules");
  const outside = path.join(base, "outside-reuse");
  put(outside, ".modules.yaml", "");
  fs.rmSync(modules, { recursive: true });
  fs.symlinkSync(outside, modules, "junction");
  const { log } = await create();
  check("reuse over a linked node_modules: it is not taken as intact, and the refusal is logged",
    log.includes("[worktree:provision:FAILED]") && log.includes("symlink or junction"));
  check("reuse over a linked node_modules: nothing installed, the link stays", installs === 1 && isLink(modules));
}

// --- the reclaimer: a link into another worktree (inside the worktrees root) is left alone ---
{
  const sibling = path.join(WORKTREES_DIR, "projEnv", "sibling", "node_modules");
  put(sibling, "keep.txt", "keep");
  const worktree = path.join(WORKTREES_DIR, "projEnv", "linker");
  fs.mkdirSync(worktree, { recursive: true });
  fs.symlinkSync(sibling, path.join(worktree, "node_modules"), "junction");
  const { result, log } = await captured(() => reclaimNodeModulesDir(worktree));
  check(`reclaim of a linked node_modules: left on disk, no bytes claimed (${result.outcome})`,
    result.outcome === "left-on-disk" && result.bytesReclaimed === null);
  check("reclaim of a linked node_modules: the link and its target stay",
    isLink(path.join(worktree, "node_modules")) && read(path.join(sibling, "keep.txt")) === "keep");
  check("reclaim of a linked node_modules: the refusal is logged", log.includes("symlink or junction"));
}

process.env.LOOM_HOME = loomHome; // the temp-dir cleanup is by path, not by this var
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
