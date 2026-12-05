// B1 MCP round 3: worker_merge's review step scoped by pathGlob and files (TS test merge-path-glob-boundary).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString();
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const norm = (p) => String(p).replace(/\\/g, "/");

export default [
  S("mcp-merge-review-pathglob-crosses-directories-for-a-bare-star-and-hints-on-a-miss", "worker_merge's review scoped by a bare leading-star pathGlob matches a nested file and its patch, a zero-match glob answers with a hint naming the pattern and every changed file, a slash-containing glob stays literal, a double-star glob matches, and a files miss carries no hint", ["worker_merge"], async (c) => {
    const repo = c.makeRepo();
    const mgr = await c.manager(await c.project(undefined, { repoPath: repo }));
    const w = await c.worker(mgr, { title: "feat(judge): nested and root change" });
    await c.idle(w.id);
    fs.mkdirSync(path.join(w.worktreePath, "packages", "daemon", "src", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(w.worktreePath, "packages", "daemon", "src", "sessions", "service.ts"), "nested change\n");
    fs.writeFileSync(path.join(w.worktreePath, "root.txt"), "root change\n");
    gitIn(w.worktreePath, "add", "-A");
    gitIn(w.worktreePath, "commit", "-q", "-m", "feat(judge): nested and root change");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    const review = async (args) => (await mgr.orch.call("worker_merge", { workerSessionId: w.id, ...args })).data;
    const filesOf = (r) => (Array.isArray(r.files) ? r.files : []);
    const isService = (f) => norm(f.file).endsWith("packages/daemon/src/sessions/service.ts");

    const bare = await review({ fullDiff: true, pathGlob: "*service.ts" });
    c.check("(A) the review is an answer, not an error", !errOf(bare), JSON.stringify(bare).slice(0, 300));
    c.check("(A) a bare *service.ts matches the one nested file", bare.filesChanged === 1 && filesOf(bare).length === 1 && isService(filesOf(bare)[0]), JSON.stringify(bare.files));
    c.check("(A) the patch holds that file's change and not the root file's", typeof bare.patch === "string" && bare.patch.includes("nested change") && !bare.patch.includes("root change"), String(bare.patch).slice(0, 200));
    c.check("(A) a real match carries no hint", bare.hint === undefined, JSON.stringify(bare.hint));

    const miss = await review({ fullDiff: true, pathGlob: "*nonexistent-suffix-xyz.ts" });
    c.check("(B) a zero-match glob answers filesChanged 0 with no files and no error", !errOf(miss) && miss.filesChanged === 0 && filesOf(miss).length === 0, JSON.stringify(miss).slice(0, 300));
    c.check("(B) its hint names the pattern", typeof miss.hint === "string" && miss.hint.includes("*nonexistent-suffix-xyz.ts"), JSON.stringify(miss.hint));
    c.check("(B) its hint lists both really-changed files", String(miss.hint).includes("service.ts") && String(miss.hint).includes("root.txt"), JSON.stringify(miss.hint));

    const slash = await review({ fullDiff: true, pathGlob: "packages/daemon/*.ts" });
    c.check("(C) a glob with a slash and no double star does not cross into sessions/", !errOf(slash) && slash.filesChanged === 0 && filesOf(slash).length === 0, JSON.stringify(slash).slice(0, 300));
    c.check("(C) and its zero-match still carries a hint", typeof slash.hint === "string" && slash.hint.length > 0, JSON.stringify(slash.hint));
    const spelled = await review({ fullDiff: true, pathGlob: "packages/daemon/src/sessions/*.ts" });
    c.check("(C) the same glob with the directory spelled out matches the nested file", spelled.filesChanged === 1 && filesOf(spelled).length === 1 && isService(filesOf(spelled)[0]), JSON.stringify(spelled.files));

    const dbl = await review({ fullDiff: true, pathGlob: "**/service.ts" });
    c.check("(D) a double-star glob matches the nested file", dbl.filesChanged === 1 && filesOf(dbl).length === 1 && isService(filesOf(dbl)[0]), JSON.stringify(dbl.files));
    c.check("(D) with no hint", dbl.hint === undefined, JSON.stringify(dbl.hint));

    const fm = await review({ fullDiff: true, files: ["nonexistent-file.xyz"] });
    c.check("(E) a files miss answers filesChanged 0 with no files, no error and an empty patch", !errOf(fm) && fm.filesChanged === 0 && filesOf(fm).length === 0 && fm.patch === "", JSON.stringify(fm).slice(0, 300));
    c.check("(E) and carries no hint (only a pathGlob gets one)", fm.hint === undefined, JSON.stringify(fm.hint));
    await mgr.orch.call("worker_stop", { workerSessionId: w.id });
  }),
];
