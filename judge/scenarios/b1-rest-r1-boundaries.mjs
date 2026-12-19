// B1 REST round 1: refusals at structural boundaries (TS tests gateway-reserved-home-git-refusal, shell-terminal-rest-refusal, workspace-auditor-role).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Feed } from "../lib/feed.mjs";
import { wsProtocols, waitFor } from "../lib/client.mjs";
import { startRemote } from "../lib/remote.mjs";
import { own, S } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  own("rest-git-writes-refuse-the-operational-home-and-leave-it-alone", "the human git routes (checkout, branch, commit, push) refuse a project whose repo is Loom's own data directory or lives inside a git repo rooted there, naming the operational home, creating no branch, staging nothing and keeping HEAD, while an ordinary project's writes work", ["POST /api/projects/:id/git/checkout", "POST /api/projects/:id/git/branch", "POST /api/projects/:id/git/commit", "POST /api/projects/:id/git/push"], async (c) => {
    const home = c.daemon.loomHome;
    git(home, "init", "-q");
    git(home, "checkout", "-q", "-b", "main");
    git(home, "commit", "-q", "--allow-empty", "-m", "seed");
    const sub = path.join(home, "judge-sub");
    fs.mkdirSync(sub, { recursive: true });
    const head = git(home, "rev-parse", "HEAD").trim();
    const branches = git(home, "branch", "--list").trim();
    const made = await c.api.post("/api/projects", { name: c.uniq("inside-home"), repoPath: sub });
    c.check("a project whose repo path sits inside a git repo rooted at the data directory can be registered (the guard is on the writes)", made.status === 201, `${made.status} ${made.text.slice(0, 200)}`);
    const p = made.json;
    const wrote = path.join(home, "judge-sub", "should-never-land.txt");
    fs.writeFileSync(wrote, "never committed\n");
    const calls = [
      ["checkout", { branch: "main" }], ["branch", { name: "pwned-branch" }], ["commit", { message: "should never land" }], ["push", {}],
    ];
    for (const [route, body] of calls) {
      const r = await c.api.post(`/api/projects/${p.id}/git/${route}`, body);
      c.check(`${route} is refused with ok:false naming the operational home`, r.json?.ok === false && /operational home directory/i.test(errOf(r.json)), `${r.status} ${r.text.slice(0, 240)}`);
    }
    c.eq("no branch was created", git(home, "branch", "--list").trim(), branches);
    c.eq("HEAD is unchanged", git(home, "rev-parse", "HEAD").trim(), head);
    c.check("and the new file sits untracked, never staged", git(home, "status", "--porcelain").includes("?? judge-sub/"), git(home, "status", "--porcelain"));

    const repo = c.makeRepo();
    git(repo, "config", "user.email", "judge@loom.test");
    git(repo, "config", "user.name", "judge");
    const base = git(repo, "branch", "--show-current").trim();
    const ordinary = await c.project(undefined, { repoPath: repo });
    const ob = await c.api.post(`/api/projects/${ordinary.id}/git/branch`, { name: "feature" });
    c.eq("an ordinary project's branch is created (the control)", [ob.json?.ok, ob.json?.branch], [true, "feature"]);
    const oco = await c.api.post(`/api/projects/${ordinary.id}/git/checkout`, { branch: base });
    c.eq("its checkout works", [oco.json?.ok, oco.json?.branch], [true, base]);
    fs.writeFileSync(path.join(repo, "ok.txt"), "fine\n");
    const oc = await c.api.post(`/api/projects/${ordinary.id}/git/commit`, { message: "an ordinary commit" });
    c.check("its commit lands", oc.json?.ok === true && typeof oc.json?.hash === "string", oc.text.slice(0, 200));
    c.eq("and is in its log", git(repo, "log", "-1", "--pretty=%s").trim(), "an ordinary commit");

    const rawMade = await c.api.post("/api/projects", { name: c.uniq("is-home"), repoPath: home });
    c.check("a project whose repo path IS the data directory can be registered too", rawMade.status === 201, `${rawMade.status} ${rawMade.text.slice(0, 200)}`);
    fs.rmSync(path.join(home, ".git"), { recursive: true, force: true });
    for (const [route, body] of calls) {
      const r = await c.api.post(`/api/projects/${rawMade.json.id}/git/${route}`, body);
      c.check(`${route} on it is refused naming the operational home by the path alone, with no repository behind it to find`, r.json?.ok === false && /operational home directory/i.test(errOf(r.json)), `${r.status} ${r.text.slice(0, 240)}`);
    }
    c.check("and none of them created a repository there", !fs.existsSync(path.join(home, ".git")));
  }),

  own("rest-session-input-and-stop-refuse-a-host-shell-and-a-token-cannot-delete-one", "POST /api/sessions/:id/input and /stop on a host shell's id answer 409 on the loopback surface and for a remote token and change nothing, a remote token's DELETE /api/terminals/:id is refused 403, and the loopback DELETE ends the shell", ["POST /api/sessions/:id/input", "POST /api/sessions/:id/stop", "DELETE /api/terminals/:id", "POST /api/terminals"], async (c) => {
    const r = await startRemote(c);
    const p = await c.project();
    const made = await c.api.post("/api/terminals", { projectId: p.id, label: "judge shell" });
    c.status("a shell is started", made, 201);
    const id = made.json.id;
    c.onDone(async () => { await c.api.del(`/api/terminals/${id}`); });
    const out = await new Feed(`${c.daemon.wsBase}/ws/term/${id}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => out.close());
    const seen = (needle) => out.frames.some((x) => typeof x?.binary === "string" && x.binary.includes(needle));
    const ctl = c.uniq("ctl").replaceAll("-", "");
    out.send({ type: "stdin", data: `echo ${ctl}ok\r` });
    await waitFor(() => seen(`${ctl}ok`), { what: "the shell echoing the control marker", timeoutMs: 20000 });
    c.check("a viewer's own stdin reaches the shell (the control for the absence below)", seen(`${ctl}ok`));

    const pwn = c.uniq("pwn").replaceAll("-", "");
    const alive = async () => ((await c.api.get("/api/terminals")).json ?? []).some((t) => t.id === id);
    c.eq("loopback input on a shell id is refused 409", (await c.api.post(`/api/sessions/${id}/input`, { text: `echo ${pwn}` })).status, 409);
    c.eq("loopback stop on a shell id is refused 409", (await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" })).status, 409);
    const rIn = await r.req(`/api/sessions/${id}/input`, { method: "POST", body: { text: `echo ${pwn}` } });
    c.eq("a remote token's input is refused 409", rIn.status, 409);
    const rStop = await r.req(`/api/sessions/${id}/stop`, { method: "POST", body: { mode: "hard" } });
    c.eq("a remote token's stop is refused 409", rStop.status, 409);
    const after = c.uniq("after").replaceAll("-", "");
    out.send({ type: "stdin", data: `echo ${after}ok\r` });
    await waitFor(() => seen(`${after}ok`), { what: "the shell still answering after the refusals", timeoutMs: 20000 });
    c.check("the shell is alive and answered a later command", (await alive()) && seen(`${after}ok`));
    c.check("nothing the refused calls carried reached it", !seen(pwn), "the refused input was typed into the shell");
    const control = await c.api.post("/api/sessions/no-such-session/input", { text: "hello" });
    c.eq("an id that is no shell is not a 409 (the control)", [control.status, control.json?.reason], [200, "session-dead"]);
    c.eq("and the stop of an id that is no shell is a 200 too (the stop control)", (await c.api.post("/api/sessions/no-such-session/stop", { mode: "hard" })).status, 200);
    const rControl = await r.req("/api/sessions/no-such-session/input", { method: "POST", body: { text: "hello" } });
    c.eq("for a remote token too, an id that is no shell is not a 409 (the control for the remote refusal)", [rControl.status, rControl.json?.reason], [200, "session-dead"]);
    c.eq("and a remote token's stop of an id that is no shell is a 200", (await r.req("/api/sessions/no-such-session/stop", { method: "POST", body: { mode: "hard" } })).status, 200);

    const rDel = await r.req(`/api/terminals/${id}`, { method: "DELETE" });
    c.eq("a remote token cannot delete the shell", rDel.status, 403);
    c.check("it is still listed", await alive());
    c.status("the loopback delete ends it", await c.api.del(`/api/terminals/${id}`), 200);
    const gone = await waitFor(async () => !(await alive()), { what: "the deleted shell leaving the list", timeoutMs: 10000 }).catch(() => false);
    c.eq("and it leaves the list", gone, true);
  }),

  own("rest-profile-roles-workspace-auditor-and-auditor-are-not-mintable", "a REST profile with role workspace-auditor or auditor is refused 400 while manager, worker, platform, setup and a null role are accepted, and the Setup Assistant's profile_create refuses workspace-auditor, auditor, platform and setup but allows manager and worker", ["POST /api/profiles", "profile_create"], async (c) => {
    const mk = (role) => c.api.post("/api/profiles", { name: c.uniq("role"), ...(role === undefined ? {} : { role }) });
    for (const role of ["workspace-auditor", "auditor"]) {
      const r = await mk(role);
      c.check(`REST refuses role ${role}`, r.status === 400 && errOf(r.json).includes("role") && errOf(r.json).includes(role),`${r.status} ${r.text.slice(0, 200)}`);
    }
    for (const role of ["manager", "worker", "platform", "setup", null]) c.status(`REST accepts role ${JSON.stringify(role)}`, await mk(role), 201);
    const S1 = await setup(c);
    const before = (await c.api.get("/api/profiles")).json.length;
    for (const role of ["workspace-auditor", "auditor", "platform", "setup"]) {
      const r = await S1.call("profile_create", { profile: { name: c.uniq("setup-role"), role } });
      c.check(`the Setup Assistant's profile_create refuses role ${role}`, (!!errOf(r) || r.ok === false) && JSON.stringify(r).includes(role), JSON.stringify(r).slice(0, 240));
    }
    c.eq("and the refused calls created no profile", (await c.api.get("/api/profiles")).json.length, before);
    for (const role of ["manager", "worker"]) {
      const r = await S1.call("profile_create", { profile: { name: c.uniq("setup-ok"), role } });
      c.check(`the Setup Assistant's profile_create allows role ${role}`, !errOf(r) && r.ok !== false, JSON.stringify(r).slice(0, 240));
    }
    c.eq("and those two created their profiles", (await c.api.get("/api/profiles")).json.length, before + 2);
    const nullRole = await S1.call("profile_create", { profile: { name: c.uniq("setup-null"), role: null } });
    c.check("the Setup Assistant's profile_create allows a null role", !errOf(nullRole) && nullRole.ok !== false, JSON.stringify(nullRole).slice(0, 240));
  }),

  own("rest-the-clone-guard-refuses-a-platform-or-auditor-rig-and-no-other-role", "the Platform Lead's agent_clone refuses an agent whose rig has the platform role or the auditor role (the seeded Platform-audit rig) naming the role, and clones one whose rig has the workspace-auditor, setup, manager or worker role or none (the elevated-role rigs into the workspace home, where they may live), so the Workspace Auditor rig is not one of the elevated ones", ["agent_clone", "POST /api/agents/:id", "POST /api/profiles"], async (c) => {
    const L = await lead(c);
    const from = await c.project();
    const into = await c.project();
    const rigs = (await c.api.get("/api/profiles")).json;
    const seeded = (name) => rigs.find((x) => x.name === name);
    const made = async (role) => (await c.api.post("/api/profiles", { name: c.uniq(`rig-${role}`), role })).json;
    const home = L.homeProjectId;
    const cases = [
      ["workspace-auditor (the seeded Workspace Auditor rig)", seeded("Workspace Auditor"), home],
      ["auditor (the seeded Platform-audit rig)", seeded("Platform-audit"), null],
      ["platform", await made("platform"), null],
      ["setup", await made("setup"), home],
      ["manager", await made("manager"), into.id],
      ["worker", await made("worker"), into.id],
      ["no role", await made(null), into.id],
    ];
    for (const [label, rig, cloneInto] of cases) {
      c.check(`${label}: the rig exists`, typeof rig?.id === "string", JSON.stringify(rig).slice(0, 200));
      const source = await c.agent(from.id);
      c.status(`${label}: the rig is bound to an agent by the human`, await c.api.post(`/api/agents/${source.id}`, { profileId: rig.id }), 200);
      const target = cloneInto ?? into.id;
      const count = async () => (await c.api.get(`/api/projects/${target}/agents`)).json.length;
      const before = await count();
      const r = await L.call("agent_clone", { sourceAgentId: source.id, targetProjectId: target, nameOverride: c.uniq("clone") });
      const after = await count();
      if (cloneInto) c.check(`${label}: the agent is cloned with its rig`, r.projectId === target && r.profileId === rig.id && after === before + 1, JSON.stringify(r).slice(0, 300));
      else c.check(`${label}: the clone is refused naming the role and nothing is cloned`, /cannot clone agent/.test(errOf(r)) && errOf(r).includes(`"${rig.role}"`) && after === before, `${JSON.stringify(r).slice(0, 240)} ${before}/${after}`);
    }
  }, { own: true, env: { LOOM_DEV: "1" } }),

  S("rest-a-profile-spawn-never-confers-the-workspace-auditor-role", "the seeded Workspace Auditor profile can be bound to an agent over REST, but the session a default spawn of that agent starts is a plain one: no role, none of the loom-user-audit surface, the same MCP mounts as an unprofiled agent, while a worker-role profile's session keeps its role", ["GET /api/profiles", "POST /api/agents/:id", "POST /api/agents/:id/sessions"], async (c) => {
    const p = await c.project();
    const wa = (await c.api.get("/api/profiles")).json.find((x) => x.name === "Workspace Auditor");
    c.eq("precondition: the seeded Workspace Auditor profile carries the workspace-auditor role", wa?.role, "workspace-auditor");
    const worker = await c.api.post("/api/profiles", { name: c.uniq("wk"), role: "worker" });
    c.status("a worker-role profile is created for the control", worker, 201);
    const spawn = async (profileId) => {
      const agent = await c.agent(p.id);
      if (profileId) c.status(`profile ${profileId.slice(0, 8)} is bound to the agent`, await c.api.post(`/api/agents/${agent.id}`, { profileId }), 200);
      const r = await c.api.post(`/api/agents/${agent.id}/sessions`, {});
      c.check("a default spawn of the agent starts", r.status === 200 || r.status === 201, `${r.status} ${r.text.slice(0, 200)}`);
      const boot = await waitFor(() => c.bootOf(r.json.id), { what: `session ${r.json.id} engine booted` });
      return { row: await c.sessionRow(r.json.id), mounts: Object.keys(boot.mcpServers).sort() };
    };
    const plain = await spawn(null);
    const audited = await spawn(wa.id);
    c.eq("the session of the Workspace Auditor profile has no role", audited.row?.role ?? null, null);
    c.check("and none of the loom-user-audit surface", !audited.mounts.some((m) => /user-audit/.test(m)), audited.mounts.join(","));
    c.eq("and exactly the MCP mounts an unprofiled agent's session has", audited.mounts, plain.mounts);
    const wk = await spawn(worker.json.id);
    c.eq("control: a worker-role profile's session keeps its role", wk.row?.role, "worker");
    c.check("and its MCP mounts are not a plain session's: the role reached the spawn, not only the row", JSON.stringify(wk.mounts) !== JSON.stringify(plain.mounts), `${wk.mounts.join(",")} vs ${plain.mounts.join(",")}`);
  }),

  S("rest-the-seeded-profiles-gate-the-platform-auditor-on-dev-mode-only", "without LOOM_DEV the profile list holds the Workspace Auditor and the Platform-lead rigs and not the Platform-audit one", ["GET /api/profiles"], async (c) => {
    const names = (await c.api.get("/api/profiles")).json.map((x) => x.name);
    c.check("the Workspace Auditor profile is seeded for every install", names.includes("Workspace Auditor"));
    c.check("the Platform-lead profile is seeded for every install", names.includes("Platform-lead"));
    c.check("the Platform-audit profile is not seeded without dev mode", !names.includes("Platform-audit"), names.join(","));
  }),

  S("rest-the-seeded-profiles-include-the-platform-auditor-under-dev-mode", "with LOOM_DEV=1 the profile list holds the Workspace Auditor, Platform-lead and Platform-audit rigs", ["GET /api/profiles"], async (c) => {
    const names = (await c.api.get("/api/profiles")).json.map((x) => x.name);
    for (const n of ["Workspace Auditor", "Platform-lead", "Platform-audit"]) c.check(`${n} is seeded under dev mode`, names.includes(n), names.join(","));
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
