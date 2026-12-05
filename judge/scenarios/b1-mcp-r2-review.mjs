// B1 MCP round 2: what worker_merge's review step reports about a branch (TS test merge-deny-glob).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString();
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  S("mcp-merge-review-flags-files-added-under-a-deny-glob-without-blocking", "worker_merge's review warns, naming the file, when a branch adds a file under the project's deny glob (also a non-ASCII name), records it on the merge request event, and stays silent for a non-matching add, a modified file, a rename into the folder and a folder that only shares a prefix", ["worker_merge", "events_search"], async (c) => {
    const repo = c.makeRepo();
    fs.mkdirSync(path.join(repo, "mockups", "existing"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "mockups", "existing", "direction-1.html"), "<html>v1</html>\n");
    fs.writeFileSync(path.join(repo, "docs", "plan.md"), "# plan\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "seed mockups and plan");
    const mgr = await c.manager(await c.project(undefined, { repoPath: repo }));
    const denyGlobs = (await c.api.get("/api/projects")).json.find((x) => x.id === mgr.p.id)?.denyGlobs;
    c.check("the project reads a deny-glob list with the mockups folder in it (the default)", Array.isArray(denyGlobs) && denyGlobs.some((g) => /^mockups/.test(g)), JSON.stringify(denyGlobs));

    const review = async (title, edit) => {
      const w = await c.worker(mgr, { title });
      await c.idle(w.id);
      edit(w.worktreePath);
      await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
      const r = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
      c.check(`${title}: the review is an answer, not an error`, !errOf(r) && r.filesChanged !== undefined, JSON.stringify(r).slice(0, 300));
      await mgr.orch.call("worker_stop", { workerSessionId: w.id });
      return { r, w };
    };
    const addFile = (rel, text) => (dir) => {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
      gitIn(dir, "add", "-A");
      gitIn(dir, "commit", "-q", "-m", `feat(judge): ${path.basename(rel)}`);
    };
    const filesOf = (r) => (Array.isArray(r.files) ? r.files : []);

    const a = await review("feat(judge): add a mockup", addFile("mockups/schedules-history/direction-1.html", "<html></html>\n"));
    c.check("(A) an added mockup file raises a DENY-GLOB warning", typeof a.r.warning === "string" && /DENY-GLOB/.test(a.r.warning), JSON.stringify(a.r).slice(0, 300));
    c.check("(A) the warning names the added file", String(a.r.warning).includes("mockups/schedules-history/direction-1.html"), String(a.r.warning));
    c.check("(A) the diff fields still show the real branch diff", a.r.filesChanged === 1 && filesOf(a.r).some((f) => f.file === "mockups/schedules-history/direction-1.html"), JSON.stringify(a.r.files));

    const b = await review("feat(judge): add a source file", addFile("src/feature.ts", "export const x = 1;\n"));
    c.check("(B) a non-matching add has no warning", b.r.warning === undefined, JSON.stringify(b.r.warning));
    c.check("(B) and the diff shows the real file", b.r.filesChanged === 1 && filesOf(b.r).some((f) => f.file === "src/feature.ts"), JSON.stringify(b.r.files));

    const cc = await review("feat(judge): edit an existing mockup", (dir) => {
      fs.writeFileSync(path.join(dir, "mockups", "existing", "direction-1.html"), "<html>v2</html>\n");
      gitIn(dir, "add", "-A");
      gitIn(dir, "commit", "-q", "-m", "feat(judge): tweak a mockup");
    });
    c.check("(C) modifying an existing mockup has no warning", cc.r.warning === undefined, JSON.stringify(cc.r.warning));
    c.check("(C) and the diff shows it", cc.r.filesChanged === 1 && filesOf(cc.r).some((f) => f.file === "mockups/existing/direction-1.html"), JSON.stringify(cc.r.files));

    const d = await review("feat(judge): rename a plan into mockups", (dir) => {
      fs.mkdirSync(path.join(dir, "mockups"), { recursive: true });
      gitIn(dir, "mv", "docs/plan.md", "mockups/plan.md");
      gitIn(dir, "commit", "-q", "-m", "feat(judge): move the plan");
    });
    c.check("(D) a rename into the folder does not warn (as the TS daemon behaves today)", d.r.warning === undefined, JSON.stringify(d.r.warning));
    c.eq("(D) and the diff still reports one changed file", d.r.filesChanged, 1);

    const e = await review("feat(judge): add under a prefix-sharing folder", addFile("my-mockups/z.png", "not-a-real-png\n"));
    c.check("(E) my-mockups/ is not under mockups/, so no warning", e.r.warning === undefined, JSON.stringify(e.r.warning));
    c.check("(E) and the diff shows the file", e.r.filesChanged === 1 && filesOf(e.r).some((f) => f.file === "my-mockups/z.png"), JSON.stringify(e.r.files));

    const f = await review("feat(judge): add a non-ascii mockup", addFile("mockups/café.html", "<html></html>\n"));
    c.check("(F) a non-ASCII added name raises the warning", typeof f.r.warning === "string" && /DENY-GLOB/.test(f.r.warning), JSON.stringify(f.r).slice(0, 300));
    c.check("(F) it names the real, unquoted path", String(f.r.warning).includes("mockups/café.html"), String(f.r.warning));
    c.check("(F) the diff carries the real path with status A", filesOf(f.r).some((x) => x.file === "mockups/café.html" && x.status === "A"), JSON.stringify(f.r.files));

    const events = (await mgr.orch.call("events_search", { kind: ["merge_request"] })).data.events ?? [];
    const evOf = (w) => events.filter((ev) => JSON.stringify(ev).includes(w.id));
    c.check("a merge_request event was recorded for the clean review (B) and carries no deniedAdds", evOf(b.w).length > 0 && evOf(b.w).every((ev) => ev.detail?.deniedAdds === undefined), JSON.stringify(evOf(b.w)).slice(0, 300));
    c.check("the event of (A) carries deniedAdds 1", evOf(a.w).some((ev) => ev.detail?.deniedAdds === 1), JSON.stringify(evOf(a.w)).slice(0, 300));
    c.check("the event of (F) carries deniedAdds 1", evOf(f.w).some((ev) => ev.detail?.deniedAdds === 1), JSON.stringify(evOf(f.w)).slice(0, 300));
    for (const [label, x] of [["C", cc], ["D", d], ["E", e]]) c.check(`the event of (${label}) carries no deniedAdds`, evOf(x.w).length > 0 && evOf(x.w).every((ev) => ev.detail?.deniedAdds === undefined), JSON.stringify(evOf(x.w)).slice(0, 300));
  }),
];
