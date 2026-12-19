// B1 REST round 2, connections: the api-key header name (TS test connections-api-key-header) and pasted non-private SSH keys (connections-ssh-public-key-refusal).
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";
import { startRemote } from "../lib/remote.mjs";

const FORBIDDEN_TEXT = "apiKeyHeader may not be a framing, connection-management, proxy, content, caching, negotiation, logged or credential header (e.g. Host, Content-*, Connection, Proxy-*, X-Forwarded-*, Accept*, If-*, User-Agent, Referer, Origin, Cookie, Authorization)";
const SHAPE_TEXT = "apiKeyHeader must be a valid HTTP header name (letters, digits and !#$%&'*+-.^_`|~ only)";
const LENGTH_TEXT = "apiKeyHeader must be a header name of 1 to 64 characters";
const SECRET = "plex-DO-NOT-LEAK-4e2b81";
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const PUBLIC_KEY_REFUSAL = "that is a public key; paste the PRIVATE key file";
const GENERIC_KEY = "invalid private key: could not read this private key";
const EMPTY_KEY = "privateKey must be a non-empty string of at most 8192 characters";

const keypair = (type, extra = []) => {
  const dir = tempDir("sk-");
  try {
    execFileSync("ssh-keygen", ["-q", "-t", type, ...extra, "-N", "", "-f", path.join(dir, "k")], { stdio: "ignore" });
    return { private: fs.readFileSync(path.join(dir, "k"), "utf8"), public: fs.readFileSync(path.join(dir, "k.pub"), "utf8") };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const sshStr = (s) => { const b = Buffer.from(s); const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const opensshArmor = (body) => `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.toString("base64").replace(/.{1,70}/g, "$&\n").trimEnd()}\n-----END OPENSSH PRIVATE KEY-----`;
const MAGIC = Buffer.from("openssh-key-v1\0", "binary");
const PAD = Buffer.alloc(40, 1);

export default [
  own("rest-api-key-header-name-is-validated-and-kept-human-only", "an api-key connection may name the header that carries its secret: valid names are stored (trimmed), forbidden, malformed and non-string names are refused with fixed text that never echoes them, the field is api-key only and clears with null or blank, an edit audits only the field's name, and a remote token holder cannot set it", ["POST /api/connections", "PATCH /api/connections/:id", "trusted-proxy listener"], async (c) => {
    const base = { host: "api.example.com", authScheme: "api-key", secret: SECRET };
    const create = (extra) => c.api.post("/api/connections", { name: c.uniq("akh"), ...base, ...extra });
    const list = async () => (await c.api.get("/api/connections")).json;

    const plain = await create({});
    c.eq("(B) no header named: the row carries no apiKeyHeader key", [plain.status, "apiKeyHeader" in plain.json], [201, false]);
    const named = await create({ apiKeyHeader: "X-Plex-Token" });
    c.eq("(B) a valid name is stored and echoed, and the secret is not", [named.status, named.json.apiKeyHeader, named.text.includes(SECRET)], [201, "X-Plex-Token", false]);
    c.eq("(B) the name is trimmed", (await create({ apiKeyHeader: "  X-Trim  " })).json.apiKeyHeader, "X-Trim");
    c.eq("(B) a blank or null name means unset", [(await create({ apiKeyHeader: "  " })).json, (await create({ apiKeyHeader: null })).json].map((j) => "apiKeyHeader" in j), [false, false]);
    const refused = [];
    for (const ok of ["x-api-key", "Api_Key", "X.Token", "A", "token!#$%&'*+^`|~1", "a".repeat(64), "X-Host", "Hostname", "X-Cookie-Token", "Proxy", "Xproxy-Token", "Connection-Id", "TEx", "PRIVATE-TOKEN", "Ocp-Apim-Subscription-Key", "X-Accept", "Acceptx", "Ifx", "X-Forwarded", "Content", "X-Content-Type"]) {
      const r = await create({ apiKeyHeader: ok });
      if (r.status !== 201 || r.json.apiKeyHeader !== ok) refused.push(`${ok.slice(0, 24)} -> ${r.status}`);
    }
    c.eq("(A) every valid name and every near-miss of a forbidden one is accepted and echoed as sent", refused, []);
    const before = (await list()).length;
    const forbidden = ["Host", "Content-Length", "Transfer-Encoding", "Connection", "Upgrade", "TE", "Trailer", "Keep-Alive", "Cookie", "Authorization", "Proxy-Authorization", "Proxy-Connection", "Proxy-X",
      "Content-Type", "Content-Encoding", "Content-Range", "User-Agent", "Referer", "Forwarded", "Via", "X-Real-IP", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Anything",
      "Origin", "Expect", "Accept", "Accept-Encoding", "Accept-Anything", "Range", "If-Match", "If-None-Match", "If-Modified-Since", "If-Anything", "Cache-Control", "Pragma"];
    const notRefused = [];
    for (const f of forbidden) for (const v of [f, f.toUpperCase(), f.toLowerCase()]) {
      const r = await create({ apiKeyHeader: v });
      if (r.status !== 400 || r.text !== JSON.stringify({ error: FORBIDDEN_TEXT })) notRefused.push(`${v} -> ${r.status}`);
    }
    c.eq(`(A) every one of the ${forbidden.length * 3} forbidden names (and its upper and lower case) is refused 400 with the fixed text, which never echoes the name`, notRefused, []);
    const malformed = ["X Plex", "X:Plex", "X-Plex\r\nX-Evil: 1", "X-\nPlex", "Ünï", "a(b)", "a/b", "a,b", "a;b", "a=b", "a@b", '"q"'];
    const wrongShape = [];
    for (const v of malformed) { const r = await create({ apiKeyHeader: v }); if (r.status !== 400 || r.text !== JSON.stringify({ error: SHAPE_TEXT })) wrongShape.push(`${JSON.stringify(v)} -> ${r.status} ${r.text}`); }
    c.eq("(A) a name with a space, a colon, a line break, a non-ASCII or a separator character is refused 400 with the shape text", wrongShape, []);
    const tooLong = await create({ apiKeyHeader: "a".repeat(65) });
    c.eq("(A) a 65-character name is refused with the length text", [tooLong.status, tooLong.json], [400, { error: LENGTH_TEXT }]);
    const nonString = [];
    for (const v of [5, {}, ["X"]]) { const r = await create({ apiKeyHeader: v }); if (r.status !== 400 || r.text !== JSON.stringify({ error: "apiKeyHeader, when given, must be a string" })) nonString.push(`${JSON.stringify(v)} -> ${r.status} ${r.text}`); }
    c.eq("(A) a number, an object and an array are refused as non-strings", nonString, []);
    c.eq("(B) none of the refused creates stored a row", (await list()).length, before);
    const onBearer = await create({ authScheme: "bearer", apiKeyHeader: "X-Plex-Token" });
    c.eq("(B) the field on a bearer connection is refused", [onBearer.status, onBearer.json], [400, { error: "apiKeyHeader applies to an api-key connection only" }]);
    c.eq("(B) a bearer connection without it carries no apiKeyHeader key", "apiKeyHeader" in (await create({ authScheme: "bearer" })).json, false);

    const edit = (await create({})).json;
    const patch = (body) => c.api.patch(`/api/connections/${edit.id}`, body);
    const events = async () => (await c.api.get("/api/orchestration/events?kinds=connection_updated")).json.filter((e) => e.detail?.connectionId === edit.id);
    const set = await patch({ apiKeyHeader: "X-Plex-Token" });
    c.eq("(B) a PATCH sets it", [set.status, set.json.apiKeyHeader], [200, "X-Plex-Token"]);
    const afterSet = await events();
    c.eq("(B) and the audit names the field, never its value", afterSet.map((e) => e.detail.fields), [["apiKeyHeader"]]);
    c.eq("(B) a no-op resend changes nothing and files no event", [(await patch({ apiKeyHeader: "X-Plex-Token" })).status, (await events()).length], [200, afterSet.length]);
    for (const bad of ["Host", "Transfer-Encoding"]) c.eq(`(B) a PATCH naming ${bad} is refused and the stored name is kept`, [(await patch({ apiKeyHeader: bad })).status, (await list()).find((x) => x.id === edit.id).apiKeyHeader], [400, "X-Plex-Token"]);
    c.eq("(B) a PATCH with a bad shape or a number is refused and the stored name is kept", [(await patch({ apiKeyHeader: "bad name" })).status, (await patch({ apiKeyHeader: 7 })).status, (await list()).find((x) => x.id === edit.id).apiKeyHeader], [400, 400, "X-Plex-Token"]);
    c.eq("(B) null clears it back to the default", "apiKeyHeader" in (await patch({ apiKeyHeader: null })).json, false);
    await patch({ apiKeyHeader: "X-Plex-Token" });
    c.eq("(B) a blank string clears it too", "apiKeyHeader" in (await patch({ apiKeyHeader: "  " })).json, false);
    await patch({ apiKeyHeader: "X-Plex-Token" });
    const toBearer = await patch({ authScheme: "bearer" });
    c.eq("(B) switching to bearer drops the stored name", [toBearer.status, "apiKeyHeader" in toBearer.json], [200, false]);
    c.eq("(B) and a bearer row refuses the field", [(await patch({ apiKeyHeader: "X-Plex-Token" })).status, (await patch({ apiKeyHeader: "X-Plex-Token" })).json], [400, { error: "apiKeyHeader applies to an api-key connection only" }]);
    const back = await patch({ authScheme: "api-key", apiKeyHeader: "X-Plex-Token" });
    c.eq("(B) switching back to api-key and naming it in one PATCH works", [back.status, back.json.apiKeyHeader], [200, "X-Plex-Token"]);
    const oauth = await c.api.post("/api/connections/oauth", { name: c.uniq("oa"), host: "oauth.example.com", provider: "custom", clientId: "cid", clientSecret: "csecret", authUrl: "https://a.example/auth", tokenUrl: "https://a.example/token", scopes: ["read"] });
    c.eq("(B) an oauth connection refuses the field on edit", [(await c.api.patch(`/api/connections/${oauth.json.id}`, { apiKeyHeader: "X-Plex-Token" })).status], [400]);
    c.check("(E) the audit trail carries neither a header name nor the secret", !JSON.stringify(await events()).includes("X-Plex-Token") && !JSON.stringify(await events()).includes(SECRET), JSON.stringify(await events()));
    c.check("(F) the list never carries the secret", !JSON.stringify(await list()).includes(SECRET));

    const r = await startRemote(c);
    const count = (await list()).length;
    const body = { name: c.uniq("remote-akh"), host: "api.example.com", authScheme: "api-key", secret: SECRET, apiKeyHeader: "X-Plex-Token" };
    c.eq("(F) a remote peer cannot create a connection with the header, with or without a token", [(await r.req("/api/connections", { method: "POST", body })).status, (await r.req("/api/connections", { method: "POST", token: null, body })).status], [403, 403]);
    c.eq("(F) and nothing was stored", (await list()).length, count);
    const seeded = (await create({})).json;
    c.eq("(F) a remote peer cannot set the header on an existing connection", [(await r.req(`/api/connections/${seeded.id}`, { method: "PATCH", body: { apiKeyHeader: "X-Plex-Token" } })).status, "apiKeyHeader" in (await list()).find((x) => x.id === seeded.id)], [403, false]);
    c.eq("(F, control) the same patch from loopback succeeds", [(await c.api.patch(`/api/connections/${seeded.id}`, { apiKeyHeader: "X-Plex-Token" })).status, (await list()).find((x) => x.id === seeded.id).apiKeyHeader], [200, "X-Plex-Token"]);
  }),

  own("mcp-authenticated-request-sends-the-secret-in-the-configured-header-on-the-wire", "authenticated_request puts an api-key connection's secret in its configured header (and not in X-API-Key), keeps the default X-API-Key for an unset one and Authorization for a bearer one, lets no caller header differing only by case ride beside the credential, keeps the other caller headers and the configured Host, and redacts the secret an upstream echoes back from the body, a header and a redirect location", ["authenticated_request", "POST /api/connections"], async (c) => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      seen.push({ headers: req.headers, raw: req.rawHeaders });
      const cred = req.headers["x-plex-token"] ?? req.headers["x-api-key"] ?? "";
      if (req.url.startsWith("/redirect")) { res.writeHead(302, { location: `http://192.168.1.2/next?tok=${cred}`, "x-reflect": String(cred) }); res.end(`body:${cred}`); return; }
      res.writeHead(200, { "x-echo": String(cred), "content-type": "text/plain" });
      res.end("hello");
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const host = `127.0.0.1:${srv.address().port}`;
      c.status("a human raises the request cap so the matrix is not rate limited", await c.api.patch("/api/platform/config", { connections: { rateLimitMax: 5000, rateLimitWindowMs: 60000, requestTimeoutMs: 15000, maxResponseBytes: 1000000 } }), 200);
      const mk = async (extra) => (await c.api.post("/api/connections", { name: c.uniq("wire"), host, secret: SECRET, allowPlainHttp: true, authScheme: "api-key", ...extra })).json;
      const plex = await mk({ apiKeyHeader: "X-Plex-Token" });
      const def = await mk({});
      const bearer = await mk({ authScheme: "bearer" });
      const p = await c.project();
      const agent = await c.agent(p.id);
      c.status("all three granted to one agent", await c.api.post(`/api/agents/${agent.id}`, { connections: [plex.id, def.id, bearer.id] }), 200);
      const m = c.mcp(await c.session(agent.id, "worker"));
      await m.init();
      const call = async (args) => (await m.call("authenticated_request", args)).data;
      const hit = (n0) => seen[n0];

      let n0 = seen.length;
      const r1 = await call({ connection: plex.id, path: "/identity", headers: { Accept: "application/json", "X-Custom": "1" } });
      c.eq("(D) the request through the named header succeeds", [r1.ok, r1.status], [true, 200]);
      c.eq("(D) the server received the secret in the configured header", hit(n0).headers["x-plex-token"], SECRET);
      c.eq("(D) X-API-Key is not also sent, the Host is the configured host and the other caller headers survive", [hit(n0).headers["x-api-key"], hit(n0).headers.host, hit(n0).headers.accept, hit(n0).headers["x-custom"]], [undefined, host, "application/json", "1"]);
      c.check("(E) the echoed secret is redacted from the response headers", !JSON.stringify(r1).includes(SECRET), JSON.stringify(r1).slice(0, 300));

      n0 = seen.length;
      await call({ connection: plex.id, path: "/identity", headers: { "x-plex-token": "caller-supplied" } });
      const carried = hit(n0).raw.filter((_, i) => i % 2 === 0 && hit(n0).raw[i].toLowerCase() === "x-plex-token");
      c.eq("(C) a caller header differing only by case cannot ride beside the credential: one copy, carrying the secret", [carried.length, hit(n0).headers["x-plex-token"]], [1, SECRET]);

      n0 = seen.length;
      await call({ connection: def.id, path: "/identity" });
      c.eq("(D) the default is unchanged: X-API-Key carries the secret and no Plex header exists", [hit(n0).headers["x-api-key"], hit(n0).headers["x-plex-token"]], [SECRET, undefined]);
      n0 = seen.length;
      await call({ connection: def.id, path: "/identity", headers: { "x-api-key": "caller-supplied" } });
      const defCopies = hit(n0).raw.filter((v, i) => i % 2 === 0 && v.toLowerCase() === "x-api-key");
      c.eq("(C) the default header also drops a caller's case variant: one copy carrying the secret", [defCopies.length, hit(n0).headers["x-api-key"]], [1, SECRET]);
      n0 = seen.length;
      await call({ connection: bearer.id, path: "/identity" });
      c.eq("(C) a bearer connection sends Authorization: Bearer and no X-API-Key", [hit(n0).headers.authorization, hit(n0).headers["x-api-key"]], [`Bearer ${SECRET}`, undefined]);

      const red = await call({ connection: plex.id, path: "/redirect" });
      c.eq("(E) a redirect is returned, not followed", [red.ok, red.status], [true, 302]);
      c.check("(E) its body, headers and location carry no secret", !JSON.stringify(red).includes(SECRET) && red.body.includes("[REDACTED") && !!red.location, JSON.stringify(red).slice(0, 400));
    } finally { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
  }),

  own("rest-ssh-connection-refuses-a-pasted-public-key-with-fixed-text", "creating an SSH connection from a pasted public key (OpenSSH line or SPKI PEM) is a 400 with the fixed public-key text, and from a malformed envelope or another PEM type a 400 with a clean error, none of them echoing any part of what was submitted, naming an exception or a stack, or storing a row; a real private key still creates, and a wrong-length secret key is a 409 SECRET_KEY_UNREADABLE naming no path", ["POST /api/connections/ssh", "PUT /api/connections/:id/ssh"], async (c) => {
    const ed = keypair("ed25519");
    const rsa = keypair("rsa", ["-b", "2048"]);
    const spki = crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
    const cert = `-----BEGIN CERTIFICATE-----\n${Buffer.from("not really a certificate").toString("base64")}\n-----END CERTIFICATE-----\n`;
    const lookalike = `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${Buffer.from("x".repeat(40)).toString("base64")}\n-----END ENCRYPTED PRIVATE KEY-----\n`;
    const marker = (text) => text.split("\n").filter((l) => l && !l.startsWith("-----") && !l.startsWith("ssh-") && !l.startsWith("Comment")).join("").slice(20, 52) || text.trim().slice(8, 40);
    const MARK = { cipher: "LEAKCIPHERMARKER", kdf: "LEAKKDFMARKER", dek: "LEAKDEKMARKER", pubtype: "LEAKPUBTYPEMARKER" };
    const cipherKey = opensshArmor(Buffer.concat([MAGIC, sshStr(MARK.cipher), sshStr("none"), sshStr(""), PAD]));
    const kdfKey = opensshArmor(Buffer.concat([MAGIC, sshStr("aes256-ctr"), sshStr(MARK.kdf), sshStr(""), PAD]));
    const dekKey = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: ${MARK.dek},00112233445566778899AABBCCDDEEFF\n\n${Buffer.alloc(48, 7).toString("base64")}\n-----END RSA PRIVATE KEY-----`;
    const pubTypeKey = `ssh-${MARK.pubtype} ${Buffer.concat([sshStr(`ssh-${MARK.pubtype}`), sshStr("x")]).toString("base64")}`;
    const keyCountZero = opensshArmor(Buffer.concat([MAGIC, sshStr("none"), sshStr("none"), sshStr(""), u32(0), PAD]));

    const post = (privateKey, extra = {}) => c.api.post("/api/connections/ssh", { name: c.uniq("pubkey"), host: "h.example", user: "u", privateKey, hostKeyFingerprint: FINGERPRINT, ...extra });
    const rows = async () => (await c.api.get("/api/connections")).json.length;
    const ok = await post(ed.private);
    c.eq("(control) a real ed25519 private key creates", ok.status, 201);
    const count = await rows();
    const leakWords = (text) => /TypeError|Cannot read|\.replace|\bat \w+.*\(.*:\d+/.test(text);

    const publics = [["ed25519 OpenSSH public key line", ed.public], ["rsa OpenSSH public key line", rsa.public], ["SPKI 'BEGIN PUBLIC KEY' PEM", spki]];
    for (const [label, key] of publics) {
      const mk = marker(key);
      c.check(`(positive control) the marker taken from the ${label} is part of what is submitted`, mk.length >= 8 && key.includes(mk), mk);
      const r = await post(key);
      c.eq(`public key (${label}): 400 with the fixed refusal text`, [r.status, r.json], [400, { error: PUBLIC_KEY_REFUSAL }]);
      c.check(`public key (${label}): no key material, exception text or stack in the body`, !r.text.includes(mk) && !leakWords(r.text), r.text.slice(0, 200));
    }
    const others = [
      ["ssh2 keyCount=0 envelope", keyCountZero, GENERIC_KEY, null],
      ["cipher-name echo", cipherKey, GENERIC_KEY, MARK.cipher],
      ["kdf-name echo", kdfKey, GENERIC_KEY, MARK.kdf],
      ["PEM DEK-Info cipher echo", dekKey, GENERIC_KEY, MARK.dek],
      ["public-key-type echo", pubTypeKey, null, MARK.pubtype],
      ["empty string", "", EMPTY_KEY, null],
      ["whitespace only", "  \n\t ", EMPTY_KEY, null],
      ["PEM of another type (CERTIFICATE)", cert, null, marker(cert)],
      ["ENCRYPTED PRIVATE KEY lookalike", lookalike, null, marker(lookalike)],
    ];
    for (const [label, key, text, mk] of others) {
      const r = await post(key);
      c.eq(`${label}: 400 with a clean non-empty error string`, [r.status, typeof r.json?.error === "string" && r.json.error.length > 0], [400, true]);
      if (text) c.eq(`${label}: the exact fixed error text`, r.json?.error, text);
      c.check(`${label}: no submitted marker, exception text or stack in the body`, (mk === null || !r.text.includes(mk)) && !leakWords(r.text), r.text.slice(0, 200));
    }
    c.eq("no refused submission wrote a row", await rows(), count);

    const enc = keypair("ed25519").private;
    const withPass = (() => { const dir = tempDir("sk-"); try { execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "pp-for-allowlist-control", "-f", path.join(dir, "k")], { stdio: "ignore" }); return fs.readFileSync(path.join(dir, "k"), "utf8"); } finally { fs.rmSync(dir, { recursive: true, force: true }); } })();
    c.check("an encrypted key with no passphrase keeps ssh2's own 'no passphrase given' text", /no passphrase given/.test((await post(withPass)).json?.error ?? ""), JSON.stringify((await post(withPass)).json));
    c.check("an encrypted key with a wrong passphrase keeps the 'bad passphrase' text", /bad passphrase/i.test((await post(withPass, { passphrase: "wrong" })).json?.error ?? ""), JSON.stringify((await post(withPass, { passphrase: "wrong" })).json));
    c.check("a private key with a public-key PEM block appended is not refused as 'a public key'", (await post(`${rsa.private}\n${spki}`)).json?.error !== PUBLIC_KEY_REFUSAL);
    c.check("(control) the unencrypted private key used for that is itself accepted", (await post(enc)).status === 201);

    const putUnknown = await c.api.put("/api/connections/no-such-id/ssh", { readOnly: true });
    c.eq("a PUT for an unknown id is a 400 with its fixed text", [putUnknown.status, putUnknown.json], [400, { error: "no ssh connection with that id" }]);

    const keyFile = path.join(c.daemon.loomHome, "secret.key");
    const good = fs.readFileSync(keyFile);
    fs.writeFileSync(keyFile, Buffer.alloc(5, 1));
    let fault;
    try { fault = await post(ed.private, { name: c.uniq("fault") }); } finally { fs.writeFileSync(keyFile, good); }
    c.eq("a wrong-length secret key is a 409 with the stable code SECRET_KEY_UNREADABLE", [fault.status, fault.json?.code], [409, "SECRET_KEY_UNREADABLE"]);
    c.check("the 409 message names the wrong length and the original secret.key", /wrong length/.test(fault.json?.error ?? "") && /original secret\.key/.test(fault.json?.error ?? ""), fault.text);
    c.check("the 409 body names no path or 'envelope' word", !/envelope|unexpected length|loom-ssh-pub/i.test(fault.text) && !fault.text.includes(c.daemon.loomHome) && !fault.text.includes(path.basename(path.dirname(c.daemon.loomHome))), fault.text);
    c.check("the daemon's own log tail carries no byte of the submitted key", !`${c.daemon.stdoutTail}${c.daemon.stderrTail}`.includes(marker(ed.private)), "marker found in log");
    c.eq("the faulted create wrote no row", await rows(), count + 1);
    c.eq("(control) with the key file restored the same create works", (await post(ed.private, { name: c.uniq("restored") })).status, 201);
  }),
];
