import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — nothing in git config or a checkout's state may change what a landing puts on main,
// and cleaning up after a refused landing may not discard the owner's work.
//
// Real git through mergeBranch (solo) and runBatchedMerge (batch), no claude/daemon.
// Run: build the daemon, then node test/canonical-landing-steering.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("cls-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, lines, config, hook, makeRepo, land, state, pool } = await import("./_canonical-landing-fixture.mjs");
const { canonicalGit, killableCanonicalRaw, LANDING_CONFIG = [] } = await import("../dist/git/bounded.js");
// Tolerated when absent, so that a build without it fails these checks one by one instead of at import.
const { mergeStrategy = () => undefined, emptiedMergeOptions } = await import("../dist/git/merge-args.js").catch(() => ({}));
const { mergeSupport } = await import("../dist/git/forward-preflight.js");

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 600)}`); } };
const jobs = [];
const both = (name, fn) => { for (const mode of ["solo", "batch"]) jobs.push(async () => { try { await fn(mode, `${name} [${mode}]`); } catch (e) { check(`${name} [${mode}] (ran)`, false, e.stack); } }); };
const one = (name, fn) => jobs.push(async () => { try { await fn(name); } catch (e) { check(`${name} (ran)`, false, e.stack); } });

// ---- R1: git config has no say. "apart" = main changed another line; "clash" = the same line.
const apart = { mainMoves: (m) => put(m, "a.txt", lines({ 9: "main9" })) };
const clash = { mainMoves: (m) => put(m, "a.txt", lines({ 2: "main2" })) };
const landsAsReviewed = async (mode, label, c) => {
  const r = await land(mode, c);
  const s = state(r);
  check(`${label}: lands the reviewed content as one plain commit`,
    r.ok && s.commits === 1 && s.merges === 0 && s.staged === "" && s.status === "" && read(r.main, "a.txt") === lines({ 2: "branch2", 9: "main9" }), { why: r.why, s });
};
const conflicts = async (mode, label, c) => {
  const r = await land(mode, c);
  const s = state(r);
  check(`${label}: a real conflict stays a conflict and nothing changes`,
    !r.ok && r.conflict && s.commits === 0 && s.staged === "" && s.status === "" && read(r.main, "a.txt") === lines({ 2: "main2" }), { why: r.why, s });
};
both("control apart", (mode, label) => landsAsReviewed(mode, label, apart));
both("control clash", (mode, label) => conflicts(mode, label, clash));
for (const value of ["-s ours", "-X ours", "-X theirs", "--squash", "--no-ff", "--ff-only", "--autostash", "--bogus"]) {
  const owner = config("branch.main.mergeoptions", value);
  both(`mergeoptions ${value}`, async (mode, label) => {
    await landsAsReviewed(mode, `${label} apart`, { ...apart, owner });
    await conflicts(mode, `${label} clash`, { ...clash, owner });
  });
}
for (const [key, value] of [["pull.twohead", "ours"], ["merge.ff", "false"], ["merge.ff", "only"], ["merge.default", "union"]]) {
  both(`${key}=${value}`, async (mode, label) => {
    await landsAsReviewed(mode, `${label} apart`, { ...apart, owner: config(key, value) });
    await conflicts(mode, `${label} clash`, { ...clash, owner: config(key, value) });
  });
}
// Whitespace-only clash: -X ignore-space-change would drop the branch's line.
both("mergeoptions -X ignore-space-change", async (mode, label) => {
  const r = await land(mode, {
    branch: (m) => put(m, "a.txt", lines({ 2: "branch 2" })), mainMoves: (m) => put(m, "a.txt", lines({ 2: "branch  2" })),
    owner: config("branch.main.mergeoptions", "-X ignore-space-change"),
  });
  check(`${label}: still a conflict`, !r.ok && r.conflict && state(r).commits === 0, { why: r.why, s: state(r) });
});
both("merge.autoStash with an owner edit on a branch line", async (mode, label) => {
  const r = await land(mode, { owner: (m) => { g(m, "config", "merge.autoStash", "true"); put(m, "a.txt", lines({ 2: "OWNER2" })); } });
  const s = state(r);
  check(`${label}: refused, the owner's file is untouched and nothing was stashed`,
    !r.ok && s.commits === 0 && s.staged === "" && read(r.main, "a.txt") === lines({ 2: "OWNER2" }) && g(r.main, "stash", "list") === "", { why: r.why, s });
});
// A low rename limit hides main's rename, so the branch's DELETE of the old name would merge cleanly.
both("merge.renameLimit=1 against delete-vs-rename", async (mode, label) => {
  const body = (tag) => lines({ 1: `${tag}-head` });
  const r = await land(mode, {
    base: { "d/one.txt": body("one"), "d/two.txt": body("two") },
    branch: (m) => { g(m, "rm", "-q", "d/one.txt", "d/two.txt"); },
    mainMoves: (m) => { for (const n of ["one", "two"]) { g(m, "mv", `d/${n}.txt`, `d/${n}-moved.txt`); put(m, `d/${n}-moved.txt`, lines({ 1: `${n}-head`, 5: "main5" })); } },
    owner: config("merge.renameLimit", "1"),
  });
  check(`${label}: still a rename/delete conflict`, !r.ok && r.conflict && state(r).commits === 0, { why: r.why, s: state(r) });
});
const renameBase = { base: { "d/f.txt": lines() }, mainMoves: (m) => g(m, "mv", "d", "moved") };
both("merge.directoryRenames=true", async (mode, label) => {
  const r = await land(mode, { ...renameBase, branch: (m) => put(m, "d/new.txt", "WORKER\n"), owner: config("merge.directoryRenames", "true") });
  check(`${label}: an added file is not moved to another folder unasked`, !r.ok && state(r).commits === 0, { why: r.why, s: state(r) });
});
both("merge.renames=false", async (mode, label) => {
  const r = await land(mode, { ...renameBase, branch: (m) => put(m, "d/f.txt", lines({ 3: "branch3" })), owner: config("merge.renames", "false") });
  check(`${label}: the edit follows main's rename`, r.ok && read(r.main, "moved/f.txt") === lines({ 3: "branch3" }), { why: r.why, s: state(r) });
});

// ---- the pinned keys reach every canonical call, previews and writes alike
one("pinned keys", async (label) => {
  const { main } = makeRepo();
  config("merge.default", "union", "merge.autoStash", "true", "merge.ff", "false", "merge.renames", "false", "merge.directoryRenames", "true", "merge.renameLimit", "1", "rerere.enabled", "true", "merge.renormalize", "true", "attr.tree", "HEAD")(main);
  const wrong = [];
  for (const pair of LANDING_CONFIG) {
    const [key, value] = pair.split("=");
    const read1 = (await canonicalGit(main, 20_000).raw(["config", "--get", key])).trim();
    const read2 = (await killableCanonicalRaw(main, ["config", "--get", key], 20_000, "test")).trim();
    if (read1 !== value || read2 !== value) wrong.push({ key, value, read1, read2 });
  }
  check(`${label}: every pinned key wins over the repository's value on both canonical paths`, LANDING_CONFIG.length >= 7 && wrong.length === 0, wrong);
});
/** A hand-built argv: the subcommand anywhere in an array literal, before a flag or a value. `--abort` and
 *  `--quit` write no merge result, and `"--"` only ever follows an attribute name. */
const HAND_BUILT = /\[[^\[\]()]*?"(?:merge|cherry-pick)"\s*,\s*(?:"-(?!-abort"|-quit"|-")|[A-Za-z_]\w*(?!\w|\s*:))/g;
// A recorded resolution is nobody's review: rerere must not finish a conflicted pick or squash.
both("rerere.enabled with a recorded resolution", async (mode, label) => {
  const repo = makeRepo(clash);
  const m = repo.main;
  config("rerere.enabled", "true", "rerere.autoUpdate", "true")(m);
  try { g(m, "merge", "loom/x"); } catch { /* the conflict rerere records */ }
  put(m, "a.txt", lines({ 2: "REMEMBERED" }));
  g(m, "add", "a.txt"); g(m, "commit", "-qm", "resolve"); g(m, "reset", "-q", "--hard", repo.base);
  // Control: plain git finishes the same pick from the recording.
  try { g(m, "cherry-pick", "--no-commit", "loom/x"); } catch { /* stops, with the file resolved */ }
  const replayed = read(m, "a.txt") === lines({ 2: "REMEMBERED" });
  g(m, "reset", "-q", "--hard", repo.base);
  const r = await land(mode, {}, repo);
  check(`${label}: (control) plain git replays it`, replayed);
  check(`${label}: still a conflict, nothing changes`, !r.ok && r.conflict && state(r).commits === 0 && state(r).status === "", { why: r.why, s: state(r) });
});
both("a branch name with = in it", async (mode, label) => {
  const { main } = makeRepo();
  // `g` trims; a setting read needs the output as git wrote it.
  const real = async (args) => `${g(main, ...args)}\n`;
  g(main, "config", "branch.a=b.mergeoptions", "-s ours");
  const set = await emptiedMergeOptions(real, "a=b");
  const unset = await emptiedMergeOptions(real, "c=d");
  check(`${label}: options that cannot be switched off refuse; none set passes`,
    set.ok === false && /a=b/.test(set.reason) && unset.ok === true && unset.args.length === 0 && mode !== "", { set, unset });
});
one("merge-like argv is built in one place", async (label) => {
  const src = path.join(import.meta.dirname, "..", "src");
  const offenders = [];
  for (const rel of fs.readdirSync(src, { recursive: true })) {
    if (!rel.endsWith(".ts") || rel.replace(/\\/g, "/") === "git/merge-args.ts") continue;
    const text = fs.readFileSync(path.join(src, rel), "utf8");
    for (const m of text.matchAll(HAND_BUILT)) offenders.push(`${rel}: ${m[0]}`);
  }
  check(`${label}: no source file builds a writing merge or cherry-pick by hand`, offenders.length === 0, offenders);
  const caught = (text) => [...text.matchAll(HAND_BUILT)].length > 0;
  for (const text of ['["merge", tip]', '["merge", "--squash", x]', '["-c", x, "merge", tip]', '[...opts, "merge", "--no-ff"]', '["-C", dir, "cherry-pick", commit]']) {
    check(`${label}: (control) the scan catches ${text}`, caught(text));
  }
  for (const text of ['["merge", "--abort"]', '{ kind: "merge", commit: m }', '["check-attr", "-z", "merge", "--", p]']) {
    check(`${label}: (control) and not ${text}`, !caught(text));
  }
});

// ---- the strategy by git version
one("strategy by version", async (label) => {
  for (const [version, want] of [["git version 2.32.7", "recursive"], ["git version 2.33.0", "ort"], ["git version 2.47.0.windows.2", "ort"], ["git version 3.0.0", "ort"], ["git version unknown", "ort"]]) {
    const support = await mergeSupport(async () => version, false);
    check(`${label}: ${version} -> ${want} (never a strategy git picks itself)`, mergeStrategy(support) === want, support);
  }
});

// Run now, before any landing in this process has asked: a remembered answer is process-wide.
{
  await mergeSupport(async () => "git version unknown", true);
  const next = await mergeSupport(async () => "git version 2.30.1", true);
  check("an unreadable version line is not remembered", next.preview === false && next.ort === false, next);
}

// ---- R4: what is kept is what was previewed. A post-merge hook stages one more file.
const STAGE_EXTRA = "echo HOOKED > extra.txt; git add extra.txt";
jobs.push(async () => {
  const r = await land("solo", { owner: (m) => hook(m, "post-merge", STAGE_EXTRA) });
  const s = state(r);
  check("solo, staged tree differs from the preview: refused, nothing committed, and what the squash did not stage is not cleaned away",
    !r.ok && s.commits === 0 && /preview/i.test(r.why) && r.why.includes("not cleaned") && r.why.includes("extra.txt") && read(r.main, "extra.txt") === "HOOKED\n", { why: r.why, s });
});
jobs.push(async () => {
  const r = await land("batch", { owner: (m) => hook(m, "post-merge", STAGE_EXTRA) });
  check("batch, fast-forward leaves something staged: not reported landed, and the text names it",
    !r.ok && /staged/i.test(r.why) && r.why.includes("extra.txt"), { why: r.why, s: state(r) });
});
jobs.push(async () => {
  const r = await land("batch", { pinned: false, owner: (m) => hook(m, "post-merge", "git commit -q --allow-empty -m 'chore: hook'") });
  check("batch with no pinned branch, HEAD ends elsewhere: not reported landed", !r.ok, { why: r.why, s: state(r) });
});
jobs.push(async () => {
  const r = await land("batch", { owner: (m) => { put(m, "b.txt", "OWNER\n"); g(m, "add", "b.txt"); } });
  const s = state(r);
  check("batch control: an owner's own staged file elsewhere does not fail a good fast-forward", r.ok && s.commits === 1 && s.staged === "b.txt", { why: r.why, s });
});

// ---- refusals that need no squash never touch the checkout (the marker hook runs only if a merge did)
const marker = (m) => hook(m, "post-merge", "echo ran > .git/merge-ran");
const untouched = (name, c, want) => jobs.push(async () => {
  const r = await land("solo", { ...c, owner: (m, o) => { marker(m); c.owner?.(m, o); } });
  check(`${name}: refused or no-op before any merge ran in the checkout`,
    want(r) && !fs.existsSync(path.join(r.main, ".git", "merge-ran")) && state(r).commits === 0, { why: r.why, result: r.result });
});
untouched("title with an HTML entity", { title: "feat: a &amp; b" }, (r) => !r.ok && r.why.includes("&amp;"));
untouched("conflict", clash, (r) => !r.ok && r.conflict);
untouched("branch with nothing new", { branch: (m) => { put(m, "a.txt", lines({ 2: "same" })); }, mainMoves: (m) => put(m, "a.txt", lines({ 2: "same" })) }, (r) => r.ok && r.result.noop === true);

// ---- R5: cleaning up after a refusal keeps the owner's work. The refusal is a failing pre-commit hook.
const failCommit = (m) => hook(m, "pre-commit", "exit 1");
const cleanup = (name, c, verify) => jobs.push(async () => {
  const r = await land("solo", c);
  const s = state(r);
  check(`cleanup, ${name}`, !r.ok && s.commits === 0 && verify(r, s), { why: r.why, s });
});
cleanup("clean squash: the squash is gone", { owner: failCommit }, (r, s) => s.staged === "" && s.status === "" && read(r.main, "local.env") === "<none>");
cleanup("assume-unchanged edit is kept",
  { owner: (m) => { failCommit(m); g(m, "update-index", "--assume-unchanged", "b.txt"); put(m, "b.txt", "OWNER\n"); } },
  (r, s) => read(r.main, "b.txt") === "OWNER\n" && s.staged === "");
cleanup("skip-worktree entry with a file on disk is kept",
  { owner: (m) => { failCommit(m); g(m, "update-index", "--skip-worktree", "b.txt"); put(m, "b.txt", "OWNER\n"); } },
  (r, s) => read(r.main, "b.txt") === "OWNER\n" && s.staged === "");
cleanup("a file the owner saves between the squash and the cleanup, not part of the landing, is kept",
  { owner: (m) => hook(m, "pre-commit", "echo OWNER > b.txt; exit 1") },
  (r, s) => read(r.main, "b.txt") === "OWNER\n" && s.staged === "");
// Loom cannot tell that save from a hook's: it is moved aside, never written over.
const movedAside = (main) => {
  const holder = path.join(main, ".git", "loom-undone");
  return fs.readdirSync(holder).flatMap((folder) => fs.readdirSync(path.join(holder, folder)).map((name) => read(path.join(holder, folder), name)));
};
cleanup("a file the owner saves between the squash and the cleanup, part of the landing: moved aside, and it says so",
  { owner: (m) => hook(m, "pre-commit", "echo OWNER > a.txt; exit 1") },
  (r, s) => s.staged === "" && s.status === "" && movedAside(r.main).includes("OWNER\n") && r.why.includes("loom-undone") && /yours or changed by a hook[^;]*a\.txt/.test(r.why));
cleanup("a file that only looks changed because of line endings is kept",
  { base: { ".gitattributes": "*.eol text eol=lf\n", "c.eol": "one\ntwo\n" }, owner: (m) => { failCommit(m); put(m, "c.eol", "one\r\ntwo\r\n"); } },
  (r, s) => read(r.main, "c.eol") === "one\r\ntwo\r\n" && s.staged === "");
await pool(jobs);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
