// B1 MCP round 2: what authenticated_request returns (TS tests connections-redact-variants and connections-project-scope).
import http from "node:http";
import { S, own } from "../lib/runner.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const REDACTED = "[REDACTED]";
const SECRET = `Ab3/x+y z&q<r>?>"s'=Zk9~!*(t)7Q`;
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const b64url = (s) => b64(s).replace(/\+/g, "-").replace(/\//g, "_");
const FORMS = {
  exact: (s) => s,
  pct_upper: (s) => encodeURIComponent(s),
  pct_lower: (s) => encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
  pct_strict: (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()),
  form_plus: (s) => new URLSearchParams({ k: s }).toString().slice(2),
  html_named: (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"),
  html_apos: (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;"),
  html_dec: (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
  html_hex: (s) => s.replace(/[&<>"']/g, (c) => `&#x${c.charCodeAt(0).toString(16)};`),
  html_hex_upper: (s) => s.replace(/[&<>"']/g, (c) => `&#x${c.charCodeAt(0).toString(16).toUpperCase()};`),
  json: (s) => JSON.stringify(s).slice(1, -1),
  json_slash: (s) => JSON.stringify(s).slice(1, -1).replace(/\//g, "\\/"),
  json_htmlsafe: (s) => JSON.stringify(s).slice(1, -1).replace(/[<>&]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16)),
  b64: (s) => b64(s),
  b64_unpadded: (s) => b64(s).replace(/=+$/, ""),
  b64url: (s) => b64url(s),
  b64url_unpadded: (s) => b64url(s).replace(/=+$/, ""),
  basic_embedded: (s) => b64(`user:${s}`),
};

const credOf = (req) => {
  const bearer = /^Bearer (.*)$/.exec(String(req.headers["authorization"] ?? ""));
  return bearer ? bearer[1] : (req.headers["x-api-key"] ?? req.headers["x-custom-token"]);
};

const echoServer = () => http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/text") { res.writeHead(200, { "content-type": "text/plain" }); res.end(u.searchParams.get("t") ?? ""); return; }
  if (u.pathname === "/short") { const cred = credOf(req); res.writeHead(200, { "x-k": String(cred), "content-type": "text/plain" }); res.end(`key=${cred} b64=YWI= pct=ab words: table cabin fragments: YW Fi hY`); return; }
  const form = u.searchParams.get("form");
  const cred = credOf(req);
  if (!FORMS[form] || cred === undefined) { res.writeHead(400); res.end("bad"); return; }
  const echoed = FORMS[form](String(cred));
  if (u.pathname === "/redir") { res.writeHead(302, { location: `/cb?token=${echoed}`, "x-debug": echoed }); res.end(`moved ${echoed}`); return; }
  res.writeHead(200, { "x-debug": echoed, "content-type": "text/plain" });
  res.end(`<html><pre>debug: ${echoed}</pre></html>`);
});

export default [
  own("mcp-authenticated-request-redacts-the-secret-in-every-echoed-encoding", "authenticated_request redacts the injected secret from the body, a header and a redirect location whatever encoding the upstream echoes it in (percent, html, json, base64 and an embedded basic header), for an api-key, a custom-header and a bearer connection, while unrelated text, a different case and near misses are left alone", ["authenticated_request"], async (c) => {
    const srv = echoServer();
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const host = `127.0.0.1:${srv.address().port}`;
      c.status("a human raises the per-window request cap so the matrix is not rate limited", await c.api.patch("/api/platform/config", { connections: { rateLimitMax: 5000, rateLimitWindowMs: 60000, requestTimeoutMs: 15000, maxResponseBytes: 1000000 } }), 200);
      const p = await c.project();
      const mk = async (extra) => {
        const r = await c.api.post("/api/connections", { name: c.uniq("redact"), host, secret: SECRET, allowPlainHttp: true, ...extra });
        c.status(`a human creates the ${extra.authScheme} connection${extra.apiKeyHeader ? " with a custom header" : ""}`, r, 201);
        return r.json;
      };
      const placements = [
        { label: "X-API-Key", conn: await mk({ authScheme: "api-key" }) },
        { label: "custom header", conn: await mk({ authScheme: "api-key", apiKeyHeader: "X-Custom-Token" }) },
        { label: "bearer", conn: await mk({ authScheme: "bearer" }) },
      ];
      const agent = await c.agent(p.id);
      c.status("and grants all three to one agent", await c.api.post(`/api/agents/${agent.id}`, { connections: placements.map((x) => x.conn.id) }), 200);
      const m = c.mcp(await c.session(agent.id, "worker"));
      await m.init();
      const call = async (args) => (await m.call("authenticated_request", args)).data;
      const raw = (connId) => call({ connection: connId, path: "/text?t=" + encodeURIComponent("plain") });
      for (const { label, conn } of placements) {
        const plain = await raw(conn.id);
        c.check(`${label}: the connection is reachable (a request with nothing to redact comes back whole)`, plain.ok === true && plain.status === 200 && plain.body === "plain", JSON.stringify(plain).slice(0, 300));
        const leaks = [];
        const unmarked = [];
        const failed = [];
        for (const [form, fn] of Object.entries(FORMS)) {
          const echo = await call({ connection: conn.id, path: `/echo?form=${form}` });
          const redir = await call({ connection: conn.id, path: `/redir?form=${form}` });
          if (!echo.ok || !redir.ok || echo.status !== 200 || redir.status !== 302) { failed.push(`${form}(${echo.error ?? echo.status}/${redir.error ?? redir.status})`); continue; }
          const sent = fn(SECRET);
          const seen = [echo.body, String(echo.headers?.["x-debug"] ?? ""), String(redir.location ?? ""), String(redir.headers?.["x-debug"] ?? ""), String(redir.body ?? "")];
          if (seen.some((v) => v.includes(sent) || v.includes(SECRET))) leaks.push(form);
          if (!echo.body.includes(REDACTED) || !String(echo.headers?.["x-debug"] ?? "").includes(REDACTED) || !String(redir.location ?? "").includes(REDACTED)) unmarked.push(form);
        }
        c.check(`${label}: every one of the ${Object.keys(FORMS).length} encodings was requested and answered (failures: ${failed.join(",") || "none"})`, failed.length === 0);
        c.check(`${label}: no encoding of the secret leaks in the body, a header or the location (leaks: ${leaks.join(",") || "none"})`, leaks.length === 0 && failed.length === 0);
        c.check(`${label}: the body, the x-debug header and the location each carry the redaction marker for every encoding (missing: ${unmarked.join(",") || "none"})`, unmarked.length === 0 && failed.length === 0);
      }

      const bearer = placements[2].conn;
      const textOf = async (secretlessText) => (await call({ connection: bearer.id, path: `/text?t=${encodeURIComponent(secretlessText)}` })).body;
      c.eq("unrelated text is returned untouched", await textOf("hello world, nothing to see"), "hello world, nothing to see");
      c.eq("the redaction marker replaces the whole echo (not a fragment of it)", await textOf(`pre ${FORMS.b64(SECRET)} post`), `pre ${REDACTED} post`);
      c.eq("an unpadded base64url echo is replaced whole", await textOf(`t:${FORMS.b64url_unpadded(SECRET)};`), `t:${REDACTED};`);
      c.eq("two echoes in one body are both replaced", await textOf(`${SECRET} and ${FORMS.pct_upper(SECRET)}`), `${REDACTED} and ${REDACTED}`);
      c.eq("a body that only looks like the secret is left alone (last character off)", await textOf(SECRET.slice(0, -1) + "X"), SECRET.slice(0, -1) + "X");

      const letter = await c.api.post("/api/connections", { name: c.uniq("case"), host, secret: "Qx7Lm2", authScheme: "bearer", allowPlainHttp: true });
      const letterAgent = await c.agent(p.id);
      await c.api.post(`/api/agents/${letterAgent.id}`, { connections: [letter.json.id] });
      const lm = c.mcp(await c.session(letterAgent.id, "worker"));
      await lm.init();
      const lcall = async (t) => (await lm.call("authenticated_request", { connection: letter.json.id, path: `/text?t=${encodeURIComponent(t)}` })).data.body;
      c.eq("a secret matches only its own letter case", await lcall("qx7lm2 QX7LM2 Qx7Lm2"), `qx7lm2 QX7LM2 ${REDACTED}`);

      const probes = [
        ["a stray %4A before a json-slash echo of 4Ab/cd9", "4Ab/cd9", "x%4Ab\\/cd9y", `x%${REDACTED}y`],
        ["a stray &#65; before a json-slash echo of 65;q/z", "65;q/z", "&#65;q\\/z", `&#${REDACTED}`],
        ["a percent-only echo around a literal &amp; of a&amp;b/c", "a&amp;b/c", "a&amp;b%2Fc", REDACTED],
        ["an html-only echo around a literal %41 of a%41\"b9x", "a%41\"b9x", "a%41&quot;b9x", REDACTED],
        ["a percent escape and an html entity mixed in one echo of m1/x&y9", "m1/x&y9", "m1%2Fx&amp;y9", REDACTED],
        ["a literal %41 inside the secret echoed verbatim","k%41z9", "t=k%41z9;", `t=${REDACTED};`],
      ];
      for (const [label, secret, echo, expected] of probes) {
        const conn = (await c.api.post("/api/connections", { name: c.uniq("probe"), host, secret, authScheme: "bearer", allowPlainHttp: true })).json;
        const a = await c.agent(p.id);
        await c.api.post(`/api/agents/${a.id}`, { connections: [conn.id] });
        const pm = c.mcp(await c.session(a.id, "worker"));
        await pm.init();
        const out = (await pm.call("authenticated_request", { connection: conn.id, path: `/text?t=${encodeURIComponent(echo)}` })).data;
        c.eq(`${label}: the echo is redacted as the TS daemon does`, out.body, expected);
      }
      const nearMiss = (await c.api.post("/api/connections", { name: c.uniq("near"), host, secret: "4Ab/cd9", authScheme: "bearer", allowPlainHttp: true })).json;
      const na = await c.agent(p.id);
      await c.api.post(`/api/agents/${na.id}`, { connections: [nearMiss.id] });
      const nm = c.mcp(await c.session(na.id, "worker"));
      await nm.init();
      c.eq("a near miss of the first probe (last character off) is unchanged", (await nm.call("authenticated_request", { connection: nearMiss.id, path: `/text?t=${encodeURIComponent("x%4Ab\\/cd8y")}` })).data.body, "x%4Ab\\/cd8y");

      const exactForms = Object.entries(FORMS).filter(([n, f]) => n !== "exact" && f(SECRET) === SECRET).map(([n]) => n);
      c.check(`sanity: no encoding collapses to the exact secret (collapsed: ${exactForms.join(",") || "none"})`, exactForms.length === 0);
      c.check("sanity: padded base64 ends in '=' and differs from unpadded", FORMS.b64(SECRET).endsWith("=") && FORMS.b64(SECRET) !== FORMS.b64_unpadded(SECRET));
      c.check("sanity: base64url differs from base64 (the secret exercises + or /)", FORMS.b64(SECRET) !== FORMS.b64url(SECRET));
      c.check("sanity: the secret contains a space, so form_plus differs from pct_upper", FORMS.form_plus(SECRET) !== FORMS.pct_upper(SECRET));
      const notWhole = [];
      for (const form of Object.keys(FORMS).filter((f) => f !== "basic_embedded")) {
        if ((await textOf(`pre ${FORMS[form](SECRET)} post`)) !== `pre ${REDACTED} post`) notWhole.push(form);
      }
      c.check(`every independently encoded form is replaced whole, with nothing left beside the marker (not whole: ${notWhole.join(",") || "none"})`, notWhole.length === 0);

      const bs = (n) => "\\".repeat(n);
      const PS = "sk_live/Ab+Cd=Ef/9xQ2";
      const pyQuote = (s) => encodeURIComponent(s).replace(/%2F/g, "/");
      const mixedHex = (s) => encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, (m, i) => (i % 2 ? m.toLowerCase() : m));
      const partialPct = (s) => s.replace(/[+=]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
      const whole = (label, secret, echo) => ({ label, secret, echo, text: `x ${echo} y`, expected: `x ${REDACTED} y` });
      const unchanged = (label, secret, text) => ({ label, secret, text, expected: text });
      const turns = (label, secret, text, expected) => ({ label, secret, text, expected });
      const QUOTED = `it's "ok" <b>&</b>Zq8`;
      const specs = [
        whole("python quote(safe='/')", PS, pyQuote(PS)),
        whole("mixed-case percent hex", PS, mixedHex(PS)),
        whole("partial percent-encoding (only + and =)", PS, partialPct(PS)),
        whole("space as %20, + and a literal space inside one echo", "a b c d", "a%20b+c d"),
        whole("PHP &#039;", QUOTED, `it&#039;s &quot;ok&quot; &lt;b&gt;&amp;&lt;/b&gt;Zq8`),
        whole("Python html.escape &quot; with &#x27;", QUOTED, `it&#x27;s &quot;ok&quot; &lt;b&gt;&amp;&lt;/b&gt;Zq8`),
        whole("Go/markupsafe &#34; and &#39; beside &amp;", QUOTED, `it&#39;s &#34;ok&#34; &lt;b&gt;&amp;&lt;/b&gt;Zq8`),
        whole("a text-only escaper (& < > only)", QUOTED, `it's "ok" &lt;b&gt;&amp;&lt;/b&gt;Zq8`),
        whole("a zero-padded numeric entity with an uppercase hex entity", `it's "ok"Zq8`, `it&#00039;s &#X22;ok&#x22;Zq8`),
        whole("JSON \\/ and \\uXXXX in mixed case beside plain text", "a/b<c'dZq8", "a\\/b\\u003Cc\\u0027dZq8"),
        whole("JSON \\u003c in lower case", "a<b>Zq8x", "a\\u003cb\\u003eZq8x"),
        unchanged("a 1-character-per-escape look-alike that is not the secret", "a'b", "a&#38;b a%27c"),
        turns("a doubled backslash run plus Q (hostile shape)", bs(24) + "Q", `x${bs(48)}Qy`, `x${REDACTED}y`),
        turns("a periodic secret", "a".repeat(40) + "b", "a".repeat(100) + "b!", "a".repeat(60) + REDACTED + "!"),
        turns("a mixed-encoding periodic secret", "%&".repeat(20) + "x", `<${"%25&amp;%25&#38;".repeat(10)}x>`, `<${REDACTED}>`),
        turns("overlapping hits of a self-overlapping secret merge into one marker", "aba", "xababay", `x${REDACTED}y`),
        turns("a secret holding a double backslash echoed verbatim", "k\\\\z9", "t=k\\\\z9;", `t=${REDACTED};`),
        turns("a secret holding &amp; echoed verbatim", "k&amp;z9", "t=k&amp;z9;", `t=${REDACTED};`),
        turns("a body holding %41 decodes to A for the secret A9q", "A9q", "%419q", REDACTED),
        turns("a + read as a space, and a space read as a plus, in one body", "a b+c", "[a+b%2Bc][a%20b+c]", `[${REDACTED}][${REDACTED}]`),
        turns("secret ab%41/cd echoed with a JSON slash", "ab%41/cd", "ab%41\\/cd", REDACTED),
        turns("secret k&amp;/z echoed with a JSON slash", "k&amp;/z", "k&amp;\\/z", REDACTED),
        turns("secret A/z echoed with a JSON slash", "A/z", "A\\/z", REDACTED),
        turns("secret ab\\/cd echoed percent-encoded", "ab\\/cd", "ab%5C%2Fcd", REDACTED),
        unchanged("a near miss of 65;q/z (last character off)", "65;q/z", "&#65;q\\/y"),
        unchanged("a near miss of ab%41/cd (last character off)", "ab%41/cd", "ab%41\\/cx"),
        unchanged("a near miss of k&amp;/z (last character off)", "k&amp;/z", "k&amp;\\/y"),
        unchanged("a near miss of A/z (last character off)", "A/z", "A\\/y"),
        turns("two adjacent hits merge into one marker", "ab", "abab", REDACTED),
        turns("a 2-character secret: exact, its whole base64 and its percent form", "ab", "YWI= and ab and %61b", `${REDACTED} and ${REDACTED} and ${REDACTED}`),
        unchanged("a 2-character secret leaves unrelated base64 text alone", "ab", "QUJDREVGR0g= cafe"),
      ];
      const bulkAgent = await c.agent(p.id);
      const made = [];
      for (const spec of specs) made.push((await c.api.post("/api/connections", { name: c.uniq("bulk"), host, secret: spec.secret, authScheme: "bearer", allowPlainHttp: true })).json);
      const sweepSecret = (len) => Array.from({ length: len }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[(i * 7 + len) % 62]).join("");
      const sweepLens = [24, 25, 26, 31, 32, 33];
      const sweep = [];
      for (const len of sweepLens) sweep.push((await c.api.post("/api/connections", { name: c.uniq("sweep"), host, secret: sweepSecret(len), authScheme: "bearer", allowPlainHttp: true })).json);
      const basicSecret = "Zk9-Pq2_Lm4xTr7vWn3";
      const basicConn = (await c.api.post("/api/connections", { name: c.uniq("basic"), host, secret: basicSecret, authScheme: "bearer", allowPlainHttp: true })).json;
      const astralConn = (await c.api.post("/api/connections", { name: c.uniq("astral"), host, secret: "k\u{1F600}z9", authScheme: "bearer", allowPlainHttp: true })).json;
      c.check("every probe connection was created", [...made, ...sweep, basicConn, astralConn].every((x) => typeof x?.id === "string"), String(JSON.stringify([...made, ...sweep, basicConn, astralConn].find((x) => !x?.id))).slice(0, 200));
      const emptySecret = await c.api.post("/api/connections", { name: c.uniq("empty"), host, secret: "", authScheme: "bearer", allowPlainHttp: true });
      c.check("a connection cannot be stored with an empty secret", emptySecret.status === 400, `${emptySecret.status} ${String(emptySecret.text).slice(0, 200)}`);
      c.status("one agent is granted every probe connection", await c.api.post(`/api/agents/${bulkAgent.id}`, { connections: [...made, ...sweep, basicConn, astralConn].map((x) => x.id) }), 200);
      const bm = c.mcp(await c.session(bulkAgent.id, "worker"));
      await bm.init();
      const astral = (await bm.call("authenticated_request", { connection: astralConn.id, path: "/text?t=hello" })).data;
      c.check("a secret holding an astral character cannot be injected as a header value, so no echo of it can be observed", astral.ok === false && !JSON.stringify(astral).includes("\u{1F600}"), JSON.stringify(astral).slice(0, 300));
      const bodyVia = async (conn, text) =>(await bm.call("authenticated_request", { connection: conn.id, path: `/text?t=${encodeURIComponent(text)}` })).data.body;
      for (const [i, spec] of specs.entries()) {
        const body = await bodyVia(made[i], spec.text);
        c.check(`${spec.label}: the echo is redacted exactly as the TS daemon does`, (spec.echo === undefined || spec.echo !== spec.secret) && body === spec.expected, `${JSON.stringify(body)} vs ${JSON.stringify(spec.expected)}`);
      }
      const lcg = (seed) => () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff;
      const rnd = lcg(7);
      const bytesOf = (n) => Buffer.from(Array.from({ length: n }, rnd));
      const embedFails = [];
      for (const [k, len] of sweepLens.entries()) {
        const secret = sweepSecret(len);
        for (const off of [0, 1, 2]) {
          for (const [alpha, enc] of [["std", (b) => b.toString("base64")], ["url", (b) => b.toString("base64url")]]) {
            const out = await bodyVia(sweep[k], enc(Buffer.concat([bytesOf(30 + off), Buffer.from(secret), bytesOf(29 + off)])));
            if (!out.includes(REDACTED)) embedFails.push(`len${len}/off${off}/${alpha}`);
            const aligned = enc(Buffer.concat([Buffer.alloc(off), Buffer.from(secret)]));
            const win = aligned.slice(Math.ceil((off * 8) / 6) + 1, Math.ceil((off * 8) / 6) + 13);
            if (out.includes(win)) embedFails.push(`len${len}/off${off}/${alpha}:window-leak`);
          }
        }
      }
      c.check(`a secret of every length mod 3 embedded at byte offsets 0, 1 and 2 of a larger base64 payload (std and url) is redacted (failures: ${embedFails.join(",") || "none"})`, embedFails.length === 0);
      const basic = Buffer.from("user:" + basicSecret).toString("base64");
      const basicOut = await bodyVia(basicConn, `Authorization: Basic ${basic}`);
      c.check("a Basic base64(user:secret) header is redacted and the secret's own base64 core no longer appears", basicOut.includes(REDACTED) && !basicOut.includes(basic.slice(4, -4)), basicOut);
      const bearer64 = Buffer.from("Bearer " + basicSecret).toString("base64");
      const bearerOut = await bodyVia(basicConn, `t=${bearer64}`);
      c.check("base64('Bearer <secret>') is redacted and its core no longer appears", bearerOut.includes(REDACTED) && !bearerOut.includes(bearer64.slice(6, -4)), bearerOut);

      const short = (await c.api.post("/api/connections", { name: c.uniq("short"), host, secret: "ab", authScheme: "api-key", allowPlainHttp: true })).json;
      const sa = await c.agent(p.id);
      await c.api.post(`/api/agents/${sa.id}`, { connections: [short.id] });
      const sm = c.mcp(await c.session(sa.id, "worker"));
      await sm.init();
      const shortOut = (await sm.call("authenticated_request", { connection: short.id, path: "/short" })).data;
      c.eq("a 2-character secret is redacted even inside words, with its base64 form too", shortOut.body, `key=${REDACTED} b64=${REDACTED} pct=${REDACTED} words: t${REDACTED}le c${REDACTED}in fragments: YW Fi hY`);
      c.eq("and in a header", shortOut.headers?.["x-k"], REDACTED);
    } finally { srv.close(); }
  }),

  S("mcp-scoped-connections-reach-only-their-own-project", "a project-scoped connection can be granted and used only by agents of its own project (by id and by name), a global one by any, a foreign project's agent cannot be granted it, and asking for it by name is refused exactly like a name that never existed", ["authenticated_request"], async (c) => {
    const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("ok"); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const host = `127.0.0.1:${srv.address().port}`;
      const A = await c.project();
      const B = await c.project();
      const mk = async (extra) => {
        const r = await c.api.post("/api/connections", { name: c.uniq("scope"), host, secret: "scope-secret", authScheme: "bearer", allowPlainHttp: true, ...extra });
        c.status(`a human creates a ${extra.projectId ? "scoped" : "global"} connection`, r, 201);
        return r.json;
      };
      const globalConn = await mk({});
      const scopedConn = await mk({ projectId: A.id });
      c.eq("the metadata reads the scope back (null for a global one)", [globalConn.projectId, scopedConn.projectId], [null, A.id]);
      const grant = async (project, connections) => {
        const a = await c.agent(project.id);
        return { a, res: await c.api.post(`/api/agents/${a.id}`, { connections }) };
      };
      const inA = await grant(A, [globalConn.id, scopedConn.id]);
      c.status("project A's agent is granted both", inA.res, 200);
      const inB = await grant(B, [globalConn.id]);
      c.status("project B's agent is granted the global one", inB.res, 200);
      const crossA = await c.agent(B.id);
      const refused = await c.api.post(`/api/agents/${crossA.id}`, { connections: [globalConn.id, scopedConn.id] });
      c.check("project B's agent cannot be granted A's scoped connection", refused.status === 400 && /./.test(errOf(refused.json)), `${refused.status} ${refused.text.slice(0, 200)}`);
      c.eq("and nothing was granted by the refused write", (await c.api.get(`/api/projects/${B.id}/agents`)).json.find((x) => x.id === crossA.id).connections ?? [], []);
      const added = await c.api.post(`/api/agents/${crossA.id}/connections`, { connectionId: scopedConn.id });
      c.check("nor through the add-one route, which names the scope reason", added.status === 400 && errOf(added.json).includes("it is scoped to a different project than this agent"), `${added.status} ${added.text.slice(0, 200)}`);
      c.eq("and the add-one refusal granted nothing either", (await c.api.get(`/api/projects/${B.id}/agents`)).json.find((x) => x.id === crossA.id).connections ?? [], []);

      const mA = c.mcp(await c.session(inA.a.id, "worker"));
      await mA.init();
      const mB = c.mcp(await c.session(inB.a.id, "worker"));
      await mB.init();
      const callA = async (args) => (await mA.call("authenticated_request", args)).data;
      const callB = async (args) => (await mB.call("authenticated_request", args)).data;
      c.check("the global connection resolves in project A by id", (await callA({ connection: globalConn.id, path: "/x" })).ok === true);
      c.check("and in project B by id", (await callB({ connection: globalConn.id, path: "/x" })).ok === true);
      c.check("the scoped connection resolves in its own project by id", (await callA({ connection: scopedConn.id, path: "/x" })).ok === true);
      c.check("and by name", (await callA({ connection: scopedConn.name, path: "/x" })).ok === true);

      const foreignByName = await callB({ connection: scopedConn.name, path: "/x" });
      const never = await callB({ connection: "totally-made-up-connection-name", path: "/x" });
      c.check("project B asking for A's scoped connection by name is refused", foreignByName.ok === false, JSON.stringify(foreignByName).slice(0, 300));
      c.check("with an error byte-identical to a name that never existed (no existence oracle)", foreignByName.error === never.error && typeof never.error === "string" && never.error.length > 0, `${foreignByName.error} / ${never.error}`);
      const usable = (d) => (d.usableConnections ?? []).map((u) => u.id);
      c.eq("both refusals list only the global connection as usable", [usable(foreignByName), usable(never)], [[globalConn.id], [globalConn.id]]);
      const neverInA = await callA({ connection: "totally-made-up-connection-name", path: "/x" });
      c.eq("project A's own refusal lists both its global and its scoped connection as usable", usable(neverInA).sort(), [globalConn.id, scopedConn.id].sort());
      const foreignById = await callB({ connection: scopedConn.id, path: "/x" });
      c.check("and by id it is refused the same way", foreignById.ok === false && foreignById.error === foreignByName.error, JSON.stringify(foreignById).slice(0, 300));
    } finally { srv.close(); }
  }),
];
