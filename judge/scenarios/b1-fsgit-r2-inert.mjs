// fs-git B1 round 2: which diffs the merge gate skips as inert, driven through worker_merge_confirm on real workers.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, read } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
// assembled by concatenation so the read-call and its anchor never sit contiguous in this file
const READ = "readFile" + "Sync";
const ANCHOR = "__dir" + "name";
const jsBase = { "README.md": "# base\n", "src/baseline.ts": "export const BASELINE = true;\n" };
const gateRows = async (c, mgr) => (await mgr.orch.call("gate_history", {})).data.items;

/** One worker whose branch changes `files`; resolves with the confirm result and whether the gate command ran. */
async function land(c, files, { base = jsBase, edit } = {}) {
  const f = await fixture(c, base);
  const w = await doneWorker(c, f.mgr, files);
  if (edit) { edit(w.worktreePath); }
  const r = await confirm(f.mgr, w);
  dbg("land", r);
  return { f, w, r, ranGate: f.gate.ran() };
}

export default [
  S("merge-gate-skips-a-docs-only-diff-and-records-it-as-skipped", "a branch whose whole diff is under docs/ lands without running the gate command, with gateRan false, no reused op id, a docs warning, a build_gate event marked skipped and not reused and a gate history row whose outcome is skipped, and the card moves to done", ["worker_merge_confirm (inert-diff gate skip)", "gate_history", "GET /api/orchestration/events"], async (c) => {
    const { f, w, r, ranGate } = await land(c, { "docs/investigations/note.md": "findings\n" });
    c.eq("(A) the gate command never ran", ranGate, false);
    c.eq("(A) the confirm merges with gateRan false and no reused op id", [r.merged, r.gateRan, r.reusedOpId], [true, false, undefined]);
    c.check("(A) a warning names docs/", typeof r.warning === "string" && /docs\//.test(r.warning), r.warning);
    const bg = (await events(c, f.mgr, "build_gate")).find((e) => e.workerSessionId === w.id || e.detail?.workerSessionId === w.id) ?? (await events(c, f.mgr, "build_gate")).pop();
    c.eq("(A) the build_gate event is a skip and not a reuse", [bg?.detail?.skipped, bg?.detail?.reused === true], [true, false]);
    const rows = await gateRows(c, f.mgr);
    c.eq("(A) the gate history row reads skipped with gateRan false, never pass", [rows[0]?.outcome, rows[0]?.gateRan], ["skipped", false]);
    const st = (await f.mgr.orch.call("gate_status", { opId: rows[0]?.opId })).data;
    c.eq("(A) gate_status reads the settled op as skipped and not passed", [st?.state, st?.outcome, st?.passed], ["settled", "skipped", false]);
    c.eq("(A) the card is done and the docs file is on main", [(await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey, read(path.join(f.repo, "docs/investigations/note.md"))], ["done", "findings\n"]);
  }),

  S("merge-gate-runs-for-every-diff-not-provably-inert", "a diff confined to a bundled SKILL.md, mixing docs with a source file, empty, in an unknown top-level directory, renaming a source file into docs/, in directories that only look like docs/, or in a root CLAUDE.md still runs the gate command, and a skill-only diff is a red reduced gate, never a skip", ["worker_merge_confirm (inert-diff gate skip)", "gate_history"], async (c) => {
    const cases = [
      ["(C) docs plus one source file", { "docs/note.md": "x\n", "src/index.ts": "export const A = 1;\n" }, {}],
      ["(E) an unknown top-level directory", { "brand-new-dir/notes.txt": "x\n" }, {}],
      ["(G) docs-internal/ and docsfoo.md", { "docs-internal/x.md": "x\n", "docsfoo.md": "x\n" }, {}],
      ["(M) a root CLAUDE.md", { "CLAUDE.md": "# rules\n" }, {}],
    ];
    const wrong = [];
    for (const [label, files] of cases) {
      const { f, r, ranGate } = await land(c, files, {});
      if (!(r.merged === true && r.gateRan === true && ranGate === true)) wrong.push(`${label}: merged=${r.merged} gateRan=${r.gateRan} commandRan=${ranGate} reason=${String(r.detailText ?? r.reason ?? "").slice(0, 900)}`);
    }
    c.eq("every one of them merged through a real gate run", wrong, []);

    // (B) a diff confined to a bundled SKILL.md: not skipped. The daemon swaps in its own reduced gate for such a diff (a build and the repo's own
    // guard scripts), which cannot go green in a fixture repo, so the landing is a red gate that ran, never a skip.
    const b = await land(c, { "packages/daemon/assets/skills/some-skill/SKILL.md": "---\nname: some-skill\ndescription: a skill\n---\n# skill\n" });
    const brow = (await gateRows(c, b.f.mgr))[0];
    const bev = (await events(c, b.f.mgr, "build_gate")).pop();
    c.eq("(B) a SKILL.md-only diff is not skipped: its gate ran and failed a named step, nothing merged", [b.r.merged, b.r.gateRan === false, typeof b.r.gateDetail?.failedStep, b.r.gateDetail?.failedStep !== ""], [false, false, "string", true]);
    c.eq("(B) the history row reads reject and the build_gate event is not a skip", [brow?.outcome, bev?.detail?.skipped === true], ["reject", false]);

    // (D) a branch with no net change against main
    const d = await fixture(c, jsBase);
    const wd = await c.worker(d.mgr, { title: "feat(judge): empty worker" });
    await c.idle(wd.id);
    await (await wd.mcp()).call("worker_report", { status: "done", summary: "s", noChanges: true });
    const rd = await confirm(d.mgr, wd);
    dbg("D", rd);
    c.eq("(D) an empty diff is not read as inert: the gate command ran", d.gate.ran(), true);
    c.eq("(D) nothing merged and it is the empty-stage kind", [rd.merged, rd.emptyKind], [false, "STAGE_EMPTY_RETRY"]);

    // (F) a rename that moves a source file into docs/
    const rf = await land(c, {}, { edit: (dir) => { fs.mkdirSync(path.join(dir, "docs"), { recursive: true }); git(dir, "mv", "src/baseline.ts", "docs/baseline.ts"); git(dir, "commit", "-q", "-m", "refactor(judge): move a source file into docs"); } });
    c.eq("(F) a rename of a source file into docs/ still runs the gate", [rf.r.merged, rf.r.gateRan, rf.ranGate], [true, true, true]);
  }),

  S("merge-gate-skips-a-docs-only-diff-even-with-a-dirty-worktree-and-lands-only-the-commits", "a docs-only branch whose worktree also holds an uncommitted file still skips the gate and is not refused as dirty, and only the committed docs content lands", ["worker_merge_confirm (inert-diff gate skip)"], async (c) => {
    const f = await fixture(c, jsBase);
    const w = await doneWorker(c, f.mgr, { "docs/investigations/note.md": "findings\n" });
    fs.writeFileSync(path.join(w.worktreePath, "uncommitted-scratch.txt"), "never committed\n");
    const r = await confirm(f.mgr, w);
    dbg("dirty", r);
    c.eq("(DIRTY) the gate command never ran", f.gate.ran(), false);
    c.eq("(DIRTY) it merges as a skip, not a dirty refusal", [r.merged, r.gateRan, r.gateWorktreeDirty], [true, false, undefined]);
    c.eq("(DIRTY) the committed docs file landed and the uncommitted one did not", [fs.existsSync(path.join(f.repo, "docs/investigations/note.md")), fs.existsSync(path.join(f.repo, "uncommitted-scratch.txt"))], [true, false]);
  }),

  S("merge-gate-does-not-skip-a-docs-only-diff-in-a-repo-whose-tests-read-docs-or-that-is-not-js-ts", "a docs-only branch still runs the gate when a test in the repo reads docs/ and when the repo's only source file is Python, so the skip is never certified for a project the scan cannot vouch for", ["worker_merge_confirm (inert-diff gate skip)"], async (c) => {
    const reader = `import fs from "node:fs";\nimport path from "node:path";\nfs.${READ}(path.join(${ANCHOR}, "docs", "note.md"));\n`;
    const k = await land(c, { "docs/note.md": "findings\n" }, { base: { "README.md": "# base\n", "test/reads-docs.mjs": reader } });
    c.eq("(K) a repo whose own test reads docs/ runs the gate for a docs-only diff", [k.r.merged, k.r.gateRan, k.ranGate], [true, true, true]);
    const l = await land(c, { "docs/note.md": "findings\n" }, { base: { "README.md": "# base\n", "src/baseline.py": "BASELINE = True\n" } });
    c.eq("(L) a repo whose only source file is Python runs the gate for the same diff", [l.r.merged, l.r.gateRan, l.ranGate], [true, true, true]);
  }),
];
