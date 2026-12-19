// B1 REST round 2, credential requests (TS test credential-provisioning): the env-var names a credential ask may declare, and the human answer boundary that provisions a Connection from an answered ask.
import { own } from "../lib/runner.mjs";

const REJECTED_ENV_VARS = [
  "PATH", "NODE_OPTIONS", "HOME", "PAGER", "GIT_TERMINAL_PROMPT", "LOOM_WORKTREE", "PYTHONIOENCODING", "CLAUDECODE", "NODE_PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES",
  "1BAD", "HAS-DASH", "HAS=EQUALS", "   ",
  "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "anthropic_custom_header", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "NODE_EXTRA_CA_CERTS", "node_extra_ca_certs",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_USE_ENV_PROXY", "npm_config_https_proxy", "NPM_CONFIG_REGISTRY", "NPM_CONFIG_CAFILE", "NPM_CONFIG_STRICT_SSL",
  "PIP_INDEX_URL", "pip_cert", "SHELL", "COMSPEC", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "APPDATA", "LOCALAPPDATA", "temp",
  "CODEX_API_KEY", "CODEX_HOME", "codex_access_token", "OPENAI_API_KEY", "OPENAI_BASE_URL", "openai_organization", "YARN_NPM_REGISTRY_SERVER", "UV_INDEX_URL", "UV_INSECURE_HOST", "BUN_CONFIG_REGISTRY",
  "SSLKEYLOGFILE", "OPENSSL_CONF", "OPENSSL_MODULES", "BASH_ENV", "ENV", "ZDOTDIR", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "XDG_CONFIG_HOME", "PATHEXT", "WINDIR",
  "CARGO_HTTP_CAINFO", "BUNDLE_SSL_CA_CERT", "NODE_REPL_EXTERNAL_MODULE", "UV_INDEX_MYINDEX_PASSWORD",
];
const ACCEPTED_ENV_VARS = [
  "MY_PROXY_AUTH_TOKEN", "MY_ANTHROPIC_PARTNER_TOKEN", "MY_NPM_CONFIG_LIKE_TOKEN", "MY_PIPELINE_TOKEN",
  "MY_CODEX_LIKE_TOKEN", "MY_OPENAI_LIKE_TOKEN", "MY_YARN_LIKE_TOKEN", "MY_UV_LIKE_TOKEN", "MY_BUN_CONFIG_LIKE_TOKEN", "MY_OPENSSL_LIKE_TOKEN",
  "NODE_AUTH_TOKEN", "MYAPP_OPENAI_KEY", "YARN_NPM_AUTH_TOKEN", "UV_PUBLISH_TOKEN", "UV_PUBLISH_PASSWORD", "BUN_CONFIG_TOKEN", "CODEX_GITHUB_PERSONAL_ACCESS_TOKEN",
];

const EXISTS = (name) => `credential provisioning failed: a Connection named "${name}" already exists — provisioning only creates NEW connections in v1. Rotate an existing one via the Connections settings UI instead.`;

export default [
  own("rest-credential-ask-validates-its-env-var-name-and-provision-target", "a manager's credential ask is refused with the reserved-names text when its env-var name is a load-bearing, injection, proxy, billing or registry name (case-insensitive, by exact name or prefix), and accepted for a name that merely contains one, for the documented exact-name carve-outs and trimmed; a provisioning target needs a non-blank name and host", ["question_ask", "GET /api/questions/:id"], async (c) => {
    const mgr = await c.manager();
    const ask = async (args) => (await mgr.orch.call("question_ask", { title: "judge ask", body: "judge body", type: "credential", ...args })).data;

    const wrongText = [];
    const filed = [];
    for (const name of REJECTED_ENV_VARS) {
      const r = await ask({ envVar: name });
      if (r.questionId) filed.push(name);
      else if (name.trim() && !(typeof r.error === "string" && r.error.startsWith(`envVar "${name}" is not a valid credential env-var name — it must match ^[A-Za-z_][A-Za-z0-9_]*$ and must not be `))) wrongText.push(`${name}: ${JSON.stringify(r)}`);
      else if (!name.trim() && typeof r.error !== "string") wrongText.push(`${JSON.stringify(name)}: ${JSON.stringify(r)}`);
    }
    c.eq(`all ${REJECTED_ENV_VARS.length} reserved or malformed env-var names are refused at ask time`, filed, []);
    c.eq("and each refusal is the reserved-names text naming the offending name", wrongText, []);
    const sample = await ask({ envVar: "SYSTEMROOT" });
    for (const word of ["SYSTEMROOT", "NPM_CONFIG_", "CODEX_", "OPENAI_", "PATHEXT"]) c.check(`the refusal text names ${word}`, typeof sample.error === "string" && sample.error.includes(word), JSON.stringify(sample).slice(0, 200));

    const wrongAccept = [];
    for (const name of ACCEPTED_ENV_VARS) { const r = await ask({ envVar: name }); if (!r.questionId) wrongAccept.push(`${name}: ${JSON.stringify(r)}`); }
    c.eq(`all ${ACCEPTED_ENV_VARS.length} names that merely contain a reserved word, or are a documented exact-name carve-out, are accepted`, wrongAccept, []);
    const trimmed = await ask({ envVar: "  MY_GOOD_TOKEN  " });
    c.eq("a padded name is accepted and stored trimmed", [typeof trimmed.questionId, (await c.api.get(`/api/questions/${trimmed.questionId}`)).json.credentialEnvVar], ["string", "MY_GOOD_TOKEN"]);

    const blank = await ask({ provisionTo: { connection: { name: "  ", host: "h" } } });
    c.eq("a provisioning target with a blank connection name is refused", [blank.questionId, blank.error], [undefined, "provisionTo.connection requires non-empty `name` and `host`"]);
    const target = await ask({ provisionTo: { connection: { name: "Stripe Prod", host: "api.stripe.com" } } });
    const row = (await c.api.get(`/api/questions/${target.questionId}`)).json;
    c.eq("a manager's provisioning target is accepted and filed on the request", [row.provisionTarget, row.provisionBindingState, row.provisionConnectionId], [{ connection: { name: "Stripe Prod", host: "api.stripe.com" } }, "none", null]);
    const platformish = await ask({ envVar: "PATH", provisionTo: { connection: { name: "n", host: "h" } } });
    c.check("a refused env-var name stays refused when a target is also present", !platformish.questionId && typeof platformish.error === "string", JSON.stringify(platformish));
  }),

  own("rest-credential-answer-provisions-a-connection-and-never-returns-the-secret", "answering a provisioning credential ask creates its Connection first (a refused target or a same-named api-key or oauth connection leaves the request pending and the connections untouched), records the connection and a pending or none binding state, reads answered while pulling back honest acknowledgement texts and the non-secret provisioning fields, and the plaintext is in none of the responses", ["POST /api/questions/:id/answer", "question_pull", "task_request_get", "GET /api/connections"], async (c) => {
    const mgr = await c.manager();
    const tm = c.mcp(mgr.sess, "loom-tasks");
    await tm.init();
    const ask = async (args) => (await mgr.orch.call("question_ask", { title: "judge ask", body: "judge body", type: "credential", ...args })).data;
    const answer = (id, secret) => c.api.post(`/api/questions/${id}/answer`, { secret });
    const conns = async () => (await c.api.get("/api/connections")).json;
    const row = async (id) => (await c.api.get(`/api/questions/${id}`)).json;
    const pull = async () => (await mgr.orch.call("question_pull", {})).data.questions;
    const SECRETS = ["sk_live_stripe_1234567890abcdef", "sk_no_binding", "sk_live_ATTACKER_OVERWRITE", "ghp_ATTACKER_PAT", "sk_never_lands", "sk_ok_now", "sk_plain", "sk_env_1234"];
    const seen = [];
    const record = (label, value) => { seen.push([label, JSON.stringify(value)]); return value; };

    const bound = await ask({ provisionTo: { connection: { name: "Stripe Prod", host: "api.stripe.com" }, binding: { profileId: "prof-1" } } });
    const res = record("answer", await answer(bound.questionId, SECRETS[0]));
    c.eq("(B) a valid provisioning answer is a 200 with the request answered by a human", [res.status, res.json.state, res.json.answeredVia], [200, "answered", "human"]);
    const created = (await conns()).filter((x) => x.name === "Stripe Prod");
    c.eq("(B) exactly one Connection was created, with the asked name and host, and it is the one the request records", [created.length, created[0]?.host, created[0]?.authScheme, created[0]?.id === res.json.provisionConnectionId, res.json.provisionConnectionId !== null], [1, "api.stripe.com", "api-key", true, true]);
    c.eq("(B) the request records the binding as pending", res.json.provisionBindingState, "pending");

    const unbound = await ask({ provisionTo: { connection: { name: "Some API", host: "api.example.com" } } });
    const unboundRes = record("unbound", await answer(unbound.questionId, SECRETS[1]));
    c.eq("(D) with no binding requested the state stays none and the connection is still created", [unboundRes.json.provisionBindingState, typeof unboundRes.json.provisionConnectionId], ["none", "string"]);

    const apiKey = await c.api.post("/api/connections", { name: "Taken Key", host: "api.taken.example", secret: "sk_live_ORIGINAL", authScheme: "api-key" });
    c.status("an existing api-key connection to collide with", apiKey, 201);
    const oauth = await c.api.post("/api/connections/oauth", { name: "Taken OAuth", host: "api.github.com", provider: "github", clientId: "client-abc", clientSecret: "client-secret-xyz", authUrl: "https://github.com/login/oauth/authorize", tokenUrl: "https://github.com/login/oauth/access_token", scopes: ["repo"] });
    c.status("an existing oauth connection to collide with", oauth, 201);
    const before = await conns();
    for (const [label, name, secret] of [["api-key", "Taken Key", SECRETS[2]], ["oauth2", "Taken OAuth", SECRETS[3]]]) {
      const q = await ask({ provisionTo: { connection: { name, host: "api.example.com" } } });
      const r = record(`collide ${label}`, await answer(q.questionId, secret));
      c.eq(`(C) provisioning onto an existing ${label} connection's name is refused 400 with the create-only text`, [r.status, r.json], [400, { error: EXISTS(name) }]);
      c.eq(`(C) the request stays pending after the ${label} collision`, (await row(q.questionId)).state, "pending");
    }
    c.eq("(C) neither collision changed the connections: same rows, schemes and ids", await conns(), before);

    const oversized = await ask({ provisionTo: { connection: { name: "x".repeat(500), host: "api.example.com" } } });
    const countBefore = (await conns()).length;
    const failed = record("oversized", await answer(oversized.questionId, SECRETS[4]));
    c.eq("(E) an invalid provisioning target is a 400 with the creation error", [failed.status, failed.json], [400, { error: "credential provisioning failed: name must be a non-empty string of at most 200 characters" }]);
    c.eq("(E) the request is still pending and no connection was created", [(await row(oversized.questionId)).state, (await conns()).length], ["pending", countBefore]);
    const retry = await ask({ provisionTo: { connection: { name: "Fixed Name", host: "api.example.com" } } });
    c.eq("(E) a later ask with a valid target is answered 200", (await answer(retry.questionId, SECRETS[5])).status, 200);

    const fresh = await pull();
    const byId = new Map(fresh.map((x) => [x.questionId, x]));
    const ackBound = byId.get(bound.questionId)?.ack ?? "";
    for (const [what, text] of [["names the Connection", 'provisioned into Connection "Stripe Prod"'], ["says the binding is PENDING", "PENDING"], ["says it is NOT yet wired to any session", "NOT yet wired to any session"], ["says the grant reaches only a session spawned FRESH afterward", "spawned FRESH afterward"], ["says a resumed or recycled session keeps its connections", "resumed or recycled"]]) {
      c.check(`(G) the bound acknowledgement ${what}`, ackBound.includes(text), ackBound);
    }
    c.check("(G) it never says the binding is applied", !/\bis applied\b/i.test(ackBound), ackBound);
    c.eq("(F) the pulled acknowledgement names the very Connection id the answer recorded on the request", [typeof res.json.provisionConnectionId, ackBound.includes(`(id ${res.json.provisionConnectionId})`)], ["string", true]);
    const ackUnbound = byId.get(unbound.questionId)?.ack ?? "";
    c.check("(G) the unbound acknowledgement says no profile binding was requested and repeats the fresh-spawn reach", ackUnbound.includes("No profile binding was requested") && ackUnbound.includes("spawned FRESH afterward"), ackUnbound);
    c.eq("(F) the pulled requests read consumed afterwards on the single read", (await row(bound.questionId)).state, "consumed");

    const plain = await ask({});
    await answer(plain.questionId, SECRETS[6]);
    const withEnv = await ask({ envVar: "MY_API_TOKEN" });
    await answer(withEnv.questionId, SECRETS[7]);
    const laterPull = record("later pull", await pull());
    const later = new Map(laterPull.map((x) => [x.questionId, x]));
    c.eq("the later pull carries the plain and the declared-env-var answers", [later.has(plain.questionId), later.has(withEnv.questionId)], [true, true]);
    const ackPlain = later.get(plain.questionId)?.ack ?? "";
    c.check("(G) a plain credential acknowledgement keeps its 'NOT auto-injected' wording and does not speak of provisioning", ackPlain.includes("NOT auto-injected") && !ackPlain.includes("provisioned into Connection"), ackPlain);
    const ackEnv = later.get(withEnv.questionId)?.ack ?? "";
    for (const [what, text] of [["says it is delivered automatically under its name", "delivered automatically as MY_API_TOKEN"], ["names the not-yet-resumed caveat", "NEXT resume or restart"], ["names the undecryptable failure mode", "silently DROPPED"], ["surfaces the stored byte length", "11 byte(s)"]]) {
      c.check(`(G) the declared-env-var acknowledgement ${what}`, ackEnv.includes(text), ackEnv);
    }
    c.check("(G) it never claims a human must wire it in", !ackEnv.includes("a human must wire it into"), ackEnv);
    c.eq("(G) neither the declared-env-var nor the plain acknowledgement carries the secret it stored", [ackEnv.includes(SECRETS[7]), ackPlain.includes(SECRETS[6])], [false, false]);

    const item = (await tm.call("task_request_get", { id: bound.questionId })).data;
    c.eq("(H) task_request_get surfaces the requested name, host and binding profile, the resulting connection id and the pending state", [item.provisioning?.requested, item.provisioning?.connectionId, item.provisioning?.bindingState], [{ connectionName: "Stripe Prod", host: "api.stripe.com", bindingProfileId: "prof-1" }, res.json.provisionConnectionId, "pending"]);
    const plainItem = (await tm.call("task_request_get", { id: plain.questionId })).data;
    const envItem = (await tm.call("task_request_get", { id: withEnv.questionId })).data;
    record("task_request_get plain", plainItem);
    record("task_request_get env", envItem);
    c.eq("(H) task_request_get serves the same acknowledgements as the pull, and neither carries the secret it stored", [plainItem.ack === ackPlain, envItem.ack === ackEnv, String(envItem.ack).includes(SECRETS[7]), String(plainItem.ack).includes(SECRETS[6])], [true, true, false, false]);
    c.eq("(H) a non-provisioning request's provisioning block is present with a null target and the none state", [plainItem.provisioning?.requested, plainItem.provisioning?.bindingState], [null, "none"]);
    record("task_request_get", item);
    record("pulled", fresh);
    record("list", (await c.api.get("/api/questions")).json);
    record("connections", await conns());
    const leaks = [];
    for (const [label, text] of seen) for (const s of SECRETS) if (text.includes(s)) leaks.push(`${label} carries ${s.slice(0, 8)}…`);
    c.eq("(F, B) the plaintext of every answered secret is in none of the answers, pulls, reads, lists or connection rows", leaks, []);
  }),
];
