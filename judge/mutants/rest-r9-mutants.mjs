// Mutants for the REST/WS/CLI/hook B1 mapping, round 9 (scenarios/b1-rest-r9-*.mjs), ids m3140-m3169 only. Each is killed by the scenario of its filter, by a check, never by a golden or a boot failure.
const WR = "git/writer.js";
const GW = "gateway/server.js";
const G = "rest-git-push-warns";
const H = "rest-companion-home-writers";
const DB = "db.js";
const A = "rest-archived-sessions-span";
const U = "rest-setup-sessions-refuse";
const SV = "sessions/service.js";

export default [
  { id: "m3140-control-identity-rest-r9-scenarios", control: true, file: "index.js", find: "", replace: "", filter: `${G},${H},${A},${U}`, what: "no change; the round 9 scenarios must stay green" },

  { id: "m3141-github-subdomain-is-not-github", file: WR, filter: G, find: 'return host === "github.com" || host.endsWith(".github.com");', replace: 'return host === "github.com";', what: "a github subdomain origin is treated as self-hosted, so a real address pushed to it is not warned about" },
  { id: "m3142-identity-detection-error-fails-the-push", file: WR, filter: G, find: "return undefined; // detection must NEVER block or fail the push", replace: 'throw new Error("detection failed");', what: "an identity detection error (no origin) fails the push instead of being swallowed" },
  { id: "m3143-scp-origin-has-no-host", file: WR, filter: G, find: "return scp[1].toLowerCase();", replace: "return null;", what: "an scp-like origin url yields no host, so no warning is ever raised for it" },
  { id: "m3144-self-hosted-real-identity-warns", file: WR, filter: G, find: "if (!github && noreply) {", replace: "if (!github) {", what: "a self-hosted origin warns for a real (non-noreply) identity too" },

  { id: "m3145-foreign-in-app-home-passes-the-guard", file: GW, filter: H, find: 'if (blockReason === "route-foreign-session") {', replace: "if (false) {", what: "the shared home guard lets an in-app home naming another session's chat through" },
  { id: "m3146-config-home-field-skips-the-guard", file: GW, filter: H, find: "        const homeErr = validateHomeTarget(channel, chatId, sessionId);\n        if (homeErr)\n            return homeErr;\n        deps.db.setCompanionHome(sessionId, { channel, chatId });\n        return null;", replace: "        deps.db.setCompanionHome(sessionId, { channel, chatId });\n        return null;", what: "the config routes' home field writes a home without the shared guard" },
  { id: "m3147-put-home-skips-the-guard", file: GW, filter: H, find: "        const homeErr = validateHomeTarget(channel, chatId, sessionId);\n        if (homeErr)\n            return reply.code(400).send({ error: homeErr });\n        deps.db.setCompanionHome(sessionId, { channel, chatId });", replace: "        deps.db.setCompanionHome(sessionId, { channel, chatId });", what: "PUT /api/companion/home writes a home without the shared guard" },
  { id: "m3149-archived-list-oldest-first", file: GW, filter: A, find: "const items = rows.map((s) => {", replace: "const items = rows.slice().reverse().map((s) => {", what: "the cross-project archived list is returned oldest-archived first" },
  { id: "m3150-archived-limit-zero-falls-back", file: GW, filter: A, find: "return v && Number.isFinite(n) && n >= 0 ? n : fallback;", replace: "return v && Number.isFinite(n) && n > 0 ? n : fallback;", what: "a zero limit or offset is treated as unparsable and takes the default" },
  { id: "m3151-archived-role-filter-dropped", file: DB, filter: A, find: 'const roleClause = role ? " AND s.role = @role" : "";', replace: 'const roleClause = "";', what: "the cross-project archived list ignores its role filter" },
  { id: "m3152-archived-unknown-role-filters", file: GW, filter: A, find: "const role = query.role && SESSION_ROLES.includes(query.role) ? query.role : undefined;", replace: "const role = query.role;", what: "an unknown role value is passed to the filter instead of being ignored" },
  { id: "m3153-archived-default-limit-is-fifty", file: GW, filter: A, find: "const DEFAULT_ARCHIVE_PAGE_LIMIT = 100;", replace: "const DEFAULT_ARCHIVE_PAGE_LIMIT = 50;", what: "the archived routes' default page size is fifty" },
  { id: "m3154-by-id-read-serves-a-live-session", file: DB, filter: A, find: "WHERE s.id = ? AND s.archived_at IS NOT NULL`).get(id);", replace: "WHERE s.id = ?`).get(id);", what: "the archived by-id read answers for a session that is not archived" },

  { id: "m3160-archived-list-rows-lose-archived-at", file: GW, filter: A, find: "return { ...s, snapshotExists: ids.has(s.id)", replace: "return { ...s, archivedAt: null, snapshotExists: ids.has(s.id)", what: "the cross-project archived list rows carry a null archivedAt" },
  { id: "m3161-archived-role-filter-after-the-page", file: DB, filter: A, edits: [ { find: "const roleClause = role ? \" AND s.role = @role\" : \"\";", replace: "const countRole = role ? \" AND s.role = @role\" : \"\"; const roleClause = \"\";" }, { find: "WHERE s.archived_at IS NOT NULL${roleClause}`).get(countParams).c", replace: "WHERE s.archived_at IS NOT NULL${countRole}`).get(countParams).c" }, { find: "return { total, limit: lim, rows: rows.map((r) => ({ ...toSession(r), projectName: r.project_name, agentName: r.agent_name })) };\n    }\n    /**\n     * A single archived session BY ID", replace: "return { total, limit: lim, rows: rows.filter((r) => !role || r.role === role).map((r) => ({ ...toSession(r), projectName: r.project_name, agentName: r.agent_name })) };\n    }\n    /**\n     * A single archived session BY ID" } ], what: "the cross-project archived list applies its role filter after the page limit instead of before" },
  { id: "m3162-archived-by-id-row-loses-archived-at", file: GW, filter: A, find: "return { ...s, snapshotExists: archivedTranscriptExists(s.projectId, s.id)", replace: "return { ...s, archivedAt: null, snapshotExists: archivedTranscriptExists(s.projectId, s.id)", what: "the archived by-id read carries a null archivedAt" },
  { id: "m3155-setup-fork-guard-off", file: SV, filter: U, find: 'if (src.role === "setup" && this.liveSetupSession(src.agentId)) {', replace: "if (false) {", what: "forking a setup session beside a live setup session is no longer refused" },
  { id: "m3156-setup-resume-guard-off", file: SV, filter: U, find: ".find((s) => s.id !== session.id && this.pty.isAlive(s.id));", replace: ".find((s) => false);", what: "resuming a setup session beside a live sibling is no longer refused" },
  { id: "m3157-setup-resume-refusal-is-not-a-409", file: GW, filter: U, find: "(e.message === MANAGER_SESSION_BARRED_ERROR || e.message === SETUP_SESSION_RESUME_BARRED_ERROR)", replace: "(e.message === MANAGER_SESSION_BARRED_ERROR)", what: "the resume route no longer maps the setup singleton refusal to a 409" },
  { id: "m3158-setup-fork-refusal-is-not-a-409", file: GW, filter: U, find: "e.message === SETUP_SESSION_FORK_BARRED_ERROR ||", replace: "false ||", what: "the fork route no longer maps the setup singleton refusal to a 409" },
  { id: "m3159-platform-fork-guard-off", file: SV, filter: U, find: 'if (src.role === "platform" && !isLoomDev()) {', replace: "if (false) {", what: "forking a platform session on a non-dev install is no longer refused" },
  { id: "m3148-foreign-home-message-reworded", file: GW, filter: H, find: "names a route owned by another session — this cannot be set as a home", replace: "names a route owned by another session", what: "the foreign-route refusal message loses its closing clause" },
];
