// The Platform Auditor's loom-audit surface (role "auditor"): cross-project transcript, source and Requests reads, and the
// three narrow writes. Every call is a real MCP call with an asserted effect or refusal; REST confirms it from outside.
// audit_file_finding files onto the reserved dev Platform home, which only exists under LOOM_DEV, so that part runs on its own daemon.
import { McpClient, waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const SUMMARY_KEYS = ["agentId", "agentName", "archivedAt", "busy", "createdAt", "ctxInputTokens", "ctxTurns", "id", "lastActivity", "model", "processState", "projectId", "projectName", "role", "turnSeq"];

async function auditor(c, project) {
  const p = project ?? await c.project();
  const agent = await c.agent(p.id);
  const sess = await c.session(agent.id, "auditor");
  const mcp = c.mcp(sess, "loom-audit");
  await mcp.init();
  return { p, agent, sess, mcp, call: async (tool, args = {}) => (await mcp.call(tool, args)).data };
}

export default [
  S("audit-surface-and-role-gate", "an auditor session mounts exactly the audit tools, and no other role reaches the audit router", ["MCP tools/list (loom-audit)", "ALL /mcp-audit/:sessionId"], async (c) => {
    const A = await auditor(c);
    c.eq("the auditor lists exactly its nine tools", (await A.mcp.listTools()).map((t) => t.name).sort(), ["audit_file_finding", "end_me", "list_sessions", "preset_suggestion_suggest", "repo_glob", "repo_grep", "repo_read_file", "requests_list", "transcript_read"]);
    c.check("it also mounts the task surface and nothing orchestrating", Object.keys(A.sess.boot().mcpServers).sort().join() === "loom-audit,loom-tasks", Object.keys(A.sess.boot().mcpServers).join());
    for (const role of ["plain", "worker", "manager", "workspace-auditor"]) {
      const s = await c.session((await c.agent(A.p.id)).id, role);
      c.check(`a ${role} session has no loom-audit mount`, !s.boot().mcpServers["loom-audit"], Object.keys(s.boot().mcpServers).join());
      const forced = new McpClient(`${c.daemon.base}/mcp-audit/${s.id}`, s.boot().mcpToken);
      const r = await forced.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "judge", version: "0" } });
      c.eq(`and ${role} is refused when it dials the audit route anyway`, [r.status, r.json], [404, { error: "no audit surface for this session" }]);
    }
    const unknown = new McpClient(`${c.daemon.base}/mcp-audit/${UNKNOWN}`, "x");
    const unknownTry = await unknown.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "judge", version: "0" } });
    c.check("an unknown session is refused (token check or role gate, never a surface)", [401, 404].includes(unknownTry.status), String(unknownTry.status));
    const wrongToken = new McpClient(`${c.daemon.base}/mcp-audit/${A.sess.id}`, "not-the-token");
    c.check("a wrong bearer token does not open the surface", (await wrongToken.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "judge", version: "0" } })).status !== 200);
  }),

  S("audit-list-sessions-and-transcripts", "list_sessions lists sessions across projects as bounded summaries with scope, state and project filters, and transcript_read pages a live or archived transcript and refuses a short prefix and a path escape", ["list_sessions", "transcript_read"], async (c) => {
    const A = await auditor(c);
    const other = await c.project();
    const target = await c.session((await c.agent(other.id)).id);
    const gone = await c.session((await c.agent(other.id)).id);

    const all = await A.call("list_sessions", {});
    c.check("it sees sessions of other projects", all.some((s) => s.id === target.id) && all.some((s) => s.id === A.sess.id), JSON.stringify(all.map((s) => s.id)));
    c.eq("a summary row has exactly the documented lightweight fields", Object.keys(all.find((s) => s.id === target.id)).sort(), SUMMARY_KEYS);
    c.eq("and carries the project and agent names", [all.find((s) => s.id === target.id).projectName, all.find((s) => s.id === target.id).projectId], [other.name, other.id]);
    c.eq("projectId narrows to one project", (await A.call("list_sessions", { projectId: other.id })).map((s) => s.id).sort(), [target.id, gone.id].sort());
    const full = (await A.call("list_sessions", { projectId: other.id, full: true })).find((s) => s.id === target.id);
    c.check("full:true returns the whole record", "cwd" in full && "engineSessionId" in full && Object.keys(full).length > SUMMARY_KEYS.length, Object.keys(full).join());
    c.eq("limit and offset page the feed", [(await A.call("list_sessions", { projectId: other.id, limit: 1 })).length, (await A.call("list_sessions", { projectId: other.id, limit: 1, offset: 1 })).length, (await A.call("list_sessions", { projectId: other.id, limit: 1, offset: 2 })).length], [1, 1, 0]);

    const order = (await A.call("list_sessions", { projectId: other.id })).map((s) => s.id);
    const pageAt = async (offset) => (await A.call("list_sessions", { projectId: other.id, limit: 1, offset })).map((s) => s.id);
    c.eq("each page is the matching slice of the unpaged order, so offset moves along one stable order", [await pageAt(0), await pageAt(1)], [[order[0]], [order[1]]]);

    await c.api.post(`/api/sessions/${target.id}/input`, { text: "audit this line please" });
    const turns = await waitFor(async () => { const t = (await A.call("transcript_read", { projectId: other.id, sessionId: target.id })); return Array.isArray(t) && t.some((x) => x.role === "user" && x.text.includes("audit this line please")) ? t : null; }, { what: "the typed line in the live transcript" });
    c.check("an unpaged read of a short transcript is the bare turn list", turns.every((t) => typeof t.role === "string" && typeof t.text === "string") && turns.length >= 2, JSON.stringify(turns).slice(0, 200));
    const page = await A.call("transcript_read", { projectId: other.id, sessionId: target.id, limit: 1 });
    c.eq("a paging argument asks for the envelope", [page.turns.length, page.totalTurns, page.offset, page.returned, page.nextOffset], [1, turns.length, 0, 1, 1]);
    c.eq("the next page starts where the first ended", (await A.call("transcript_read", { projectId: other.id, sessionId: target.id, offset: 1, limit: 1 })).turns[0], turns[1]);
    c.eq("a turn range windows the read", (await A.call("transcript_read", { projectId: other.id, sessionId: target.id, turnRange: [0, 1] })).turns, [turns[0]]);
    c.eq("an 8-char id prefix resolves", (await A.call("transcript_read", { projectId: other.id, sessionId: target.id.slice(0, 8) })), turns);
    c.eq("a shorter prefix is refused as ambiguous", (await A.call("transcript_read", { projectId: other.id, sessionId: target.id.slice(0, 4) })).error, "ambiguous or too-short session id-prefix — pass the full session UUID");
    c.eq("an unknown session", (await A.call("transcript_read", { projectId: other.id, sessionId: UNKNOWN })).error, "session not found");

    await c.api.post(`/api/sessions/${gone.id}/input`, { text: "archived words" });
    await waitFor(async () => (await A.call("transcript_read", { projectId: other.id, sessionId: gone.id })).some?.((x) => x.text.includes("archived words")), { what: "text before the archive" });
    c.status("the session is stopped and archived", await c.api.post(`/api/sessions/${gone.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.api.get(`/api/archived-sessions/${gone.id}`)).status === 200, { what: "session archived" });
    const archivedList = await A.call("list_sessions", { projectId: other.id, scope: "archived" });
    c.eq("scope archived lists only the archived one", archivedList.map((s) => [s.id, s.archivedAt !== null]), [[gone.id, true]]);
    c.eq("scope live drops it", (await A.call("list_sessions", { projectId: other.id, scope: "live" })).map((s) => s.id), [target.id]);
    c.check("the default scope keeps archived rows", (await A.call("list_sessions", { projectId: other.id })).some((s) => s.id === gone.id));
    const snap = await A.call("transcript_read", { projectId: other.id, sessionId: gone.id, archived: true });
    c.check("an archived transcript is read from its snapshot", Array.isArray(snap) && snap.some((x) => x.text.includes("archived words")), JSON.stringify(snap).slice(0, 200));
    const escape = await A.call("transcript_read", { projectId: "../..", sessionId: "x", archived: true });
    c.check("a path-shaped project id cannot read outside the archives", typeof escape?.error === "string" && escape.error.length > 0, JSON.stringify(escape));
    c.eq("an archive that was never captured reads as no turns", await A.call("transcript_read", { projectId: other.id, sessionId: UNKNOWN, archived: true }), []);
  }),

  S("audit-repo-reads", "repo_read_file, repo_grep and repo_glob read the source repo with bounds and refuse paths that leave it, binary files and bad patterns", ["repo_read_file", "repo_grep", "repo_glob"], async (c) => {
    const { call } = await auditor(c);
    const head = await call("repo_read_file", { path: "README.md", limit: 2 });
    c.check("a window of a file carries its lines and where to continue", head.path === "README.md" && head.lines.length === 2 && head.offset === 0 && head.nextOffset === 2 && head.totalLines > 2, JSON.stringify(head).slice(0, 300));
    const next = await call("repo_read_file", { path: "README.md", offset: 2, limit: 2 });
    c.eq("the next window starts at the offset", [next.offset, next.lines.length], [2, 2]);
    const whole = await call("repo_read_file", { path: "README.md" });
    c.eq("windows tile the file", [...head.lines, ...next.lines], whole.lines.slice(0, 4));
    c.eq("a file read to its end has no next offset", whole.nextOffset, null);
    c.eq("an offset past the end is an empty window", (await call("repo_read_file", { path: "README.md", offset: whole.totalLines + 10 })).lines, []);
    c.eq("an absolute path is refused", (await call("repo_read_file", { path: process.platform === "win32" ? "C:\\Windows\\win.ini" : "/etc/hosts" })).error, "path must be RELATIVE to the repo root");
    c.eq("a parent escape is refused", (await call("repo_read_file", { path: "../outside.txt" })).error, "path escapes the repo root");
    c.eq("a missing file", (await call("repo_read_file", { path: "no-such-file.txt" })).error, "file not found");
    c.eq("a directory", (await call("repo_read_file", { path: "judge" })).error, "not a file");
    c.eq("an empty path", (await call("repo_read_file", { path: "  " })).error, "path required");

    const hits = await call("repo_grep", { pattern: ".", glob: "README.md", maxResults: 3 });
    c.check("a grep returns {file, line, text} hits and reports the cap it hit", hits.matches.length === 3 && hits.capped === true && hits.matches.every((m) => m.file === "README.md" && m.line > 0 && typeof m.text === "string") && Array.isArray(hits.skipped), JSON.stringify(hits).slice(0, 300));
    const first = hits.matches[0];
    c.eq("the first hit is that line of the file", first.text, whole.lines[first.line - 1]);
    const word = whole.lines.find((l) => /[A-Za-z]{6,}/.test(l)).match(/[A-Za-z]{6,}/)[0];
    const lower = await call("repo_grep", { pattern: word.toUpperCase(), glob: "README.md" });
    const folded = await call("repo_grep", { pattern: word.toUpperCase(), glob: "README.md", ignoreCase: true });
    c.check("ignoreCase finds what a case-sensitive search misses", lower.matches.length === 0 && folded.matches.length > 0, `${word}: ${lower.matches.length} vs ${folded.matches.length}`);
    c.check("a bad regex is an error, not a crash", /^invalid regex/.test((await call("repo_grep", { pattern: "(" })).error ?? ""));
    c.eq("a glob that matches nothing searches nothing", (await call("repo_grep", { pattern: ".", glob: "no-such-dir/**" })).matches, []);

    const globbed = await call("repo_glob", { pattern: "**/*.json" });
    c.check("a glob lists repo-relative POSIX paths", globbed.matches.length > 0 && globbed.matches.every((m) => m.endsWith(".json") && !m.includes("\\")), JSON.stringify(globbed).slice(0, 300));
    c.check("it never descends into dependency or VCS directories", globbed.matches.every((m) => !/(^|\/)(node_modules|\.git|dist)\//.test(m)), globbed.matches.filter((m) => /node_modules|\.git|dist/.test(m)).join());
    c.eq("a literal pattern finds that one file", (await call("repo_glob", { pattern: "README.md" })).matches, ["README.md"]);
    c.eq("a limit caps the list and says so", [(await call("repo_glob", { pattern: "**/*.mjs", limit: 2 })).matches.length, (await call("repo_glob", { pattern: "**/*.mjs", limit: 2 })).capped], [2, true]);
    c.eq("a single-segment star does not cross directories", (await call("repo_glob", { pattern: "*.mjs" })).matches.filter((m) => m.includes("/")), []);
  }),

  S("audit-requests-list", "requests_list reads the whole Requests inbox across projects without consuming it, filters, pages and projects fields, and reports the human's answer", ["requests_list"], async (c) => {
    const A = await auditor(c);
    const m1 = await c.manager();
    const m2 = await c.manager();
    const ask = async (m, args) => (await m.orch.call("question_ask", { title: "judge ask", body: "b", ...args })).data.questionId;
    const d1 = await ask(m1, { type: "decision", title: "decide", options: ["a", "b"] });
    const i1 = await ask(m2, { type: "input", title: "input please" });
    const res = await A.call("requests_list", { sinceMinutes: 5 });
    c.check("it lists requests of every project, newest first", [d1, i1].every((id) => res.items.some((x) => x.id === id)) && res.items.findIndex((x) => x.id === i1) < res.items.findIndex((x) => x.id === d1), JSON.stringify(res.items.map((x) => x.id)));
    c.eq("the envelope states totals", [res.total >= 2, res.returned === res.items.length, res.offset, res.hasMore === res.total > res.returned], [true, true, 0, true]);
    const narrowed = await A.call("requests_list", { projectId: m2.p.id });
    c.eq("a narrowed read that fits one page says nothing more remains", [narrowed.total, narrowed.returned, narrowed.hasMore], [1, 1, false]);
    const row = res.items.find((x) => x.id === d1);
    c.check("a row names its project, filer and state with no answer yet", row.projectId === m1.p.id && row.filedBySessionId === m1.sess.id && row.state === "pending" && row.chosenOption === null && row.answeredAt === null && row.consumedAt === null, JSON.stringify(row));
    c.eq("projectId narrows", (await A.call("requests_list", { projectId: m2.p.id })).items.map((x) => x.id), [i1]);
    c.eq("type narrows", (await A.call("requests_list", { projectId: m1.p.id, type: "input" })).items, []);
    c.eq("state narrows", (await A.call("requests_list", { projectId: m1.p.id, state: "answered" })).items, []);
    const paged = await A.call("requests_list", { limit: 1 });
    c.eq("a limit pages and says more remain", [paged.items.length, paged.hasMore, paged.total >= 2], [1, true, true]);
    c.eq("an offset past the end is empty", (await A.call("requests_list", { offset: 10000 })).items, []);
    c.eq("fields projects each item to the named keys only", (await A.call("requests_list", { projectId: m1.p.id, fields: ["id", "state"] })).items, [{ id: d1, state: "pending" }]);

    c.status("the human answers", await c.api.post(`/api/questions/${d1}/answer`, { chosenOption: "b", note: "go" }), 200);
    const answered = (await A.call("requests_list", { projectId: m1.p.id, state: "answered" })).items;
    c.eq("the answer shows without consuming the request", [answered.map((x) => x.id), answered[0].chosenOption, answered[0].note, answered[0].consumedAt], [[d1], "b", "go", null]);
    const pulled = JSON.stringify((await m1.orch.call("question_pull", {})).data);
    c.check("reading did not consume it: the manager still pulls the answer", pulled.includes(d1) && pulled.includes('"b"'), pulled.slice(0, 300));
    const stillThere = (await A.call("requests_list", { projectId: m1.p.id })).items;
    c.check("after the pull the row is consumed and stays listed", stillThere.length === 1 && ["answered", "consumed"].includes(stillThere[0].state), JSON.stringify(stillThere));
    const bad = await A.mcp.call("requests_list", { state: "bogus" });
    c.check("an unknown state is refused by the schema", bad.isError || /invalid|enum/i.test(JSON.stringify(bad.data ?? bad.raw)));
  }),

  S("audit-suggest-preset-and-end-me", "preset_suggestion_suggest files a pending suggestion once and dedupes against suggestions and presets, and end_me stops the auditor's own session", ["preset_suggestion_suggest", "end_me"], async (c) => {
    const A = await auditor(c);
    const prompt = c.uniq("repeat this prompt");
    const made = await A.call("preset_suggestion_suggest", { label: "Repeat", prompt, rationale: "typed 5x" });
    c.eq("a novel prompt is created", [made.created, typeof made.id], [true, "string"]);
    const listed = (await c.api.get("/api/preset-prompt-suggestions")).json;
    c.check("REST lists it pending with the rationale", listed.some((s) => s.id === made.id && s.status === "pending" && s.rationale === "typed 5x" && s.prompt === prompt), JSON.stringify(listed).slice(0, 300));
    const again = await A.call("preset_suggestion_suggest", { label: "Other label", prompt });
    c.check("the same prompt again is a no-op naming why", again.deduped === true && typeof again.reason === "string" && again.created === undefined, JSON.stringify(again));
    c.eq("and no second suggestion was stored", (await c.api.get("/api/preset-prompt-suggestions")).json.filter((s) => s.prompt === prompt).length, 1);
    const presetPrompt = c.uniq("existing preset");
    c.status("a human saves a preset", await c.api.post("/api/preset-prompts", { label: "Mine", prompt: presetPrompt }), 201);
    c.eq("suggesting an existing preset's prompt is deduped", (await A.call("preset_suggestion_suggest", { label: "Dup", prompt: presetPrompt })).deduped, true);

    c.eq("the auditor is live before it ends itself", (await c.sessionRow(A.sess.id)).processState, "live");
    c.eq("end_me with a scan report stops the calling session", await A.call("end_me", { scanReport: "covered one project, no findings" }), { stopped: true });
    await waitFor(async () => (await c.sessionRow(A.sess.id))?.processState !== "live", { what: "the auditor that ended itself is no longer live", timeoutMs: 40000 });
  }),

  S("audit-file-finding-on-the-dev-platform-home", "audit_file_finding files a severity-tagged card onto the reserved Platform board once per title, refuses nothing it should accept, and an end_me with no scan report files its own low-severity finding", ["audit_file_finding", "end_me"], async (c) => {
    const home = (await c.api.get("/api/platform/home")).json;
    c.check("the dev Platform home exists on this daemon", typeof home?.project?.id === "string" || typeof home?.id === "string", JSON.stringify(home).slice(0, 200));
    const homeId = home.project?.id ?? home.id;
    const board = async () => (await c.api.get(`/api/projects/${homeId}/tasks`)).json;
    const A = await auditor(c);
    const before = (await board()).length;
    const filed = await A.call("audit_file_finding", { title: "Prompt X is ambiguous", detail: "evidence line", severity: "high" });
    c.eq("a novel finding returns its card and the board", [typeof filed.taskId, filed.projectId, filed.deduped], ["string", homeId, undefined]);
    const card = (await board()).find((t) => t.id === filed.taskId);
    c.check("the card sits on the Platform board carrying the severity and the evidence", card && card.title === "Prompt X is ambiguous" && /Severity:\*\* high/.test(card.body) && card.body.includes("evidence line") && /Filed by the Platform Auditor/.test(card.body), JSON.stringify(card)?.slice(0, 300));
    c.eq("it landed on the default lane and nowhere else", [(await board()).length, card.columnKey], [before + 1, "backlog"]);
    const dup = await A.call("audit_file_finding", { title: "  prompt   x IS ambiguous ", detail: "other words" });
    c.eq("the same title (case and spacing folded) is a no-op naming the existing card", dup, { taskId: filed.taskId, projectId: homeId, deduped: true });
    c.eq("the board did not grow", (await board()).length, before + 1);
    const plain = await A.call("audit_file_finding", { title: "No severity given", detail: "d" });
    c.check("a missing severity files as unspecified", /Severity:\*\* unspecified/.test((await board()).find((t) => t.id === plain.taskId).body));
    const bad = await A.mcp.call("audit_file_finding", { title: "x", detail: "y", severity: "urgent" });
    c.check("a severity outside the set is refused by the schema", bad.isError || /invalid|enum/i.test(JSON.stringify(bad.data ?? bad.raw)));

    const ender = await auditor(c);
    c.eq("end_me with no scan report still stops the session", await ender.call("end_me", {}), { stopped: true });
    const flagged = (await board()).find((t) => t.title === `Auditor session ${ender.sess.id.slice(0, 8)} ended without a scan-completion report`);
    c.check("and flags the pass as possibly cut short on the Platform board, low severity", flagged && /Severity:\*\* low/.test(flagged.body), JSON.stringify(flagged)?.slice(0, 300));
    const reporter = await auditor(c);
    await reporter.call("end_me", { scanReport: "all covered" });
    await waitFor(async () => (await c.sessionRow(reporter.sess.id))?.processState !== "live", { what: "the reporting auditor stopped", timeoutMs: 40000 });
    c.eq("an end_me that carries a report files nothing", (await board()).filter((t) => t.title.includes(reporter.sess.id.slice(0, 8))), []);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
