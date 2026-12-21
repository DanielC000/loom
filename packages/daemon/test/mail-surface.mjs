import "./_guard.mjs";
// loom-mail (card dd0f334b) — the SURFACE pin, in the spirit of hosts-trust-boundary.mjs: the loom-mail router
// registers EXACTLY four read-only tools and no write/send/move/delete/flag verb; the mount is additive (off ⇒
// a byte-identical mcpServers map); the server id is a reserved first-party id and is NOT codex-auto-approved.
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailsurf-home-");
requireHermeticEnv();

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { MailService } = await import("../dist/mail/access.js");
const { MailMcpRouter, MAIL_TOOL_NAMES } = await import("../dist/mcp/mail.js");
const { buildMcpServers, CODEX_AUTO_APPROVE_MCP_SERVER_IDS } = await import("../dist/pty/host.js");
const { LOOM_FIRST_PARTY_SERVER_IDS, LOOM_MAIL_SERVER_ID } = await import("../dist/pty/tool-attribution.js");
const { RESERVED_CAPABILITY_SLUGS, validateCapabilityDefInput } = await import("../dist/capabilities/registry.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const access = { folders: [{ account: "imap:a@b.example.test", path: "INBOX" }] };
const router = new MailMcpRouter(new MailService({ findProfileDir: async () => null }), () => access);
const [ct, st] = InMemoryTransport.createLinkedPair();
const server = router.buildServer("s1");
const client = new Client({ name: "t", version: "0" });
await Promise.all([server.connect(ct), client.connect(st)]);
const tools = (await client.listTools()).tools;
const names = tools.map((t) => t.name).sort();

check("tools/list is EXACTLY the four read-only tools", JSON.stringify(names) === JSON.stringify([...MAIL_TOOL_NAMES].sort()) && names.length === 4, names);
check("the pinned name list is the literal expected set", JSON.stringify([...MAIL_TOOL_NAMES].sort()) === JSON.stringify(["mail_list", "mail_list_folders", "mail_read", "mail_search"]));
const WRITE_VERB = /(write|send|reply|forward|draft|compose|create|delete|remove|move|copy|flag|mark|archive|update|set|edit|save|append|post|put|empty|expunge|spam|label|tag|rename|attach)/i;
check("no tool name carries a write/send/move/delete/flag verb", !names.some((n) => WRITE_VERB.test(n.replace(/^mail_/, ""))), names.filter((n) => WRITE_VERB.test(n.replace(/^mail_/, ""))));
check("every tool description says read-only or untrusted data (no tool silently implies a side effect)", tools.every((t) => /read-only|Read-only|untrusted/i.test(t.description ?? "")), tools.map((t) => t.name));
check("no tool takes a file path / url argument (only account, folder, id and filters)", tools.every((t) => Object.keys(t.inputSchema?.properties ?? {}).every((k) => ["account", "folder", "id", "limit", "cursor", "from", "to", "subject", "text", "since", "until", "maxChars"].includes(k))), tools.map((t) => Object.keys(t.inputSchema?.properties ?? {})));
let rejectedUnknown = false;
try { const r = await client.callTool({ name: "mail_list", arguments: { account: "x", folder: "y", path: "/etc/passwd" } }); rejectedUnknown = !!r.isError; } catch { rejectedUnknown = true; }
check("an unknown argument (e.g. a raw path) is rejected by the strict schema", rejectedUnknown);
await client.close();

// ---- the mount: additive and byte-identical when off
const base = { sessionId: "sess-1", port: 4317, role: "worker", mcpToken: "tok", mcpTokenRidesEnv: false };
const off = JSON.stringify(buildMcpServers(base));
check("mailAccess undefined ⇒ unchanged map", JSON.stringify(buildMcpServers({ ...base, mailAccess: undefined })) === off);
check("mailAccess null ⇒ byte-identical map", JSON.stringify(buildMcpServers({ ...base, mailAccess: null })) === off);
check("mailAccess with an EMPTY folder list ⇒ byte-identical map (no mount)", JSON.stringify(buildMcpServers({ ...base, mailAccess: { folders: [] } })) === off);
check("the off map carries no loom-mail entry", !off.includes("loom-mail") && !off.includes("mcp-mail"));
const on = buildMcpServers({ ...base, mailAccess: access });
check("a non-empty allowlist mounts loom-mail as an http entry at /mcp-mail/<sessionId>", on[LOOM_MAIL_SERVER_ID]?.type === "http" && on[LOOM_MAIL_SERVER_ID].url === "http://127.0.0.1:4317/mcp-mail/sess-1", on[LOOM_MAIL_SERVER_ID]);
check("the mount carries the same per-session Authorization header as the other first-party mounts", on[LOOM_MAIL_SERVER_ID]?.headers?.Authorization === on["loom-tasks"]?.headers?.Authorization && !!on[LOOM_MAIL_SERVER_ID]?.headers?.Authorization);
check("the allowlist itself never rides the mount (no folder name in the config)", !JSON.stringify(on).includes("INBOX") && !JSON.stringify(on).includes("example.test"));
check("every other mount is unchanged by enabling mail", JSON.stringify({ ...on, [LOOM_MAIL_SERVER_ID]: undefined }) === off);
check("a run-role session still mounts ONLY loom-run even with a mail grant", JSON.stringify(Object.keys(buildMcpServers({ ...base, role: "run", mailAccess: access }))) === JSON.stringify(["loom-run"]));

// ---- identity
check("loom-mail is a first-party server id", LOOM_FIRST_PARTY_SERVER_IDS.includes("loom-mail") && LOOM_MAIL_SERVER_ID === "loom-mail");
check("it is a reserved capability slug (an owner-added capability can never shadow it)", RESERVED_CAPABILITY_SLUGS.includes("loom-mail"));
const v = validateCapabilityDefInput({ slug: "loom-mail", name: "x", description: "", transport: "stdio", kind: "command", provision: { command: "node" }, toolAllowlist: [] });
check("validateCapabilityDefInput refuses the slug loom-mail", v.ok === false, v);
check("loom-mail is NOT in the codex auto-approve set (codex-harness profiles are refused in v1)", !CODEX_AUTO_APPROVE_MCP_SERVER_IDS.has("loom-mail"));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
