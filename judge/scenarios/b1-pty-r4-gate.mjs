// B1 pty round 4: the environment a real gate child is started with (TS tests gate-runner-envoverride-spawn, merge-gate-opid-attribution).
// The gate is a real node command that fails after printing the variables it received, so the merge refusal's own stderr tail carries them back.
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const DUMP = `node -e "console.error('ENVDUMP '+JSON.stringify({op:process.env.LOOM_GATE_OP_ID,conc:process.env.LOOM_GATE_TEST_CONCURRENCY,git:process.env.GIT_TERMINAL_PROMPT,dir:process.env.LOOM_PROJECT_WORK_DIR,kind:process.env.LOOM_GATE_KIND,batch:process.env.LOOM_GATE_BATCH_SIZE,cap:process.env.LOOM_GATE_CONCURRENT_CAP}));process.exit(1)"`;
const norm = (p) => { const s = String(p).replaceAll("\\", "/"); return process.platform === "win32" ? s.toLowerCase() : s; };
const workDirOf = (c, p) => norm(`${c.daemon.loomHome}-projects/${p.id}`);
const dumpOf = (r) => { const line = (r.gateDetail?.stderrTail ?? "").split(/\r?\n/).find((l) => l.startsWith("ENVDUMP ")); try { return JSON.parse(line.slice(8)); } catch { return null; } };

export default [
  S("pty-merge-gate-child-gets-its-own-op-id-the-test-lane-pin-the-project-work-dir-and-keeps-git-prompts-off", "the gate command of a worker's merge confirm is started with LOOM_GATE_OP_ID naming that merge's own gate op (a second merge gets another), no LOOM_GATE_TEST_CONCURRENCY pin (only a worker's own run_gate self-check is pinned, to 3, with the worker kind), GIT_TERMINAL_PROMPT 0 still set beside them, LOOM_PROJECT_WORK_DIR exactly the project's own work directory (a second project gets its own), a merge kind and a batch size of one", ["worker_merge_confirm"], async (c) => {
    const mgr = await c.manager();
    const ready = async (m, title) => {
      const w = await c.worker(m, { title });
      await c.idle(w.id);
      c.status("(setup) the project's gate command is the env dump", await c.api.patch(`/api/projects/${m.p.id}/config`, { orchestration: { gateCommand: DUMP } }), 200);
      c.commitIn(w.worktreePath, `${w.id.slice(0, 8)}.txt`, "change\n", title);
      return w;
    };
    const a = await ready(mgr, "feat(judge): env dump a");
    const ra = (await soloVerdictOfOp(c.api, a.id));
    const da = dumpOf(ra);
    c.check("(setup) the refusal carries the gate child's own dump line", !!da, JSON.stringify(ra).slice(0, 600));
    const b = await ready(mgr, "feat(judge): env dump b");
    const rb = (await soloVerdictOfOp(c.api, b.id));
    const db = dumpOf(rb);
    c.check("(setup) the second refusal carries its dump line too", !!db, JSON.stringify(rb).slice(0, 600));
    c.eq("the merge's gate child saw git prompts off, the merge kind and a batch of one, and no test-lane pin (only a worker's own self-check is pinned)", [da?.git, da?.kind, da?.batch, da?.conc ?? null], ["0", "merge", "1", null]);
    const self = await ready(mgr, "feat(judge): env dump self check");
    const run = (await (await self.mcp()).call("run_gate", {})).data;
    const ds = dumpOf(run);
    c.check("(setup) the worker's own self-check run carries its dump line", !!ds && typeof run.opId === "string", JSON.stringify(run).slice(0, 600));
    c.eq("the worker's self-check child saw the test-lane pin of three, git prompts off, the worker kind, its own op id and its own project's work directory", [ds?.conc, ds?.git, ds?.kind, ds?.op === run.opId, norm(ds?.dir)], ["3", "0", "worker", true, workDirOf(c, mgr.p)]);
    c.check("the gate child saw a non-empty op id, and the second merge's child saw a different one", typeof da?.op === "string" && da.op.length > 0 && typeof db?.op === "string" && db.op.length > 0 && da.op !== db.op, JSON.stringify([da?.op, db?.op]));
    c.eq("the op id the first merge's gate child saw is the one its own refusal names", [da?.op, db?.op], [ra.opId, rb.opId]);
    c.check("the gate child saw the cap of concurrent gates as a number", /^[1-9][0-9]*$/.test(da?.cap ?? ""), JSON.stringify(da?.cap));
    c.eq("the merge's gate child saw exactly the project's own work directory, not a path that merely contains its id", norm(da?.dir), workDirOf(c, mgr.p));
    const other = await c.manager();
    const o = await ready(other, "feat(judge): env dump other project");
    const ro = dumpOf((await soloVerdictOfOp(c.api, o.id)));
    c.eq("a merge in another project sees exactly that project's own work directory, never the first project's", [norm(ro?.dir), ro?.dir !== da?.dir], [workDirOf(c, other.p), true]);
  }),
];
