// fs-git B1 round 28: two worker spawns into one repository cut their worktrees one after the other, never at once (TS test createworktree-repo-lock).
// The TS test calls createWorktree twice in process and reads the hook's wall-clock START/END stamps. The judge spawns two real workers at once; a post-checkout hook writes START and END lines
// around a wait for a release file (a stand-in for a slow checkout, the repository owner's own hook). The scenario releases it 2 s after the first START, and reads the ORDER of the lines, never a time.
// The 2 s is a window: an unlocked second cut must start inside it for the mutant to be seen, so the check depends on that cut starting within 2 s.
// TS's second half (the dependency install of both calls overlaps because the lock does not wrap it) needs the injected install seam and is not mapped.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { fixture, setCfg } from "../lib/fsgit.mjs";

const WINDOW_MS = 2000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOOK = (log, release) => `#!/bin/sh
BR=$(git rev-parse --abbrev-ref HEAD)
echo "START $BR" >> "${log}"
n=0
while [ ! -f "${release}" ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n+1)); done
echo "END $BR" >> "${log}"
`;

export default [
  S("two-worker-spawns-into-one-repository-cut-their-worktrees-one-after-the-other", "two workers spawned at once into one repository each run their checkout hook from its start to its end before the other one starts", ["worker_spawn"], async (c) => {
    const f = await fixture(c);
    c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const log = path.join(f.repo, ".git", "hook-order.log");
    const hook = path.join(f.repo, ".git", "hooks", "post-checkout");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    const release = path.join(f.repo, ".git", "hook-release");
    fs.writeFileSync(hook, HOOK(log.replaceAll("\\", "/"), release.replaceAll("\\", "/")), { mode: 0o755 });
    const spawns = [c.worker(f.mgr, { title: "feat(judge): spawn a" }), c.worker(f.mgr, { title: "feat(judge): spawn b" })];
    const eitherFails = Promise.race(spawns.map((p) => p.then(() => new Promise(() => {}))));
    await Promise.race([waitFor(() => fs.existsSync(log), { what: "the first checkout hook to start", timeoutMs: 60000 }), eitherFails]);
    await Promise.race([sleep(WINDOW_MS), eitherFails]);
    fs.writeFileSync(release, "");
    const [a, b] = await Promise.all(spawns);
    const lines = fs.readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
    const pairs = [];
    for (let i = 0; i + 1 < lines.length; i += 2) pairs.push([lines[i].split(" ")[0], lines[i + 1].split(" ")[0], lines[i].split(" ")[1] === lines[i + 1].split(" ")[1]]);
    c.eq("both workers were cut: the hook ran twice (START and END each)", lines.length, 4);
    c.eq("the hook's lines come as START, END of one branch, then START, END of the other, never interleaved", pairs, [["START", "END", true], ["START", "END", true]]);
    c.eq("the two cut branches are the two workers' own", [...new Set(lines.map((l) => l.split(" ")[1]))].sort(), [a.branch, b.branch].sort());
  }, { own: true }),
  S("a-workers-worktree-is-cut-in-a-sibling-of-the-daemon-home-never-inside-the-home-s-own-git-repository", "with the daemon home itself a git repository, a spawned worker's worktree lies under the home's sibling folder, outside the home, and git resolves no toplevel to the home from that folder", ["worker_spawn"], async (c) => {
    const f = await fixture(c);
    const home = c.daemon.loomHome;
    execFileSync("git", ["init", "-q"], { cwd: home, stdio: "ignore" });
    const w = await c.worker(f.mgr, { title: "feat(judge): cut beside the home" });
    const norm = (p) => path.resolve(p).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    const base = `${norm(home)}-worktrees`;
    const toplevel = (() => { try { return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: path.dirname(w.worktreePath), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } })();
    c.eq("(PLANTED git repository in the home) the worktree lies under the sibling folder named after the home and is not inside the home", [norm(w.worktreePath).startsWith(`${base}/`), norm(w.worktreePath).startsWith(`${norm(home)}/`)], [true, false]);
    c.eq("git resolves no toplevel to the home from the folder that holds the worktree", toplevel === null || norm(toplevel) !== norm(home), true);
    c.eq("the worktree is a live checkout of the worker's branch", [fs.existsSync(path.join(w.worktreePath, ".git")), w.branch.startsWith("loom/")], [true, true]);
  }, { own: true }),
];
