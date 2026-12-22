import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// GAP 1 (manager tooling): the loom-orchestration `agent_get` read + `agent_update`'s new append mode.
// HERMETIC + CLAUDE-FREE, in the style of agent-id-prefix.mjs: a REAL Db + SessionService against a fake
// pty, and the REAL OrchestrationMcpRouter (manager role) over an in-process MCP InMemoryTransport (no
// HTTP, no daemon boot).
//
// Proves:
//   (1) agent_get returns the FULL record (incl. startupPrompt) for an exact id, and for an unambiguous
//       8-char id-prefix — same resolution as worker_spawn/the platform agent_get;
//   (2) agent_get on an ambiguous prefix errors, naming BOTH candidate ids; on an unknown id → "agent not
//       found"; on an agent in ANOTHER project (even the exact full id) → "agent not found" (never leaks
//       cross-project existence) — the manager's project is derived SERVER-SIDE, never agent-passed;
//   (3) agent_update's `appendToStartupPrompt` CONCATENATES onto the existing prompt (blank-line joined),
//       and appends bare (no leading blank line) when the existing prompt is empty;
//   (4) agent_update's plain `startupPrompt` full-replace still works UNCHANGED (regression);
//   (5) passing BOTH `startupPrompt` and `appendToStartupPrompt` in one call is REJECTED with NO write;
//   (6) agent_get AND agent_list surface the RESOLVED browserTesting/documentConversion/restrictedTools
//       flags (Auditor finding 64430a50): an agent bound to a browser profile shows true/true/false;
//       a profile-less agent backstops to false/false/false — matching resolveProfile exactly.
//   (6b) agent_get AND agent_list also surface the RESOLVED harness (card 97ddbe6d, pre-spawn vendor-CLI
//        discovery): a profile explicitly bound to harness:"codex" resolves "codex"; a profile-less
//        agent, ANOTHER profile-less agent, and an agent bound to a profile that never sets harness all
//        resolve null — never collapsed to the literal "claude" (the exact mistake 3edf6ef7 bounced once
//        already on the profile-tier read this card's projection reuses).
//   (7) agent_update / agent_assign_profile (the agent WRITE handlers) resolve an id-PREFIX exactly like
//       agent_get does — the read/write asymmetry that used to yield a silent "agent not found" on write;
//       ambiguous still errors naming both candidates; full id unchanged; a foreign-project agent's exact
//       id still gives "outside your project" while its PREFIX never resolves (no cross-project leak).
//   (8) agent_update's `replaceInStartupPrompt` mode (card 6c411cdf — a mid-document edit that never
//       retypes the whole prompt as a tool argument): a 0-occurrence `old` is REJECTED with NO write; an
//       ambiguous (2+ occurrence) `old` is REJECTED with NO write; an empty `old` is REJECTED with NO
//       write; combining it with `startupPrompt` OR `appendToStartupPrompt` in the same call is REJECTED
//       with NO write; a genuine single-occurrence match APPLIES and the result is BYTE-IDENTICAL to the
//       original prompt with only that one clause swapped (every other line untouched) — the red half
//       proves the occurs-exactly-once assertion actually catches an ambiguous/absent match (the
//       corruption-detection half a full-body diff would otherwise need), the green half proves a real
//       edit still goes through cleanly.
//
// Run: 1) build (turbo builds shared first), 2) node test/agent-get-append.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-aga-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

import { requireHermeticEnv } from "./_guard.mjs";
import { cleanupPathSync } from "./_tmp-fixture.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const now = new Date().toISOString();
const db = new Db(path.join(tmpHome, "loom.db"));

db.insertProject({ id: "pMine", name: "Mine", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertProject({ id: "pOther", name: "Other", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null, reserved: false });

// CRAFTED UUID-shaped ids: one with a UNIQUE 8-char prefix, two that SHARE an 8-char prefix.
const ID_SOLO = "12ab34cd-0000-4000-8000-000000000001"; // unique prefix "12ab34cd"
const ID_DUP_A = "feedface-0000-4000-8000-00000000000a"; // shares prefix "feedface" with…
const ID_DUP_B = "feedface-0000-4000-8000-00000000000b"; // …this one
const ID_OTHER = "deadbeef-0000-4000-8000-000000000009"; // lives in pOther
db.insertAgent({ id: ID_SOLO, projectId: "pMine", name: "Solo", startupPrompt: "BASE PROMPT", position: 0, profileId: null });
db.insertAgent({ id: ID_DUP_A, projectId: "pMine", name: "Alpha", startupPrompt: "A", position: 1, profileId: null });
db.insertAgent({ id: ID_DUP_B, projectId: "pMine", name: "Bravo", startupPrompt: "B", position: 2, profileId: null });
db.insertAgent({ id: "aEmpty", projectId: "pMine", name: "Empty", startupPrompt: "", position: 3, profileId: null });
db.insertAgent({ id: ID_OTHER, projectId: "pOther", name: "Foreign", startupPrompt: "OTHER PROJECT PROMPT", position: 0, profileId: null });

// A browser-capable profile + an agent bound to it, vs. the profile-less agents above (ID_SOLO etc.).
db.insertProfile({
  id: "profBrowser", name: "Web Designer", role: null, description: "browser rig", allowDelta: [],
  skills: null, model: null, icon: null, browserTesting: true, documentConversion: false, restrictedTools: false,
});
const ID_BROWSER = "b0000001-0000-4000-8000-000000000007";
db.insertAgent({ id: ID_BROWSER, projectId: "pMine", name: "Browsy", startupPrompt: "BROWSER PROMPT", position: 4, profileId: "profBrowser" });

// harness fixtures (card 97ddbe6d): a profile explicitly bound to "codex", vs. profBrowser above (a
// bound profile that never sets harness) and ID_SOLO/ID_DUP_A above (no profile at all) — THREE distinct
// unset shapes that must all resolve to `null`, plus one explicitly-set shape that must resolve to
// "codex" (never collapsed to the literal "claude").
db.insertProfile({
  id: "profCodex", name: "Codex Rig", role: null, description: "codex rig", allowDelta: [],
  skills: null, model: null, icon: null, browserTesting: false, documentConversion: false, restrictedTools: false,
  harness: "codex",
});
const ID_CODEX = "c0de0001-0000-4000-8000-000000000009";
db.insertAgent({ id: ID_CODEX, projectId: "pMine", name: "Codexy", startupPrompt: "CODEX PROMPT", position: 6, profileId: "profCodex" });

// Fixture for section (8) — replaceInStartupPrompt. "LINE" occurs 3 times (ambiguous target); the clause
// occurs exactly once (the genuine single-occurrence target).
const ID_REPLACE = "c0ffee01-0000-4000-8000-000000000008";
const BRIEF_BEFORE = "ALPHA LINE\nBETA CLAUSE TO EDIT\nGAMMA LINE\nDELTA LINE";
db.insertAgent({ id: ID_REPLACE, projectId: "pMine", name: "Replacer", startupPrompt: BRIEF_BEFORE, position: 5, profileId: null });

db.insertSession({
  id: "M", projectId: "pMine", agentId: ID_SOLO, engineSessionId: null, title: null, cwd: tmpHome,
  processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role: "manager", parentSessionId: null,
});

const pty = { enqueueStdin: () => ({ delivered: false }) };
const svc = new SessionService(db, pty, new OrchestrationControl());
const router = new OrchestrationMcpRouter(db, svc);
const server = router.buildServer("M", "manager");
const [clientT, serverT] = InMemoryTransport.createLinkedPair();
await server.connect(serverT);
const client = new Client({ name: "agent-get-append-test", version: "0" });
await client.connect(clientT);
const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);

try {
  // ===================== (1) agent_get: exact id + unambiguous prefix, FULL record =====================
  const gExact = await call("agent_get", { agentId: ID_SOLO });
  check("(1) agent_get exact id resolves the FULL record incl. startupPrompt",
    gExact.id === ID_SOLO && gExact.startupPrompt === "BASE PROMPT" && gExact.name === "Solo");
  const gPrefix = await call("agent_get", { agentId: "12ab34cd" });
  check("(1) agent_get resolves an unambiguous 8-char id-prefix", gPrefix.id === ID_SOLO);

  // ===================== (2) agent_get: ambiguous / unknown / cross-project =====================
  const gAmb = await call("agent_get", { agentId: "feedface" });
  check("(2) agent_get on an ambiguous prefix errors, naming BOTH candidate ids",
    typeof gAmb.error === "string" && gAmb.error.includes("ambiguous") && gAmb.error.includes(ID_DUP_A) && gAmb.error.includes(ID_DUP_B));
  const gMiss = await call("agent_get", { agentId: "99999999" });
  check("(2) agent_get on an unknown id/prefix → 'does not resolve to an existing agent'", String(gMiss.error).includes("does not resolve to an existing agent"));
  const gForeign = await call("agent_get", { agentId: ID_OTHER });
  check("(2) agent_get on an agent in ANOTHER project (even the exact full id) → 'does not resolve' (no leak: never names the foreign agent or its id)",
    String(gForeign.error).includes("does not resolve to an existing agent") && !String(gForeign.error).includes("Foreign") && !String(gForeign.error).replace(ID_OTHER, "").includes("deadbeef"));

  // ===================== (3) agent_update appendToStartupPrompt CONCATENATES =====================
  const appended = await call("agent_update", { agentId: ID_SOLO, appendToStartupPrompt: "MORE CONTEXT" });
  check("(3) append concatenates onto the existing prompt (blank-line joined)",
    appended.startupPrompt === "BASE PROMPT\n\nMORE CONTEXT");
  check("(3) append made NO change to name", appended.name === "Solo");
  const appendedAgain = await call("agent_update", { agentId: ID_SOLO, appendToStartupPrompt: "AND MORE" });
  check("(3) a second append concatenates onto the ALREADY-appended prompt",
    appendedAgain.startupPrompt === "BASE PROMPT\n\nMORE CONTEXT\n\nAND MORE");
  const appendedToEmpty = await call("agent_update", { agentId: "aEmpty", appendToStartupPrompt: "FIRST CONTENT" });
  check("(3) appending to an EMPTY existing prompt appends bare (no leading blank line)",
    appendedToEmpty.startupPrompt === "FIRST CONTENT");

  // ===================== (4) plain startupPrompt full-replace still works (regression) =====================
  const replaced = await call("agent_update", { agentId: ID_SOLO, startupPrompt: "REPLACED WHOLESALE" });
  check("(4) plain startupPrompt still fully REPLACES (regression)", replaced.startupPrompt === "REPLACED WHOLESALE");

  // ===================== (5) BOTH in one call → REJECTED, no write =====================
  const before = db.getAgent(ID_SOLO).startupPrompt;
  const both = await call("agent_update", { agentId: ID_SOLO, startupPrompt: "X", appendToStartupPrompt: "Y" });
  check("(5) passing BOTH startupPrompt and appendToStartupPrompt is REJECTED",
    typeof both.error === "string" && both.error.includes("at most ONE"));
  check("(5) the rejected call made NO write", db.getAgent(ID_SOLO).startupPrompt === before);

  // ===================== (6) resolved capability flags on agent_get + agent_list =====================
  const gBrowser = await call("agent_get", { agentId: ID_BROWSER });
  check("(6) agent_get on a browser-profile agent resolves browserTesting:true",
    gBrowser.browserTesting === true && gBrowser.documentConversion === false && gBrowser.restrictedTools === false);
  const gPlain = await call("agent_get", { agentId: ID_DUP_A });
  check("(6) agent_get on a profile-less agent backstops all flags to false",
    gPlain.browserTesting === false && gPlain.documentConversion === false && gPlain.restrictedTools === false);

  const list = await call("agent_list", {});
  const lBrowser = list.find((a) => a.id === ID_BROWSER);
  const lPlain = list.find((a) => a.id === ID_DUP_A);
  check("(6) agent_list on a browser-profile agent resolves browserTesting:true",
    lBrowser?.browserTesting === true && lBrowser?.documentConversion === false && lBrowser?.restrictedTools === false);
  check("(6) agent_list on a profile-less agent backstops all flags to false",
    lPlain?.browserTesting === false && lPlain?.documentConversion === false && lPlain?.restrictedTools === false);

  // ===================== (6b) harness on agent_get + agent_list (card 97ddbe6d) =========================
  // The property under test is "a reader can tell whether harness is SET" — only the UNSET branch
  // exercises it; a test against a harness="codex" agent alone would pass on code that collapses unset
  // to the literal "claude". Cover all THREE unset shapes (no profile at all; a bound profile that never
  // sets harness) plus the one explicitly-set shape, on BOTH agent_get and agent_list.
  const gCodex = await call("agent_get", { agentId: ID_CODEX });
  check("(6b-green) agent_get on a profile explicitly bound to harness:\"codex\" resolves \"codex\"",
    gCodex.harness === "codex");
  const gUnsetNoProfile = await call("agent_get", { agentId: ID_DUP_A });
  check("(6b-red) agent_get on a PROFILE-LESS agent resolves harness:null (not \"claude\")",
    gUnsetNoProfile.harness === null);
  const gUnsetProfileSolo = await call("agent_get", { agentId: ID_SOLO });
  check("(6b-red) agent_get on ANOTHER profile-less agent also resolves harness:null",
    gUnsetProfileSolo.harness === null);
  const gUnsetBoundProfile = await call("agent_get", { agentId: ID_BROWSER });
  check("(6b-red) agent_get on an agent bound to a profile that never sets harness resolves harness:null (not \"claude\")",
    gUnsetBoundProfile.harness === null);

  const lCodex = list.find((a) => a.id === ID_CODEX);
  const lUnsetBoundProfile = list.find((a) => a.id === ID_BROWSER);
  check("(6b-green) agent_list on a profile explicitly bound to harness:\"codex\" resolves \"codex\"",
    lCodex?.harness === "codex");
  check("(6b-red) agent_list on a profile-less agent resolves harness:null (not \"claude\")",
    lPlain?.harness === null);
  check("(6b-red) agent_list on an agent bound to a profile that never sets harness resolves harness:null (not \"claude\")",
    lUnsetBoundProfile?.harness === null);

  // ===================== (7) agent_update / agent_assign_profile resolve an id-PREFIX like agent_get =====
  // The bug: agent_get resolves an unambiguous 8-char id-prefix, but the manager-surface agent WRITE
  // handlers (agent_update, agent_assign_profile) did EXACT-match only — a prefix that read fine 404'd on
  // write. Reuses the SOLO/DUP_A/DUP_B fixture from section (1)/(2).
  const uPrefix = await call("agent_update", { agentId: "12ab34cd", name: "Renamed via prefix" });
  check("(7) agent_update resolves prefix '12ab34cd' → ID_SOLO", uPrefix.id === ID_SOLO && uPrefix.name === "Renamed via prefix" && !uPrefix.error);
  const uExact = await call("agent_update", { agentId: ID_SOLO, name: "Renamed via full id" });
  check("(7) agent_update: full id still works (regression)", uExact.id === ID_SOLO && uExact.name === "Renamed via full id" && !uExact.error);
  const uAmb = await call("agent_update", { agentId: "feedface", name: "should not apply" });
  check("(7) agent_update on an ambiguous prefix errors, naming BOTH candidate ids",
    typeof uAmb.error === "string" && uAmb.error.includes("ambiguous") && uAmb.error.includes(ID_DUP_A) && uAmb.error.includes(ID_DUP_B));
  check("(7) agent_update: the ambiguous call never picked a match (both names unchanged)",
    db.getAgent(ID_DUP_A)?.name === "Alpha" && db.getAgent(ID_DUP_B)?.name === "Bravo");
  // Cross-project: the exact full id of a FOREIGN agent still gives the more informative "outside your
  // project" (requireOwnProject, unchanged historical behavior); a PREFIX of that same foreign id must
  // NOT resolve at all (prefix resolution is scoped to the manager's OWN project only — never leaks a
  // foreign agent's existence the way a bare exact-id lookup incidentally can).
  const uForeignExact = await call("agent_update", { agentId: ID_OTHER, name: "x" });
  check("(7) agent_update on a FOREIGN agent's full id: 'outside your project' (not a leak, not silent)",
    typeof uForeignExact.error === "string" && uForeignExact.error.includes("outside your project"));
  const uForeignPrefix = await call("agent_update", { agentId: "deadbeef", name: "x" });
  check("(7) agent_update on a FOREIGN agent's id-PREFIX: 'does not resolve' (never resolves cross-project)",
    String(uForeignPrefix.error).includes("does not resolve to an existing agent"));

  const apPrefix = await call("agent_assign_profile", { agentId: "12ab34cd", profileId: "profBrowser" });
  check("(7) agent_assign_profile resolves prefix '12ab34cd' → ID_SOLO", apPrefix.id === ID_SOLO && apPrefix.profileId === "profBrowser" && !apPrefix.error);
  const apExact = await call("agent_assign_profile", { agentId: ID_SOLO, profileId: null });
  check("(7) agent_assign_profile: full id still works (regression, clears the assignment)", apExact.id === ID_SOLO && apExact.profileId === null && !apExact.error);
  const apAmb = await call("agent_assign_profile", { agentId: "feedface", profileId: "profBrowser" });
  check("(7) agent_assign_profile on an ambiguous prefix errors, naming BOTH candidate ids",
    typeof apAmb.error === "string" && apAmb.error.includes("ambiguous") && apAmb.error.includes(ID_DUP_A) && apAmb.error.includes(ID_DUP_B));
  check("(7) agent_assign_profile: the ambiguous call assigned NOTHING to either candidate",
    db.getAgent(ID_DUP_A)?.profileId == null && db.getAgent(ID_DUP_B)?.profileId == null);

  // ===================== (8) RED HALF: replaceInStartupPrompt catches an absent/ambiguous/empty `old` =====
  const rZero = await call("agent_update", { agentId: ID_REPLACE, replaceInStartupPrompt: { old: "NOT PRESENT ANYWHERE", new: "X" } });
  check("(8-red) 0 occurrences: REJECTED", typeof rZero.error === "string" && rZero.error.includes("not found") && rZero.error.includes("0 occurrences"));
  check("(8-red) 0 occurrences: NO write", db.getAgent(ID_REPLACE).startupPrompt === BRIEF_BEFORE);

  const rAmbiguous = await call("agent_update", { agentId: ID_REPLACE, replaceInStartupPrompt: { old: "LINE", new: "X" } });
  check("(8-red) ambiguous (3 occurrences of 'LINE'): REJECTED",
    typeof rAmbiguous.error === "string" && rAmbiguous.error.includes("not unique") && rAmbiguous.error.includes("more than once"));
  check("(8-red) ambiguous: NO write", db.getAgent(ID_REPLACE).startupPrompt === BRIEF_BEFORE);

  const rEmpty = await call("agent_update", { agentId: ID_REPLACE, replaceInStartupPrompt: { old: "", new: "X" } });
  check("(8-red) empty `old`: REJECTED", typeof rEmpty.error === "string" && rEmpty.error.includes("must not be empty"));
  check("(8-red) empty `old`: NO write", db.getAgent(ID_REPLACE).startupPrompt === BRIEF_BEFORE);

  const rWithFull = await call("agent_update", { agentId: ID_REPLACE, startupPrompt: "WHOLESALE", replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "X" } });
  check("(8-red) combined with startupPrompt: REJECTED (mutually exclusive)",
    typeof rWithFull.error === "string" && rWithFull.error.includes("at most ONE"));
  check("(8-red) combined with startupPrompt: NO write", db.getAgent(ID_REPLACE).startupPrompt === BRIEF_BEFORE);

  const rWithAppend = await call("agent_update", { agentId: ID_REPLACE, appendToStartupPrompt: "MORE", replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "X" } });
  check("(8-red) combined with appendToStartupPrompt: REJECTED (mutually exclusive)",
    typeof rWithAppend.error === "string" && rWithAppend.error.includes("at most ONE"));
  check("(8-red) combined with appendToStartupPrompt: NO write", db.getAgent(ID_REPLACE).startupPrompt === BRIEF_BEFORE);

  // ===================== (8) GREEN HALF: a genuine single-occurrence match applies byte-exactly =====
  const rApplied = await call("agent_update", { agentId: ID_REPLACE, replaceInStartupPrompt: { old: "BETA CLAUSE TO EDIT", new: "BETA CLAUSE HAS BEEN EDITED" } });
  const expectedAfter = "ALPHA LINE\nBETA CLAUSE HAS BEEN EDITED\nGAMMA LINE\nDELTA LINE";
  check("(8-green) single-occurrence replace: returned startupPrompt is BYTE-IDENTICAL to the hand-computed expected value",
    !rApplied.error && rApplied.startupPrompt === expectedAfter);
  check("(8-green) single-occurrence replace: the STORED value matches too (not just the response)",
    db.getAgent(ID_REPLACE).startupPrompt === expectedAfter);
  check("(8-green) single-occurrence replace: every OTHER line is untouched, byte-for-byte",
    expectedAfter.startsWith("ALPHA LINE\n") && expectedAfter.endsWith("\nGAMMA LINE\nDELTA LINE"));
} finally {
  db.close();
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — agent_get returns the full record for an exact id / unambiguous prefix, errors on ambiguous/unknown/cross-project; agent_update's appendToStartupPrompt concatenates (bare when empty), plain startupPrompt still fully replaces, passing both is rejected with no write, agent_get/agent_list surface the resolved browserTesting/documentConversion/restrictedTools flags AND harness (unset resolves null on every unset shape, never the literal \"claude\"; an explicit codex binding resolves \"codex\"), agent_update/agent_assign_profile now resolve the same id-prefix agent_get does, and agent_update's replaceInStartupPrompt rejects an absent/ambiguous/empty `old` (or a mode combined with startupPrompt/appendToStartupPrompt) with no write while a genuine single-occurrence match applies byte-exactly."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
