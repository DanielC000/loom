// B1 pty round 1: the environment an engine process is started with (TS tests spawn-env, spawn-env-loopback-no-proxy, spawn-env-openai-scrub,
// project-work-dir-ambient-env-scrub). The daemon of the scenario carries a planted environment; the fake engine's boot record lists the names it was given.
import path from "node:path";
import { realTmpdir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";

const POLLUTED_WORK_DIR = path.join(realTmpdir(), "judge-polluted-work-dir");
const CANARY = "sk-JUDGE-CANARY-pty-r1";
const LOOPBACK = ["127.0.0.1", "localhost", "::1"];
const ci = (env, name) => Object.entries(env).filter(([k]) => k.toLowerCase() === name.toLowerCase()).map(([, v]) => v);
const SPELLINGS = 2; // the engine's environment lists both NO_PROXY and no_proxy on every host, Windows included
const norm = (p) => String(p).replaceAll("\\", "/").toLowerCase();

export default [
  S("pty-spawn-env-carries-the-safety-recipe-and-a-project-override-wins", "an engine started by a daemon whose own environment carries GIT_PAGER and PAGER set to less, a corporate NO_PROXY, an HTTP proxy, OpenAI keys, CLAUDECODE, a CLAUDE_CODE_ variable and a polluted LOOM_PROJECT_WORK_DIR gets GIT_PAGER, PAGER, GIT_TERMINAL_PROMPT, the UTF-8 Python variables and LOOM_WORKTREE set to its own working directory, the loopback hosts appended to NO_PROXY after the inherited ones, the proxy and OpenAI variables passed through unchanged, CLAUDECODE and the other CLAUDE_CODE_ variables dropped and the project's own work directory in place of the polluted one; a project sessionEnv then overrides PAGER, the terminal prompt, the Python variables and LOOM_WORKTREE but never GIT_PAGER, and its NO_PROXY replaces the inherited one before the loopback hosts are appended; a worker's LOOM_WORKTREE is its own worktree", ["POST /api/agents/:id/sessions", "PATCH /api/projects/:id/config", "spawn recipe invariant (env scrub, per-role disallowedTools)"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const first = (await c.startSession(a.id)).boot();
    const env = first.spawnEnv;
    c.eq("the recipe variables replace what the daemon inherited and the Python variables are set", [env.GIT_PAGER, ci(env, "PAGER"), env.GIT_TERMINAL_PROMPT, env.PYTHONIOENCODING, env.PYTHONUTF8], ["cat", ["cat"], "0", "utf-8", "1"]);
    c.eq("LOOM_WORKTREE is the session's own working directory (the project's repository)", norm(env.LOOM_WORKTREE), norm(p.repoPath));
    const noProxy = ci(env, "NO_PROXY");
    c.eq("NO_PROXY keeps the inherited hosts in order, trimmed, and appends the loopback hosts once, under both spellings", noProxy, Array(SPELLINGS).fill(["corp.example", ".internal", ...LOOPBACK].join(",")));
    c.eq("the inherited proxy URL passes through", ci(env, "HTTP_PROXY"), ["http://proxy.invalid:1"]);
    c.eq("a claude engine is handed the daemon's own OpenAI key, Codex key and Codex access token untouched", [env.OPENAI_API_KEY, env.CODEX_API_KEY, env.CODEX_ACCESS_TOKEN], [CANARY, CANARY, CANARY]);
    c.eq("CLAUDECODE and CLAUDE_CODE_ENTRYPOINT are dropped while the two alternate-screen variables the daemon sets itself remain", first.envNames, ["CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT", "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"]);
    c.eq("LOOM_PROJECT_WORK_DIR is exactly the project's own work directory next to the daemon's home, not the polluted inherited one", [norm(env.LOOM_PROJECT_WORK_DIR), norm(env.LOOM_PROJECT_WORK_DIR) === norm(POLLUTED_WORK_DIR)], [norm(`${c.daemon.loomHome}-projects/${p.id}`), false]);

    const patch = await c.api.patch(`/api/projects/${p.id}/config`, { config: { sessionEnv: { PAGER: "more", GIT_TERMINAL_PROMPT: "1", LOOM_WORKTREE: "/overridden", PYTHONIOENCODING: "cp1252", PYTHONUTF8: "0", NO_PROXY: "override.example" } } });
    c.status("(setup) the project's sessionEnv carries non-default values", patch, 200);
    const over = (await c.startSession((await c.agent(p.id)).id)).boot().spawnEnv;
    c.eq("the sessionEnv values win for the variables it names", [ci(over, "PAGER"), over.GIT_TERMINAL_PROMPT, over.LOOM_WORKTREE, over.PYTHONIOENCODING, over.PYTHONUTF8], [["more"], "1", "/overridden", "cp1252", "0"]);
    c.eq("a recipe variable the sessionEnv does not name keeps its default", over.GIT_PAGER, "cat");
    const overNoProxy = ci(over, "NO_PROXY");
    c.eq("the sessionEnv NO_PROXY replaces the inherited value and the loopback hosts are appended to it", overNoProxy, Array(SPELLINGS).fill(["override.example", ...LOOPBACK].join(",")));

    await c.api.patch(`/api/projects/${p.id}/config`, { unset: ["sessionEnv.LOOM_WORKTREE"] });
    const mgr = await c.manager(p);
    const w = await c.worker(mgr);
    const worker = c.bootOf(w.id).spawnEnv;
    c.eq("a worker's LOOM_WORKTREE is its own worktree, not the repository", [norm(worker.LOOM_WORKTREE), norm(worker.LOOM_WORKTREE) === norm(p.repoPath)], [norm(w.worktreePath), false]);
  }, { own: true, env: { GIT_PAGER: "less", PAGER: "less", NO_PROXY: "corp.example, .internal", HTTP_PROXY: "http://proxy.invalid:1", OPENAI_API_KEY: CANARY, CODEX_API_KEY: CANARY, CODEX_ACCESS_TOKEN: CANARY, CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", LOOM_PROJECT_WORK_DIR: POLLUTED_WORK_DIR } }),
];
