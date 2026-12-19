// B1 pty round 1: the per-session settings file an engine is started with and the permission mode it boots in (TS tests settings-auto-mode-prompt,
// settings-auto-mode-setup-off, skill-shell-execution-disable-settings, settings-hooks-shape, loom-home-write-deny, transcript-root-deny-chokepoint,
// boot-mode-settings-argv-coupling, worker-mode-default, spawn-allow-baseline, fork-allow-baseline). The fake engine's boot record carries the parsed
// `--settings` file (`settings`) and its argv.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const SPELLINGS = process.platform === "win32" ? 2 : 1; // the daemon writes a drive-rooted and a plain spelling of each path on Windows, one on POSIX
const norm =(s) => String(s).replaceAll("\\", "/").toLowerCase();
const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const OFF = { "auto-mode-setup": "off" };
const LOOM_HOME_REGISTRY = [".env", ".gitignore", "archives/**", "attachments/**", "backups/**", "bin/**", "codescape/**", "codex-rollout-archive/**", "companion-memory/**", "companion-skills/**", "crash.log", "daemon-supervisor.pid", "daemon.pid", "deploy-backup/**", "gate-output/**", "gate-timing/**", "gateway-loopback.key", "last-shutdown.json", "logs/**", "loom.db", "loom.db-shm", "loom.db-wal", "merge-danger-latches/**", "merge-quarantines/**", "node/**", "python/**", "reports/**", "restart-intent.json", "secret.key", "skill-base/**", "skill-provenance.json", "skills/**", "tmp/claude-usage.json", "tmp/companion-audio/**", "tmp/decision-records/**", "tmp/git-sentinel/**", "tmp/settings/**", "update-config.json"];
const INSTRUCTION_REGISTRY = [".claude/**", ".claude/AGENTS.md", ".claude/rules/**", "AGENTS.md", "CLAUDE.local.md", "CLAUDE.md", "PLATFORM-LEAD-RESUME*.md"];
const SKILL_SHELL_OFF_ROLES = ["worker", "setup", "auditor", "workspace-auditor", "assistant"];
const SKILL_SHELL_UNTOUCHED_ROLES = ["plain", "manager", "platform"];
const BLANKET_TRANSCRIPT_ROLES = ["manager", "platform", "setup", "auditor", "workspace-auditor", "assistant"];
const TRANSCRIPT_BLANKET = "Read(~/.claude/projects/**)";

/** The LOOM_HOME-relative parts of the `Edit(...)` rules of one settings file, one entry per rule (both spellings of a path appear). */
const editedUnderHome = (c, settings) => {
  const home = norm(c.daemon.loomHome).replace(/^[a-z]:/, "");
  return settings.permissions.deny.filter((d) => d.startsWith("Edit(")).map((d) => { const n = d.slice(5, -1).replaceAll("\\", "/"); const at = n.toLowerCase().indexOf(home); return at < 0 ? `<outside:${n}>` : n.slice(at + home.length + 1); });
};
const countOf = (list) => { const m = new Map(); for (const x of list) m.set(x, (m.get(x) ?? 0) + 1); return m; };

export default [
  S("pty-settings-file-carries-the-fixed-keys-and-the-role-scoped-ones", "the settings file every engine is started with carries skipAutoPermissionPrompt, the auto-mode-setup skill switched off, includeCoAuthoredBy false and the resume thresholds in every role; disableSkillShellExecution is true exactly for the worker, Setup Assistant, Auditor, Workspace Auditor and assistant roles and absent for a plain session, a manager and the Lead; every hook group of every event is a command with a string, the session start, prompt, stop, tool and sub-agent events are present, and the tool group is a matcher beside a well-formed hooks array", ["POST /api/agents/:id/sessions", "spawn recipe invariant (env scrub, per-role disallowedTools)"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const boots = {};
    for (const role of ["plain", "setup", "auditor", "workspace-auditor"]) boots[role] = (await c.startSession(a.id, role)).boot();
    boots.platform = (await c.startSession((await c.api.get("/api/setup/home")).json.agents[0].id, "platform")).boot();
    const mgr = await c.manager(p);
    boots.manager = mgr.sess.boot();
    boots.worker = c.bootOf((await c.worker(mgr)).id);
    const comp = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
    boots.assistant = await waitFor(() => c.bootOf(comp.json.sessionId), { what: "assistant engine booted" });
    c.eq("(setup) every role under test started an engine", Object.keys(boots).sort(), ["assistant", "auditor", "manager", "plain", "platform", "setup", "worker", "workspace-auditor"]);

    for (const [role, boot] of Object.entries(boots)) {
      const s = boot.settings;
      c.eq(`${role}: the fixed keys are present with their values`, [s.skipAutoPermissionPrompt, s.skillOverrides, s.includeCoAuthoredBy, typeof s.env?.CLAUDE_CODE_RESUME_THRESHOLD_MINUTES, typeof s.env?.CLAUDE_CODE_RESUME_TOKEN_THRESHOLD], [true, OFF, false, "string", "string"]);
      const hooks = s.hooks ?? {};
      const bad = Object.entries(hooks).flatMap(([event, groups]) => (Array.isArray(groups) ? groups : [null]).flatMap((g, i) => (Array.isArray(g?.hooks) && g.hooks.length > 0 && g.hooks.every((h) => h?.type === "command" && typeof h.command === "string") ? [] : [`${event}[${i}]`])));
      c.eq(`${role}: every hook group is a non-empty hooks array of command entries`, bad, []);
      c.eq(`${role}: every lifecycle, tool and sub-agent event is configured with a non-empty list of groups`, ["InstructionsLoaded", "PostToolUse", "PreToolUse", "SessionStart", "Stop", "StopFailure", "SubagentStart", "SubagentStop", "UserPromptSubmit"].filter((e) => !(Array.isArray(hooks[e]) && hooks[e].length > 0)), []);
      c.eq(`${role}: the tool event carries its matcher beside a hooks array and the sub-agent stop event has no matcher`, [typeof hooks.PreToolUse?.[0]?.matcher, Array.isArray(hooks.PreToolUse?.[0]?.hooks), hooks.SubagentStop?.[0]?.matcher], ["string", true, undefined]);
    }
    c.eq("a plain session of a project with the document lint on has a Write|Edit group under PostToolUse", boots.plain.settings.hooks.PostToolUse.some((g) => g.matcher === "Write|Edit"), true);
    for (const role of SKILL_SHELL_OFF_ROLES) c.eq(`${role}: disableSkillShellExecution is true`, boots[role].settings.disableSkillShellExecution, true);
    for (const role of SKILL_SHELL_UNTOUCHED_ROLES) c.eq(`${role}: the key is absent, not false`, "disableSkillShellExecution" in boots[role].settings, false);

    const groupMatchers = (b) => (b.settings.hooks.PostToolUse ?? []).map((g) => g.matcher);
    c.eq("a repository with no decision-record store has no Read group under PostToolUse", groupMatchers(boots.plain).includes("Read"), false);
    const recordsRepo = c.makeRepo();
    fs.mkdirSync(path.join(recordsRepo, "docs", "decisions"), { recursive: true });
    const withRecords = await c.project(undefined, { repoPath: recordsRepo });
    const withRecordsBoot = (await c.startSession((await c.agent(withRecords.id)).id, "plain")).boot();
    c.eq("a repository with a docs/decisions directory has the Read group beside the Write and Edit one", [groupMatchers(withRecordsBoot).filter((m) => m === "Read").length, groupMatchers(withRecordsBoot).includes("Write|Edit")], [1, true]);
    c.eq("every hook group of that session is still a command array", Object.values(withRecordsBoot.settings.hooks).flat().every((g) => Array.isArray(g.hooks) && g.hooks.length > 0 && g.hooks.every((h) => h.type === "command" && typeof h.command === "string")), true);
    const noLint = await c.project();
    c.status("(setup) the project turns the document lint off", await c.api.patch(`/api/projects/${noLint.id}/config`, { config: { docLint: false } }), 200);
    const noLintBoot = (await c.startSession((await c.agent(noLint.id)).id, "plain")).boot();
    const noLintHooks = noLintBoot.settings.hooks;
    c.eq("with the document lint off no Write and Edit group is wired and every event is still a well-formed non-empty list", [(noLintHooks.PostToolUse ?? []).some((g) => g.matcher === "Write|Edit"), ["InstructionsLoaded", "PreToolUse", "SessionStart", "Stop", "StopFailure", "SubagentStart", "SubagentStop", "UserPromptSubmit"].filter((e) => !(Array.isArray(noLintHooks[e]) && noLintHooks[e].length > 0)), Object.values(noLintHooks).flat().every((g) => Array.isArray(g.hooks) && g.hooks.every((h) => h.type === "command" && typeof h.command === "string"))], [false, [], true]);
    c.eq("with the document lint off the prompt skip, the setup switch and the co-author flag are unchanged", [noLintBoot.settings.skipAutoPermissionPrompt, noLintBoot.settings.skillOverrides, noLintBoot.settings.includeCoAuthoredBy], [true, OFF, false]);
  }, { own: true }),

  S("pty-settings-file-denies-the-loom-home-files-and-the-transcripts-by-role", "every engine's settings file denies edits of exactly the registered LOOM_HOME files and directories (a drive-rooted and a plain spelling of each on Windows and one on POSIX, no Write rule, and never scratch, workspaces or runs); a manager, worker, Setup Assistant, Auditor, Workspace Auditor and assistant also deny edits of the instruction files, a plain session and the Lead do not; the blanket transcript read deny is carried by the manager, Lead, Setup Assistant, Auditor, Workspace Auditor and assistant and not by a plain session or a worker, whose deny names every other project's transcripts and the home's own and not its own project's; a project's own deny entry survives beside them", ["POST /api/agents/:id/sessions", "PATCH /api/projects/:id/config"], async (c) => {
    const other = await c.project();
    const p = await c.project();
    const a = await c.agent(p.id);
    const CUSTOM = "Read(./judge-custom-secret)";
    c.status("(setup) the project carries its own deny entry", await c.api.patch(`/api/projects/${p.id}/config`, { config: { permission: { deny: [CUSTOM] } } }), 200);
    const boots = {};
    for (const role of ["plain", "setup", "auditor", "workspace-auditor"]) boots[role] = (await c.startSession(a.id, role)).boot();
    boots.platform = (await c.startSession((await c.api.get("/api/setup/home")).json.agents[0].id, "platform")).boot();
    const mgr = await c.manager(p);
    boots.manager = mgr.sess.boot();
    const w = await c.worker(mgr);
    boots.worker = c.bootOf(w.id);
    const comp = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
    boots.assistant = await waitFor(() => c.bootOf(comp.json.sessionId), { what: "assistant engine booted" });

    for (const [role, boot] of Object.entries(boots)) {
      const s = boot.settings;
      const rel = editedUnderHome(c, s);
      const counts = countOf(rel);
      const wantInstruction = !["plain", "platform"].includes(role);
      const want = [...LOOM_HOME_REGISTRY, ...(wantInstruction ? INSTRUCTION_REGISTRY : [])].sort();
      c.eq(`${role}: every registered LOOM_HOME path is denied for editing, exactly once per spelling${wantInstruction ? ", with the instruction files" : ", without the instruction files"}`, [[...counts.keys()].sort(), [...new Set(counts.values())]], [want, [SPELLINGS]]);
      c.eq(`${role}: no Write rule is issued and scratch, workspaces and runs are never denied`, [s.permissions.deny.filter((d) => d.startsWith("Write(")), rel.filter((r) => /^(scratch|workspaces|runs)(\/|$)/.test(r))], [[], []]);
      if (!["assistant", "platform"].includes(role)) c.eq(`${role}: the project's own deny entry survives beside the LOOM_HOME rules`, s.permissions.deny.includes(CUSTOM), true);
      c.eq(`${role}: the blanket transcript read deny is ${BLANKET_TRANSCRIPT_ROLES.includes(role) ? "present" : "absent"}`, s.permissions.deny.includes(TRANSCRIPT_BLANKET), BLANKET_TRANSCRIPT_ROLES.includes(role));
      c.eq(`${role}: the settings directory is denied for reading under both spellings`, s.permissions.deny.filter((d) => d.startsWith("Read(") && norm(d).includes("/tmp/settings/**")).length, SPELLINGS);
      const unaccounted = s.permissions.deny.filter((d) => !d.startsWith("Edit(") && !(d.startsWith("Read(") && norm(d).includes("/tmp/settings/**")) && !d.startsWith("Read(~/.claude/projects/") && d !== CUSTOM);
      c.eq(`${role}: nothing but the LOOM_HOME edits, the settings directory, transcript reads and the project's own entry is denied`, unaccounted, []);
    }
    const workerReads = boots.worker.settings.permissions.deny.filter((d) => d.startsWith("Read(~/.claude/projects/"));
    const homeProject = (await c.api.get("/api/setup/home")).json.project;
    const encoded = (repoPath) => path.resolve(repoPath).replace(/[^a-zA-Z0-9]/g, "-");
    const pairOf = (proj) => [`Read(~/.claude/projects/*-${proj.id}-*/**)`, `Read(~/.claude/projects/${encoded(proj.repoPath)}/**)`];
    c.eq("(setup) the home project is a third project with its own repository path", [homeProject?.id !== p.id && homeProject?.id !== other.id, typeof homeProject?.repoPath], [true, "string"]);
    for (const [label, proj] of [["the other project", other], ["the home project", homeProject]]) {
      c.eq(`the worker's deny names both transcript rules of ${label}: its id pattern and its encoded repository path`, pairOf(proj).map((r) => workerReads.filter((d) => d === r).length), [1, 1]);
    }
    c.eq("the worker's deny names no transcript rule of its own project", [workerReads.some((d) => d.includes(p.id)), workerReads.includes(pairOf(p)[1])], [false, false]);
    c.eq("the worker's transcript reads are exactly the other projects' rule pairs", [...workerReads].sort(), [...pairOf(other), ...pairOf(homeProject)].sort());
  }, { own: true }),
];
