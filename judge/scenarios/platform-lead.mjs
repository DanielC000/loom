// The Platform Lead's loom-platform tools, checked against the REST view of the same state.
import { execFileSync } from "node:child_process";
import { own } from "../lib/runner.mjs";

const asList = (d) => (Array.isArray(d) ? d : d?.items ?? d?.rows ?? []);

export default [
  own("platform-lead-manages-projects-agents-and-cards", "the Platform Lead creates and edits projects, agents, cards, profiles and schedules over MCP and REST sees every change", ["loom-platform CRUD tools", "list_all_* reads", "A.6 #10 elevated tier"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = c.mcp(await c.session(home.agents[0].id, "platform"), "loom-platform");
    await lead.init();
    const call = async (tool, args) => { const r = await lead.call(tool, args); c.check(`${tool} succeeds`, !r.isError && !r.data?.error, JSON.stringify(r.data)?.slice(0, 250)); return r.data; };

    const repo = c.makeRepo();
    const proj = await call("project_create", { name: "plat-made", repoPath: repo });
    c.eq("REST lists the new project with its repo", (await c.api.get("/api/projects")).json.find((p) => p.id === proj.id)?.repoPath, repo);
    c.eq("project_get returns the board columns", (await call("project_get", { projectId: proj.id })).columns.map((x) => x.key).includes("review"), true);
    await call("project_update", { projectId: proj.id, name: "plat-renamed" });
    c.eq("a rename is visible over REST", (await c.api.get("/api/projects")).json.find((p) => p.id === proj.id)?.name, "plat-renamed");

    const agent = await call("agent_create", { projectId: proj.id, name: "plat-agent", startupPrompt: "hello" });
    c.eq("agent_get agrees with the created row", (await call("agent_get", { agentId: agent.id })).startupPrompt, "hello");
    await call("agent_update", { agentId: agent.id, name: "plat-agent-2" });
    c.eq("REST shows the renamed agent", (await c.api.get(`/api/projects/${proj.id}/agents`)).json.map((a) => a.name), ["plat-agent-2"]);

    const card = await call("project_task_create", { projectId: proj.id, title: "plat card", priority: "p1" });
    c.eq("REST sees the card with its priority", [(await c.api.get(`/api/tasks/${card.id}`)).json.title, (await c.api.get(`/api/tasks/${card.id}`)).json.priority], ["plat card", "p1"]);
    await call("project_task_update", { projectId: proj.id, taskId: card.id, columnKey: "review" });
    c.eq("a column move over MCP is visible over REST", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, "review");
    c.eq("project_task_get returns the card", (await call("project_task_get", { projectId: proj.id, taskId: card.id })).title, "plat card");
    c.check("list_all_tasks includes it", JSON.stringify(await call("list_all_tasks", { projectId: proj.id })).includes(card.id));

    const profile = await call("profile_create", { profile: { name: c.uniq("plat-profile"), role: "worker", description: "made by the lead" } });
    c.eq("profile_get returns it", (await call("profile_get", { profileId: profile.id })).description, "made by the lead");
    await call("profile_update", { profileId: profile.id, patch: { description: "edited" } });
    c.eq("REST sees the edit", (await c.api.get(`/api/profiles/${profile.id}`)).json.description, "edited");

    const sched = await call("schedule_create", { agentId: agent.id, cron: "0 3 * * *", prompt: "nightly", enabled: false, name: "judge-nightly" });
    c.check("REST lists the schedule", (await c.api.get("/api/schedules")).json.some((s) => s.id === sched.id));
    c.eq("schedule_get agrees on the cron", (await call("schedule_get", { scheduleId: sched.id })).cron, "0 3 * * *");
    await call("schedule_delete", { scheduleId: sched.id });
    c.check("a deleted schedule is gone from REST", !(await c.api.get("/api/schedules")).json.some((s) => s.id === sched.id));

    const projects = asList(await call("list_all_projects", {}));
    const restIds = (await c.api.get("/api/projects")).json.map((p) => p.id).sort();
    c.eq("list_all_projects is the REST list plus only the reserved home project", projects.filter((p) => !p.reserved).map((p) => p.id).sort(), restIds);
    c.eq("and exactly one project is reserved", projects.filter((p) => p.reserved).length, 1);
    c.check("list_all_agents includes the new agent", JSON.stringify(await call("list_all_agents", {})).includes(agent.id));
    c.check("list_all_profiles includes the new profile", JSON.stringify(await call("list_all_profiles", {})).includes(profile.id));
    c.check("list_all_sessions includes the Lead's own session", asList(await call("list_all_sessions", {})).length >= 1);
    c.check("template_list is non-empty", asList(await call("template_list", {})).length >= 1);
    c.eq("platform_config_get is the same document as REST", await call("platform_config_get", {}), (await c.api.get("/api/platform/config")).json);

    await call("profile_delete", { profileId: profile.id });
    c.status("the deleted profile is gone over REST", await c.api.get(`/api/profiles/${profile.id}`), 404);
    await call("agent_delete", { agentId: agent.id });
    c.eq("and the deleted agent", (await c.api.get(`/api/projects/${proj.id}/agents`)).json, []);
  }),

  own("platform-git-checkout-refuses-unsafe-names", "the Platform Lead's git_checkout refuses option-like, reflog and ref-path branch names itself and leaves HEAD where it was", ["git_checkout", "A.6 #8 canonical git isolation"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = c.mcp(await c.session(home.agents[0].id, "platform"), "loom-platform");
    await lead.init();
    const repo = c.makeRepo();
    const proj = (await lead.call("project_create", { name: "plat-git", repoPath: repo })).data;
    const head = () => execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const original = head();
    for (const [branch, why] of [["-x", /starts with "-"/], ["x@{1}", /contains "@\{"/], ["refs/heads/x", /starts with "refs\/"/]]) {
      const r = (await lead.call("git_checkout", { projectId: proj.id, branch })).data;
      c.check(`${JSON.stringify(branch)} is refused with a reason`, r.ok === false && why.test(r.error ?? ""), JSON.stringify(r));
    }
    c.eq("no refusal moved HEAD", head(), original);
    const ok = (await lead.call("git_checkout", { projectId: proj.id, branch: original })).data;
    c.check("the branch that is already checked out is not refused on safe-name grounds", !/starts with|contains/.test(ok.error ?? ""), JSON.stringify(ok));
  }),
];
