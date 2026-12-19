// The main REST read shapes, pinned in full: one project's own reads on the shared daemon, the global reads on a fresh daemon whose only state is the seeded workspace.
import { S, own } from "../lib/runner.mjs";
import { pinGet } from "../lib/contract.mjs";

const SESSION_NOISE = ["ctxInputTokens", "ctxTurns", "turnSeq", "lastActivity", "model", "gen", "ctxPct", "busy", "reachedReadyAt", "engineSessionId", "pid"];

export default [
  S("contract-rest-project-reads", "one project's REST reads (board, tasks, a task, agents, memory, config history, merge gate, git log, an agent's sessions, a session transcript) answer with their full pinned shapes", ["GET /api/projects/:id/board", "GET /api/projects/:id/tasks", "GET /api/tasks/:id", "GET /api/projects/:id/agents", "GET /api/projects/:id/memory", "GET /api/projects/:id/config/history", "GET /api/projects/:id/merge-gate/status", "GET /api/projects/:id/git/log", "GET /api/agents/:id/sessions", "GET /api/sessions/:id/transcript"], async (c) => {
    const p = await c.project("Contract REST Project");
    const agent = await c.agent(p.id, "Contract REST Agent");
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): rest card", body: "rest body", priority: "p1" })).json;
    await c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { maxConcurrentWorkers: 2 } });
    const sess = await c.session(agent.id);
    await pinGet(c, "board", `/api/projects/${p.id}/board`);
    await pinGet(c, "tasks", `/api/projects/${p.id}/tasks`);
    await pinGet(c, "task", `/api/tasks/${task.id}`);
    await pinGet(c, "agents", `/api/projects/${p.id}/agents`);
    await pinGet(c, "memory", `/api/projects/${p.id}/memory`);
    await pinGet(c, "config-history", `/api/projects/${p.id}/config/history`);
    await pinGet(c, "merge-gate-status", `/api/projects/${p.id}/merge-gate/status`);
    await pinGet(c, "git-log", `/api/projects/${p.id}/git/log`, { drop: ["author", "authorEmail", "date", "email", "name"] });
    await pinGet(c, "agent-sessions", `/api/agents/${agent.id}/sessions`, { drop: SESSION_NOISE });
    await pinGet(c, "session-transcript", `/api/sessions/${sess.id}/transcript`);
  }),

  own("contract-rest-global-reads", "the workspace-wide REST reads (projects, profiles, skills, setup, platform, gates, events, schedules, version) answer with their full pinned shapes on a fresh daemon", ["GET /api/projects", "GET /api/profiles", "GET /api/skills", "GET /api/setup/home", "GET /api/setup/templates", "GET /api/platform/home", "GET /api/platform/config", "GET /api/orchestration/events", "GET /api/gates/history", "GET /api/schedules", "GET /api/version", "GET /api/capabilities"], async (c) => {
    const profiles = (await c.api.get("/api/profiles")).json;
    await pinGet(c, "projects", "/api/projects");
    await pinGet(c, "agents", "/api/agents");
    await pinGet(c, "profiles", "/api/profiles");
    await pinGet(c, "profile", `/api/profiles/${profiles[0].id}`);
    await pinGet(c, "skills", "/api/skills");
    await pinGet(c, "setup-home", "/api/setup/home");
    await pinGet(c, "setup-templates", "/api/setup/templates");
    await pinGet(c, "platform-home", "/api/platform/home");
    await pinGet(c, "platform-config", "/api/platform/config");
    await pinGet(c, "platform-config-history", "/api/platform/config/history");
    await pinGet(c, "events", "/api/orchestration/events");
    await pinGet(c, "gates-active", "/api/gates/active");
    await pinGet(c, "gates-history", "/api/gates/history");
    await pinGet(c, "schedules", "/api/schedules");
    await pinGet(c, "capabilities", "/api/capabilities");
    await pinGet(c, "preset-prompts", "/api/preset-prompts");
    await pinGet(c, "questions", "/api/questions");
    await pinGet(c, "sessions", "/api/sessions");
    await pinGet(c, "version", "/api/version", { drop: ["version"] });
  }),
];
