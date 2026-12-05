// B1 REST round 3, what a human config write and a project path write accept (TS tests config-bounds, tilde-expansion).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const git = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "ignore" });

export default [
  S("rest-project-config-bounds-every-orchestration-and-memory-number", "a human PATCH /api/projects/:id/config accepts and refuses each bounded number at its edges: the context ratios 0..1, the concurrency caps 1..100 whole, the minute and counter fields whole and non-negative, the gate and alert timeouts between their floors and ceilings, the memory budget and report interval whole numbers up to their ceilings, a gate command that splits into at least one step, an unknown key or a platform block never", ["PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project();
    const send = async (config) => c.api.patch(`/api/projects/${p.id}/config`, { config });
    const o = (x) => ({ orchestration: x });
    const m = (x) => ({ memory: x });
    const GATE_MAX = 2_147_483_647;
    const cases = [];
    const ratio = (key) => { cases.push([`${key}:5`, o({ [key]: 5 }), false], [`${key}:-0.1`, o({ [key]: -0.1 }), false], [`${key}:0`, o({ [key]: 0 }), true], [`${key}:1`, o({ [key]: 1 }), true]); };
    for (const k of ["recycleAtContextRatio", "emergencyRecycleAtContextRatio", "workerContextWarnRatio", "workerContextInterruptRatio"]) ratio(k);
    cases.push(["recycleAtContextRatio:0.8", o({ recycleAtContextRatio: 0.8 }), true], ["emergencyRecycleAtContextRatio:0.9", o({ emergencyRecycleAtContextRatio: 0.9 }), true], ["workerContextWarnRatio:0.6", o({ workerContextWarnRatio: 0.6 }), true], ["workerContextInterruptRatio:0.85", o({ workerContextInterruptRatio: 0.85 }), true]);
    for (const key of ["maxConcurrentWorkers", "maxConcurrentManagers"]) cases.push([`${key}:0`, o({ [key]: 0 }), false], [`${key}:-1`, o({ [key]: -1 }), false], [`${key}:1.5`, o({ [key]: 1.5 }), false], [`${key}:1000`, o({ [key]: 1000 }), false], [`${key}:3`, o({ [key]: 3 }), true], [`${key}:1`, o({ [key]: 1 }), true]);
    for (const key of ["idleNudgeMinutes", "maxUnansweredNudges", "idleDefaultSnoozeMinutes"]) cases.push([`${key}:-1`, o({ [key]: -1 }), false], [`${key}:2.5`, o({ [key]: 2.5 }), false], [`${key}:0`, o({ [key]: 0 }), true], [`${key}:30`, o({ [key]: 30 }), true]);
    cases.push(["gateCommandTimeoutMs:999", o({ gateCommandTimeoutMs: 999 }), false], [`gateCommandTimeoutMs:${GATE_MAX + 1}`, o({ gateCommandTimeoutMs: GATE_MAX + 1 }), false], ["gateCommandTimeoutMs:1500.5", o({ gateCommandTimeoutMs: 1500.5 }), false], ["gateCommandTimeoutMs:1000", o({ gateCommandTimeoutMs: 1000 }), true], [`gateCommandTimeoutMs:${GATE_MAX}`, o({ gateCommandTimeoutMs: GATE_MAX }), true], ["gateCommandTimeoutMs:120000", o({ gateCommandTimeoutMs: 120000 }), true], ["gateCommandTimeoutMs:14400000", o({ gateCommandTimeoutMs: 14_400_000 }), true], ["gateCommandTimeoutMs:2147483648", o({ gateCommandTimeoutMs: 2_147_483_648 }), false]);
    cases.push(["alertWebhookTimeoutMs:499", o({ alertWebhookTimeoutMs: 499 }), false], ["alertWebhookTimeoutMs:60001", o({ alertWebhookTimeoutMs: 60001 }), false], ["alertWebhookTimeoutMs:5000.5", o({ alertWebhookTimeoutMs: 5000.5 }), false], ["alertWebhookTimeoutMs:500", o({ alertWebhookTimeoutMs: 500 }), true], ["alertWebhookTimeoutMs:60000", o({ alertWebhookTimeoutMs: 60000 }), true], ["alertWebhookTimeoutMs:5000", o({ alertWebhookTimeoutMs: 5000 }), true]);
    cases.push(['gateCommand:""', o({ gateCommand: "" }), true], ['gateCommand:"   "', o({ gateCommand: "   " }), false], ['gateCommand:"&&"', o({ gateCommand: "&&" }), false], ['gateCommand:" && && "', o({ gateCommand: " && && " }), false], ['gateCommand:"pnpm build"', o({ gateCommand: "pnpm build" }), true], ['gateCommand:"pnpm build && pnpm test"', o({ gateCommand: "pnpm build && pnpm test" }), true]);
    cases.push(["a platform block", { platform: {} }, false], ["an unknown orchestration key", o({ bogusKey: 1 }), false]);
    cases.push(["memory.budgetTokens:25000", m({ budgetTokens: 25000 }), true], ["memory.budgetTokens:25001", m({ budgetTokens: 25001 }), false], ["memory.budgetTokens:0", m({ budgetTokens: 0 }), true], ["memory.budgetTokens:-1", m({ budgetTokens: -1 }), false], ["memory.budgetTokens:1.5", m({ budgetTokens: 1.5 }), false]);
    const seen = [];
    for (const [label, config] of cases) { const r = await send(config); seen.push([label, r.status === 200 ? true : r.status === 400 ? false : `status ${r.status}`]); }
    c.eq("every case is accepted (200) or refused (400) exactly as the bounds say", seen, cases.map(([label, , expected]) => [label, expected]));
    const named = [];
    for (const key of ["recycleAtContextRatio", "emergencyRecycleAtContextRatio", "workerContextWarnRatio", "workerContextInterruptRatio"]) { const r = await send(o({ [key]: 5 })); named.push([key, new RegExp(key).test(r.json?.error ?? "")]); }
    c.eq("a refused ratio's reason names the field", named, ["recycleAtContextRatio", "emergencyRecycleAtContextRatio", "workerContextWarnRatio", "workerContextInterruptRatio"].map((k) => [k, true]));
    const zeroStep = await send(o({ gateCommand: "&&" }));
    c.check("a gate command of only && is refused by the zero-step rule, not a generic type error", /must split into at least one non-empty step/.test(zeroStep.json?.error ?? ""), JSON.stringify(zeroStep.json));
    const full = await send(o({ maxConcurrentWorkers: 4, maxConcurrentManagers: 2, recycleAtContextRatio: 0.9, idleNudgeMinutes: 45, maxUnansweredNudges: 2, idleDefaultSnoozeMinutes: 30, gateCommandTimeoutMs: 90000, alertWebhookTimeoutMs: 8000 }));
    const stored = (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config?.orchestration;
    c.eq("a valid full override is accepted and round-trips unchanged", [full.status, stored?.recycleAtContextRatio, stored?.maxConcurrentWorkers, stored?.gateCommandTimeoutMs, stored?.alertWebhookTimeoutMs], [200, 0.9, 4, 90000, 8000]);
  }),

  S("rest-project-paths-expand-a-leading-tilde-against-the-daemons-home", "POST /api/projects and PATCH /api/projects/:id expand a leading ~ in repoPath, vaultPath and referenceRepos against the daemon's home and store the expanded absolute path, a bare ~ expands to the home then fails the git repository check naming the expanded path, a repo-only create leaves the vault path empty, a vault-only create pairs both paths, and a relocation keeps the vault-only fact", ["POST /api/projects", "PATCH /api/projects/:id"], async (c) => {
    const home = c.daemon.sandboxHome;
    const mkRepo = (rel) => { const r = path.join(home, rel); fs.mkdirSync(r, { recursive: true }); fs.writeFileSync(path.join(r, "README.md"), `# ${rel}\n`); git(r, "init", "-q"); git(r, "add", "."); git(r, "commit", "-q", "-m", "init"); return r; };
    const primary = mkRepo("projects/myrepo");
    const refRepo = mkRepo("projects/refrepo");
    const vaultDir = path.join(home, "projects", "myvault");
    fs.mkdirSync(vaultDir, { recursive: true });
    const created = await c.api.post("/api/projects", { name: c.uniq("tilde"), repoPath: "~/projects/myrepo", vaultPath: "~/projects/myvault", referenceRepos: ["~/projects/refrepo"] });
    c.eq("(B1) a ~/ repoPath, vaultPath and reference repo create 201", created.status, 201);
    c.eq("(B1) all three are stored as the expanded absolute paths", [created.json?.repoPath, created.json?.vaultPath, created.json?.referenceRepos?.[0]], [primary, vaultDir, refRepo]);
    const listed = (await c.api.get("/api/projects")).json.find((x) => x.id === created.json?.id);
    c.eq("(B1) and they persist, not only in the response", [listed?.repoPath, listed?.vaultPath], [primary, vaultDir]);
    const bare = await c.api.post("/api/projects", { name: c.uniq("bare"), repoPath: "~", vaultPath: "~" });
    c.eq("(B2) a bare ~ repoPath is a 400", bare.status, 400);
    c.check("(B2) and its error names the expanded home, not the literal ~", (bare.json?.error ?? "").includes(home), JSON.stringify(bare.json));
    const repoOnly = await c.api.post("/api/projects", { name: c.uniq("repoonly"), repoPath: "~/projects/myrepo" });
    c.eq("(B3) a repo-only create with a ~/ path is 201 and stores the expanded repoPath with an empty vaultPath", [repoOnly.status, repoOnly.json?.repoPath, repoOnly.json?.vaultPath], [201, primary, ""]);
    const vaultOnly = await c.api.post("/api/projects", { name: c.uniq("vaultonly"), vaultPath: "~/projects/refrepo" });
    c.eq("(B4) a vault-only create with a ~/ path is 201 and pairs repoPath and vaultPath at the expanded path", [vaultOnly.status, vaultOnly.json?.repoPath, vaultOnly.json?.vaultPath], [201, refRepo, refRepo]);
    for (const d of ["plainvault", "plainvault2"]) fs.mkdirSync(path.join(home, "projects", d), { recursive: true });
    const target = (await c.api.post("/api/projects", { name: c.uniq("patchme"), vaultPath: "~/projects/plainvault" })).json;
    c.eq("(C setup) a vault-only project exists", target?.vaultOnly, true);
    const moved = mkRepo("projects/relocrepo");
    const patched = await c.api.patch(`/api/projects/${target.id}`, { repoPath: "~/projects/relocrepo", vaultPath: "~/projects/relocrepo" });
    const after = (await c.api.get("/api/projects")).json.find((x) => x.id === target.id);
    c.eq("(C1) a PATCH with ~/ paths is 200 and stores the expanded paths", [patched.status, patched.json?.error, after?.repoPath, after?.vaultPath], [200, undefined, moved, moved]);
    c.eq("(C1) the vault-only fact survives the relocation", after?.vaultOnly, true);
  }),
];
