// B1 strengthening: Platform Lead tools (TS tests platform-branch-name-shape-refusal, platform-lead-recycle, platform-cross-project-task, workflow-templates).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const git = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();

const leadOf = async (c) => {
  const home = (await c.api.get("/api/setup/home")).json;
  const sess = await c.session(home.agents[0].id, "platform");
  const mcp = c.mcp(sess, "loom-platform");
  await mcp.init();
  return { home, sess, mcp, call: async (tool, args = {}) => (await mcp.call(tool, args)).data };
};
const mcpOf = async (c, id) => {
  await waitFor(() => c.bootOf(id), { what: "engine boot" });
  const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-platform");
  await m.init();
  return { call: async (tool, args = {}) => (await m.call(tool, args)).data };
};
const err = (d) => (typeof d === "string" ? d : d?.error ?? "");

export default [
  own("platform-cross-project-task-defaults-guards-and-paging", "project_task_create lands on the default lane, refuses an unknown project, project_task_get and project_task_update refuse a card of another project, and list_all_tasks pages with a stable envelope", ["project_task_create", "project_task_get", "project_task_update", "list_all_tasks"], async (c) => {
    const L = await leadOf(c);
    const a = await c.project();
    const b = await c.project();
    const call = async (tool, args) => (await L.mcp.call(tool, args)).data;
    const err = (d) => (typeof d === "string" ? d : d?.error ?? "");
    const landing = (await c.api.get(`/api/projects/${a.id}/board`)).json.columns.find((x) => x.role === "defaultLanding").key;

    const card = await call("project_task_create", { projectId: a.id, title: "feat(judge): lead card" });
    c.eq("a card created without a column lands on the default lane", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, landing);
    c.check("an unknown project is refused", !!err(await call("project_task_create", { projectId: "00000000-0000-4000-8000-000000000000", title: "feat(judge): nowhere" })));
    const wrongGet = await call("project_task_get", { projectId: b.id, taskId: card.id });
    c.check("reading a card through another project is refused", !!err(wrongGet) && wrongGet.title === undefined, JSON.stringify(wrongGet).slice(0, 200));
    const wrongUpdate = await call("project_task_update", { projectId: b.id, taskId: card.id, columnKey: "review" });
    c.check("updating a card through another project is refused", !!err(wrongUpdate), JSON.stringify(wrongUpdate).slice(0, 200));
    c.eq("and the card did not move", (await c.api.get(`/api/tasks/${card.id}`)).json.columnKey, landing);
    c.eq("the right project reads it", (await call("project_task_get", { projectId: a.id, taskId: card.id })).title, "feat(judge): lead card");

    for (let i = 0; i < 3; i++) await call("project_task_create", { projectId: b.id, title: `feat(judge): paged ${i}` });
    const page = await call("list_all_tasks", { projectId: b.id, limit: 2 });
    const items = page.items ?? page.tasks ?? page.rows ?? [];
    c.eq("the first page holds two cards and says how many exist and where the next starts", [items.length, page.total, page.returned, page.offset, page.nextOffset], [2, 3, 2, 0, 2]);
    const next = await call("list_all_tasks", { projectId: b.id, limit: 2, offset: 2 });
    const rest = next.items ?? next.tasks ?? next.rows ?? [];
    c.check("the next page holds the remaining card and no repeat", rest.length === 1 && !items.some((x) => x.id === rest[0].id) && next.nextOffset == null, JSON.stringify(next).slice(0, 300));
    c.check("nothing of the other project appears", ![...items, ...rest].some((x) => x.id === card.id));
  }),

  own("platform-list-all-sessions-summary-full-paging-and-state", "list_all_sessions returns bounded summaries newest first, full:true restores the heavy fields, limit and offset page one stable order, and state selects live, exited or all", ["list_all_sessions"], async (c) => {
    const L = await leadOf(c);
    const p = await c.project();
    const agent = await c.agent(p.id);
    const made = [];
    for (let i = 0; i < 3; i++) made.push(await c.session(agent.id));
    const gone = made[0];
    c.status("one engine is told to exit", await c.api.post(`/api/sessions/${gone.id}/input`, { text: "FAKE:EXIT 0" }), 200);
    await waitFor(async () => (await c.sessionRow(gone.id))?.processState !== "live", { what: "session exited" });
    const ids = (rows) => (Array.isArray(rows) ? rows : rows.items ?? rows.sessions ?? rows.rows ?? []).map((s) => s.id);
    const rowsOf = (d) => (Array.isArray(d) ? d : d.items ?? d.sessions ?? d.rows ?? []);

    const def = await L.call("list_all_sessions", {});
    const defIds = ids(def);
    c.check("the default state lists the live sessions and excludes the stopped one", defIds.includes(made[1].id) && defIds.includes(made[2].id) && !defIds.includes(gone.id), JSON.stringify(defIds));
    const row = rowsOf(def).find((s) => s.id === made[2].id);
    c.check("a summary row carries identity and names but not the heavy fields", !!row && "id" in row && row.projectName === p.name && !("cwd" in row) && !("engineSessionId" in row), JSON.stringify(Object.keys(row ?? {})));
    const full = rowsOf(await L.call("list_all_sessions", { full: true })).find((s) => s.id === made[2].id);
    c.check("full:true restores the heavy fields", !!full && "cwd" in full && "engineSessionId" in full, JSON.stringify(Object.keys(full ?? {})));
    c.eq("state live matches the default", ids(await L.call("list_all_sessions", { state: "live" })), defIds);
    const exited = ids(await L.call("list_all_sessions", { state: "exited" }));
    c.check("state exited on the live base holds no live session", !exited.includes(made[1].id) && !exited.includes(made[2].id), JSON.stringify(exited));
    const archived = ids(await L.call("list_all_sessions", { scope: "archived" }));
    c.check("scope archived holds the exited session and no live one", archived.includes(gone.id) && !archived.includes(made[1].id) && !archived.includes(made[2].id), JSON.stringify(archived));
    const all = ids(await L.call("list_all_sessions", { scope: "all" }));
    c.check("scope all holds live and archived sessions together", [gone, made[1], made[2]].every((s) => all.includes(s.id)), JSON.stringify(all));
    const allExited = ids(await L.call("list_all_sessions", { scope: "all", state: "exited" }));
    c.check("an archived row is kept whatever the state filter says, and live rows are filtered out", allExited.includes(gone.id) && !allExited.includes(made[1].id), JSON.stringify(allExited));

    const page2 = ids(await L.call("list_all_sessions", { limit: 2 }));
    c.eq("limit 2 returns the first two of the default order", page2, defIds.slice(0, 2));
    c.eq("offset 1 limit 1 is the second row of that same order", ids(await L.call("list_all_sessions", { limit: 1, offset: 1 })), defIds.slice(1, 2));
    c.eq("the order is newest activity first", defIds.indexOf(made[2].id) < defIds.indexOf(made[1].id), true);
  }),

  own("platform-lead-recycle-guards-lineage-and-chain", "recycle_me refuses a blank continuation without tearing anything down, a second recycle of the same Lead, hands over a gen+1 successor that inherits the warm-up and the handoff, chains to gen+2, and a second Lead cannot be spawned beside the successor", ["recycle_me"], async (c) => {
    const L = await leadOf(c);
    const live = async () => (await c.api.get("/api/sessions")).json.filter((s) => s.role === "platform" && s.processState === "live");
    const recycleEvents = async () => (await c.api.get("/api/orchestration/events?kinds=recycle_begin,recycle_complete")).json;
    c.eq("one live Lead before any recycle", (await live()).length, 1);

    for (const blank of ["", "   ", "\n\t"]) {
      c.check(`a blank continuation ${JSON.stringify(blank)} is refused`, /must not be blank/.test(err(await L.call("recycle_me", { continuationPrompt: blank }))));
    }
    c.eq("refused calls tore nothing down and recorded no recycle", [(await live()).map((s) => s.id), (await recycleEvents()).length], [[L.sess.id], 0]);

    const first = await L.call("recycle_me", { continuationPrompt: "HANDOFF: three projects stood up" });
    const pred = L.sess;
    c.check("the successor is a new row with the next generation", typeof first.newPlatformSessionId === "string" && first.newPlatformSessionId !== pred.id && first.gen === (pred.row.gen ?? 0) + 1, JSON.stringify(first));
    const succId = first.newPlatformSessionId;
    await waitFor(async () => !(await c.sessionRow(pred.id)), { what: "predecessor leaves the live list" });
    const succ = await waitFor(async () => (await c.sessionRow(succId)) ?? null, { what: "successor row" });
    c.eq("the successor is a live platform session recycled from the predecessor", [succ.role, succ.processState, succ.recycledFrom], ["platform", "live", pred.id]);
    c.eq("exactly one live Lead afterwards, the successor", (await live()).map((s) => s.id), [succId]);
    await waitFor(() => c.promptsOf(succId).some((t) => t.includes("HANDOFF: three projects stood up")), { what: "continuation reaches the successor" });
    const prompt = c.promptsOf(succId).find((t) => t.includes("HANDOFF: three projects stood up")) ?? "";
    c.check("the successor prompt carries the continuation marker", prompt.includes("[loom:continuation]"), prompt.slice(0, 300));
    const warmup = (L.home.agents[0].startupPrompt ?? "").trim().slice(0, 60);
    c.check("the Lead agent has a warm-up to inherit", warmup.length >= 20, JSON.stringify(warmup));
    c.check("and the successor's prompts carry that warm-up text", c.promptsOf(succId).join("\n").includes(warmup), warmup);
    const ev = await recycleEvents();
    c.eq("recycle_begin and recycle_complete were recorded", [ev.some((e) => e.kind === "recycle_begin"), ev.some((e) => e.kind === "recycle_complete")], [true, true]);

    await L.mcp.call("recycle_me", { continuationPrompt: "second try" });
    c.eq("a second recycle call through the predecessor's own token creates no second successor", (await live()).map((s) => s.id), [succId]);

    const succMcp = await mcpOf(c, succId);
    const second = await succMcp.call("recycle_me", { continuationPrompt: "chain" });
    c.eq("a chained recycle is gen+2", second.gen, (pred.row.gen ?? 0) + 2);
    await waitFor(async () => !(await c.sessionRow(succId)), { what: "first successor leaves the live list" });
    c.eq("still exactly one live Lead, the newest successor", (await live()).map((s) => s.id), [second.newPlatformSessionId]);

    const extra = await c.api.post(`/api/agents/${L.home.agents[0].id}/sessions`, { role: "platform" });
    c.check("a post-recycle spawn is refused because a live Lead already exists on this install", extra.status >= 400 && /a live Platform Lead session already exists/.test(extra.text), extra.text.slice(0, 200));
    c.eq("and the newest successor is still the only live Lead", (await live()).map((s) => s.id), [second.newPlatformSessionId]);
  }),

  own("platform-git-branch-name-shape-and-pathspec-refusals", "git_checkout and git_create_branch refuse unsafe names, pathspec lookalikes never touch a dirty tracked file or detach HEAD, and the branch set never grows from a refusal", ["git_checkout", "git_create_branch", "A.6 #8 canonical git isolation"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = c.mcp(await c.session(home.agents[0].id, "platform"), "loom-platform");
    await lead.init();
    const repo = c.makeRepo();
    const proj = (await lead.call("project_create", { name: "plat-branch", repoPath: repo })).data;
    const call = async (tool, args) => (await lead.call(tool, { projectId: proj.id, ...args })).data;
    const sym = () => git(repo, "symbolic-ref", "-q", "HEAD");
    const branches = () => git(repo, "for-each-ref", "--format=%(refname)", "refs/heads").split("\n").sort().join(",");
    const original = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    git(repo, "branch", "second");

    const refBefore = sym();
    for (const name of ["-x", "x@{1}", "refs/heads/x", "--detach", "@{-1}x"]) {
      const r = await call("git_checkout", { branch: name });
      c.check(`git_checkout(${JSON.stringify(name)}) is refused`, r.ok === false && typeof r.error === "string", JSON.stringify(r));
    }
    c.eq("no unsafe checkout moved HEAD", sym(), refBefore);

    const setBefore = branches();
    for (const name of ["-x", "x@{1}", "refs/heads/x"]) {
      const r = await call("git_create_branch", { name });
      c.check(`git_create_branch(${JSON.stringify(name)}) is refused`, r.ok === false && typeof r.error === "string", JSON.stringify(r));
    }
    c.eq("no refusal created a branch", branches(), setBefore);

    const dirtyFile = path.join(repo, "README.md");
    fs.writeFileSync(dirtyFile, "DIRTY EDIT\n");
    for (const name of [".", "README.md", `${original}^{}`]) {
      const r = await call("git_checkout", { branch: name });
      c.check(`git_checkout(${JSON.stringify(name)}) as a pathspec lookalike is refused`, r.ok === false && typeof r.error === "string", JSON.stringify(r));
      c.eq(`the dirty tracked file survived ${JSON.stringify(name)}`, fs.readFileSync(dirtyFile, "utf8"), "DIRTY EDIT\n");
      c.eq(`HEAD stayed on its branch after ${JSON.stringify(name)}`, sym(), refBefore);
    }
    git(repo, "checkout", "--", "README.md");

    const created = await call("git_create_branch", { name: "feature/x" });
    c.eq("a safe branch is created", [created.ok, created.branch], [true, "feature/x"]);
    const moved = await call("git_checkout", { branch: "second" });
    c.eq("a safe checkout of an existing branch works", [moved.ok, moved.branch], [true, "second"]);
    for (const name of ["-", "@{-1}"]) {
      const r = await call("git_checkout", { branch: name });
      c.check(`git_checkout(${JSON.stringify(name)}) never resolves the previous branch`, r.ok === false, JSON.stringify(r));
    }
    c.eq("HEAD is where the last safe checkout left it", sym(), "refs/heads/second");
  }),
];
