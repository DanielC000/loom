import "./_guard.mjs";
// Card 20eee6b2 (phase 2b) — the SURFACE pin for the send side of loom-mail, in the spirit of mail-surface.mjs
// and hosts-trust-boundary.mjs: the send tools exist ONLY on the loom-mail router and ONLY for a session whose
// pinned grant carries `send` (mail_send additionally needs mode "send"); a read-only grant is byte-identical to
// before; the strict input schema has no from/bcc/headers/attachments; the owner-facing audit listing is human REST
// and appears on NO MCP router; no other router can reach the send service.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailsend-surf-");
requireHermeticEnv();

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { MailService } = await import("../dist/mail/access.js");
const { MailMcpRouter, MAIL_TOOL_NAMES, MAIL_SEND_TOOL_NAMES } = await import("../dist/mcp/mail.js");
const { buildMcpServers } = await import("../dist/pty/host.js");
const { resolveKnownToolSurface } = await import("../dist/agents/promptLint.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const SEND = (over = {}) => ({ connectionId: "c1", mode: "send", recipients: { addresses: ["a@example.test"], domains: [] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5, ...over });
const FOLDERS = [{ account: "imap:a@b.example.test", path: "INBOX" }];
const calls = [];
const fakeSender = {
  send: async (sid, access, input) => { calls.push(["send", sid, input]); return { ok: false, outcome: "refused-recipient", message: "fixed" }; },
  saveDraft: async (sid, access, input) => { calls.push(["draft", sid, input]); return { ok: true, outcome: "drafted", message: "saved" }; },
};
const toolsFor = async (access, sender = fakeSender) => {
  const router = new MailMcpRouter(new MailService({ findProfileDir: async () => null }), () => access, sender);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = router.buildServer("s1");
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(ct), client.connect(st)]);
  // A server with NO tool registered does not even advertise tools/list: that is "no surface", i.e. zero tools.
  const tools = await client.listTools().then((r) => r.tools, () => []);
  return { router, client, tools };
};
const names = (t) => t.tools.map((x) => x.name).sort();
const j = (a) => JSON.stringify(a);

{
  const a = await toolsFor({ folders: FOLDERS });
  check("(1) a READ-ONLY grant: exactly the four read tools, no send tool (byte-identical to before)", j(names(a)) === j([...MAIL_TOOL_NAMES].sort()), names(a));
  const b = await toolsFor({ folders: [], send: SEND() });
  check("(2) a send-only grant (mode send): exactly mail_save_draft + mail_send, NO read tool", j(names(b)) === j(["mail_save_draft", "mail_send"]), names(b));
  const c = await toolsFor({ folders: [], send: SEND({ mode: "draft" }) });
  check("(3) a draft-mode grant: mail_save_draft only (mail_send is absent, not merely refusing)", j(names(c)) === j(["mail_save_draft"]), names(c));
  const d = await toolsFor({ folders: FOLDERS, send: SEND() });
  check("(4) folders + send: the four read tools and both send tools", j(names(d)) === j([...MAIL_TOOL_NAMES, ...MAIL_SEND_TOOL_NAMES].sort()), names(d));
  const e = await toolsFor({ folders: [], send: SEND() }, null);
  check("(5) a router constructed WITHOUT a send service registers no send tool even for a send grant", names(e).length === 0, names(e));
  check("(5) the pinned name lists are the literal expected sets", j([...MAIL_SEND_TOOL_NAMES].sort()) === j(["mail_save_draft", "mail_send"]) && MAIL_TOOL_NAMES.length === 4);
  check("(6) hasSurface: a send-only grant has a surface; an empty grant and a malformed send grant do not", b.router.hasSurface("s1") === true
    && new MailMcpRouter(new MailService({ findProfileDir: async () => null }), () => ({ folders: [] }), fakeSender).hasSurface("s1") === false
    && new MailMcpRouter(new MailService({ findProfileDir: async () => null }), () => ({ folders: [], send: { connectionId: "c1", mode: "send" } }), fakeSender).hasSurface("s1") === false);

  // input schema
  const send = b.tools.find((t) => t.name === "mail_send");
  const keys = Object.keys(send.inputSchema.properties).sort();
  check("(7) mail_send takes exactly to, cc, subject, text, inReplyTo (no from / bcc / headers / attachments / html / folder)", j(keys) === j(["cc", "inReplyTo", "subject", "text", "to"]), keys);
  check("(7) mail_save_draft takes the same fields", j(Object.keys(b.tools.find((t) => t.name === "mail_save_draft").inputSchema.properties).sort()) === j(keys));
  for (const extra of [{ from: "x@evil.test" }, { bcc: ["x@evil.test"] }, { headers: { "X-A": "1" } }, { attachments: [] }, { html: "<b>x</b>" }]) {
    let rejected = false;
    try { const r = await b.client.callTool({ name: "mail_send", arguments: { to: ["a@example.test"], subject: "s", text: "t", ...extra } }); rejected = !!r.isError; } catch { rejected = true; }
    check(`(7) an unknown argument ${Object.keys(extra)[0]} is rejected by the strict schema (and the service was not called)`, rejected && calls.length === 0, calls);
  }
  const reply = await b.client.callTool({ name: "mail_send", arguments: { to: ["a@example.test"], subject: "s", text: "t", inReplyTo: { account: "x", folder: "INBOX", id: "1" } } });
  check("(8) a valid call reaches the service with the SESSION id (never one the agent chose) and the validated input", calls.length === 1 && calls[0][0] === "send" && calls[0][1] === "s1" && calls[0][2].to[0] === "a@example.test", calls);
  check("(8) a refused/failed outcome comes back as an error result carrying the fixed outcome", reply.isError === true && JSON.parse(reply.content[0].text).outcome === "refused-recipient");
  const dr = await b.client.callTool({ name: "mail_save_draft", arguments: { to: ["a@example.test"], subject: "s", text: "t" } });
  check("(8) a saved draft is a normal (non-error) result", !dr.isError && JSON.parse(dr.content[0].text).outcome === "drafted");
  const throwing = await toolsFor({ folders: [], send: SEND() }, { send: async () => { throw new Error("boom C:\\secret\\path"); }, saveDraft: async () => ({ ok: true }) });
  const tr = await throwing.client.callTool({ name: "mail_send", arguments: { to: ["a@example.test"], subject: "s", text: "t" } });
  check("(8) a throwing service yields a generic error that does not echo the exception", tr.isError === true && !tr.content[0].text.includes("secret"));

  // descriptions
  const descr = b.tools.map((t) => `${t.name}: ${t.description}`).join("\n");
  check("(9) the descriptions frame mail as untrusted and say the From is fixed and a timeout/error MAY have delivered", /untrusted|third part/i.test(descr) && /From address is fixed/i.test(descr) && /MAY have been delivered/.test(descr) && /do NOT send it again/i.test(descr));
  check("(9) no tool text cites a card or decision id", !/20eee6b2|dd0f334b|@decision/.test(descr) && !/\b[0-9a-f]{8}\b(?=[^a-z]|$)/.test(descr.replace(/[a-z]{3,}/gi, "")), descr);
}

// the mount
{
  const base = { sessionId: "sess-1", port: 4317, role: "worker", mcpToken: "tok", mcpTokenRidesEnv: false };
  const off = j(buildMcpServers(base));
  check("(10) mailAccess null / {folders:[]} mounts nothing (byte-identical)", j(buildMcpServers({ ...base, mailAccess: null })) === off && j(buildMcpServers({ ...base, mailAccess: { folders: [] } })) === off);
  const on = buildMcpServers({ ...base, mailAccess: { folders: [], send: SEND() } });
  check("(10) a send-only grant mounts loom-mail (the router then registers only the send tools)", on["loom-mail"]?.url === "http://127.0.0.1:4317/mcp-mail/sess-1");
  check("(10) the grant itself (recipients, connection id) never rides the mount config", !j(on).includes("a@example.test") && !j(on).includes("c1\""));
  const surf = resolveKnownToolSurface({ role: "worker", mailAccess: { folders: [], send: { mode: "draft" } } });
  check("(10) the prompt-lint surface lists mail_save_draft for a draft grant and mail_send only for mode send", surf.has("mail_save_draft") && !surf.has("mail_send") && resolveKnownToolSurface({ role: "worker", mailAccess: { folders: [], send: { mode: "send" } } }).has("mail_send"));
}

// nothing else can reach the send service, and the audit listing is human REST only
{
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []);
  const files = walk(dir);
  const users = (re) => files.filter((f) => re.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(dir, f).replace(/\\/g, "/")).sort();
  const sendUsers = users(/\bMailSendService\b/);
  check("(11) MailSendService is referenced only by its own file, the loom-mail router (type), and daemon boot", j(sendUsers) === j(["index.ts", "mail/send.ts", "mcp/mail.ts"]), sendUsers);
  const toolNameUsers = users(/["'`](mail_send|mail_save_draft)["'`]/);
  check("(11) the tool names mail_send / mail_save_draft are registered by NO router but loom-mail (the prompt-lint table and the send service text are the only other mentions)", toolNameUsers.every((f) => ["mcp/mail.ts", "agents/promptLint.ts"].includes(f)), toolNameUsers);
  const mcpDirRefs = users(/send-events|listMailSendEvents|mail_send_events/).filter((f) => f.startsWith("mcp/"));
  check("(12) the owner-facing audit listing is on NO MCP router (no mcp/** file lists or reads the ledger)", mcpDirRefs.length === 0, mcpDirRefs);
  const ledgerUsers = users(/mail_send_events|listMailSendEvents|reserveMailSend/);
  check("(12) the ledger is touched only by db.ts, the send service and the human REST route", ledgerUsers.every((f) => ["db.ts", "mail/send.ts", "mail/sendOutcomes.ts", "gateway/server.ts"].includes(f)), ledgerUsers);
  // (negative control) the scan can see a reference when there is one
  check("(11) (negative control) the same scan finds the router file for a token it really contains", users(/MAIL_SEND_TOOL_NAMES/).includes("mcp/mail.ts"));
}

await finishAndExit(failures);
