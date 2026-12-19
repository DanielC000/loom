import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { DaemonProcess, JUDGE_ROOT, tempDir } from "./daemon.mjs";
import { Api, McpClient, waitFor } from "./client.mjs";
import { checkGolden } from "./golden.mjs";
import { bootsOfSession, eventsOfBoot, eventsOfSession, promptsOfSession } from "./engine-events.mjs";
import { keepFailure } from "./failure-keep.mjs";
import { scrubHome } from "./scrub.mjs";
import { bootTimes, companionIds, companionLeaks, dropNewCompanions, engineGone, pidReused, reapAfterStop, settleKills, stopNewSessions } from "./teardown.mjs";
import { externalKill, noteRetry, retriesAllowed } from "./start-retries.mjs";
import { retryTeardownIfEligible, settleTeardown } from "./teardown-retry.mjs";
import { beginScenario, endScenario, guardRejections, leakError, takeLeaks } from "./rejection-guard.mjs";
import { installFetchRecorder, recordFakeMcp, setScenario, setSkipped, snapshot } from "./coverage.mjs";

export const GOLDEN_DIR = path.join(JUDGE_ROOT, "goldens");

function gitInit(dir) {
  const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q");
  fs.writeFileSync(path.join(dir, "README.md"), "# judge fixture\n");
  g("add", ".");
  g("-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
}

export const S = (id, title, covers, run, extra = {}) => ({ id, title, covers, run, ...extra });
export const own = (...a) => S(...a, { own: true });
export const shimOwn = (...a) => S(...a, { own: true, gitShim: true });
export const sweep = (...a) => S(...a, { sweep: true });

export class Ctx {
  constructor(scenario, daemon, { updateGoldens }) {
    this.scenario = scenario;
    this.daemon = daemon;
    this.api = new Api(daemon);
    this.updateGoldens = updateGoldens;
    this.checks = [];
    this.knownPaths = { home: daemon.loomHome };
    this._cleanup = [];
    this._done = [];
    this._n = 0;
  }

  /** Undo shared-daemon state the scenario created that later scenarios would otherwise read (runs even when the scenario throws). */
  onDone(fn) { this._done.push(fn); }

  uniq(prefix = "x") { return `${prefix}-${process.pid}-${Date.now().toString(36)}-${++this._n}`; }

  check(label, cond, detail) {
    this.checks.push({ label, ok: !!cond, detail: cond ? undefined : detail });
    return !!cond;
  }

  /** A check this host cannot run: counted as skipped, never as a pass, and the scenario reports PARTIAL. */
  skip(label, reason) {
    this.checks.push({ label, ok: true, skipped: true, detail: reason });
    setSkipped(this.scenario.id, label);
  }

  eq(label, actual, expected) {
    const ok = isDeepStrictEqual(actual, expected);
    return this.check(label, ok, ok ? undefined : `expected ${JSON.stringify(expected)?.slice(0, 300)} got ${JSON.stringify(actual)?.slice(0, 300)}`);
  }

  status(label, res, expected) {
    return this.check(`${label} -> HTTP ${expected}`, res.status === expected, `got ${res.status}: ${String(res.text).slice(0, 300)}`);
  }

  /**
   * Compare a normalised value with goldens/<scenario>.<label>.json (a string value: .txt), written with --update-goldens.
   * `opts` is the normaliser's own option set (`volatileKeys`, `epochs`, `keepBackslashes`; see lib/normalize.mjs); `as` names another scenario's golden
   * (`<scenario>.<label>`) so one recorded file can be the expectation of several scenarios.
   */
  golden(label, value, { as, ...opts } = {}) {
    const r = checkGolden({ dir: GOLDEN_DIR, name: as ?? `${this.scenario.id}.${label}`, value, normalizerOpts: { paths: this.knownPaths, ...opts }, updateGoldens: this.updateGoldens && !as });
    this.check(r.updated ? `golden ${label} (updated)` : `golden ${label}`, r.ok, r.detail);
  }

  makeRepo() {
    const dir = tempDir("ljr-");
    gitInit(dir);
    this._cleanup.push(dir);
    this.knownPaths.repo ??= dir;
    return dir;
  }

  async project(name, extra = {}) {
    const repoPath = extra.repoPath ?? this.makeRepo();
    const r = await this.api.post("/api/projects", { name: name ?? this.uniq("p"), repoPath, ...extra });
    if (r.status !== 201) throw new Error(`project create failed ${r.status}: ${r.text}`);
    return r.json;
  }

  async agent(projectId, name) {
    const r = await this.api.post(`/api/projects/${projectId}/agents`, { name: name ?? this.uniq("a") });
    if (r.status !== 201) throw new Error(`agent create failed ${r.status}: ${r.text}`);
    return r.json;
  }

  fakeEvents() {
    try {
      return fs.readFileSync(this.daemon.env.JUDGE_FAKE_CLAUDE_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch { return []; }
  }

  /** Whether a pid an engine once had is no longer that engine (dead, or reused by another process); the shared predicate with this run's boot times. */
  pidReused(pid) { return pidReused(pid, this.daemon.root, { bootAt: () => bootTimes(this.fakeEvents()) }); }
  engineGone(pid) { return engineGone(pid, this.daemon.root, { bootAt: () => bootTimes(this.fakeEvents()) }); }

  /** Start a session through REST and wait until the daemon reports the engine session captured + ready. */
  async session(agentId, role = "plain") {
    for (let attempt = 0; ; attempt++) {
      const started = await this._startOnce(agentId, role);
      let outcome = started;
      if (started.sess) {
        const id = started.sess.id;
        outcome = await waitFor(async () => {
          const s = (await this.api.get("/api/sessions")).json.find((x) => x.id === id);
          if (s?.engineSessionId && s.reachedReadyAt) return { row: s };
          const kill = this.killedFromOutside(id);
          return kill ? { kill, id } : null;
        }, { what: `session ${id} ready` });
        if (outcome.row) return { ...started.sess, row: outcome.row };
      }
      this._retryOrThrow(outcome, attempt);
    }
  }

  /** Start a session and wait only until the fake engine has booted (its credentials are known), not until the daemon marks it ready. */
  async startSession(agentId, role = "plain") {
    for (let attempt = 0; ; attempt++) {
      const started = await this._startOnce(agentId, role);
      if (started.sess) return started.sess;
      this._retryOrThrow(started, attempt);
    }
  }

  /** POST the session, then wait for its engine boot or for evidence the engine was killed from outside (`kill`, see lib/start-retries.mjs). */
  async _startOnce(agentId, role) {
    await settleKills();
    const postedAt = Date.now();
    const r = await this.api.post(`/api/agents/${agentId}/sessions`, { role });
    if (r.status !== 200 && r.status !== 201) throw new Error(`session start failed ${r.status}: ${r.text}`);
    const id = r.json.id;
    const seen = await waitFor(() => { const boot = this.bootOf(id); if (boot) return { boot }; const kill = this.killedFromOutside(id, postedAt); return kill ? { kill } : null; }, { what: `session ${id} engine booted` });
    return seen.boot ? { sess: { id, start: r.json, boot: () => this.bootOf(id) } } : { kill: seen.kill, id };
  }

  killedFromOutside(id, since) { return externalKill(this.daemon.stdoutAll, () => this.fakeEvents(), id, since); }

  /** One retry per session start, and only against the TS reference; a second kill, or a kill where retries are refused, fails loudly. */
  _retryOrThrow({ kill, id }, attempt) {
    if (!retriesAllowed()) throw new Error(`session ${id} engine was killed from outside (pty pid ${kill.pid}) and a retry is refused when judging another daemon or running a mutant`);
    if (attempt >= 1) throw new Error(`session ${id} engine was killed from outside again on its retry (pty pid ${kill.pid})`);
    noteRetry(this.scenario.id, id, kill);
  }

  bootOf(id) {
    return bootsOfSession(this.fakeEvents(), id).pop();
  }

  /** Every event the engines booted for session `id` produced; never another engine's that reused a pid. */
  eventsOf(id) {
    return eventsOfSession(this.fakeEvents(), id);
  }

  /** The events of one engine boot (a `bootOf` result), never those of an earlier or later engine that had the same pid. */
  eventsOfBoot(boot) {
    return eventsOfBoot(this.fakeEvents(), boot);
  }

  /** How many engine boots one session id has had; a resume keeps the id, so read it BEFORE the resume and pass it to `bootAfter`. */
  bootCount(id) {
    return bootsOfSession(this.fakeEvents(), id).length;
  }

  /** Wait for a boot of `id` past the `before` count (`bootCount(id)` taken before the resume) and return it: `bootOf` alone returns the previous incarnation's boot at once. */
  async bootAfter(id, before, opts = {}) {
    return waitFor(() => (this.bootCount(id) > before ? this.bootOf(id) : null), { what: `a new engine boot of ${id}`, ...opts });
  }

  /** Prompt texts the engine process(es) of one session have received, oldest first. */
  promptsOf(id) {
    return promptsOfSession(this.fakeEvents(), id);
  }

  /** Wait until the session has taken its kickoff turn and is idle again. */
  async idle(id) {
    try {
      await waitFor(async () => this.promptsOf(id).length >= 1 && (await this.sessionRow(id))?.busy === false, { what: `session ${id} idle after its kickoff`, timeoutMs: 40000 });
    } catch (e) {
      const row = await this.sessionRow(id).catch(() => undefined);
      throw new Error(`${e.message} | prompts=${this.promptsOf(id).length} boots=${this.bootCount(id)} busy=${row?.busy} status=${row?.status} ready=${row?.reachedReadyAt} | ${this.engineTimeline(id)}`);
    }
  }

  /** Failure-path only: this session's engine events as offsets from its latest boot, by event name alone (a boot record carries credentials and a prompt its text). */
  engineTimeline(id) {
    const boot = this.bootOf(id);
    if (!boot) return "no engine boot";
    const mine = this.eventsOfBoot(boot);
    const at = (e) => (e ? `+${e.t - boot.t}ms` : "never");
    const label = (e) => `${at(e)} ${e.ev}${e.event ? `:${e.event}` : ""}`;
    const tail = mine.slice(-12).map(label).join(", ");
    return scrubHome(`sinceBootMs=${Date.now() - boot.t} firstPrompt=${at(mine.find((e) => e.ev === "prompt"))} lastHook=${at(mine.filter((e) => e.ev === "hook").pop())} engineTail=[${tail}]`);
  }

  /** A manager session on a fresh project, with an initialised orchestration MCP client. */
  async manager(project) {
    const p = project ?? await this.project();
    const agent = await this.agent(p.id, "mgr");
    const sess = await this.session(agent.id, "manager");
    const orch = this.mcp(sess, "loom-orchestration");
    await orch.init();
    return { p, agent, sess, orch, api: this.api };
  }

  /** Spawn a worker on a new task through the manager's real worker_spawn; resolves once the worker's engine booted. */
  async worker(mgr, { title = "feat(judge): worker task", kickoffPrompt = "judge kickoff", agent: given } = {}) {
    await settleKills();
    const task = (await this.api.post(`/api/projects/${mgr.p.id}/tasks`, { title, body: "judge body" })).json;
    const agent = given ?? await this.agent(mgr.p.id, this.uniq("w"));
    const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt });
    if (spawn.isError || !spawn.data?.workerSessionId) throw new Error(`worker_spawn failed: ${JSON.stringify(spawn.data)}`);
    const { workerSessionId: id, worktreePath, branch } = spawn.data;
    await waitFor(() => this.bootOf(id), { what: `worker ${id} engine boot` });
    const mcp = async (server = "loom-orchestration") => { const m = this.mcp({ id, boot: () => this.bootOf(id) }, server); await m.init(); return m; };
    return { id, task, agent, worktreePath, branch, spawn: spawn.data, mcp };
  }

  /** Commit one file in a worker's worktree, as the real engine would. */
  commitIn(worktreePath, file, text, subject) {
    fs.writeFileSync(path.join(worktreePath, file), text);
    const g = (...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: worktreePath, stdio: "ignore" });
    g("add", file); g("commit", "-q", "-m", subject);
  }

  /** The per-session hook credential: the last argument of the hook relay command the engine was configured with. */
  hookToken(sess) { return sess.boot().hookCommand.trim().split(/\s+/).pop(); }

  async sessionRow(id) { return (await this.api.get("/api/sessions")).json.find((x) => x.id === id); }

  /** An MCP client for one of the session's router mounts, authenticated with the real per-session token. */
  mcp(sess, server = "loom-tasks") {
    const boot = sess.boot();
    if (!boot) throw new Error("fake claude boot record not found");
    const url = boot.mcpServers[server];
    if (!url) throw new Error(`session has no ${server} mount (has ${Object.keys(boot.mcpServers)})`);
    const client = new McpClient(url, boot.mcpToken);
    client.notes = () => this.promptsOf(sess.id);
    return client;
  }
}

/** One run, its teardown-retry pass included, under one rejection guard. */
export const runScenarios = (scenarios, opts = {}) => guardRejections(() => runPasses(scenarios, opts));

async function runPasses(scenarios, { updateGoldens = false, bail = false, bailFile = null, log = console.log, coverageFile = null, retryTeardown = true, reap = reapAfterStop } = {}) { // `reap` is a seam for the runner-teardown selftest
  installFetchRecorder();
  const results = [];
  const daemonState = (d) => {
    const tail = scrubHome(d.stderrTail).slice(-600);
    return d.exited
      ? `the daemon exited (code ${d.exited.code}, signal ${d.exited.sig}); stderr tail: ${tail}`
      : `the daemon process is still alive (pid ${d.child.pid}) but is not answering; stderr tail: ${tail}`;
  };
  let shared = null;
  const getShared = async () => (shared ??= await new DaemonProcess().start());
  try {
    for (const sc of scenarios) {
      if (bailFile && fs.existsSync(bailFile)) break;
      const t0 = Date.now();
      let daemon;
      let ctx;
      let before = new Set();
      let companionsBefore = new Set();
      let fakeLogStart = 0;
      const res = { id: sc.id, title: sc.title, covers: sc.covers ?? [], ok: false, checks: [], error: null, ms: 0, enginesLate: 0, enginesStuck: 0 };
      beginScenario(sc.id);
      const chargeLeaks = async () => {
        const leaked = leakError(await takeLeaks());
        if (leaked) Object.assign(res, { ok: false, error: res.error ? `${res.error} | ${leaked}` : leaked, teardownFailure: null });
      };
      try {
        daemon = sc.own ? await new DaemonProcess(sc.env, { gitShim: sc.gitShim }).start() : await getShared();
        ctx = new Ctx(sc, daemon, { updateGoldens });
        before = new Set(((await ctx.api.get("/api/sessions")).json ?? []).map((s) => s.id));
        companionsBefore = new Set(await companionIds(ctx.api));
        setScenario(sc.id, sc.covers ?? [], !!sc.sweep);
        fakeLogStart = ctx.fakeEvents().length;
        await sc.run(ctx);
        const leaks = daemon.exited ? [] : companionLeaks((await ctx.api.get("/api/companion/config")).json, (await ctx.api.get("/api/companion/status")).json); // a scenario that shut its daemon down has no gateway left to leak
        if (leaks.length) ctx.check("hermetic: no enabled companion holds a bot token (the daemon would dial out)", false, `leaked: ${leaks.join(",")}`);
        for (const e of ctx.fakeEvents().slice(fakeLogStart).filter((x) => x.ev === "mcp-result")) recordFakeMcp(e.server, e.tool, e.out);
        res.checks = ctx.checks;
        res.ok = ctx.checks.length > 0 && ctx.checks.every((c) => c.ok);
        if (!ctx.checks.length) res.error = "scenario made no checks";
      } catch (e) {
        res.error = e?.stack?.split("\n").slice(0, 4).join(" | ") ?? String(e);
        res.checks = ctx?.checks ?? [];
      } finally {
        setScenario(null);
        await chargeLeaks();
        const exitedBefore = daemon?.exited; // before the teardown below stops an own daemon on purpose
        const daemonCrashed = !!exitedBefore && !(sc.own && exitedBefore.code === 0 && !exitedBefore.sig);
        if (daemonCrashed) console.error(`[diag] ${sc.id}: ${daemonState(daemon)}`);
        for (const fn of ctx?._done ?? []) { try { await fn(); } catch { /* best-effort */ } }
        const preStop = ctx ? ctx.fakeEvents().slice(fakeLogStart) : [];
        const keep = () => {
          try { console.error(`[diag] ${sc.id}: kept ${keepFailure({ scenarioId: sc.id, error: res.error, daemon, events: preStop })}`); } catch (e) { console.error(`[diag] ${sc.id}: could not keep the failure dump: ${e.message}`); }
        };
        const redBeforeTeardown = !!daemon && (!!res.error || res.checks.some((c) => !c.ok));
        if (redBeforeTeardown) keep();
        let stopError = null;
        const stopScenario = async () => {
          if (sc.own && daemon) await daemon.stop();
          else if (ctx) { try { await dropNewCompanions(ctx.api, companionsBefore); await stopNewSessions(ctx.api, before); } catch (e) { stopError = e.message; } }
        };
        const { late, stuck, detail } = await reap(() => (ctx ? ctx.fakeEvents() : []), fakeLogStart, stopScenario, daemon?.root);
        Object.assign(res, settleTeardown({ ok: res.ok, error: res.error, stopError, stuck, detail, daemonCrashed, daemonNote: daemon && (!sc.own || exitedBefore) ? daemonState(daemon) : null }));
        await chargeLeaks();
        res.enginesLate = late.length;
        res.enginesStuck = stuck.length;
        if (stuck.length && daemon && !redBeforeTeardown) keep();
        for (const d of ctx?._cleanup ?? []) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ } }
        if (!sc.own && daemon === shared && (stopError || stuck.length)) { shared = null; await daemon.stop(); } // a session the daemon could not stop is resumed by every later restart in the shard; the scenario still fails and is counted
      }
      endScenario();
      res.ms = Date.now() - t0;
      results.push(res);
      const skipped = res.checks.filter((c) => c.skipped);
      log(`${res.ok ? (skipped.length ? "PARTIAL" : "PASS") : "FAIL"}  ${sc.id}  ${sc.title}  (${res.checks.length} checks${skipped.length ? `, ${skipped.length} SKIPPED` : ""}, ${res.ms}ms)`);
      for (const f of skipped) log(`        ~ SKIPPED ${f.label} -- ${f.detail}`);
      for (const f of res.checks.filter((c) => !c.ok)) log(`        x ${f.label}${f.detail ? ` -- ${f.detail}` : ""}`);
      if (res.enginesLate) log(`        ~ ${res.enginesLate} fake engine process(es) outlived the daemon's stop and died within the bound`);
      if (res.error) log(`        ! ${res.error}`);
      if (bail && !res.ok) {
        if (bailFile) fs.writeFileSync(bailFile, sc.id);
        break;
      }
    }
  } finally {
    if (shared) await shared.stop();
  }
  const retried = await retryTeardownIfEligible(results, scenarios, { retryTeardown, bail, log, runOne: (sc) => runScenarios([sc], { updateGoldens, log, reap, retryTeardown: false }) });
  results.splice(0, results.length, ...retried);
  if (coverageFile) {
    const prior = fs.existsSync(coverageFile) ? JSON.parse(fs.readFileSync(coverageFile, "utf8")) : {}; // chunked runs accumulate; delete the file for a clean full run
    const merged = { ...prior, ...snapshot() };
    fs.writeFileSync(coverageFile, JSON.stringify(Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b))), null, 1) + "\n");
  }
  return results;
}
