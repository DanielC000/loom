// transcript_read with archived:true must tell an UNKNOWN session apart from an empty one.
//   (1) no session row AND no snapshot   -> {error:"no such session or snapshot"}
//   (2) a session row, no snapshot       -> []
//   (3) a snapshot, session row gone     -> the snapshot's turns (a snapshot outlives its rows on purpose)
// Driven over the shared registerTranscriptReadTools (the auditor AND workspace-auditor routers register it
// verbatim; the source check below pins that both do) plus the Lead's session_transcript as the control that
// already behaved this way.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const home = mkdtempManaged("loom-tra-");
process.env.USERPROFILE = home;
process.env.HOME = home;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_HOME = path.join(home, ".loom");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

const { Db } = await import("../dist/db.js");
const { registerTranscriptReadTools } = await import("../dist/mcp/transcript-read.js");
const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
const { archivedTranscriptPath } = await import("../dist/sessions/transcript.js");

const db = new Db(path.join(home, "t.db"));
const now = "2026-12-22T12:00:00.000Z";
const cwd = path.join(home, "repo");
fs.mkdirSync(cwd, { recursive: true });
db.insertProject({ id: "pX", name: "X", repoPath: cwd, vaultPath: cwd, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "aX", projectId: "pX", name: "a", startupPrompt: "p", position: 0 });
db.insertSession({
  id: "ROWONLY", projectId: "pX", agentId: "aX", engineSessionId: null, title: null, cwd, processState: "exited",
  resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker",
});
db.insertSession({
  id: "ROWSNAP", projectId: "pX", agentId: "aX", engineSessionId: null, title: null, cwd, processState: "exited",
  resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker",
});
db.archiveSession("ROWONLY");
db.archiveSession("ROWSNAP");
const writeSnap = (projectId, id, text) => {
  const f = archivedTranscriptPath(projectId, id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n");
};
writeSnap("pX", "ROWSNAP", "row-and-snapshot");
writeSnap("pGone", "ORPHAN", "snapshot-without-row"); // no project, no session row at all

async function connect(server) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "tra", version: "0" });
  await client.connect(c);
  return (name, args) => client.callTool({ name, arguments: args }).then((r) => JSON.parse(r.content[0].text));
}

const bare = new McpServer({ name: "loom-audit-test", version: "0.1.0" });
registerTranscriptReadTools(bare, db);
const read = await connect(bare);
const arch = (projectId, sessionId) => read("transcript_read", { projectId, sessionId, archived: true });

const unknown = await arch("pX", "TYPO-NO-SUCH");
check("(1) no row + no snapshot -> {error:'no such session or snapshot'}", unknown && unknown.error === "no such session or snapshot");
const unknownProj = await arch("pNone", "ALSO-NOPE");
check("(1) unknown project + unknown id -> same error", unknownProj && unknownProj.error === "no such session or snapshot");

const rowOnly = await arch("pX", "ROWONLY");
check("(2) existing session, no snapshot -> []", Array.isArray(rowOnly) && rowOnly.length === 0);

const orphan = await arch("pGone", "ORPHAN");
check("(3) snapshot whose session row is gone -> still reads its turns",
  Array.isArray(orphan) && orphan.length === 1 && JSON.stringify(orphan).includes("snapshot-without-row"));
const both = await arch("pX", "ROWSNAP");
check("(3b) row + snapshot -> reads (happy path intact)", Array.isArray(both) && JSON.stringify(both).includes("row-and-snapshot"));

// Path confinement still yields a clean {error} (not a throw / empty array).
const trav = await arch("pX", "../../SECRET");
check("(4) a ../ escape still yields the confinement {error}, not 'no such session'", trav && /escapes the archives root/.test(trav.error ?? ""));

// Control: the Lead's session_transcript already errors on an unknown id and reads [] for a row without a snapshot.
const plat = await connect(new PlatformMcpRouter(db, {}).buildServer("PLATFORM-1"));
const pUnknown = await plat("session_transcript", { sessionId: "TYPO-NO-SUCH-ID" });
check("(platform) session_transcript: unknown id -> {error}", pUnknown && typeof pUnknown.error === "string");
const pRow = await plat("session_transcript", { sessionId: "ROWONLY" });
check("(platform) session_transcript: existing session with no snapshot/engine id -> []", Array.isArray(pRow) && pRow.length === 0);
const pSnap = await plat("session_transcript", { sessionId: "ROWSNAP" });
check("(platform) session_transcript: archived row + snapshot -> reads", Array.isArray(pSnap) && JSON.stringify(pSnap).includes("row-and-snapshot"));

// Both auditor routers must register the shared tool (so the fix reaches both surfaces).
const srcDir = path.join(import.meta.dirname, "..", "src", "mcp");
for (const f of ["audit.ts", "user-audit.ts"]) {
  check(`${f} registers the shared transcript tools`, /registerTranscriptReadTools\(server, db/.test(fs.readFileSync(path.join(srcDir, f), "utf8")));
}

try { db.close(); } catch { /* best-effort */ }
finishAndExit(failures);
