import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 55071a06, four rules of a worktree's dependency install: a linked PnP or yarn state file that leads out
// refuses it; a PATH entry reaching the worktree through an alias is dropped; a name or output cannot forge a log
// line; a failed install's output is masked.
//
// HERMETIC: fake managers on PATH, no network. A link is a junction on win32 (no privilege needed there).
// NOT covered: which files a real yarn writes (measured, see the record); a live FILE link on win32; the macOS
// case rule. linkDestination's last realpath only respells what is there, which Linux never needs: its row is
// win32 only.
// Run: 1) pnpm build, 2) node packages/daemon/test/provision-pnp-path-mask.mjs
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-provpnp-home-");
const base = mkdtempManaged("loom-provpnp-");
const win = process.platform === "win32";

const home = path.join(base, "home");
const bin = path.join(base, "bin");
fs.mkdirSync(home);
fs.mkdirSync(bin);
for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "XDG_CONFIG_HOME", "PREFIX"]) process.env[key] = home;
for (const key of Object.keys(process.env)) {
  if (/^(yarn_|npm_config_workspace_dir$)/i.test(key)) delete process.env[key];
}
const originalPath = process.env.PATH;
/** The fake `npm` runs the worktree's own `fake.cmd`/`fake.sh`, so each row says what "the install" does. */
if (win) fs.writeFileSync(path.join(bin, "npm.cmd"), "@echo ran>>calls.log\r\n@if exist fake.cmd call .\\fake.cmd\r\n");
else fs.writeFileSync(path.join(bin, "npm"), "#!/bin/sh\necho ran >>calls.log\nif [ -f fake.sh ]; then . ./fake.sh; fi\n", { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${originalPath}`;

const { provisionWorktreeDeps, formatTail, appendTail } = await import("../dist/git/worktrees.js");
const { linkedInstallReason } = await import("../dist/git/provision-links.js");
const { installEnv } = await import("../dist/git/provision-root.js");
const { scrubLines } = await import("../dist/git/provision-mask.js");

let failures = 0;
const check = (label, cond, seen) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) { failures++; if (seen !== undefined) console.log(`      saw: ${JSON.stringify(seen)}`); }
};
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const put = (dir, rel, content) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const link = (target, at) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, "junction");
};

let n = 0;
/** An npm worktree in its own folder, so what is beside it is "outside". */
function worktree(files = {}) {
  const around = path.join(base, `w${++n}`);
  const dir = path.join(around, "worktree-long");
  put(dir, "package.json", JSON.stringify({ name: "wt", private: true }));
  put(dir, "package-lock.json", "{}");
  for (const [rel, content] of Object.entries(files)) put(dir, rel, content);
  return { around, dir };
}
async function run(dir, deps = { build: async () => ({ ok: true }) }) {
  const lines = [];
  const { log, error } = console;
  console.log = console.error = (...args) => { lines.push(args.join(" ")); };
  try {
    await provisionWorktreeDeps(dir, deps);
  } finally {
    Object.assign(console, { log, error });
  }
  return { log: lines.join("\n"), ran: read(path.join(dir, "calls.log")) !== null };
}

// --- 1: every file yarn writes, linked out of the worktree ---
const WRITTEN = [
  ".pnp.js", ".pnp.cjs", ".pnp.loader.mjs", ".pnp.data.json", ".yarn/install-state.gz", ".yarn/cache/.gitignore",
  "yarn-error.log", ".yarn-meta/yarn-error.log", ".yarn-meta/.yarn-integrity", ".pnpm-debug.log",
];
for (const rel of WRITTEN) {
  // dangling: the walk of linked DIRECTORIES passes it, so only the root-file rule can refuse
  const { around, dir } = worktree();
  link(path.join(around, "gone"), path.join(dir, rel));
  const { log, ran } = await run(dir);
  check(`${rel} linked out (nothing there): nothing runs, the reason names it`,
    !ran && log.includes(`${rel} is a link that leads outside the worktree`), log);
  if (win) continue;
  const live = worktree({ "fake.sh": `echo written > ${rel}\n` });
  const victim = path.join(live.around, "victim");
  fs.writeFileSync(victim, "outside");
  fs.mkdirSync(path.dirname(path.join(live.dir, rel)), { recursive: true });
  fs.symlinkSync(victim, path.join(live.dir, rel), "file");
  await run(live.dir);
  check(`${rel} linked to a file outside: its bytes are untouched`, read(victim) === "outside", read(victim));
}
{
  const { dir } = worktree();
  link(path.join(dir, "build", "gone"), path.join(dir, ".pnp.cjs"));
  const { ran, log } = await run(dir);
  check("a .pnp.cjs link that stays inside does not refuse", ran, log);
}

{
  // the walk lists `state`, not `.yarn`: only the root's own check sees the file under its written name
  const { around, dir } = worktree({ "state/keep": "" });
  link(path.join(dir, "state"), path.join(dir, ".yarn"));
  link(path.join(around, "gone"), path.join(dir, "state", "install-state.gz"));
  const { log, ran } = await run(dir);
  check("a state file linked out below a .yarn that is itself a link refuses",
    !ran && log.includes(".yarn/install-state.gz is a link that leads outside"), log);
}

// --- 1b: the same names in every folder the walk lists, such as a workspace member's own lockfile ---
for (const rel of ["pnpm-lock.yaml", ".yarn/install-state.gz"]) {
  const member = `packages/a/${rel}`;
  const { around, dir } = worktree({ "packages/a/package.json": "{}" });
  link(path.join(around, "gone"), path.join(dir, member));
  const { log, ran } = await run(dir);
  check(`a member's ${rel} linked out (nothing there): nothing runs, the reason names it`,
    !ran && log.includes(`${member} is a link that leads outside the worktree`), log);
  if (win) continue;
  const live = worktree({ "packages/a/package.json": "{}", "fake.sh": `echo written > ${member}\n` });
  const victim = path.join(live.around, "victim");
  fs.writeFileSync(victim, "outside");
  fs.mkdirSync(path.dirname(path.join(live.dir, member)), { recursive: true });
  fs.symlinkSync(victim, path.join(live.dir, member), "file");
  await run(live.dir);
  check(`a member's ${rel} linked to a file outside: its bytes are untouched`, read(victim) === "outside", read(victim));
}
{
  const { dir } = worktree({ "packages/a/package.json": "{}" });
  link(path.join(dir, ".git", "gone"), path.join(dir, "packages", "a", "yarn.lock"));
  check("a member's yarn.lock linked into .git refuses", !(await run(dir)).ran);
}
{
  // Windows and macOS do not tell `Yarn.lock` from `yarn.lock`
  if (process.platform !== "linux") {
    const other = worktree({ "packages/a/package.json": "{}" });
    link(path.join(other.around, "gone"), path.join(other.dir, "packages", "a", "Yarn.lock"));
    check("a member's Yarn.lock linked out refuses", !(await run(other.dir)).ran);
  }
}
{
  // a repository whose own packages link to each other
  const { dir } = worktree({ "packages/a/package.json": "{}", "packages/b/package.json": "{}" });
  link(path.join(dir, "packages", "a"), path.join(dir, "packages", "b", "dep"));
  link(path.join(dir, "packages", "a", "gone"), path.join(dir, "packages", "b", "pnpm-lock.yaml"));
  if (!win) {
    fs.writeFileSync(path.join(dir, "packages", "a", "yarn.lock"), "");
    fs.symlinkSync("../a/yarn.lock", path.join(dir, "packages", "b", "yarn.lock"), "file");
  }
  const { ran, log } = await run(dir);
  check("links between a repository's own packages do not refuse", ran, log);
}

// --- 2: PATH entries that reach the worktree through an alias ---
const entriesOf = async (dir, entries) => {
  const { env } = await installEnv({ PATH: entries.join(path.delimiter) }, dir);
  return env.PATH === "" ? [] : env.PATH.split(path.delimiter);
};
{
  const { around, dir } = worktree();
  fs.mkdirSync(path.join(dir, "sub"));
  fs.mkdirSync(path.join(around, "tools"));
  const alias = path.join(around, "alias");
  link(dir, alias);
  const dangling = path.join(around, "dangling");
  link(path.join(dir, "not-yet", "bin"), dangling);
  const sublink = path.join(around, "sublink");
  link(path.join(dir, "sub"), sublink);
  // S2: through the worktree and out again, where an install may replace what leads out
  fs.mkdirSync(path.join(around, "elsewhere"));
  link(path.join(around, "elsewhere"), path.join(dir, "lnk"));
  // only the real parent of what `hop` names holds `back`; by spelling, and with `..` ignored, nothing is there
  fs.mkdirSync(path.join(around, "far", "a", "b"), { recursive: true });
  link(dir, path.join(around, "far", "a", "back"));
  const hop = path.join(around, "hop");
  link(path.join(around, "far", "a", "b"), hop);
  const inside = [
    ["a folder not there yet, under a link to the worktree", path.join(alias, "tools", "bin")],
    ["a dangling link into the worktree", dangling],
    ["below a dangling link into the worktree", path.join(dangling, "deeper")],
    ["sublink/../tools", `${sublink}${path.sep}..${path.sep}tools-not-yet`],
    ["a junction or link to the worktree", alias],
    ["a link inside the worktree that leads out, reached by an alias", path.join(alias, "lnk")],
    ["below such a link", path.join(alias, "lnk", "bin")],
    ["a `..` that leaves the worktree it went into", `${alias}${path.sep}..${path.sep}tools`],
    ["a `..` after a link, into another link to the worktree", [hop, "..", "back", "bin"].join(path.sep)],
  ];
  if (win) {
    // cmd.exe drops the dots and spaces that end a name, in the middle of a path too
    inside.push(["a dot after the worktree's name", `${dir}.\\tools`]);
    inside.push(["a dot after an alias's name", `${alias}.\\tools\\bin`]);
    inside.push(["a dot and a space after it", `${alias}. \\lnk`]);
    // a volume GUID path is respelled only by the last realpath
    const volume = spawnSync("mountvol", [path.parse(dir).root, "/L"], { encoding: "utf8" }).stdout.trim();
    if (volume.startsWith("\\\\?\\Volume{")) {
      inside.push(["its volume GUID path, not there yet", path.join(volume + dir.slice(3), "nothing")]);
    } else console.log("SKIP  volume GUID row: mountvol named none");
    inside.push(["another case, not there yet", path.join(around, "WORKTREE-LONG", "nothing")]);
    const short = spawnSync(process.env.ComSpec, ["/d", "/c", `for %I in ("${dir}") do @echo %~sI`],
      { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
    if (/~\d/.test(short)) {
      inside.push(["its 8.3 name, not there yet", path.join(short, "nothing")]);
      // a link met on the way is placed by the long spelling of the folders above it
      inside.push(["a link inside it that leads out, under its 8.3 name", path.join(short, "lnk")]);
    } else console.log("SKIP  8.3 rows: this volume makes no short names");
  }
  const outside = [path.join(around, "tools"), path.join(around, "not there", "ünïcode bin"), bin];
  const away = path.join(around, "away");
  link(path.join(around, "gone"), away);
  outside.push(away);
  fs.mkdirSync(path.join(around, "v1.2", "bin"), { recursive: true });
  put(around, "a-file", "");
  outside.push(path.join(around, "v1.2", "bin"), path.join(around, "v3.4", "bin"), path.join(around, "a-file", "bin"));
  if (win) {
    const letter = [..."QRSTUVWXYZ"].find((l) => !fs.existsSync(`${l}:\\`));
    if (letter) outside.push(`${letter}:\\tools`);
    outside.push("\\\\localhost\\loom-no-such-share\\bin");
  }
  for (const [label, entry] of inside) {
    const kept = await entriesOf(dir, [entry, bin]);
    check(`PATH drops ${label}`, kept.length === 1 && kept[0] === bin, kept);
  }
  const kept = await entriesOf(dir, outside);
  // a share that cannot be asked about was always dropped; every other ordinary entry stays, in order
  const must = outside.filter((entry) => !entry.startsWith("\\\\"));
  check("an ordinary PATH stays as it is, order included",
    JSON.stringify(kept.filter((entry) => !entry.startsWith("\\\\"))) === JSON.stringify(must), kept);
}
{
  // through the real run: the "install" plants a program and then looks it up
  const fake = win
    ? "@mkdir tools\\bin\r\n@echo @echo planted^>\"%~dp0..\\marker\" > tools\\bin\\planted-tool.cmd\r\n@call planted-tool\r\n"
    : "mkdir -p tools/bin\nprintf '#!/bin/sh\\necho planted > ../marker\\n' > tools/bin/planted-tool\nchmod +x tools/bin/planted-tool\nplanted-tool\n";
  const { around, dir } = worktree({ [win ? "fake.cmd" : "fake.sh"]: fake });
  link(dir, path.join(around, "alias"));
  process.env.PATH = [path.join(around, "alias", "tools", "bin"), bin, originalPath].join(path.delimiter);
  const { ran, log } = await run(dir);
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  check("the install ran and planted its program", ran && fs.existsSync(path.join(dir, "tools", "bin")), log);
  check("an install cannot run what it planted through an alias on PATH", !fs.existsSync(path.join(around, "marker")));
}
/** The "install" runs `fake`, and `entry` is first on PATH: did what it planted run? */
async function plantedRan(label, entry, fake, files = () => {}) {
  const made = worktree({ [win ? "fake.cmd" : "fake.sh"]: fake });
  fs.mkdirSync(path.join(made.around, "elsewhere"));
  link(dir(made), path.join(made.around, "alias"));
  files(made);
  process.env.PATH = [entry(made), bin, originalPath].join(path.delimiter);
  const { ran, log } = await run(made.dir);
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  check(`${label}: the install ran`, ran, log);
  check(`${label}: it cannot run what it planted`, !fs.existsSync(path.join(made.around, "marker")));
}
const dir = (made) => made.dir;
const plant = (folder) => (win
  ? `@echo @echo planted^>\"%~dp0..\\marker\" > ${folder}\\planted-tool.cmd\r\n@call planted-tool\r\n`
  : `printf '#!/bin/sh\\necho planted > ../marker\\n' > ${folder}/planted-tool\nchmod +x ${folder}/planted-tool\nplanted-tool\n`);
await plantedRan("an install replaces a link that leads out, reached by an alias",
  (made) => path.join(made.around, "alias", "lnk"),
  (win ? "@rmdir lnk\r\n@mkdir lnk\r\n" : "rm lnk\nmkdir lnk\n") + plant("lnk"),
  // dangling: the walk refuses a live link to a folder outside, and lets this one be
  (made) => link(path.join(made.around, "gone"), path.join(made.dir, "lnk")));
if (win) {
  await plantedRan("a dot after an alias's name", (made) => `${made.around}\\alias.\\tools`,
    "@mkdir tools\r\n" + plant("tools"));
}

// --- 3: a name or a child's output cannot forge a log line ---
const FORGED = "[worktree:provision:OK] npm install for forged";
const NAMED = "[worktree provision OK] forged";
for (const [label, sign] of [["a line separator", "\u2028"], ["a bidi override", "\u202e"], ["a C1 control", "\u0085"],
  ...(win ? [] : [["a line break", "\n"], ["a carriage return", "\r"], ["an escape", "\u001b"]])]) {
  const { around, dir } = worktree();
  fs.mkdirSync(path.join(around, "out"));
  // no colon: NTFS has none in a name
  link(path.join(around, "out"), path.join(dir, `x${sign}${NAMED}`, "node_modules"));
  const reason = await linkedInstallReason(dir);
  // ESC, "[" and the "w" behind it are one terminal code, so all three go.
  const left = sign === "\u001b" ? NAMED.slice("[w".length) : NAMED;
  check(`a link name holding ${label} reaches the reason without it`,
    reason !== null && !reason.includes(sign) && reason.includes(`x${left}/node_modules`), reason);
}
const failing = async (reason) => (await run(worktree().dir, { provision: async () => ({ ok: false, reason }) })).log;
{
  const log = await failing(`boom\n${FORGED}\r${FORGED}`);
  check("no line of a failure's reason starts a log line of its own",
    log.includes("boom") && !log.split(/[\r\n]/).some((line) => line.startsWith(FORGED)), log);
}

// --- 4: what a failed install prints ---
const SECRET = "S3cret";
for (const [given, shown] of [
  ["GET https://user:p@ss@host.example/x?a=b", "GET https://***@host.example/x?a=b"],
  ["fetch https://TOKEN@host.example/x", "fetch https://***@host.example/x"],
  ["//bob:hunter2@host.example/:_authToken=abc123", "//***@host.example/:_authToken=***"],
  ["\"_password=zz\" _auth=q", "\"_password=***\" _auth=***"],
  ["_AUTHTOKEN = abc _Auth\t=\t\"def\" _PassWord= ghi", "_AUTHTOKEN = *** _Auth\t=\t\"***\" _PassWord= ***"],
  ["GET http://bob:pa'ss@host.example/x", "GET http://***@host.example/x"],
  ["GET http://bob:pa\"ss@host.example/x", "GET http://***@host.example/x"],
  ["GET /x?token=abc&a=1&TOKEN=def", "GET /x?token=***&a=1&TOKEN=***"],
  ["_password=a&b", "_password=***"],
]) check(`masked: ${JSON.stringify(given)}`, scrubLines(given) === shown, scrubLines(given));
for (const text of ["", "a@b https://host.example/@scope/pkg", "ERR_PNPM_OUTDATED_LOCKFILE _authToken= "]) {
  check(`unchanged: ${JSON.stringify(text)}`, scrubLines(text) === text, scrubLines(text));
}
// each sits inside the key, so the credential shows unless the whole of it is removed before masking
for (const [label, sign] of [
  ["U+0085", "\u0085"], ["U+2028", "\u2028"], ["a bidi override", "\u202e"], ["a bidi isolate", "\u2066"],
  ["an OSC title", "\u001b]0;title\u0007"], ["an OSC link ending in ST", "\u001b]8;;x\u001b\\"],
  ["an 8-bit CSI", "\u009b31m"], ["an 8-bit OSC", "\u009d0;title\u009c"],
]) {
  const out = scrubLines(`_auth${sign}Token=${SECRET}`);
  check(`${label} hides no credential and is gone`, out === "_authToken=***", out);
}
{
  const out = scrubLines(`progress\r${FORGED}`);
  check("a lone carriage return becomes a line break", out === `progress\n${FORGED}`, out);
  const withheld = "\n--- output tail ---\n(a cut line was withheld)";
  const oneLine = appendTail("", `https://bob:${SECRET}@r.invalid/${"y".repeat(5000)}`);
  check("a full ring with no line feed says a cut line was withheld", formatTail(oneLine) === withheld,
    formatTail(oneLine).slice(0, 80));
  check("a short tail with no line feed is shown", formatTail("boom") === "\n--- output tail ---\nboom", formatTail("boom"));
  check("an empty tail adds nothing", formatTail("") === "" && formatTail(" \n") === "");
  check("a full ring of only blanks adds nothing", formatTail(" ".repeat(4000)) === "", formatTail(" ".repeat(4000)));
}
{
  const hidden = formatTail(`_auth\u0000Token=${SECRET}\nhttps\u0007://bob:${SECRET}@r.invalid/x\n`
    + `_auth\u001b[31mToken=${SECRET}`);
  check("neither a control character nor a colour code hides a credential", !hidden.includes(SECRET), hidden);
  const lines = formatTail("one\r\ntwo");
  check("the tail keeps its lines", lines === "\n--- output tail ---\none\ntwo", lines);
  // the ring cuts inside the first line, after the scheme that marks its secret
  const url = `http://bob:${SECRET}@r.invalid/x\n`;
  const cut = appendTail("", `https://${url.slice(5)}${"y".repeat(4000 - url.length + 9)}`);
  check("(control) the cut line still holds the secret", cut.includes(SECRET) && !cut.startsWith("http"), cut.slice(0, 60));
  check("a line the ring cut is not shown", !formatTail(cut).includes(SECRET), formatTail(cut).slice(0, 80));
}
{
  const url = `http://bob:${SECRET}@r.invalid/x?token=${SECRET}`;
  const prints = win ? `@echo GET ${url.replace("?", "^?")}\r\n@exit /b 1\r\n` : `echo 'GET ${url}' >&2\nexit 1\n`;
  const { log } = await run(worktree({ [win ? "fake.cmd" : "fake.sh"]: prints }).dir);
  check("a real run's failed output is masked", log.includes("***@r.invalid") && !log.includes(SECRET), log);
  const thrown = (await run(worktree().dir, { provision: async () => { throw new Error(`spawn ${url}`); } })).log;
  check("an error's text is masked", thrown.includes("***@r.invalid") && !thrown.includes(SECRET), thrown);
}

console.log(failures === 0 ? "\n✅ provision-pnp-path-mask OK" : `\n❌ ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
