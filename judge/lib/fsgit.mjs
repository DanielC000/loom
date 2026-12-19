// Shared helpers of the fs-git B1 scenarios (scenarios/b1-fsgit-r1-*.mjs): a project on a repo with chosen files, workers that
// commit, a marker-writing gate command, and canonical-repo git calls.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir } from "./daemon.mjs";
import { soloVerdictOfOp } from "./verdict-of-op.mjs";

const ID = ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false"];
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** A canonical-repo call the daemon's own git work can race for the index lock is retried while that lock is what failed it. */
export function git(cwd, ...a) {
  for (let attempt = 0; ; attempt++) {
    try { return execFileSync("git", [...ID, ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
    catch (e) { if (attempt >= 20 || !/index\.lock/.test(String(e.stderr ?? ""))) throw e; sleep(250); }
  }
}
export const gitOk = (cwd, ...a) => { try { execFileSync("git", [...ID, ...a], { cwd, stdio: "ignore" }); return true; } catch { return false; } };
/** Gives `repo` a resolvable origin/HEAD (an origin remote naming itself and a symbolic ref to its current branch), without which the boot's branch-ref sweep (Pass C) is inert and reclaims no merged loom/* branch. */
export function withMainlineRef(repo) {
  const branch = git(repo, "symbolic-ref", "--short", "HEAD");
  git(repo, "remote", "add", "origin", repo);
  git(repo, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
}
/** Primary e4ed4874f: the boot GC keeps a stopped worker's worktree while its card is open, so a fixture that expects a reclaim moves the card to done first. */
export const finishCards = async (c, ws) => { for (const w of ws) c.status("(setup) a stopped worker's card is moved to done, so the boot GC may reclaim its worktree", await c.api.post(`/api/tasks/${w.task.id}`, { columnKey: "done" }), 200); };

export const read = (p) => fs.readFileSync(p, "utf8").replaceAll("\r\n", "\n");
export const setCfg = (c, p, o) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: o });

/** A gate command that records that it ran: the returned `ran()` is true once the command wrote its marker. */
export function markerGate(c) {
  const dir = tempDir("ljm-");
  c._cleanup.push(dir);
  const marker = path.join(dir, "ran.txt").replaceAll("\\", "/");
  return { command: `node -e "require('fs').writeFileSync('${marker}','1')"`, ran: () => fs.existsSync(marker), reset: () => fs.rmSync(marker, { force: true }) };
}

const HOLD_SCRIPT = `const fs=require("fs"),p=require("path");const d=process.argv[2];fs.appendFileSync(p.join(d,"runs"),"x");const t=Date.now();while(!fs.existsSync(p.join(d,"release"))&&Date.now()-t<120000)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);`;

/** A gate command that records each run and holds until released: `runs()` counts the runs begun, `release()` lets every held and later run finish. */
export function holdGate(c) {
  const dir = tempDir("ljh-");
  c._cleanup.push(dir);
  const d = dir.replaceAll("\\", "/");
  fs.writeFileSync(path.join(dir, "hold.cjs"), HOLD_SCRIPT);
  return { command: `node "${d}/hold.cjs" "${d}"`, runs: () => (fs.existsSync(path.join(dir, "runs")) ? fs.readFileSync(path.join(dir, "runs"), "utf8").length : 0), release: () => fs.writeFileSync(path.join(dir, "release"), "") };
}

/** A manager on a project whose repo holds `files` (committed before any worker is cut) and whose gate writes a marker. */
export async function fixture(c, files = { "shared.txt": "orig\n", "unrelated.txt": "orig-unrelated\n" }, { gate = true } = {}) {
  const repo = c.makeRepo();
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); }
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "chore(judge): fixture files");
  const p = await c.project(undefined, { repoPath: repo });
  const mgr = await c.manager(p);
  const g = markerGate(c);
  if (gate) await setCfg(c, p, { gateCommand: g.command });
  return { repo, p, mgr, gate: g };
}

/** A worker that has committed `files` on its branch and reported done. */
export async function doneWorker(c, mgr, files, title = "feat(judge): fsgit worker") {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(w.worktreePath, f)), { recursive: true }); c.commitIn(w.worktreePath, f, t, title); }
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  return w;
}

/** The confirm's result from the REST merge route, which waits by op id inside the daemon: it never goes pending, and carries no MCP-only field (freshMint, servedFromCache, supersededBy, cachedVerdict*, currentIdentity, note). */
export const confirm = (mgr, w) => soloVerdictOfOp(mgr.api, w.id);
/** The same confirm through the MCP tool, for a call that asserts an MCP-only field. One call: a pending answer is rebuilt from the settle note, which carries only `merged`. */
export const confirmMcp = async (mgr, w) => {
  const r = await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id });
  if (r.data == null) throw new Error(`worker_merge_confirm returned no data: HTTP ${r.status} ${JSON.stringify(r.raw).slice(0, 300)}`);
  return r.data;
};
export const events = async (c, mgr, kind) => ((await c.api.get(`/api/orchestration/events?managerId=${mgr.sess.id}`)).json ?? []).filter((e) => e.kind === kind);
export const forWorker = async (c, mgr, kind, w) => (await events(c, mgr, kind)).filter((e) => e.workerSessionId === w.id || e.detail?.workerSessionId === w.id);

/** Lands `branch` on the canonical checkout the way a person would (a squash commit carrying the worker-branch trailer) and returns that commit's sha. */
export function landByHand(repo, branch, subject, { trailer = true } = {}) {
  git(repo, "merge", "--squash", branch);
  git(repo, "commit", "-q", "-m", subject, ...(trailer ? ["-m", `Loom-Worker-Branch: ${branch}`] : []));
  return git(repo, "rev-parse", "HEAD");
}

/** A worker spawned with NO card (worker_spawn without a taskId) that has committed `files` and reported done. */
export async function tasklessWorker(c, mgr, files, { title = "feat(judge): taskless worker", edit } = {}) {
  const agent = await c.agent(mgr.p.id, c.uniq("w"));
  const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, kickoffPrompt: "judge kickoff" });
  if (spawn.isError || !spawn.data?.workerSessionId) throw new Error(`taskless worker_spawn failed: ${JSON.stringify(spawn.data)}`);
  const { workerSessionId: id, worktreePath, branch } = spawn.data;
  await c.idle(id);
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(worktreePath, f)), { recursive: true }); c.commitIn(worktreePath, f, t, title); }
  if (edit) edit(worktreePath);
  const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration");
  await m.init();
  await m.call("worker_report", { status: "done", summary: "s" });
  return { id, task: null, worktreePath, branch, spawn: spawn.data };
}

/** A fixture whose first landing has established trust on the main branch, so the manager can create and switch branches. */
export async function trustedFixture(c) {
  const f = await fixture(c);
  const w = await doneWorker(c, f.mgr, { "shared.txt": "worker-version\n" });
  c.eq("setup: the seeding landing merges", (await confirm(f.mgr, w)).merged, true);
  const head = () => git(f.repo, "symbolic-ref", "HEAD").replace(/^refs\/heads\//, "");
  const main = head();
  const call = async (args) => (await f.mgr.orch.call("project_checkout_branch", args)).data;
  /** Create `name` through the tool (so it earns its own trust record) and switch back to main. */
  const made = async (name) => {
    const r = await call({ branch: name, create: true });
    c.eq(`setup: ${name} is created and checked out`, [r.ok, r.created, head()], [true, true, name]);
    const back = await call({ branch: main });
    c.eq(`setup: back on ${main}`, [back.ok, head()], [true, main]);
    c.eq(`setup: the switch back answers ${main} at its checked-out tip, with ${name} as the previous branch`, [back.noop, back.branch, back.sha, back.previousBranch], [false, main, git(f.repo, "rev-parse", "HEAD"), name]);
  };
  return { ...f, main, call, made, head };
}

const GATE_SCRIPT = `const fs=require("fs"),cp=require("child_process");
const dir=process.argv[2];
const n=(fs.existsSync(dir+"/n")?+fs.readFileSync(dir+"/n","utf8"):0)+1;
fs.writeFileSync(dir+"/n",String(n));
const all=JSON.parse(fs.readFileSync(dir+"/plan.json","utf8"));
const plan=all[Math.min(n,all.length)-1]||{};
const v={};
const g=(a)=>cp.execFileSync("git",["-c","user.email=judge@loom.test","-c","user.name=judge","-c","commit.gpgsign=false",...a.map((x)=>x.replace(/\\$(\\w+)/g,(m,k)=>v[k]??m))],{stdio:"ignore"});
for(const s of plan.steps||[]){
  if(s.save){v[s.save[0]]=cp.execFileSync("git",s.save.slice(1),{encoding:"utf8"}).trim();fs.writeFileSync(dir+"/saved-"+s.save[0],v[s.save[0]]);}
  else if(s.write)fs.writeFileSync(s.write[0],s.write[1]);
  else g(s.git);
}
if(plan.say)console.log(plan.say);
if(plan.exitUnless&&!fs.existsSync(plan.exitUnless))process.exit(1);
if(plan.exitIf&&fs.existsSync(plan.exitIf))process.exit(1);
process.exit(plan.exit||0);
`;

/**
 * A gate command whose n-th run performs `plan[n-1]` (the last entry repeats) inside the directory it runs in, then exits with `exit`:
 * steps are `{git:[args]}` (`$name` is replaced by a sha saved earlier), `{save:[name, ...gitArgs]}` (keeps that git command's output, and records it for `saved(name)`), `{write:[file,text]}`; a run exits 1 when `exitUnless` (a path) is missing or `exitIf` exists, else with `exit`. A gate step's path is relative to the directory it runs in; `process.argv[2]` is the plan directory.
 * `plan()` replaces the plan, `reset()` makes the next run the first again, `runs()` is how many times the gate ran, `saved(name)` what the last `save` step of that name recorded (null when none ran).
 */
export function scriptGate(c) {
  const dir = tempDir("ljs-");
  c._cleanup.push(dir);
  const d = dir.replaceAll("\\", "/");
  fs.writeFileSync(path.join(dir, "gate.cjs"), GATE_SCRIPT);
  const api = {
    dir: d,
    command: `node "${d}/gate.cjs" "${d}"`,
    plan: (p) => fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(p)),
    reset: () => fs.rmSync(path.join(dir, "n"), { force: true }),
    runs: () => (fs.existsSync(path.join(dir, "n")) ? Number(fs.readFileSync(path.join(dir, "n"), "utf8")) : 0),
    saved: (name) => (fs.existsSync(path.join(dir, `saved-${name}`)) ? fs.readFileSync(path.join(dir, `saved-${name}`), "utf8") : null),
    install: (p) => setCfg(c, p, { gateCommand: api.command }),
  };
  api.plan([{}]);
  return api;
}
