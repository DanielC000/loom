import "./_guard.mjs";
// loom-mail (card dd0f334b) — the pinned allowlist is SHAPE-VALIDATED on every read, and the HTTP response ALWAYS ends:
// a malformed `folders` (or a throwing lookup) gives the one fixed refusal, never a throw that leaves the hijacked
// socket open. The real MailMcpRouter.handle is served over a real loopback http server (as the gateway does after
// reply.hijack()) against a FIXTURE profile. Hermetic: temp LOOM_HOME, no daemon, no claude.
import http from "node:http";
import { mkdtempManaged, useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailshape-home-");
requireHermeticEnv();

const { buildMailFixture } = await import("./_mail-fixture.mjs");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { MailService, REFUSED } = await import("../dist/mail/access.js");
const { MailMcpRouter, validMailAccess } = await import("../dist/mcp/mail.js");
const { parseMailAccessColumn, serializeMailAccess } = await import("../dist/db.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const fx = buildMailFixture(mkdtempManaged("mailshape-fx-"));
const imap = fx.ids.imap;
const service = new MailService({ findProfileDir: async () => fx.profileDir });
let current = { folders: [{ account: imap, path: "INBOX" }] };
let mode = "value"; // "value" returns `current`; "throw" makes the lookup throw
const router = new MailMcpRouter(service, () => { if (mode === "throw") throw new Error("db unavailable"); return current; });

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body; try { body = JSON.parse(Buffer.concat(chunks).toString() || "null"); } catch { body = undefined; }
    // exactly what the gateway does: the framework no longer answers; the router owns the response
    void router.handle(req, res, "s1", body);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;
const post = async (rpc) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 4000);
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(rpc), signal: ctl.signal });
    return { status: r.status, text: await r.text(), hung: false };
  } catch (e) { return { status: 0, text: String(e), hung: ctl.signal.aborted }; } finally { clearTimeout(timer); }
};
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

// ---- validMailAccess: exact shape, fail closed
check("valid shape passes through", JSON.stringify(validMailAccess({ folders: [{ account: "a", path: "b" }] })) === JSON.stringify({ folders: [{ account: "a", path: "b" }] }));
for (const [name, v] of Object.entries({
  "null": null, "a string": "x", "folders is a string": { folders: "INBOX" }, "folders is an object": { folders: { a: 1 } }, "missing folders": {},
  "an entry is null": { folders: [null] }, "an entry is a string": { folders: ["INBOX"] }, "account not a string": { folders: [{ account: 1, path: "p" }] },
  "path not a string": { folders: [{ account: "a", path: ["p"] }] }, "empty account": { folders: [{ account: "", path: "p" }] },
  "good entry then a bad one": { folders: [{ account: "a", path: "p" }, { account: "a" }] }, "201 folders": { folders: Array.from({ length: 201 }, (_, i) => ({ account: "a", path: `f${i}` })) },
})) check(`validMailAccess refuses: ${name}`, validMailAccess(v) === null, v);
check("validMailAccess drops unknown sibling keys instead of trusting them", JSON.stringify(validMailAccess({ folders: [{ account: "a", path: "b" }], note: { to: ["x"] } })) === JSON.stringify({ folders: [{ account: "a", path: "b" }] }));
// Card 20eee6b2: a `send` sibling IS now a real grant, but only when it passes the strict send-grant check; a
// malformed one fails the WHOLE grant closed (never silently downgraded to a read-only grant).
check("validMailAccess FAILS CLOSED on a malformed `send` (no half grant, no downgrade to read-only)", validMailAccess({ folders: [{ account: "a", path: "b" }], send: { to: ["x"] } }) === null);
check("validMailAccess honours a well-formed `send` and keeps it normalised", validMailAccess({ folders: [], send: { connectionId: "c", mode: "draft", recipients: { addresses: [], domains: [] }, maxPerHour: 1, maxPerHourProfile: 1, maxRecipientsPerMail: 1 } })?.send?.mode === "draft");

// ---- the stored column: a row written by a LATER daemon (extra sibling key) still reads as its folders; a malformed one reads as none
const withSend = JSON.stringify({ folders: [{ account: "a", path: "b" }], send: { allow: true } });
check("a stored row whose `send` is malformed still reads as its folders (the invalid send is dropped, never trusted)", JSON.stringify(parseMailAccessColumn(withSend)) === JSON.stringify({ folders: [{ account: "a", path: "b" }] }), parseMailAccessColumn(withSend));
check("serializing drops a malformed in-memory `send` (it never reaches the column)", JSON.parse(serializeMailAccess({ folders: [{ account: "a", path: "b" }], send: { allow: true } })).send === undefined);
const goodSend = { connectionId: "c", mode: "send", recipients: { addresses: ["a@b.test"], domains: [] }, maxPerHour: 1, maxPerHourProfile: 2, maxRecipientsPerMail: 3 };
check("a well-formed send grant round-trips through the column", JSON.stringify(parseMailAccessColumn(serializeMailAccess({ folders: [], send: goodSend }))?.send) === JSON.stringify(goodSend));
for (const raw of ["{", "[]", '{"folders":"x"}', '{"folders":[{"account":1}]}', "null", ""]) check(`a malformed stored row ${JSON.stringify(raw)} reads as NO access`, parseMailAccessColumn(raw) === undefined);

// ---- over HTTP, exactly as the gateway drives it
const ok = await post(LIST);
check("a well-formed grant serves tools/list (200)", ok.status === 200 && /mail_read/.test(ok.text), ok);
for (const [name, v] of Object.entries({ "folders is a string": { folders: "INBOX" }, "an entry is null": { folders: [null] }, "account not a string": { folders: [{ account: 7, path: "p" }] }, "no folders key": {} })) {
  current = v;
  const r = await post(LIST);
  check(`malformed row (${name}): the response ENDS with a fixed 404, no hang`, r.status === 404 && !r.hung && JSON.parse(r.text).error === "no mail surface for this session", r);
}
current = { folders: [{ account: imap, path: "INBOX" }] };
mode = "throw";
const thrown = await post(LIST);
check("a throwing lookup ENDS the response (404, fixed body) instead of hanging the hijacked socket", thrown.status === 404 && !thrown.hung && JSON.parse(thrown.text).error === "no mail surface for this session", thrown);
mode = "value";

// a failure AFTER the surface check (the post-hijack window): the response still ends, with a fixed 500
const realBuild = router.buildServer.bind(router);
router.buildServer = () => { throw new Error("boom: C:\\secret\\path"); };
const afterHijack = await post(LIST);
check("a throw AFTER the surface check still ENDS the response with a fixed 500 (no path/stack leaked)", afterHijack.status === 500 && !afterHijack.hung && JSON.parse(afterHijack.text).error === "mail surface unavailable" && !/secret|boom/.test(afterHijack.text), afterHijack);
router.buildServer = realBuild;

// ---- a tool call whose row went bad mid-session: the one fixed refusal
{
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const srv = router.buildServer("s1");
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([srv.connect(ct), client.connect(st)]);
  current = { folders: [{ account: imap, path: "INBOX" }] };
  const good = await client.callTool({ name: "mail_list", arguments: { account: imap, folder: "INBOX", limit: 2 } });
  check("control: with a valid row the same call lists messages", !good.isError && JSON.parse(good.content[0].text).messages.length === 2);
  current = { folders: "INBOX" };
  const bad = await client.callTool({ name: "mail_list", arguments: { account: imap, folder: "INBOX", limit: 2 } });
  check("the same call with a malformed row returns the fixed refusal", bad.isError === true && JSON.parse(bad.content[0].text).error === REFUSED, bad.content?.[0]?.text);
  mode = "throw";
  const t = await client.callTool({ name: "mail_list_folders", arguments: {} });
  check("…and a throwing lookup lists NO folders (no throw reaches the caller)", !t.isError && JSON.parse(t.content[0].text).folders.length === 0, t.content?.[0]?.text);
  mode = "value";
  await client.close();
}

server.close();
await finishAndExit(failures === 0 ? 0 : 1);
