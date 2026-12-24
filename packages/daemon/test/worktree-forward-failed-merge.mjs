// Card 6e50f704 — a merge whose checkout step fails resets the worktree and brings back only tracked edits, so what
// stands where a tracked file belongs dies, even where main changes nothing. Real git; drafts compared by bytes.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-ffm-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, ignore, head, hasMain, advanceMain, setup, reuse } = f;

const SKILL = ".claude/skills/k/SKILL.md";
const seed = (repo) => { commit(repo, SKILL, "tracked\n"); commit(repo, ".claude/skills/s.md", "tracked\n"); };
const whyOf = (r) => { const b = r.staleBase?.notForwarded; return b ? `${b.why} ${b.remedy}` : r.reason ?? ""; };
/** `forward`: the reuse; `confirm`: the confirm's own merge. */
const run = (via, s) => (via === "confirm" ? f.mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch) : reuse(s));
const worker = () => setup({ seed });
const move = (from) => { const to = path.join(mkdtempManaged("lm-ffmm-"), "moved"); fs.renameSync(from, to); return to; };

// What a worker can have done at a tracked path: each returns where the draft is, or null.
const SHAPES = {
  "folder, ignored draft": (s) => { ignore(s, "*.env"); fs.rmSync(path.join(s.wt, ".claude/skills/s.md")); put(s.wt, ".claude/skills/s.md/d.env", "DRAFT\n"); return ".claude/skills/s.md/d.env"; },
  "folder, untracked draft": (s) => { fs.rmSync(path.join(s.wt, ".claude/skills/s.md")); put(s.wt, ".claude/skills/s.md/d.md", "DRAFT\n"); return ".claude/skills/s.md/d.md"; },
  "file in the parent's place": (s) => { fs.rmSync(path.join(s.wt, ".claude/skills/k"), { recursive: true }); put(s.wt, ".claude/skills/k", "DRAFT\n"); return ".claude/skills/k"; },
};
/** Settle what a text says to move away, then merge again. */
const settle = async (via, s, shape) => {
  move(path.join(s.wt, shape.startsWith("folder") ? ".claude/skills/s.md" : ".claude/skills/k"));
  return run(via, s);
};

// ── main changes or deletes the path ────────────────────────────────────────────────────────────────
for (const via of ["forward", "confirm"]) {
  for (const change of ["edits", "deletes"]) {
    for (const shape of ["folder, ignored draft", "empty folder"]) {
      const s = await worker();
      let draft = null;
      if (shape === "empty folder") { fs.rmSync(path.join(s.wt, ".claude/skills/s.md")); fs.mkdirSync(path.join(s.wt, ".claude/skills/s.md")); }
      else draft = SHAPES[shape](s);
      if (change === "edits") commit(s.repo, ".claude/skills/s.md", "MAIN\n");
      else { git(s.repo, "rm -q .claude/skills/s.md"); git(s.repo, "commit -qm rm"); }
      const before = head(s.wt);
      const why = whyOf(await run(via, s));
      const tag = `${shape}, main ${change}, ${via}`;
      check(`(${tag}) blocked before the merge`, head(s.wt) === before && (draft ? read(s.wt, draft) === "DRAFT\n" : fs.statSync(path.join(s.wt, ".claude/skills/s.md")).isDirectory()));
      check(`(${tag}) says ${draft ? "move it" : "remove the empty folder"}: ${why.slice(0, 120)}`, draft ? /MOVE each one/.test(why) && !/git (--literal-pathspecs )?restore/.test(why) : /Remove the empty folder/.test(why));
      let next;
      if (draft) next = whyOf(await settle(via, s, shape));
      else { fs.rmdirSync(path.join(s.wt, ".claude/skills/s.md")); next = whyOf(await run(via, s)); }
      // With the folder gone the file is only deleted, which the next text says to restore.
      if (!hasMain(s) && /git --literal-pathspecs restore -- '<path>'/.test(next)) { git(s.wt, "restore -- .claude/skills/s.md"); await run(via, s); }
      check(`(${tag}, followed) lands clean`, hasMain(s));
    }
  }
}

// ── main changes only b.txt, and b.txt is held open so the real merge cannot finish ─────────────────
async function holdOpen(file) {
  // Aged and refreshed first: a just-written file is re-read by `status`, which cannot open a held one.
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);
  git(path.dirname(file), "status --porcelain");
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command",
    "$h=[System.IO.File]::Open($env:LOOM_TEST_HELD,'Open','Read','Read'); Write-Output ready; Start-Sleep -Seconds 600"],
    { env: { ...process.env, LOOM_TEST_HELD: file }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => { if (String(d).includes("ready")) resolve(); });
    child.once("exit", () => reject(new Error("the holder exited")));
  });
  return async () => { const gone = new Promise((resolve) => child.once("exit", resolve)); child.kill(); await gone; };
}
if (process.platform === "win32") {
  for (const via of ["forward", "confirm"]) {
    for (const shape of ["folder, untracked draft", "file in the parent's place"]) {
      const s = await worker();
      const draft = SHAPES[shape](s);
      advanceMain(s);
      const before = head(s.wt);
      const release = await holdOpen(path.join(s.wt, "b.txt"));
      let why;
      try { why = whyOf(await run(via, s)); }
      finally { await release(); }
      const tag = `${shape}, b.txt held, ${via}`;
      check(`(${tag}) the draft survives`, read(s.wt, draft) === "DRAFT\n" && head(s.wt) === before);
      check(`(${tag}) blocked before the merge: ${why.slice(0, 120)}`, /merging main could overwrite or delete/.test(why));
      await settle(via, s, shape);
      check(`(${tag}, followed) lands`, hasMain(s));
    }
    const s = await worker();
    put(s.wt, SKILL, "EDITED\n");
    advanceMain(s);
    const before = head(s.wt);
    const release = await holdOpen(path.join(s.wt, "b.txt"));
    let why;
    try { why = whyOf(await run(via, s)); }
    finally { await release(); }
    check(`(ordinary edit, b.txt held, ${via}) the merge fails and nothing is lost`, head(s.wt) === before && read(s.wt, SKILL) === "EDITED\n" && read(s.wt, "b.txt") === "base-b\n");
    check(`(ordinary edit, b.txt held, ${via}) the text says what failed: ${why.slice(0, 200)}`, /b\.txt/.test(why) && !/could overwrite or delete/.test(why));
  }
} else console.log("SKIP  (b.txt held open) only Windows refuses to replace an open file");

// ── anything staged blocks, wherever it lies ────────────────────────────────────────────────────────
const STAGED = {
  "new file": (s) => { put(s.wt, ".claude/skills/new.md", "NEW\n"); git(s.wt, "add -f -- .claude/skills/new.md"); },
  "edit": (s) => { put(s.wt, SKILL, "STAGED\n"); git(s.wt, `add -f -- ${SKILL}`); },
};
for (const via of ["forward", "confirm"]) {
  for (const [shape, staged] of [["folder, untracked draft", "new file"], ["folder, ignored draft", "edit"], ["file in the parent's place", "new file"]]) {
    const s = await worker();
    const draft = SHAPES[shape](s);
    STAGED[staged](s);
    advanceMain(s);
    const before = head(s.wt);
    const why = whyOf(await run(via, s));
    const tag = `staged ${staged} + ${shape}, ${via}`;
    check(`(${tag}) refused for what is staged, draft kept: ${why.slice(0, 140)}`, read(s.wt, draft) === "DRAFT\n" && head(s.wt) === before && /plain `git commit`/.test(why));
    const paths = git(s.wt, "diff --cached --name-only").split("\n").filter(Boolean);
    check(`(${tag}) names every staged path`, paths.every((p) => why.includes(`\`${p}\``)));
    git(s.wt, "commit -qm staged");
    check(`(${tag}, committed) the draft survives`, read(s.wt, draft) === "DRAFT\n");
    const next = whyOf(await run(via, s));
    check(`(${tag}, followed) then the disk's own advice: ${next.slice(0, 100)}`, /MOVE each one/.test(next) && read(s.wt, draft) === "DRAFT\n");
    await settle(via, s, shape);
    check(`(${tag}, followed) lands`, hasMain(s));
  }
}
// ── a link above a changed path is named as the link ────────────────────────────────────────────────
{
  const s = await worker();
  const outside = mkdtempManaged("lm-ffml-");
  put(outside, "SKILL.md", "OUTSIDE\n");
  fs.rmSync(path.join(s.wt, ".claude/skills/k"), { recursive: true });
  fs.symlinkSync(outside, path.join(s.wt, ".claude/skills/k"), "junction");
  commit(s.repo, SKILL, "MAIN\n");
  const why = whyOf(await run("confirm", s));
  check(`(link above) named as a link, not "modified": ${why.slice(0, 160)}`, /\(link\): /.test(why) && !/modified/.test(why) && read(outside, "SKILL.md") === "OUTSIDE\n");
}

// ── the ordinary side ───────────────────────────────────────────────────────────────────────────────
for (const via of ["forward", "confirm"]) {
  for (const [label, prepare] of [
    ["a clean worktree", () => {}],
    ["unrelated drafts", (s) => { for (let i = 0; i < 20; i++) put(s.wt, `.claude/skills/mine/d${i}.md`, "D\n"); }],
    ["Loom's own files re-written, unstaged", (s) => { put(s.wt, SKILL, "injected\n"); fs.rmSync(path.join(s.wt, ".claude/skills/s.md")); put(s.wt, ".claude/settings.local.json", "{}\n"); }],
  ]) {
    const s = await worker();
    prepare(s);
    advanceMain(s);
    const why = whyOf(await run(via, s));
    check(`(${label}, ${via}) merged: ${why.slice(0, 120)}`, hasMain(s) && read(s.wt, "b.txt") === "MAIN-b\n");
  }
}
process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
