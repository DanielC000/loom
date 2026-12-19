// Settings validators the web e2e suite leans on: platform-config bounds and merges, project-config merge/unset/mask semantics.
import { S, own } from "../lib/runner.mjs";

const platform = async (c) => (await c.api.get("/api/platform/config")).json;
const projectCfg = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;
const patchPlatform = (c, config) => c.api.patch("/api/platform/config", { config });
const patchProject = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);

export default [
  own("e2e-settings-platform-bounds-and-merge", "platform config PATCH: bounds in raw ms, whole-ms integers, sibling preservation, group clear, mutes, clamped resolve", ["PATCH /api/platform/config", "GET /api/platform/config"], async (c) => {
    c.eq("a fresh daemon has an empty override", (await platform(c)).override, {});

    const before = JSON.stringify((await platform(c)).override);
    const float = await patchPlatform(c, { timeouts: { gitPushMs: 16100.000000000002 } });
    c.status("a non-integer ms timeout is refused", float, 400);
    c.check("the refusal names the path and the integer rule", /timeouts\.gitPushMs/.test(float.json?.error ?? "") && /int/.test(float.json?.error ?? ""), float.text);
    const over = await patchPlatform(c, { timeouts: { gitPushMs: 900000 } });
    c.status("an over-ceiling timeout", over, 400);
    c.check("the refusal quotes the raw-ms ceiling", /600000/.test(over.json?.error ?? ""), over.text);
    c.eq("refused writes changed nothing", JSON.stringify((await platform(c)).override), before);
    c.status("whole-ms integers on three keys", await patchPlatform(c, { timeouts: { gitPushMs: 16100 }, usageSampleIntervalMs: 966000, rateLimit: { recencyWindowMs: 3960000 } }), 200);
    let o = (await platform(c)).override;
    c.eq("each key persisted under its own name", [o.timeouts.gitPushMs, o.usageSampleIntervalMs, o.rateLimit.recencyWindowMs], [16100, 966000, 3960000]);
    c.eq("resolved view reflects the override", (await platform(c)).resolved.timeouts.gitPushMs, 16100);

    const floor = await patchPlatform(c, { rateLimit: { deadlineNoResetMs: 60000 } });
    c.status("a sub-floor rate-limit deadline", floor, 400);
    c.check("the refusal quotes the 600000 ms floor", /600000/.test(floor.json?.error ?? ""), floor.text);
    c.status("exactly the floor is accepted", await patchPlatform(c, { rateLimit: { deadlineNoResetMs: 600000, defaultBackoffMs: 600000 } }), 200);
    o = (await platform(c)).override;
    c.eq("a rateLimit patch merges with the group's existing keys", o.rateLimit, { recencyWindowMs: 3960000, deadlineNoResetMs: 600000, defaultBackoffMs: 600000 });
    c.eq("and leaves sibling groups alone", o.timeouts, { gitPushMs: 16100 });

    const ceil = await patchPlatform(c, { rateLimit: { loopBreakerBackoffCeilingMs: 90000000 } });
    c.status("a loop-breaker ceiling over 24h", ceil, 400);
    c.check("quotes the 86400000 bound", /86400000/.test(ceil.json?.error ?? ""), ceil.text);
    c.status("a base over 24h on its own", await patchPlatform(c, { rateLimit: { loopBreakerBackoffBaseMs: 90000000 } }), 400);
    c.status("each in range, only the combination wrong", await patchPlatform(c, { rateLimit: { loopBreakerBackoffBaseMs: 86400000, loopBreakerBackoffCeilingMs: 1800000, loopBreakerQuickGapMs: 120000, loopBreakerMaxRecaps: 5 } }), 200);
    const st = (await platform(c));
    c.eq("stored as written, both halves verbatim", [st.override.rateLimit.loopBreakerBackoffBaseMs, st.override.rateLimit.loopBreakerBackoffCeilingMs], [86400000, 1800000]);
    c.eq("resolved: the base is clamped down to the ceiling", [st.resolved.rateLimit.loopBreakerBackoffBaseMs, st.resolved.rateLimit.loopBreakerBackoffCeilingMs], [1800000, 1800000]);
    c.eq("resolved: the neighbouring loop-breaker keys carry their own values", [st.resolved.rateLimit.loopBreakerQuickGapMs, st.resolved.rateLimit.loopBreakerMaxRecaps], [120000, 5]);
    c.eq("exhaustedThresholdPct, untouched by that write, kept its default", [st.override.rateLimit.exhaustedThresholdPct, st.resolved.rateLimit.exhaustedThresholdPct], [undefined, 95]);
    c.status("raising the ceiling alone lifts the stored base back into effect", await patchPlatform(c, { rateLimit: { loopBreakerBackoffCeilingMs: 86400000 } }), 200);
    c.eq("resolved base follows", (await platform(c)).resolved.rateLimit.loopBreakerBackoffBaseMs, 86400000);
    c.status("a null on ONE rateLimit key clears just that key", await patchPlatform(c, { rateLimit: { loopBreakerMaxRecaps: null } }), 200);
    const oneKey = await platform(c);
    c.eq("the cleared key is gone from the override while its siblings stay", ["loopBreakerMaxRecaps" in oneKey.override.rateLimit, oneKey.override.rateLimit.loopBreakerQuickGapMs, oneKey.override.rateLimit.recencyWindowMs], [false, 120000, 3960000]);
    c.eq("and the cleared key resolves to its default again", oneKey.resolved.rateLimit.loopBreakerMaxRecaps, 3);

    c.status("a mute set", await patchPlatform(c, { mutedBrowserNotifications: ["quiet-board"] }), 200);
    c.eq("stored", (await platform(c)).override.mutedBrowserNotifications, ["quiet-board"]);
    c.status("a mute set replaces, not appends", await patchPlatform(c, { mutedBrowserNotifications: ["request", "merge-request"] }), 200);
    c.eq("the list is the one last written", (await platform(c)).override.mutedBrowserNotifications, ["request", "merge-request"]);
    c.status("null clears the mutes", await patchPlatform(c, { mutedBrowserNotifications: null }), 200);
    c.check("the key is gone from the override, not stored empty", !("mutedBrowserNotifications" in (await platform(c)).override), JSON.stringify((await platform(c)).override));
    c.status("an unknown mute kind is refused", await patchPlatform(c, { mutedBrowserNotifications: ["not-a-kind"] }), 400);
    c.status("a non-array mute list is refused", await patchPlatform(c, { mutedBrowserNotifications: "all" }), 400);

    c.status("max concurrent gates 0 is refused", await patchPlatform(c, { maxConcurrentGates: 0 }), 400);
    c.status("a string toggle is refused", await patchPlatform(c, { companionVoiceEnabled: "yes" }), 400);
    c.eq("and the voice toggle's value is unset", (await platform(c)).override.companionVoiceEnabled, undefined);
    c.status("a scalar set later keeps the groups written earlier", await patchPlatform(c, { maxConcurrentGates: 3, companionVoiceEnabled: true }), 200);
    o = (await platform(c)).override;
    c.eq("scalars landed", [o.maxConcurrentGates, o.companionVoiceEnabled], [3, true]);
    c.eq("the earlier groups survived the scalar-only patch", [o.timeouts.gitPushMs, o.rateLimit.recencyWindowMs, o.usageSampleIntervalMs], [16100, 3960000, 966000]);
    c.eq("resolved reflects the voice toggle", (await platform(c)).resolved.companionVoiceEnabled, true);

    c.status("a group set to null is cleared", await patchPlatform(c, { rateLimit: null, timeouts: null }), 200);
    o = (await platform(c)).override;
    c.check("both cleared groups are gone or empty", [o.rateLimit, o.timeouts].every((g) => g === undefined || Object.keys(g).length === 0), JSON.stringify(o));
    c.eq("the unrelated scalars still stand", [o.maxConcurrentGates, o.usageSampleIntervalMs], [3, 966000]);
  }),

  S("e2e-settings-project-config-merge-unset-mask", "project config PATCH: deep merge by default, unset/replace grammar, blank clears, sessionEnv masked on read with untouched secrets kept, collisions refused", ["PATCH /api/projects/:id/config", "GET /api/projects"], async (c) => {
    const p = await c.project();
    const other = await c.project();
    c.status("seed a rotation set", await patchProject(c, p, { config: { orchestration: { rotationMarkers: [{ token: "DO NOT DROP", note: "owner directive" }, { token: "capQueued", caseSensitive: true }], rotationLiveCommitmentsHeading: "LIVE COMMITMENTS", rotationLiveCommitmentsFloor: 12 } } }), 200);
    c.eq("stored verbatim, caseSensitive only where set", (await projectCfg(c, p)).orchestration, { rotationMarkers: [{ token: "DO NOT DROP", note: "owner directive" }, { token: "capQueued", caseSensitive: true }], rotationLiveCommitmentsHeading: "LIVE COMMITMENTS", rotationLiveCommitmentsFloor: 12 });
    c.status("the human route may shrink the set and lower the floor", await patchProject(c, p, { config: { orchestration: { rotationMarkers: [{ token: "capQueued", caseSensitive: true }], rotationLiveCommitmentsFloor: 8 } } }), 200);
    c.eq("shrunk; heading kept by the deep merge", [(await projectCfg(c, p)).orchestration.rotationMarkers, (await projectCfg(c, p)).orchestration.rotationLiveCommitmentsHeading, (await projectCfg(c, p)).orchestration.rotationLiveCommitmentsFloor], [[{ token: "capQueued", caseSensitive: true }], "LIVE COMMITMENTS", 8]);
    c.status("unset clears markers and heading", await patchProject(c, p, { unset: ["orchestration.rotationMarkers", "orchestration.rotationLiveCommitmentsHeading"] }), 200);
    c.eq("absent, not stored empty; the floor stays", (await projectCfg(c, p)).orchestration, { rotationLiveCommitmentsFloor: 8 });
    c.eq("another project's config was never touched", (await projectCfg(c, other)), {});

    const ratio = (o) => c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: o } });
    c.status("both worker-context ratios", await ratio({ workerContextWarnRatio: 0.5, workerContextInterruptRatio: 0.75 }), 200);
    let orch = (await projectCfg(c, p)).orchestration;
    c.eq("each under its own key, the manager pair unset", [orch.workerContextWarnRatio, orch.workerContextInterruptRatio, orch.recycleAtContextRatio, orch.emergencyRecycleAtContextRatio], [0.5, 0.75, undefined, undefined]);
    c.status("0 is a stored value (disables)", await ratio({ workerContextWarnRatio: 0 }), 200);
    c.eq("stored as 0, not dropped", (await projectCfg(c, p)).orchestration.workerContextWarnRatio, 0);
    const big = await ratio({ workerContextWarnRatio: 1.5 });
    c.status("a ratio over 1 is refused", big, 400);
    c.check("naming the key and bound", /workerContextWarnRatio/.test(big.json?.error ?? "") && /<=1/.test(big.json?.error ?? ""), big.text);
    c.status("a below-warn interrupt ratio is accepted as written (clamped on read, not on write)", await ratio({ workerContextWarnRatio: 0.7, workerContextInterruptRatio: 0.5 }), 200);
    c.eq("stored as sent", [(await projectCfg(c, p)).orchestration.workerContextWarnRatio, (await projectCfg(c, p)).orchestration.workerContextInterruptRatio], [0.7, 0.5]);
    c.status("blank = unset both", await patchProject(c, p, { unset: ["orchestration.workerContextWarnRatio", "orchestration.workerContextInterruptRatio"] }), 200);
    orch = (await projectCfg(c, p)).orchestration;
    c.eq("both keys gone (not zero)", [orch.workerContextWarnRatio, orch.workerContextInterruptRatio], [undefined, undefined]);

    c.status("session env, two secrets", await patchProject(c, p, { config: { sessionEnv: { TOKEN_A: "secret-a", TOKEN_B: "secret-b" } } }), 200);
    const env1 = (await projectCfg(c, p)).sessionEnv;
    c.eq("reads are masked, one mask per secret", Object.keys(env1).sort(), ["TOKEN_A", "TOKEN_B"]);
    c.check("no read leaks a secret value", !JSON.stringify(await c.api.get("/api/projects").then((r) => r.json)).includes("secret-"), "secret in /api/projects");
    c.status("a save touching only one key", await patchProject(c, p, { config: { sessionEnv: { TOKEN_B: "new-b-longer" } } }), 200);
    const env2 = (await projectCfg(c, p)).sessionEnv;
    c.eq("the untouched secret kept its stored value (same mask), the written one changed length", [env2.TOKEN_A, env2.TOKEN_B === env1.TOKEN_B], [env1.TOKEN_A, false]);
    const proto = await fetch(`${c.daemon.base}/api/projects/${p.id}/config`, { method: "PATCH", headers: { "content-type": "application/json", authorization: `Bearer ${c.daemon.token}` }, body: '{"config":{"sessionEnv":{"__proto__":"x"}}}' });
    const protoText = await proto.text();
    c.check("a __proto__ key never lands in the stored env", !/__proto__/.test(JSON.stringify((await projectCfg(c, p)).sessionEnv)) && Object.keys((await projectCfg(c, p)).sessionEnv).sort().join() === "TOKEN_A,TOKEN_B", `${proto.status} ${protoText.slice(0, 200)}`);
    c.status("replace:true swaps the whole env", await patchProject(c, p, { config: { sessionEnv: { ONLY: "o" } }, replace: true }), 200);
    c.eq("only the new key remains", Object.keys((await projectCfg(c, p)).sessionEnv), ["ONLY"]);
    const clash = await patchProject(c, p, { config: { sessionEnv: { ONLY: "p" } }, unset: ["sessionEnv.ONLY"] });
    c.status("writing and unsetting one path is refused", clash, 400);
    c.check("and says so", /writes and unsets the same path/.test(clash.json?.error ?? ""), clash.text);
    c.status("unset removes one key", await patchProject(c, p, { unset: ["sessionEnv.ONLY"] }), 200);
    c.check("env empty or gone", Object.keys((await projectCfg(c, p)).sessionEnv ?? {}).length === 0, JSON.stringify(await projectCfg(c, p)));

    c.status("guarded paths as an array", await patchProject(c, p, { config: { orchestration: { tasklessGuardedPaths: ["docs/**", "src/**"] } } }), 200);
    c.eq("stored and listed", (await projectCfg(c, p)).orchestration.tasklessGuardedPaths, ["docs/**", "src/**"]);
    const strPaths = await patchProject(c, p, { config: { orchestration: { tasklessGuardedPaths: "docs/**" } } });
    c.status("a string is refused", strPaths, 400);
    c.check("naming the rule", /array of glob strings/.test(strPaths.json?.error ?? ""), strPaths.text);
    c.eq("the refusal kept the list", (await projectCfg(c, p)).orchestration.tasklessGuardedPaths, ["docs/**", "src/**"]);
    c.status("unset clears the list", await patchProject(c, p, { unset: ["orchestration.tasklessGuardedPaths"] }), 200);
    c.eq("gone", (await projectCfg(c, p)).orchestration?.tasklessGuardedPaths, undefined);

    c.status("deploy command + memory budget persist together", await patchProject(c, p, { config: { orchestration: { deployCommand: "echo deploy" }, memory: { budgetTokens: 1000 } } }), 200);
    const cfg = await projectCfg(c, p);
    c.eq("both stored in their own groups", [cfg.orchestration.deployCommand, cfg.memory.budgetTokens], ["echo deploy", 1000]);
    c.status("an unknown top-level key is refused", await patchProject(c, p, { config: { alertWebhookTypo: { url: "x" } } }), 400);
    c.status("an unknown project is a 404", await c.api.patch("/api/projects/00000000-0000-4000-8000-000000000000/config", { config: {} }), 404);
  }),

  S("e2e-settings-project-repos-and-reference-repos", "project PATCH validates reference repos and registered repos; create refuses a bad reference repo by name", ["PATCH /api/projects/:id", "POST /api/projects"], async (c) => {
    const p = await c.project();
    const ref = c.makeRepo();
    c.status("a real git repo as a reference repo", await c.api.patch(`/api/projects/${p.id}`, { referenceRepos: [ref] }), 200);
    c.eq("round-trips on the project row", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).referenceRepos, [ref]);
    const bad = await c.api.patch(`/api/projects/${p.id}`, { referenceRepos: ["/does/not/exist/zz"] });
    c.status("a non-repo path is refused", bad, 400);
    c.eq("the refusal names the entry", bad.json?.error, "referenceRepos entry is not an existing git repository: /does/not/exist/zz");
    c.status("a non-array is refused", await c.api.patch(`/api/projects/${p.id}`, { referenceRepos: "x" }), 400);
    c.eq("refusals kept the stored list", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).referenceRepos, [ref]);
    const created = await c.api.post("/api/projects", { name: c.uniq("q"), repoPath: c.makeRepo(), referenceRepos: ["/nope/zz"] });
    c.status("create with a bad reference repo", created, 400);
    c.eq("names the entry too", created.json?.error, "referenceRepos entry is not an existing git repository: /nope/zz");

    const side = c.makeRepo();
    c.status("register an extra repo", await c.api.patch(`/api/projects/${p.id}`, { repos: [{ key: "side", path: side }] }), 200);
    c.eq("listed under its key", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).repos.map((r) => r.key), ["side"]);
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "side card" })).json;
    c.status("a card targets the registered repo", await c.api.post(`/api/tasks/${task.id}`, { repoKey: "side" }), 200);
    c.eq("repoKey stored", (await c.api.get(`/api/tasks/${task.id}`)).json.repoKey, "side");
    const unknown = await c.api.post(`/api/tasks/${task.id}`, { repoKey: "nope" });
    c.status("an unregistered repoKey is refused", unknown, 400);
    c.check("never a silent fallback", typeof unknown.json?.error === "string" && unknown.json.error.length > 0, unknown.text);
    c.eq("the refusal kept the key", (await c.api.get(`/api/tasks/${task.id}`)).json.repoKey, "side");
    const cmds = { key: "side", path: side, gateCommand: "pnpm test", ungatedLandingCheckCommand: "pnpm guards" };
    c.status("a registered repo with its own gate and landing-check commands", await c.api.patch(`/api/projects/${p.id}`, { repos: [cmds] }), 200);
    c.eq("both commands are stored on the entry", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).repos[0], cmds);
    c.status("re-saving the entry unchanged keeps both", await c.api.patch(`/api/projects/${p.id}`, { repos: [cmds] }), 200);
    c.eq("still both after the re-save", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).repos[0], cmds);
    c.status("de-register the repo", await c.api.patch(`/api/projects/${p.id}`, { repos: [] }), 200);
    c.eq("the registry is empty on read-back", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).repos, []);
    c.eq("the card's repoKey survives the de-registration", (await c.api.get(`/api/tasks/${task.id}`)).json.repoKey, "side");
  }),

  S("e2e-project-lifecycle-vault-move-and-repo-entries", "moving the vault round-trips and reports agents whose startup prompt names the old path; a vault inside the repo and bad repo entries are refused with named causes", ["PATCH /api/projects/:id"], async (c) => {
    const oldVault = c.makeRepo();
    const newVault = c.makeRepo();
    const p = await c.project(c.uniq("pv"), { repoPath: c.makeRepo(), vaultPath: oldVault });
    const named = await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("ag"), startupPrompt: `Read the notes in ${oldVault}/Projects first.` });
    const unrelated = await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("ag2"), startupPrompt: "Read the notes in /somewhere/else." });
    const moved = await c.api.patch(`/api/projects/${p.id}`, { vaultPath: newVault });
    c.status("move the vault", moved, 200);
    c.eq("the new vaultPath is stored", moved.json.vaultPath, newVault);
    c.eq("exactly the agent whose prompt names the old vault is reported stale, with the field", moved.json.staleStartupPrompts.map((s) => [s.agentId, s.staleFields]), [[named.json.id, ["vaultPath"]]]);
    c.check("the unrelated agent is not reported", !moved.json.staleStartupPrompts.some((s) => s.agentId === unrelated.json.id), JSON.stringify(moved.json.staleStartupPrompts));
    c.eq("it reads back on the project list", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).vaultPath, newVault);
    const rename = await c.api.patch(`/api/projects/${p.id}`, { name: "renamed-project" });
    c.eq("a later save that moves nothing reports no stale prompts (the lint is per-save)", [rename.status, rename.json.name, rename.json.staleStartupPrompts], [200, "renamed-project", []]);

    const nested = await c.api.patch(`/api/projects/${p.id}`, { vaultPath: `${p.repoPath}/inner` });
    c.status("a vault inside the code repo", nested, 400);
    c.check("names the repo and the auto-committer hazard", /^vaultPath is inside the code repo at /.test(nested.json?.error ?? "") && /would commit into the code repo/.test(nested.json.error), nested.text);
    c.eq("the refusal left the vault where it was", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).vaultPath, newVault);

    const entry = (key, dir) => c.api.patch(`/api/projects/${p.id}`, { repos: [{ key, path: dir }] });
    const dup = await c.api.patch(`/api/projects/${p.id}`, { repos: [{ key: "a", path: c.makeRepo() }, { key: "a", path: c.makeRepo() }] });
    c.eq("a duplicate key", [dup.status, dup.json?.error], [400, 'repos entry key "a" is duplicated — keys must be unique']);
    c.eq("the reserved primary key", [(await entry("primary", c.makeRepo())).json?.error], ['repos entry key "primary" is reserved (it always means repoPath)']);
    c.eq("a path that is not a git repository", (await entry("x", "/nope/zz")).json?.error, 'repos entry "x" path is not an existing git repository: /nope/zz');
    const alias = await entry("x", p.repoPath);
    c.eq("a path aliasing the primary repo", [alias.status, /path aliases the project's primary repoPath/.test(alias.json?.error ?? "")], [400, true]);
    c.eq("no refused write registered anything", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).repos, []);
    c.status("reference repos can be set and then removed", await c.api.patch(`/api/projects/${p.id}`, { referenceRepos: [c.makeRepo()] }), 200);
    c.status("an empty reference-repos list is accepted", await c.api.patch(`/api/projects/${p.id}`, { referenceRepos: [] }), 200);
    c.eq("and reads back empty", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).referenceRepos, []);
  }),
];
