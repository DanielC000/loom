// B1 MCP round 1: secrets on the operator surfaces (TS tests project-mcp-read-sessionenv-masking, project-mcp-read-alertwebhook-masking, project-mcp-sessionenv-redaction).
import { own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const MASK = "•";
const SECRET = "throwaway-not-a-real-credential-abc123";
const SHORT = "xy";
const HOOK = "https://hooks.example.com/services/T000/B111/throwaway-not-a-real-token-xyz789";
const PIPEDREAM = "https://eoabc123secrettoken456.m.pipedream.net/";

const patchConfig = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const stored = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;
const isMask = (got, real) => typeof got === "string" && got.length === real.length && [...got].every((ch) => ch === MASK);

export default [
  own("mcp-operator-project-reads-mask-session-env-and-alert-webhook", "project_get, project_update and list_all_projects on the Platform Lead and the Setup Assistant return sessionEnv as same-length filler and the alert webhook url as a scheme-only placeholder, never touch the stored values, and leave siblings and bare projects alone", ["project_get", "project_update", "list_all_projects"], async (c) => {
    const L = await lead(c);
    const S = await setup(c);
    const p = await c.project();
    const bare = await c.project();
    const hooked = await c.project();
    const pipe = await c.project();
    c.status("the human sets two secrets and a sibling", await patchConfig(c, p, { config: { sessionEnv: { GSC_SERVICE_ACCOUNT_JSON: SECRET, SHORT }, orchestration: { gateCommandTimeoutMs: 60000 } } }), 200);
    c.status("the human sets an alert webhook", await patchConfig(c, hooked, { config: { orchestration: { alertWebhook: { url: HOOK, events: ["merge_done"] } } } }), 200);
    c.status("and a subdomain-token webhook", await patchConfig(c, pipe, { config: { orchestration: { alertWebhook: { url: PIPEDREAM, events: ["merge_done"] } } } }), 200);
    const rowOf = (list, id) => (Array.isArray(list) ? list : list.items ?? list.projects ?? []).find((x) => x.id === id);
    const maskedEnv = (label, cfg) => {
      c.check(`${label}: sessionEnv values are same-length filler, never the secret`, isMask(cfg?.sessionEnv?.GSC_SERVICE_ACCOUNT_JSON, SECRET) && isMask(cfg?.sessionEnv?.SHORT, SHORT), JSON.stringify(cfg?.sessionEnv));
      c.eq(`${label}: the sibling config value is verbatim`, cfg?.orchestration?.gateCommandTimeoutMs, 60000);
    };
    const maskedHook = (label, cfg) => {
      c.eq(`${label}: the webhook url is exactly the scheme-only placeholder`, cfg?.orchestration?.alertWebhook?.url, "https://***");
      c.eq(`${label}: the sibling events list is verbatim`, cfg?.orchestration?.alertWebhook?.events, ["merge_done"]);
    };

    for (const [name, op] of [["platform", L], ["setup", S]]) {
      maskedEnv(`${name} list_all_projects`, rowOf(await op.call("list_all_projects", {}), p.id)?.config);
      maskedHook(`${name} list_all_projects`, rowOf(await op.call("list_all_projects", {}), hooked.id)?.config);
      const get = await op.call("project_get", { projectId: p.id });
      maskedEnv(`${name} project_get`, get.config);
      c.check(`${name} project_get: the non-config fields are still there`, get.id === p.id && typeof get.repoPath === "string" && typeof get.vaultPath === "string", JSON.stringify(Object.keys(get)));
      maskedHook(`${name} project_get`, (await op.call("project_get", { projectId: hooked.id })).config);
      const pipeGet = await op.call("project_get", { projectId: pipe.id });
      c.check(`${name} project_get: a token in the webhook subdomain is gone from the whole config`, !JSON.stringify(pipeGet.config).includes("eoabc123secrettoken456") && pipeGet.config.orchestration.alertWebhook.url === "https://***", JSON.stringify(pipeGet.config));
      const upd = await op.call("project_update", { projectId: p.id, name: `${p.name}-${name}` });
      c.check(`${name} project_update: the unrelated rename lands`, !upd.error && upd.name === `${p.name}-${name}`, JSON.stringify(upd).slice(0, 200));
      maskedEnv(`${name} project_update`, upd.config);
      maskedHook(`${name} project_update`, (await op.call("project_update", { projectId: hooked.id, name: `${hooked.name}-${name}` })).config);
    }
    const after = await stored(c, p);
    c.check("the stored env keeps both keys at their real lengths after every read and rename (REST shows only the mask)", isMask(after.sessionEnv?.GSC_SERVICE_ACCOUNT_JSON, SECRET) && isMask(after.sessionEnv?.SHORT, SHORT), JSON.stringify(after.sessionEnv));
    c.eq("the stored webhook still has its events (REST shows the url masked)", (await stored(c, hooked)).orchestration?.alertWebhook?.events, ["merge_done"]);

    const bareList = rowOf(await L.call("list_all_projects", {}), bare.id);
    c.check("a project with neither secret carries no sessionEnv and no alertWebhook key", !!bareList && bareList.config?.sessionEnv === undefined && bareList.config?.orchestration?.alertWebhook === undefined, JSON.stringify(bareList?.config));
    const bareUpd = await S.call("project_update", { projectId: bare.id, name: `${bare.name}-2` });
    c.check("and a rename of it succeeds with the same absence", !bareUpd.error && bareUpd.name === `${bare.name}-2` && bareUpd.config?.sessionEnv === undefined && bareUpd.config?.orchestration?.alertWebhook === undefined, JSON.stringify(bareUpd).slice(0, 200));
  }),

  own("mcp-operator-masked-echo-is-refused-and-configure-responses-never-echo-secrets", "project_configure answers with sessionEnvKeys lengths (no value-shaped sessionEnv) and a masked webhook, and feeding a masked read back in as a write is refused with the echo wording on merge and replace while the real secret survives", ["project_configure", "project_get"], async (c) => {
    const L = await lead(c);
    const S = await setup(c);
    const p = await c.project();
    const hooked = await c.project();
    const bare = await c.project();
    c.status("the human sets the secrets", await patchConfig(c, p, { config: { sessionEnv: { GSC_SERVICE_ACCOUNT_JSON: SECRET, SHORT } } }), 200);
    c.status("and a webhook", await patchConfig(c, hooked, { config: { orchestration: { alertWebhook: { url: HOOK, events: ["merge_done"] } } } }), 200);
    const intact = async (label) => { const env = (await stored(c, p)).sessionEnv; c.check(`${label}: both keys are still stored at their real lengths`, isMask(env?.GSC_SERVICE_ACCOUNT_JSON, SECRET) && isMask(env?.SHORT, SHORT), JSON.stringify(env)); };

    const pCfg = await L.call("project_configure", { projectId: p.id, config: { orchestration: { gateCommandTimeoutMs: 300000 } } });
    c.check("the Lead's configure lands the unrelated write", pCfg.ok === true && pCfg.config?.orchestration?.gateCommandTimeoutMs === 300000, JSON.stringify(pCfg).slice(0, 300));
    c.check("its response has no value-shaped sessionEnv", pCfg.config?.sessionEnv === undefined, JSON.stringify(pCfg.config));
    c.eq("its response carries each key's real length instead", pCfg.config?.sessionEnvKeys, { GSC_SERVICE_ACCOUNT_JSON: SECRET.length, SHORT: SHORT.length });
    const sCfg = await S.call("project_configure", { projectId: p.id, config: { docLint: true } });
    c.check("the Setup configure lands too, with the same lengths-only shape", sCfg.ok === true && sCfg.config?.docLint === true && sCfg.config?.sessionEnv === undefined && sCfg.config?.sessionEnvKeys?.SHORT === SHORT.length, JSON.stringify(sCfg).slice(0, 300));
    await intact("after both configures");

    const echoText = (keys) => `sessionEnv write rejected: ${keys.join(", ")} look like a masked read-response echoed back (all filler characters, same length as the stored value) rather than a real value — re-read the ACTUAL secret before writing it, or leave the key out of the payload to keep it unchanged`;
    const read = (await L.call("project_get", { projectId: p.id })).config;
    const merge = await L.call("project_configure", { projectId: p.id, config: read });
    c.check("a masked read fed back as a merge write is refused", typeof merge.error === "string" && !merge.ok, JSON.stringify(merge).slice(0, 300));
    c.eq("the refusal names the echo mechanism and both keys", merge.error, echoText(["GSC_SERVICE_ACCOUNT_JSON", "SHORT"]));
    await intact("after the refused merge");
    const rep = await L.call("project_configure", { projectId: p.id, config: read, replace: true });
    c.eq("the same payload as a replace is refused with the same wording", rep.error, echoText(["GSC_SERVICE_ACCOUNT_JSON", "SHORT"]));
    await intact("after the refused replace");
    const viaSetup = await S.call("project_configure", { projectId: p.id, config: read });
    c.check("the Setup surface refuses the echo too and stores nothing", typeof viaSetup.error === "string" && !viaSetup.ok, JSON.stringify(viaSetup).slice(0, 300));
    await intact("after the refused Setup write");

    const hookCfg = await L.call("project_configure", { projectId: hooked.id, config: { docLint: true } });
    c.check("the Lead's configure response masks the webhook url", hookCfg.ok === true && hookCfg.config?.orchestration?.alertWebhook?.url === "https://***" && !JSON.stringify(hookCfg).includes("hooks.example.com"), JSON.stringify(hookCfg).slice(0, 300));
    const echoHook = await L.call("project_configure", { projectId: hooked.id, config: { orchestration: { alertWebhook: hookCfg.config.orchestration.alertWebhook } } });
    c.check("that masked webhook fed back is refused", typeof echoHook.error === "string" && !echoHook.ok && /alertWebhook\.url write rejected: looks like a masked read-response echoed back/.test(echoHook.error), JSON.stringify(echoHook).slice(0, 300));
    const setupHook = await S.call("project_configure", { projectId: hooked.id, config: { orchestration: { alertWebhook: hookCfg.config.orchestration.alertWebhook } } });
    c.check("the Setup agent surface never accepts a webhook at all", typeof setupHook.error === "string" && !setupHook.ok, JSON.stringify(setupHook).slice(0, 300));
    const rotated = "https://hooks.example.com/services/NEW/REAL/rotated-token";
    const real = await L.call("project_configure", { projectId: hooked.id, config: { orchestration: { alertWebhook: { url: rotated, events: ["merge_done"] } } } });
    c.check("a genuine new webhook url is accepted (the refusal is the echo shape, not the key)", real.ok === true, JSON.stringify(real).slice(0, 300));

    const bareL = await L.call("project_configure", { projectId: bare.id, config: { docLint: true } });
    const bareS = await S.call("project_configure", { projectId: bare.id, config: { docLint: true } });
    c.check("a project with no sessionEnv gets no sessionEnvKeys from either surface", bareL.ok === true && bareS.ok === true && bareL.config?.sessionEnvKeys === undefined && bareS.config?.sessionEnvKeys === undefined, JSON.stringify([bareL.config, bareS.config]));
  }),
];
