// B1 REST round 1: the project sessionEnv trust boundary over the human REST routes (TS tests sessionenv-claude-config-dir-guard, sessionenv-dotted-key-guard,
// sessionenv-echo-write-guard, project-write-response-redaction, setup-project-init-response-redaction, sessionenv-redact-read-routes). The stored value is read
// through the only black-box path that shows it: the environment of an engine process the daemon starts on the project (`probeEnv` of the fake engine's boot record).
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";
import { setup } from "../lib/surfaces.mjs";

const PROBE = "JUDGE_PROBE_";
const dots = (n) => "•".repeat(n);
const patchCfg = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const readCfg = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;
const engineEnv = async (c, p) => (await c.startSession((await c.agent(p.id)).id)).boot().probeEnv;
const errOf = (r) => (typeof r.json?.error === "string" ? r.json.error : "");

export default [
  S("rest-sessionenv-claude-config-dir-and-dotted-keys-are-refused", "a sessionEnv key named CLAUDE_CONFIG_DIR or containing a dot, or an own __proto__ key, fails the whole config PATCH with a 400 naming the key and the reason, and nothing of that write is stored", ["PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project();
    const good = await patchCfg(c, p, { config: { sessionEnv: { [`${PROBE}KEEP`]: "kept-value" } } });
    c.status("a plain key is accepted", good, 200);
    const before = await engineEnv(c, p);
    c.eq("precondition: the engine sees the stored value", before[`${PROBE}KEEP`], "kept-value");

    const bad = await patchCfg(c, p, { config: { sessionEnv: { CLAUDE_CONFIG_DIR: "/x" } } });
    c.status("CLAUDE_CONFIG_DIR is refused", bad, 400);
    c.check("the reason names the key and the transcript trust gap, not the dotted-key grammar", errOf(bad).includes('"CLAUDE_CONFIG_DIR"') && /transcript/i.test(errOf(bad)) && !/dot-path/i.test(errOf(bad)), errOf(bad));
    const mixed = await patchCfg(c, p, { config: { sessionEnv: { [`${PROBE}NEW`]: "new-value", CLAUDE_CONFIG_DIR: "/x" } } });
    c.status("a plain key beside CLAUDE_CONFIG_DIR still fails the whole write", mixed, 400);
    c.check("and it names the key", errOf(mixed).includes('"CLAUDE_CONFIG_DIR"'), errOf(mixed));

    const posixRejected = process.platform === "win32";
    const lower = await patchCfg(c, p, { config: { sessionEnv: { claude_config_dir: "/x" } } });
    c.status(`a lowercase spelling is ${posixRejected ? "refused (win32 env names are case-insensitive)" : "accepted (POSIX env names are case-sensitive)"}`, lower, posixRejected ? 400 : 200);
    if (!posixRejected) c.status("and removing it again", await patchCfg(c, p, { unset: ["sessionEnv.claude_config_dir"] }), 200);
    const mixedCase = await patchCfg(c, p, { config: { sessionEnv: { Claude_Config_Dir: "/x" } } });
    c.status(`a mixed-case spelling is ${posixRejected ? "refused too" : "accepted too"}`, mixedCase, posixRejected ? 400 : 200);
    if (!posixRejected) c.status("and removing it again", await patchCfg(c, p, { unset: ["sessionEnv.Claude_Config_Dir"] }), 200);

    const dotted = await patchCfg(c, p, { config: { sessionEnv: { "a.b": "y" } } });
    c.status("a dotted key is refused", dotted, 400);
    c.check("the reason names the key and the unset dot-path grammar", errOf(dotted).includes('"a.b"') && /unset/i.test(errOf(dotted)) && /dot-path/i.test(errOf(dotted)), errOf(dotted));
    const dottedMixed = await patchCfg(c, p, { config: { sessionEnv: { [`${PROBE}NEW`]: "new-value", "bad.key": "2" } } });
    c.status("a plain key beside a dotted one still fails the whole write", dottedMixed, 400);
    c.check("and it names the dotted key", errOf(dottedMixed).includes('"bad.key"'), errOf(dottedMixed));
    const both = await patchCfg(c, p, { config: { sessionEnv: { CLAUDE_CONFIG_DIR: "/x", "a.b": "y" } } });
    c.status("a payload tripping both checks fails closed", both, 400);
    const protoBody = '{"config":{"sessionEnv":{"__proto__":"x"}}}';
    const proto = await fetch(`${c.daemon.base}/api/projects/${p.id}/config`, { method: "PATCH", headers: { "content-type": "application/json", authorization: `Bearer ${c.daemon.token}` }, body: protoBody });
    c.check("the fixture really carries an own __proto__ key", Object.hasOwn(JSON.parse(protoBody).config.sessionEnv, "__proto__"));
    const protoText = await proto.text();
    c.check("an own __proto__ key is refused 400 (by the JSON body parser: the answer does not name the key)", proto.status === 400, `${proto.status} ${protoText.slice(0, 200)}`);

    const after = await engineEnv(c, p);
    c.eq("none of the refused writes changed what the engine sees", [after[`${PROBE}KEEP`], after[`${PROBE}NEW`], after.CLAUDE_CONFIG_DIR], ["kept-value", undefined, undefined]);
    c.eq("and the stored key set is still exactly the one plain key", Object.keys((await readCfg(c, p)).sessionEnv).sort(), [`${PROBE}KEEP`]);
    c.status("an empty sessionEnv object is accepted", await patchCfg(c, p, { config: { sessionEnv: {} } }), 200);
  }),

  S("rest-sessionenv-masked-echo-write-is-refused-and-the-secret-survives", "a masked sessionEnv value fed back as a write (merge or replace) is refused naming the key and the stored secret is unchanged, a different-length mask too, while a real rotation, a brand-new all-filler key and a value merely containing filler are accepted", ["PATCH /api/projects/:id/config"], async (c) => {
    const A = `${PROBE}A`;
    const SECRET = "sk-judge-throwaway-alpha-0001";
    const p = await c.project();
    const w1 = await patchCfg(c, p, { config: { sessionEnv: { [A]: SECRET } } });
    c.status("a real secret is written", w1, 200);
    const masked = w1.json?.config?.sessionEnv?.[A];
    c.eq("the write response carries it as same-length filler", masked, dots(SECRET.length));
    c.eq("precondition: the engine sees the real secret", (await engineEnv(c, p))[A], SECRET);

    const echo = await patchCfg(c, p, { config: { sessionEnv: { [A]: masked } } });
    c.status("the masked echo is refused", echo, 400);
    c.check("naming the key", errOf(echo).includes(A), errOf(echo));
    c.eq("the real secret survived the echo", (await engineEnv(c, p))[A], SECRET);
    const echoReplace = await patchCfg(c, p, { replace: true, config: { sessionEnv: { [A]: masked } } });
    c.status("the masked echo is refused under replace:true too", echoReplace, 400);
    c.eq("the real secret survived the replace", (await engineEnv(c, p))[A], SECRET);

    const L = `${PROBE}LONG`;
    const LONG = "sk-judge-throwaway-a-much-longer-secret-value-0003";
    const longW = await patchCfg(c, p, { config: { sessionEnv: { [L]: LONG } } });
    c.eq("a longer secret masks to its own length", longW.json?.config?.sessionEnv?.[L], dots(LONG.length));
    c.status("its mask echoed is refused as well", await patchCfg(c, p, { config: { sessionEnv: { [L]: dots(LONG.length) } } }), 400);
    c.eq("and both secrets are intact", [(await engineEnv(c, p))[L], (await engineEnv(c, p))[A]], [LONG, SECRET]);

    const ROTATED = "sk-judge-throwaway-rotated-01".slice(0, SECRET.length);
    c.check("the rotation fixture has the stored value's length", ROTATED.length === SECRET.length && ROTATED !== SECRET);
    c.status("a genuine same-length rotation is accepted", await patchCfg(c, p, { config: { sessionEnv: { [A]: ROTATED } } }), 200);
    c.eq("and the new value is what the engine sees", (await engineEnv(c, p))[A], ROTATED);

    const fresh = await c.project();
    c.status("a brand-new key whose literal value is all filler is accepted", await patchCfg(c, fresh, { config: { sessionEnv: { [`${PROBE}FILL`]: dots(6) } } }), 200);
    c.eq("and stored verbatim", (await engineEnv(c, fresh))[`${PROBE}FILL`], dots(6));
    const mixedValue = `sk-${dots(3)}-real-suffix`;
    c.status("a value that merely contains the filler is accepted", await patchCfg(c, fresh, { config: { sessionEnv: { [`${PROBE}FILL`]: mixedValue } } }), 200);
    c.eq("and stored verbatim", (await engineEnv(c, fresh))[`${PROBE}FILL`], mixedValue);
  }),

  S("rest-project-write-and-read-responses-mask-session-env", "create, rename, config PATCH, archive, restore, the archived list and the setup project-init (vault and git) answer with sessionEnv values as same-length filler, never touch the stored value, add no sessionEnv to a bare project and prune an empty one", ["POST /api/projects", "PATCH /api/projects/:id", "PATCH /api/projects/:id/config", "POST /api/projects/:id/restore", "GET /api/projects/archived", "POST /api/setup/project-init"], async (c) => {
    const ALPHA = `${PROBE}ALPHA`;
    const SHORT = `${PROBE}SHORT`;
    const A_VAL = "alpha-secret-value-1234567890";
    const masked = (env, key, real, route) => c.check(`${route}: ${key} is present, the right length and not the value`, env?.[key] === dots(real.length), JSON.stringify(env));
    const created = await c.api.post("/api/projects", { name: c.uniq("redact"), repoPath: c.makeRepo(), config: { sessionEnv: { [ALPHA]: A_VAL, [SHORT]: "ab" } } });
    c.status("create with sessionEnv", created, 201);
    masked(created.json?.config?.sessionEnv, ALPHA, A_VAL, "project create");
    masked(created.json?.config?.sessionEnv, SHORT, "ab", "project create");
    const p = created.json;
    const stored = async (label) => { const e = await engineEnv(c, p); c.eq(`${label}: the engine still sees the real values`, [e[ALPHA], e[SHORT]], [A_VAL, "ab"]); };
    await stored("after create");
    masked((await readCfg(c, p))?.sessionEnv, ALPHA, A_VAL, "GET /api/projects");

    const renamed = await c.api.patch(`/api/projects/${p.id}`, { name: c.uniq("renamed") });
    c.status("a structural PATCH", renamed, 200);
    masked(renamed.json?.config?.sessionEnv, ALPHA, A_VAL, "project rename PATCH");
    await stored("after a rename that never named sessionEnv");

    const sib = await patchCfg(c, p, { config: { orchestration: { gateCommand: "pnpm build" } } });
    c.status("a sibling-only config PATCH", sib, 200);
    c.eq("the sibling write landed", sib.json?.config?.orchestration?.gateCommand, "pnpm build");
    masked(sib.json?.config?.sessionEnv, ALPHA, A_VAL, "sibling-only config PATCH");
    await stored("after a sibling-only write");

    const ROT = "rotated-secret-xyz";
    const rot = await patchCfg(c, p, { config: { sessionEnv: { [ALPHA]: ROT } } });
    c.status("a config PATCH that writes a new sessionEnv value", rot, 200);
    masked(rot.json?.config?.sessionEnv, ALPHA, ROT, "sessionEnv config PATCH");
    masked(rot.json?.config?.sessionEnv, SHORT, "ab", "sessionEnv config PATCH");
    const eRot = await engineEnv(c, p);
    c.eq("the engine sees the genuinely new secret and the untouched one, never a mask", [eRot[ALPHA], eRot[SHORT]], [ROT, "ab"]);
    masked((await readCfg(c, p))?.sessionEnv, ALPHA, ROT, "GET /api/projects after the rotation");

    const q = (await c.api.post("/api/projects", { name: c.uniq("redact-arch"), repoPath: c.makeRepo(), config: { sessionEnv: { [ALPHA]: A_VAL, [SHORT]: "ab" }, docLint: true } })).json;
    const archived = await c.api.del(`/api/projects/${q.id}`);
    c.status("archive a project with no live session", archived, 200);
    const list = (await c.api.get("/api/projects/archived")).json;
    const row = list.find((x) => x.id === q.id);
    c.check("the archived project is listed", !!row, JSON.stringify(list.map((x) => x.id)));
    masked(row?.config?.sessionEnv, ALPHA, A_VAL, "archived list");
    c.eq("the archived list keeps a sibling config key verbatim", row?.config?.docLint, true);
    const restored = await c.api.post(`/api/projects/${q.id}/restore`, {});
    c.status("restore", restored, 200);
    c.eq("archivedAt is cleared", restored.json?.archivedAt, null);
    masked(restored.json?.config?.sessionEnv, ALPHA, A_VAL, "project restore");
    const afterRestore = await engineEnv(c, q);
    c.eq("the engine still sees the real values after archive and restore", [afterRestore[ALPHA], afterRestore[SHORT]], [A_VAL, "ab"]);

    const bare = await c.project();
    const bareRename = await c.api.patch(`/api/projects/${bare.id}`, { name: c.uniq("bare") });
    c.eq("a bare project's rename answers with no sessionEnv key", [bareRename.status, "sessionEnv" in (bareRename.json?.config ?? {})], [200, false]);
    const bareCfg = await patchCfg(c, bare, { config: { orchestration: { gateCommand: "pnpm test" } } });
    c.eq("and so does its config PATCH", [bareCfg.status, "sessionEnv" in (bareCfg.json?.config ?? {})], [200, false]);
    const plain = await c.project();
    c.status("a project with no sessionEnv gets a sibling config key", await patchCfg(c, plain, { config: { docLint: true } }), 200);
    c.status("archive it", await c.api.del(`/api/projects/${plain.id}`), 200);
    const plainRow = (await c.api.get("/api/projects/archived")).json.find((x) => x.id === plain.id);
    c.eq("the archived list shows it with no sessionEnv key invented and the sibling key verbatim", [plainRow?.config?.docLint, "sessionEnv" in (plainRow?.config ?? {})], [true, false]);
    const empty = await c.project();
    c.status("an empty sessionEnv is accepted", await patchCfg(c, empty, { config: { sessionEnv: {} } }), 200);
    c.eq("and is pruned: no sessionEnv key reads back (a stored empty object is planted in the platform home scenario instead)", "sessionEnv" in (await readCfg(c, empty)), false);

    const initVault = await c.api.post("/api/setup/project-init", { name: c.uniq("init-vault"), kind: "vault", config: { sessionEnv: { [ALPHA]: A_VAL } } });
    c.status("setup project-init kind vault", initVault, 201);
    masked(initVault.json?.config?.sessionEnv, ALPHA, A_VAL, "setup project-init, vault kind");
    c.check("a vault project carries no identityWarning", initVault.json?.identityWarning === undefined, JSON.stringify(initVault.json).slice(0, 200));
    const initGit = await c.api.post("/api/setup/project-init", { name: c.uniq("init-git"), config: { sessionEnv: { [ALPHA]: A_VAL } } });
    c.status("setup project-init kind git (the default)", initGit, 201);
    masked(initGit.json?.config?.sessionEnv, ALPHA, A_VAL, "setup project-init, git kind");
    c.check("precondition: the git kind answers with its commit-identity warning (the daemon's sandbox home has no git identity), so the response exit that carries it is the one masked", typeof initGit.json?.identityWarning === "string" && initGit.json.identityWarning.length > 0, JSON.stringify(initGit.json?.identityWarning));
    c.eq("the vault project's stored value is the real one: masking is response-only", (await engineEnv(c, initVault.json))[ALPHA], A_VAL);
    c.eq("and so is the git project's", (await engineEnv(c, initGit.json))[ALPHA], A_VAL);
    const initBare = await c.api.post("/api/setup/project-init", { name: c.uniq("init-bare"), kind: "vault" });
    c.eq("a bare project-init answers with no sessionEnv", [initBare.status, "sessionEnv" in (initBare.json?.config ?? {})], [201, false]);
    const initBareGit = await c.api.post("/api/setup/project-init", { name: c.uniq("init-bare-git") });
    c.eq("and so does a bare git-kind project-init", [initBareGit.status, "sessionEnv" in (initBareGit.json?.config ?? {})], [201, false]);
  }),

  own("rest-sessionenv-is-masked-on-the-platform-and-setup-home-reads", "the reserved homes' GET /api/platform/home and /api/setup/home mask a stored sessionEnv at the same length and keep the other config verbatim", ["GET /api/platform/home", "GET /api/setup/home"], async (c) => {
    const SECRET = "home-secret-value-0123456789";
    const homes = [["platform", "/api/platform/home"], ["setup", "/api/setup/home"]];
    for (const [label, url] of homes) {
      const first = await c.api.get(url);
      c.status(`${label} home`, first, 200);
      const project = first.json?.project;
      c.check(`${label} home names its project`, typeof project?.id === "string", JSON.stringify(first.json).slice(0, 200));
      c.status(`${label}: a secret and a plain key are set`, await patchCfg(c, project, { config: { sessionEnv: { [`${PROBE}HOME`]: SECRET }, docLint: true } }), 200);
      const read = (await c.api.get(url)).json.project.config;
      c.eq(`${label}: the secret reads as same-length filler`, read.sessionEnv, { [`${PROBE}HOME`]: dots(SECRET.length) });
      c.eq(`${label}: the plain key is verbatim`, read.docLint, true);
      c.status(`${label}: the secret is cleared`, await patchCfg(c, project, { replace: true, config: { docLint: true } }), 200);
      c.eq(`${label}: no sessionEnv key is invented for it`, "sessionEnv" in (await c.api.get(url)).json.project.config, false);
    }
    const platformId = (await c.api.get("/api/platform/home")).json.project.id;
    await downgradeAndBoot(c, (db) => db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify({ sessionEnv: {}, docLint: true }), platformId));
    const planted = (await c.api.get("/api/platform/home")).json.project.config;
    c.eq("a stored empty sessionEnv map (planted in the platform home's row) reads back as the key present and exactly empty, with its sibling key verbatim", ["sessionEnv" in planted, planted.sessionEnv, planted.docLint], [true, {}, true]);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("rest-sessionenv-rotates-a-dotted-key-stored-before-the-guard-but-takes-no-new-one", "a project that already stores a dotted sessionEnv key (planted as an older release could have stored it) can rotate that key's value over the config PATCH and the engine sees the new value, while a new dotted key, alone or beside the rotation, is still refused naming it and nothing of that write is stored; a project that already stores a CLAUDE_CONFIG_DIR key gets no such rotation: rewriting its value is refused and the stored value stays", ["PATCH /api/projects/:id/config"], async (c) => {
    const OLD = `${PROBE}old.key`;
    const NEW = `${PROBE}new.key`;
    const p = await c.project();
    const p2 = await c.project();
    await downgradeAndBoot(c, (db) => {
      db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify({ sessionEnv: { [OLD]: "planted-value" } }), p.id);
      db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify({ sessionEnv: { CLAUDE_CONFIG_DIR: "/planted" } }), p2.id);
    });
    c.eq("precondition: the engine sees the planted dotted key", (await engineEnv(c, p))[OLD], "planted-value");
    const rotate = await patchCfg(c, p, { config: { sessionEnv: { [OLD]: "rotated-value" } } });
    c.status("rotating the stored dotted key's value is accepted", rotate, 200);
    c.eq("and the engine sees the new value", (await engineEnv(c, p))[OLD], "rotated-value");
    const fresh = await patchCfg(c, p, { config: { sessionEnv: { [NEW]: "x" } } });
    c.check("a new dotted key is refused naming it", fresh.status === 400 && errOf(fresh).includes(`"${NEW}"`), `${fresh.status} ${errOf(fresh)}`);
    const both = await patchCfg(c, p, { config: { sessionEnv: { [OLD]: "rotated-again", [NEW]: "x" } } });
    c.check("a rotation beside a new dotted key fails the whole write naming the new key", both.status === 400 && errOf(both).includes(`"${NEW}"`), `${both.status} ${errOf(both)}`);
    const after = await engineEnv(c, p);
    c.eq("none of the refused writes changed what the engine sees", [after[OLD], after[NEW]], ["rotated-value", undefined]);
    c.status("a config PATCH that names no sessionEnv is accepted and leaves the stored key", await patchCfg(c, p, { config: { docLint: true } }), 200);
    c.eq("the planted key is still stored after it", (await engineEnv(c, p))[OLD], "rotated-value");
    const agentWrite = await (await setup(c)).call("project_configure", { projectId: p.id, config: { sessionEnv: { [`${PROBE}viaagent`]: "x" } } });
    c.check("the agent-facing validator refuses sessionEnv as an unknown key, so the Setup Assistant cannot write it", /sessionEnv/.test(JSON.stringify(agentWrite)) && (agentWrite.isError === true || !!agentWrite.error || agentWrite.ok === false), JSON.stringify(agentWrite).slice(0, 300));
    c.eq("and nothing was stored by it", (await engineEnv(c, p))[`${PROBE}viaagent`], undefined);

    const rewrite = await patchCfg(c, p2, { config: { sessionEnv: { CLAUDE_CONFIG_DIR: "/rewritten" } } });
    c.check("a project that already stores a CLAUDE_CONFIG_DIR key cannot rewrite its value either: no rotation carve-out, unlike a dotted key", rewrite.status === 400 && errOf(rewrite).includes('"CLAUDE_CONFIG_DIR"') && /transcript/i.test(errOf(rewrite)), `${rewrite.status} ${errOf(rewrite)}`);
    c.eq("and its stored value is still the planted one (the mask has its length)", (await readCfg(c, p2)).sessionEnv, { CLAUDE_CONFIG_DIR: dots("/planted".length) });
  }),
];
