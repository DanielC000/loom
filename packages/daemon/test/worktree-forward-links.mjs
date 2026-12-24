// Card 6e50f704 — a junction or symlink no commit holds, at or above a path the merge or the re-cut writes, is
// never written through: everything behind it lives outside the worktree. Every target is its own temp folder.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwl-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, ignore, head, advanceMain, setup, reuse, register, service, confirm } = f;

const sessions = service();
const GATE = { gateCommand: "node -e 0" };
/** `<worktree>/<at>` becomes a junction (a symlink off Windows) to a fresh folder outside every repository. */
function linkOut(s, at, files = {}) {
  const target = mkdtempManaged("lm-fwlt-");
  for (const [name, body] of Object.entries(files)) put(target, name, body);
  const link = path.join(s.wt, at);
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(target, link, "junction");
  return { target, link };
}
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const intact = (dir, files) => Object.entries(files).every(([name, body]) => read(dir, name) === body);

const CASES = [
  // label, files behind the link, what main then does, what must still be true of the link
  ["junction where main adds a file", { "keep.txt": "OUTSIDE\n" }, (s) => commit(s.repo, "vendor", "a file\n")],
  ["file main adds below a junction", { "x.txt": "OUTSIDE-x\n" }, (s) => commit(s.repo, "vendor/x.txt", "from-main\n")],
  ["new name main adds below a junction", { "keep.txt": "OUTSIDE\n" }, (s) => commit(s.repo, "vendor/new.txt", "from-main\n")],
];
for (const path_ of ["confirm", "reuse", "recut"]) {
  for (const [label, files, moveMain] of CASES) {
    const s = await setup({ ahead: path_ !== "recut" });
    ignore(s, "vendor");
    const { target, link } = linkOut(s, "vendor", files);
    moveMain(s);
    const tip = head(s.wt);
    let why;
    if (path_ === "confirm") {
      const r = await confirm(sessions, register(s, GATE));
      why = r.reason ?? "";
      check(`(${path_}: ${label}) not landed`, r.merged === false);
    } else {
      why = (await reuse(s)).staleBase?.notForwarded?.why ?? "";
    }
    check(`(${path_}: ${label}) the folder outside the worktree is untouched`, intact(target, files) && fs.readdirSync(target).length === Object.keys(files).length);
    check(`(${path_}: ${label}) the link is still there and HEAD did not move`, isLink(link) && head(s.wt) === tip);
    check(`(${path_}: ${label}) the reason names the link: ${why.slice(0, 120)}`, /\(link\): `vendor`/.test(why));
  }
}

// A dangling junction holds nothing, but it is still not an ignored file git may replace.
{
  const s = await setup();
  ignore(s, "vendor");
  const { target, link } = linkOut(s, "vendor");
  fs.rmSync(target, { recursive: true, force: true });
  commit(s.repo, "vendor", "a file\n");
  const r = await confirm(sessions, register(s, GATE));
  check("(dangling) refused, the link kept", r.merged === false && isLink(link) && /\(link\): `vendor`/.test(r.reason ?? ""));
}

// main deletes a tracked file under a folder the worker replaced with a junction to an identical copy.
for (const path_ of ["confirm", "reuse"]) {
  const s = await setup({ seed: (repo) => commit(repo, "d/f.txt", "same\n") });
  ignore(s, "d");
  const { target, link } = linkOut(s, "d", { "f.txt": "same\n" });
  git(s.repo, "rm -q d/f.txt"); git(s.repo, "commit -qm drop");
  if (path_ === "confirm") await confirm(sessions, register(s, GATE));
  else await reuse(s);
  check(`(${path_}: delete below a junction) the outside copy survives`, read(target, "f.txt") === "same\n" && isLink(link));
}

// Control: a junction main never writes at or below blocks nothing, and the landing leaves its target alone.
{
  const s = await setup();
  ignore(s, "node_modules");
  const { target } = linkOut(s, "node_modules", { "dep.js": "DEP\n" });
  advanceMain(s);
  const r = await confirm(sessions, register(s, GATE));
  check("(control) a junction out of the way does not block the landing", r.merged === true && read(s.repo, "b.txt") === "MAIN-b\n");
  check("(control) its target survives the landing and the worktree removal", read(target, "dep.js") === "DEP\n");
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
