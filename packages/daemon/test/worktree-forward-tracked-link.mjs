// Card 6e50f704 — a tracked symlink is not in the way only while git reports it unchanged. A junction put in its
// place would be emptied by the reset, outside the worktree. Real git, outside bytes compared.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwtl-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, head, hasMain, advanceMain, setup, reuse, register, service, confirm } = f;
const { findInTheWay } = await import("../dist/git/forward-preflight.js");

/** Record `d` as a symlink on the current branch. With core.symlinks=false it checks out as a text file. */
function addTrackedLink(repo, text = "elsewhere") {
  fs.writeFileSync(path.join(repo, ".git", "link-text"), text);
  const blob = git(repo, "hash-object -w .git/link-text");
  git(repo, `update-index --add --cacheinfo 120000,${blob},d`);
  git(repo, "commit -qm link");
  git(repo, "checkout -q -- d");
}
const seedLink = (repo) => { git(repo, "config core.symlinks false"); addTrackedLink(repo); };
/** `<worktree>/d` becomes a junction (a symlink off Windows) to a fresh folder outside every repository. */
function linkOut(s, files) {
  const target = mkdtempManaged("lm-fwtlt-");
  for (const [name, body] of Object.entries(files)) put(target, name, body);
  const link = path.join(s.wt, "d");
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(target, link, "junction");
  return { target, link };
}
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const intact = (dir, files) => Object.entries(files).every(([name, body]) => read(dir, name) === body);
const whyOf = (r) => r.staleBase?.notForwarded?.why ?? r.recutBlocked?.why ?? "";
const FILES = { "keep.txt": "OUTSIDE\n", "deep/k2.txt": "OUTSIDE-2\n", "x.txt": "OUTSIDE-x\n" };

/** A re-cut over a junction: nothing outside changes, nothing is reset, and the reason names the link. */
async function refusedRecut(label, s) {
  const { target, link } = linkOut(s, FILES);
  const before = head(s.wt);
  const r = await reuse(s);
  check(`(${label}) the folder outside the worktree is untouched`, intact(target, FILES));
  check(`(${label}) the junction stays and HEAD did not move`, isLink(link) && head(s.wt) === before && r.cutBaseAdvanced === false);
  check(`(${label}) the reason names the link: ${whyOf(r).slice(0, 120)}`, /\(link\): `d`/.test(whyOf(r)));
}

for (const moved of [false, true]) {
  const s = await setup({ ahead: false, seed: seedLink });
  if (moved) advanceMain(s);
  await refusedRecut(`re-cut, main ${moved ? "moved" : "unmoved"}`, s);
}
// main turns the symlink into a folder: the reset adds a path below the junction.
{
  const s = await setup({ ahead: false, seed: seedLink });
  git(s.repo, "rm -q --cached d");
  fs.rmSync(path.join(s.repo, "d"));
  commit(s.repo, "d/x.txt", "from-main\n");
  await refusedRecut("re-cut, main adds below", s);
}
// main turns a folder into a symlink: the reset removes a tracked path below the junction.
{
  const s = await setup({ ahead: false, seed: (repo) => { git(repo, "config core.symlinks false"); commit(repo, "d/x.txt", "OUTSIDE-x\n"); } });
  git(s.repo, "rm -q -r d");
  addTrackedLink(s.repo);
  await refusedRecut("re-cut, main removes below", s);
}
// git cannot say whether a skip-worktree path changed, so it counts as changed.
{
  const s = await setup({ ahead: false, seed: seedLink });
  git(s.wt, "update-index --skip-worktree d");
  fs.rmSync(path.join(s.repo, "d"));
  addTrackedLink(s.repo, "somewhere-new"); // main writes `d`, so the reset would too
  await refusedRecut("re-cut, skip-worktree", s);
}
// With no link on disk (a text checkout), a worker's edit is an ordinary tracked edit: discarded and named.
{
  const s = await setup({ ahead: false, seed: seedLink });
  put(s.wt, "d", "EDITED-TARGET");
  const r = await reuse(s);
  check("(edited text checkout) re-cut, and the edit is named", r.cutBaseAdvanced === true && read(s.wt, "d") === "elsewhere" && /(^|\n)d($|\n)/.test(r.discardedOnRecut?.statusSummary ?? ""));
}
// The merge path: a reuse forward and a confirm.
for (const via of ["reuse", "confirm"]) {
  const s = await setup({ seed: seedLink });
  const { target, link } = linkOut(s, FILES);
  git(s.repo, "rm -q --cached d");
  fs.rmSync(path.join(s.repo, "d"));
  commit(s.repo, "d/x.txt", "from-main\n");
  const before = head(s.wt);
  if (via === "reuse") await reuse(s);
  else check("(merge, confirm) not landed", (await confirm(service(), register(s, { gateCommand: "node -e 0" }))).merged === false);
  check(`(merge, ${via}) the folder outside is untouched and HEAD did not move`, intact(target, FILES) && isLink(link) && head(s.wt) === before);
}
// Control: an unchanged tracked symlink does not block a re-cut that rewrites it.
{
  const s = await setup({ ahead: false, seed: seedLink });
  fs.rmSync(path.join(s.repo, "d"));
  addTrackedLink(s.repo, "somewhere-new");
  const r = await reuse(s);
  check("(control, text checkout) re-cut onto main", hasMain(s) && r.cutBaseAdvanced === true && read(s.wt, "d") === "somewhere-new");
}
// The scan itself, with a real link on disk (what an unchanged symlink is where git creates links).
{
  const wt = mkdtempManaged("lm-fwtlw-");
  const target = mkdtempManaged("lm-fwtlt-");
  fs.symlinkSync(target, path.join(wt, "d"), "junction");
  const rewrite = { path: "d", oldMode: "120000", newMode: "120000" };
  const toFolder = [{ path: "d", oldMode: "120000", newMode: "000000" }, { path: "d/x", oldMode: "000000", newMode: "100644" }];
  const scan = (changes, { status = [], assumeUnchanged = [], skipWorktree = [] } = {}) =>
    findInTheWay({ worktreePath: wt, changes, status, ignored: [], hidden: { assumeUnchanged, skipWorktree: new Set(skipWorktree) }, refuseModified: false, loomOwned: () => true });
  const changed = { status: [{ status: " D", path: "d", untracked: false }] };
  const isRefused = (found) => found.length === 1 && found[0].path === "d" && found[0].kind === "link";
  check("(control, link) an unchanged symlink is not in the way", (await scan([rewrite])).length === 0);
  check("(control, link) nor is it for a path below it that replaces it", (await scan(toFolder)).length === 0);
  for (const [why, state] of [["reported changed", changed], ["skip-worktree", { skipWorktree: ["d"] }], ["assume-unchanged", { assumeUnchanged: ["d"] }]]) {
    check(`(link ${why}) refused`, isRefused(await scan([rewrite], state)));
    check(`(link ${why}) refused for a path below it`, isRefused(await scan(toFolder, state)));
  }
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
