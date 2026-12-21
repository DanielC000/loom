import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Agent-tooling epic P4 — capability registry. DETERMINISTIC + CLAUDE-FREE + NETWORK-FREE, hermetic like
// browser-testing-spawn.mjs/document-conversion-spawn.mjs: isolated LOOM_HOME, a FAKE python-venv
// provisioner (no real venv/pip/network), and a FAKE capability catalog (no real DB-backed MCP package).
//
// Proves:
//   (a) resolveProfileCapabilities bridges the legacy browserTesting/documentConversion booleans + the new
//       capabilities array into ONE resolved grant list, in the documented order.
//   (b) buildMcpServers' ONE generalized loop: byte-identical when nothing is enabled; the two legacy
//       slugs still resolve through their EXISTING bespoke code (mounted under "playwright"/"markitdown"
//       exactly as before — see browser-testing-spawn.mjs / document-conversion-spawn.mjs for that half);
//       an owner-added capability mounts under its OWN slug via the generic resolver; an enabled-but-
//       catalog-absent slug is log-and-skipped, never thrown.
//   (c) the credential tie (OQ1): a requiresConnection capability with a bound connectionId gets its
//       resolved secret injected ONLY into the mounted server's own `env` block (never args) — and a grant
//       with no connectionId mounts WITHOUT a secret, without ever calling the secret resolver.
//   (c2) card caca806c item 3: resolveProfile's union of a profile-level + agent-level grant for the SAME
//       slug collapses to one entry (profile-first) BEFORE buildMcpServers ever sees it, and feeding that
//       real output into buildMcpServers mounts the PROFILE's own connection's secret, never the agent's.
//   (d) the byte-identical BRIDGE regression: an old-shape buildMcpServers call (booleans only, no
//       `capabilities` field at all) is byte-for-byte identical to the equivalent new-shape call.
//   (e) validateCapabilityDefInput: reserved-slug rejection, the deferred `command` kind rejection,
//       requiresConnection needing secretEnvVar, and a well-formed input.
//   (f) DB round-trip: createCapabilityDef/listCapabilitySummaries (builtins first)/duplicate-slug
//       rejection/deleteCapabilityDef.
//   (g) the per-slug python-venv provisioning tracker: COLD resolves null + kicks background provisioning
//       (a FAKE provisioner, never a real pip install); a LATER call resolves the now-warm binary.
//   (h) CODE-REVIEW FIX (critical): a capability secret must NEVER ride claude's own argv or the daemon
//       spawn log. A secret-bearing mcpServers map diverts --mcp-config to a 0600 FILE (buildSpawnArgs'
//       mcpConfigPath); a secret-FREE spawn stays byte-identical to the inline JSON form; the log line's
//       redaction is proven directly via redactSecrets.
//   (i) CODE-REVIEW FIX (major): resolveCapabilityServer / capabilityToolAllowlist never throw on a
//       malformed provisionJson/toolAllowlistJson row — that ONE capability is skipped, buildMcpServers
//       still mounts every other enabled capability.
//   (j) hardening: transport:"http" is rejected in v1 (resolveCapabilityServer hardcodes stdio); a
//       PROFILE capabilities grant naming a reserved legacy slug is rejected (validate.ts), not just a
//       catalog-def create.
//   (k) card 0e06ca9c: SEEDED_CAPABILITY_SLUGS is DERIVED from bundledCapabilities(), never hand-typed;
//       an owner can never CREATE a row at a seeded slug ("github"/"image-gen"/"shadcn"), whether the
//       seeded row currently exists at that slug OR was already deleted — closing the delete-and-recreate
//       path a seeded row's security/containment logic could otherwise be keyed on. DELETE stays allowed,
//       and Loom's own seed-if-absent-by-slug contract (seedDefaultCapabilities) still refills a deleted
//       seeded row on the next seed pass. A non-seeded slug is unaffected (positive control).
//
// Run: 1) build (turbo builds shared first), 2) node test/capability-registry.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-cr-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { resolveProfileCapabilities, resolveProfile } = await import("@loom/shared");
const {
  buildMcpServers, buildSpawnArgs, collectMcpEnvSecrets, mcpConfigHasSecret, redactSecrets, capabilityToolAllowlist,
} = await import("../dist/pty/host.js");
const { MCP_TOKEN_ENV_VAR } = await import("../dist/pty/codex-host.js");
const { writeSessionMcpConfig } = await import("../dist/pty/claude-settings.js");
const { SETTINGS_DIR } = await import("../dist/paths.js");
const { Db } = await import("../dist/db.js");
const {
  validateCapabilityDefInput, createCapabilityDef, listCapabilitySummaries, deleteCapabilityDef,
  resolveCapabilityServer, __setCapabilityProvisionerForTest, getCapabilityProvisionStatus,
} = await import("../dist/capabilities/registry.js");
const { validateProfile, agentProfileKeyError } = await import("../dist/profiles/validate.js");
const { LOOM_FIRST_PARTY_SERVER_IDS } = await import("../dist/pty/tool-attribution.js");
const { RESERVED_CAPABILITY_SLUGS, SEEDED_CAPABILITY_SLUGS } = await import("../dist/capabilities/registry.js");
const { bundledCapabilities, seedDefaultCapabilities } = await import("../dist/capabilities/seed.js");
const { unwrapLauncherMount } = await import("./_env-isolation-helpers.mjs");
fs.mkdirSync(SETTINGS_DIR, { recursive: true });

// ===================== validateProfile / AGENT_FORBIDDEN_PROFILE_KEYS: capabilities is HUMAN-only =====================
// @decision afe1bc90 — credential grants are AGENT-row fields: the well-formed/absent/forbidden legs below
// are re-aimed at validateAgentPatch (human REST opt-in) + validateProfile's retired-key rejection.
const { validateAgentPatch } = await import("../dist/agents/validate.js");
const { explicitRoleGrantCarryoverError } = await import("../dist/profiles/validate.js");
const humanGrantOpts = { allowEndpointFlags: false, allowCredentialGrants: true };
const validCaps = validateAgentPatch({ capabilities: [{ slug: "gh-mcp", connectionId: "conn1" }] }, () => true, humanGrantOpts);
check("(validate-agent) a well-formed capabilities grant validates ok", validCaps.ok === true && JSON.stringify(validCaps.patch.capabilities) === JSON.stringify([{ slug: "gh-mcp", connectionId: "conn1" }]));
check("(validate-agent) capabilities is left UNTOUCHED (undefined) when absent from the patch", (() => { const r = validateAgentPatch({ name: "A" }, () => true, { ...humanGrantOpts, nameScope: { agentId: "ag", currentName: "Old", siblings: [], reservedNames: [] } }); return r.ok === true && r.patch.capabilities === undefined; })());
check("(validate-agent) the agent-facing path (no allowCredentialGrants) never sets capabilities or connections", (() => {
  const r = validateAgentPatch({ capabilities: [{ slug: "x" }], connections: ["c1"] }, () => true, { allowEndpointFlags: false });
  return r.ok === true && r.patch.capabilities === undefined && r.patch.connections === undefined;
})());
check("(profile-retired) a profile payload with 'capabilities' is REJECTED, naming the agent endpoint",
  (() => { const r = validateProfile({ name: "P", capabilities: [{ slug: "x" }] }); return r.ok === false && /POST \/api\/agents\/:id/.test(r.error); })());
check("(profile-retired) 'connections' is rejected the same way", (() => { const r = validateProfile({ name: "P", connections: ["c1"] }); return r.ok === false && /POST \/api\/agents\/:id/.test(r.error); })());
check("(profile-retired) a validated profile carries NO connections/capabilities keys", (() => { const r = validateProfile({ name: "P" }); return r.ok === true && !("capabilities" in r.value) && !("connections" in r.value); })());
check("(agent-forbidden) a payload with no forbidden key passes", agentProfileKeyError({ name: "P", description: "x" }) === null);

// ===================== card 8c27ae8e: browserTesting/documentConversion/allowDelta join the forbidden list =====================
// Repro this card fixed: an agent MCP profile writer could previously set all three unchecked.
check("(agent-forbidden 8c27ae8e) 'browserTesting' is REJECTED", typeof agentProfileKeyError({ browserTesting: true }) === "string");
check("(agent-forbidden 8c27ae8e) 'documentConversion' is REJECTED", typeof agentProfileKeyError({ documentConversion: true }) === "string");
check("(agent-forbidden 8c27ae8e) 'allowDelta' is REJECTED", typeof agentProfileKeyError({ allowDelta: ["Bash(*)"] }) === "string");
check("(agent-forbidden 8c27ae8e) the exact card repro payload (all three + role) is REJECTED",
  typeof agentProfileKeyError({ role: "worker", browserTesting: true, documentConversion: true, allowDelta: ["Bash(*)"] }) === "string");

// Per-key reason messages (card 8c27ae8e item 2): one generic "grants access to real external secrets"
// sentence was misleading for every key but connections/capabilities — each now names its own reason.
const secretsPhrase = /real external secrets/;
// The connections/capabilities reasons now live on the AGENT-row side (surfaced by the explicit-role carryover refusal).
const carriedConn = explicitRoleGrantCarryoverError(null, "worker", {}, { connections: ["c1"] });
const carriedCap = explicitRoleGrantCarryoverError(null, "worker", {}, { capabilities: [{ slug: "x" }] });
check("(agent-grant reasons) connections cites real external secrets", secretsPhrase.test(carriedConn ?? ""));
check("(agent-grant reasons) capabilities cites a host process, NOT the generic secrets phrase",
  /host process/.test(carriedCap ?? "") && !secretsPhrase.test(carriedCap ?? ""));
check("(agent-forbidden reasons) vaultWrite cites the vault, NOT the generic secrets phrase",
  /vault/.test(agentProfileKeyError({ vaultWrite: true })) && !secretsPhrase.test(agentProfileKeyError({ vaultWrite: true })));
check("(agent-forbidden reasons) harness cites gateCommand's trust class, NOT the generic secrets phrase",
  /gateCommand/.test(agentProfileKeyError({ harness: "codex" })) && !secretsPhrase.test(agentProfileKeyError({ harness: "codex" })));
check("(agent-forbidden reasons) browserTesting cites browser automation, NOT the generic secrets phrase",
  /browser/i.test(agentProfileKeyError({ browserTesting: true })) && !secretsPhrase.test(agentProfileKeyError({ browserTesting: true })));
check("(agent-forbidden reasons) documentConversion cites a host subprocess, NOT the generic secrets phrase",
  /subprocess|markitdown/i.test(agentProfileKeyError({ documentConversion: true })) && !secretsPhrase.test(agentProfileKeyError({ documentConversion: true })));
check("(agent-forbidden reasons) allowDelta cites gateCommand's trust class, NOT the generic secrets phrase",
  /gateCommand/.test(agentProfileKeyError({ allowDelta: ["Bash(*)"] })) && !secretsPhrase.test(agentProfileKeyError({ allowDelta: ["Bash(*)"] })));

// ===================== (a) resolveProfileCapabilities bridge =====================
check("(bridge) neither boolean nor capabilities ⇒ []",
  JSON.stringify(resolveProfileCapabilities({})) === "[]");
check("(bridge) browserTesting only ⇒ [{slug:'browser-testing'}]",
  JSON.stringify(resolveProfileCapabilities({ browserTesting: true })) === JSON.stringify([{ slug: "browser-testing" }]));
check("(bridge) documentConversion only ⇒ [{slug:'document-conversion'}]",
  JSON.stringify(resolveProfileCapabilities({ documentConversion: true })) === JSON.stringify([{ slug: "document-conversion" }]));
check("(bridge) both legacy booleans + a capabilities array ⇒ legacy first (stable order), then the array verbatim",
  JSON.stringify(resolveProfileCapabilities({ browserTesting: true, documentConversion: true, capabilities: [{ slug: "custom" }] }))
  === JSON.stringify([{ slug: "browser-testing" }, { slug: "document-conversion" }, { slug: "custom" }]));
check("(bridge) capabilities alone (both legacy booleans false/absent) ⇒ just the array",
  JSON.stringify(resolveProfileCapabilities({ capabilities: [{ slug: "custom", connectionId: "c1" }] }))
  === JSON.stringify([{ slug: "custom", connectionId: "c1" }]));

// ===================== (b) buildMcpServers: byte-identical-when-none + the ONE generalized loop =====================
const off = buildMcpServers({ sessionId: "s1", port: 4317, role: "worker" });
check("(mcp) no capabilities ⇒ only loom-tasks + loom-orchestration (byte-identical to today)",
  Object.keys(off).sort().join(",") === "loom-orchestration,loom-tasks");
const withLegacyBoolean = buildMcpServers({ sessionId: "s1", port: 4317, role: "worker", browserTesting: true });
check("(mcp) browserTesting=true still mounts 'playwright' through the ONE generalized loop", "playwright" in withLegacyBoolean);

const fakeBundled = {
  id: "cap1", slug: "fake-thing", name: "Fake Thing", description: "test", transport: "stdio", kind: "bundled",
  provisionJson: JSON.stringify({ kind: "bundled", command: process.execPath, args: ["--version"] }),
  toolAllowlistJson: JSON.stringify(["mcp__fake-thing"]), wantsScratchDir: false, requiresConnection: false,
  secretEnvVar: null, createdAt: new Date().toISOString(),
};
const withFake = buildMcpServers({
  sessionId: "s2", port: 4317, role: "worker",
  capabilities: [{ slug: "fake-thing" }], capabilityCatalog: [fakeBundled],
});
check("(owner-added) an enabled owner-added bundled capability mounts under its OWN slug key", "fake-thing" in withFake);
// Card fafae623: every stdio mount now routes through the env-isolating launcher — unwrap first.
const fakeThingUnwrapped = unwrapLauncherMount(withFake["fake-thing"]);
check("(owner-added) the mount is routed through the env-isolating launcher", !!fakeThingUnwrapped);
check("(owner-added) the REAL command/args (once unwrapped) come straight from the bundled provision recipe",
  fakeThingUnwrapped?.realCommand === process.execPath && JSON.stringify(fakeThingUnwrapped?.realArgs) === JSON.stringify(["--version"]));

const withUnknownSlug = buildMcpServers({ sessionId: "s3", port: 4317, role: "worker", capabilities: [{ slug: "nope" }], capabilityCatalog: [] });
check("(log-and-skip) an enabled capability absent from the catalog is skipped, never thrown",
  !("nope" in withUnknownSlug) && Object.keys(withUnknownSlug).sort().join(",") === "loom-orchestration,loom-tasks");

// ===================== (c) credential tie (agent-tooling P4 OQ1) =====================
const credDef = {
  ...fakeBundled, id: "cap2", slug: "needs-cred", requiresConnection: true, secretEnvVar: "FAKE_TOKEN",
  provisionJson: JSON.stringify({ kind: "bundled", command: process.execPath, args: [] }),
};
let secretResolverCalls = 0;
const withCred = buildMcpServers({
  sessionId: "s4", port: 4317, role: "worker",
  capabilities: [{ slug: "needs-cred", connectionId: "conn1" }], capabilityCatalog: [credDef],
  resolveConnectionSecret: (id) => { secretResolverCalls++; return id === "conn1" ? "super-secret-value" : undefined; },
});
check("(credential-tie) the resolved secret rides the server's OWN env under secretEnvVar",
  withCred["needs-cred"].env?.FAKE_TOKEN === "super-secret-value");
check("(credential-tie) the secret NEVER lands in args", !withCred["needs-cred"].args.includes("super-secret-value"));

secretResolverCalls = 0;
const withCredNoBinding = buildMcpServers({
  sessionId: "s5", port: 4317, role: "worker",
  capabilities: [{ slug: "needs-cred" }], capabilityCatalog: [credDef], // no connectionId granted on this profile
  resolveConnectionSecret: () => { secretResolverCalls++; return "should-never-be-used"; },
});
// Card 8d26596b: buildMcpServers' chokepoint now ALWAYS puts an env block on a stdio mount (to carry the
// LOOM_MCP_TOKEN blank), so "no secret" is no longer "no env block at all" — assert the ABSENCE of the
// application-level secret key specifically, plus that the blank is present.
check("(credential-tie) no connectionId on the grant ⇒ mounts WITHOUT an env secret", withCredNoBinding["needs-cred"]?.env?.FAKE_TOKEN === undefined);
check("(8d26596b) ...but the env block still carries the LOOM_MCP_TOKEN blank, like every other stdio mount", withCredNoBinding["needs-cred"]?.env?.[MCP_TOKEN_ENV_VAR] === "");
check("(credential-tie) no connectionId on the grant ⇒ the secret resolver is never even called", secretResolverCalls === 0);

// ===================== (c2) card caca806c item 3: a same-slug collision between a profile grant and an
// agent-level grant mounts the PROFILE's own binding, never the agent's ===========================
// resolveProfile's unionCapabilities (shared/config.ts) dedupes by SLUG ALONE, profile entry first — so
// feeding its OUTPUT straight into buildMcpServers (the real spawn-path sequence) must show the mounted
// server for the collided slug resolves the PROFILE's connectionId's secret, never the agent's.
const credDefCollision = {
  ...fakeBundled, id: "cap-collision", slug: "needs-cred-collision", requiresConnection: true, secretEnvVar: "FAKE_TOKEN_COLLISION",
  provisionJson: JSON.stringify({ kind: "bundled", command: process.execPath, args: [] }),
};
// @decision afe1bc90 — RETIRED collision leg: a profile can no longer grant a slug, so there is no
// profile-vs-agent collision to resolve. What replaces it: a stray `capabilities` on a profile ROW (the
// dormant column / a legacy object) must NOT leak into resolution — the AGENT's binding is the only one.
const collisionResolved = resolveProfile(
  { startupPrompt: "", capabilities: [{ slug: "needs-cred-collision", connectionId: "connAgent" }] },
  { role: "worker", capabilities: [{ slug: "needs-cred-collision", connectionId: "connProfile" }] },
);
check("(collision) resolveProfile yields exactly ONE entry for the slug",
  collisionResolved.capabilities.filter((g) => g.slug === "needs-cred-collision").length === 1);
check("(collision) ...carrying the AGENT's connectionId (a stray profile-side value is never read)",
  collisionResolved.capabilities.find((g) => g.slug === "needs-cred-collision")?.connectionId === "connAgent");
const withCollision = buildMcpServers({
  sessionId: "s6", port: 4317, role: "worker",
  capabilities: collisionResolved.capabilities, capabilityCatalog: [credDefCollision],
  resolveConnectionSecret: (id) => (id === "connProfile" ? "profile-secret" : id === "connAgent" ? "agent-secret" : undefined),
});
check("(collision) the mounted server for the slug injects the AGENT's secret",
  withCollision["needs-cred-collision"]?.env?.FAKE_TOKEN_COLLISION === "agent-secret");

// ===================== CODE-REVIEW FIX: the secret must NEVER ride claude's argv or the spawn log =====================
// Simulates createPty's EXACT sequence: buildMcpServers → collectMcpEnvSecrets → (conditionally)
// writeSessionMcpConfig → buildSpawnArgs → the redacted log line. Proves the whole chain, not just one link.
check("(mcp-secret) collectMcpEnvSecrets finds the secret embedded in withCred's env",
  collectMcpEnvSecrets(withCred).includes("super-secret-value"));
check("(mcp-secret) mcpConfigHasSecret is true for withCred, false for a plain map", mcpConfigHasSecret(withCred) === true && mcpConfigHasSecret(off) === false);

const secretsForSpawn = collectMcpEnvSecrets(withCred);
const mcpConfigPath = writeSessionMcpConfig("s4", withCred);
check("(mcp-secret) writeSessionMcpConfig writes a FILE containing the secret", fs.readFileSync(mcpConfigPath, "utf8").includes("super-secret-value"));
if (process.platform !== "win32") {
  const mode = fs.statSync(mcpConfigPath).mode & 0o777;
  check("(mcp-secret) the written mcp-config file is 0600 (owner-only)", mode === 0o600);
}

const secretArgs = buildSpawnArgs({ settingsPath: "/fake/settings.json", mode: "acceptEdits", mcpServers: withCred, mcpConfigPath });
check("(mcp-secret) a secret-bearing spawn's argv uses the FILE PATH, not inline JSON", secretArgs.includes(mcpConfigPath));
check("(mcp-secret) the secret NEVER appears anywhere in buildSpawnArgs' output", !JSON.stringify(secretArgs).includes("super-secret-value"));

const secretArgsLog = redactSecrets(JSON.stringify(secretArgs), secretsForSpawn);
check("(mcp-secret) the secret never appears in the (redacted) spawn-log line either", !secretArgsLog.includes("super-secret-value"));

// ===================== CODE-REVIEW FIX regression: a NO-secret spawn stays BYTE-IDENTICAL (the conditional branch) =====================
const noSecretArgsOldShape = buildSpawnArgs({ settingsPath: "/fake/settings.json", mode: "acceptEdits", mcpServers: off });
const noSecretArgsNewShape = buildSpawnArgs({ settingsPath: "/fake/settings.json", mode: "acceptEdits", mcpServers: off, mcpConfigPath: undefined });
check("(mcp-secret) a no-secret spawn's buildSpawnArgs output is BYTE-IDENTICAL whether or not mcpConfigPath is threaded (undefined ⇒ today's inline form)",
  JSON.stringify(noSecretArgsOldShape) === JSON.stringify(noSecretArgsNewShape));
check("(mcp-secret) a no-secret spawn still inlines the JSON (never diverts to a file)",
  noSecretArgsOldShape[noSecretArgsOldShape.indexOf("--mcp-config") + 1] === JSON.stringify({ mcpServers: off }));

// ===================== MAJOR FIX regression: capabilityToolAllowlist never throws on a malformed catalog row =====================
const malformedAllowlistDef = { ...fakeBundled, slug: "broken-allow", toolAllowlistJson: "{not valid json" };
const allowWithBroken = capabilityToolAllowlist([{ slug: "broken-allow" }, { slug: "browser-testing" }], [malformedAllowlistDef]);
check("(major-fix) a malformed toolAllowlistJson degrades to no extra allow for THAT capability, never throws",
  JSON.stringify(allowWithBroken) === JSON.stringify(["mcp__playwright"]));

// ===================== MAJOR FIX regression: resolveCapabilityServer never throws on a malformed provisionJson row =====================
const malformedProvisionDef = { ...fakeBundled, slug: "broken-provision", provisionJson: "{not valid json" };
let resolveThrew = false;
let resolvedBroken;
try { resolvedBroken = resolveCapabilityServer(malformedProvisionDef, {}); } catch { resolveThrew = true; }
check("(major-fix) resolveCapabilityServer NEVER throws on a malformed provisionJson row", !resolveThrew && resolvedBroken === null);
// End-to-end through buildMcpServers: the malformed capability is skipped; every OTHER enabled capability
// (here the legacy browser-testing slug) still mounts — the spawn continues, it doesn't crash wholesale.
const mcpWithBrokenRow = buildMcpServers({
  sessionId: "s7", port: 4317, role: "worker", browserTesting: true,
  capabilities: [{ slug: "broken-provision" }], capabilityCatalog: [malformedProvisionDef],
});
check("(major-fix) buildMcpServers with a malformed catalog row still mounts every OTHER capability (never crashes the whole spawn)",
  !("broken-provision" in mcpWithBrokenRow) && "playwright" in mcpWithBrokenRow);

// ===================== hardening: reject transport:"http" (v1 is subprocess-only) =====================
check("(hardening) transport:'http' is rejected in v1 (resolveCapabilityServer hardcodes stdio)",
  validateCapabilityDefInput({ slug: "http-thing", name: "x", description: "", transport: "http", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] }).ok === false);

// ===================== hardening: a PROFILE capabilities grant may not name a reserved legacy slug =====================
// (re-aimed at the AGENT validator — afe1bc90: the reserved-slug refusal moved with the grant)
const reservedInAgent = validateAgentPatch({ capabilities: [{ slug: "browser-testing" }] }, () => true, humanGrantOpts);
check("(hardening) an agent's capabilities array naming 'browser-testing' is rejected (use the boolean instead)", reservedInAgent.ok === false);
const reservedInAgent2 = validateAgentPatch({ capabilities: [{ slug: "document-conversion" }] }, () => true, humanGrantOpts);
check("(hardening) an agent's capabilities array naming 'document-conversion' is rejected too", reservedInAgent2.ok === false);
const nonReservedInAgent = validateAgentPatch({ capabilities: [{ slug: "my-custom-thing" }] }, () => true, humanGrantOpts);
check("(hardening) an agent's capabilities array naming a NON-reserved slug still validates ok", nonReservedInAgent.ok === true);

// ===================== card a6598c1e: loom-* first-party MCP server ids reserved as capability slugs =====================
// Sourced from pty/tool-attribution.ts's own constants (never hand-typed) — see that file's own doc.
check("(a6598c1e) LOOM_FIRST_PARTY_SERVER_IDS derives exactly the 8 ids that remain (loom-operator retired by 7f6c1cbb; loom-mail added by dd0f334b)",
  JSON.stringify([...LOOM_FIRST_PARTY_SERVER_IDS].sort()) === JSON.stringify(
    ["loom-tasks", "loom-orchestration", "loom-platform", "loom-audit", "loom-user-audit", "loom-setup", "loom-run", "loom-mail"].sort()));
check("(a6598c1e) RESERVED_CAPABILITY_SLUGS carries every first-party id ON TOP of the 2 pre-existing legacy slugs",
  LOOM_FIRST_PARTY_SERVER_IDS.every((id) => RESERVED_CAPABILITY_SLUGS.includes(id))
  && RESERVED_CAPABILITY_SLUGS.includes("browser-testing") && RESERVED_CAPABILITY_SLUGS.includes("document-conversion"));

// Polarity 1: EVERY first-party id is rejected at validateCapabilityDefInput (owner-catalog create).
for (const id of LOOM_FIRST_PARTY_SERVER_IDS) {
  const r = validateCapabilityDefInput({ slug: id, name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
  check(`(a6598c1e) validateCapabilityDefInput REJECTS the reserved slug '${id}'`, r.ok === false);
}
// Same polarity at the OTHER validation entry point: a profile's capabilities grant array.
for (const id of LOOM_FIRST_PARTY_SERVER_IDS) {
  const r = validateAgentPatch({ capabilities: [{ slug: id }] }, () => true, humanGrantOpts);
  check(`(a6598c1e) an agent capabilities grant naming '${id}' is REJECTED too`, r.ok === false);
}
// Polarity 2: an ORDINARY (non-reserved) slug is still accepted at both entry points — the reservation
// must not have over-widened into rejecting everything.
const ordinarySlugOk = validateCapabilityDefInput({ slug: "loom-tasks-helper", name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
check("(a6598c1e) an ordinary slug that merely STARTS WITH 'loom-' (not an exact first-party id) still validates ok", ordinarySlugOk.ok === true);
const ordinaryProfileOk = validateAgentPatch({ capabilities: [{ slug: "my-other-thing" }] }, () => true, humanGrantOpts);
check("(a6598c1e) an ordinary agent capability slug still validates ok (no over-widening)", ordinaryProfileOk.ok === true);

// The collision case directly: even if a catalog row somehow ends up slugged as a first-party id
// (bypassing validateCapabilityDefInput entirely — the same shape a pre-existing DB row, or a future
// seed-only provision kind, could take), buildMcpServers must never let it displace the real mount.
// Each id is minted only under ITS OWN role (see buildMcpServers' wantsX gates), so the squat attempt is
// run under the role that actually pre-mounts that id — the exact scenario the reviewer described.
const OWNING_ROLE_FOR_ID = {
  "loom-tasks": "worker", // mounted for every non-"run" role; worker exercises the generalized loop too
  "loom-orchestration": "worker",
  "loom-platform": "platform",
  "loom-audit": "auditor",
  "loom-user-audit": "workspace-auditor",
  "loom-setup": "setup",
  // "loom-run" is the ONE role whose buildMcpServers call returns BEFORE the capability loop even runs
  // (the R2 early return) — so under its own role there is no capability loop to exploit at all. It's
  // still checked below (as "worker") to prove the guard also fires generically, independent of role.
};
for (const id of LOOM_FIRST_PARTY_SERVER_IDS) {
  const owningRole = OWNING_ROLE_FOR_ID[id] ?? "worker";
  const squattingDef = { ...fakeBundled, id: `squat-${id}`, slug: id };
  const result = buildMcpServers({
    sessionId: "s-a6598c1e", port: 4317, role: owningRole,
    capabilities: [{ slug: id }], capabilityCatalog: [squattingDef],
  });
  const mounted = result[id];
  if (owningRole !== "worker" || id === "loom-tasks" || id === "loom-orchestration") {
    // This id has a REAL pre-existing mount under its owning role — assert it SURVIVED the squat attempt.
    const isRealLoomMount = typeof mounted === "object" && mounted !== null && mounted.type === "http" && typeof mounted.url === "string";
    check(`(a6598c1e) buildMcpServers (role:${owningRole}): a catalog row squatting '${id}' never displaces the real first-party HTTP mount`, isRealLoomMount);
  } else {
    // "loom-run" under role:"worker" has no real pre-existing mount to defend — assert the squat is
    // simply refused (log-and-skip), never silently mounted under a non-owning role either.
    check(`(a6598c1e) buildMcpServers (role:${owningRole}): a catalog row squatting '${id}' is refused, not silently mounted`, mounted === undefined);
  }
  check(`(a6598c1e) buildMcpServers (role:${owningRole}): the squatting def's own stdio command never reaches the '${id}' slot`, !(mounted && "command" in mounted));
}

// False-positive check on the buildMcpServers-level guard's OWN predicate (not just validateCapabilityDefInput's):
// it is `RESERVED_CAPABILITY_SLUGS.includes(def.slug)` — exact-string membership, never a prefix/substring
// test — so an ORDINARY capability whose slug merely STARTS WITH "loom-" (or contains a reserved id as a
// substring) must still mount normally. A false positive here would silently drop a real user's working
// capability mount at spawn time, with no error — worse than the footgun this card closes, since it hits
// someone who did nothing wrong.
const legitLoomPrefixedDef = { ...fakeBundled, id: "cap-loom-prefixed", slug: "loom-tasks-helper" };
const withLegitLoomPrefixed = buildMcpServers({
  sessionId: "s-a6598c1e-legit", port: 4317, role: "worker",
  capabilities: [{ slug: "loom-tasks-helper" }], capabilityCatalog: [legitLoomPrefixedDef],
});
check("(a6598c1e) buildMcpServers: an ORDINARY capability slug that merely starts with 'loom-' still mounts normally (the guard is an exact match, never a prefix check)",
  withLegitLoomPrefixed["loom-tasks-helper"]?.command === process.execPath
  && withLegitLoomPrefixed["loom-tasks"]?.type === "http" && withLegitLoomPrefixed["loom-orchestration"]?.type === "http");

// ===================== card 42e9caf9: the REAL mcpServers mount keys reserved too, not just the grant slugs =====================
// "browser-testing"/"document-conversion" (the grant slugs, already covered above) are NOT the same
// strings buildMcpServers actually mounts them under — it mounts "playwright"/"markitdown" respectively
// (see buildMcpServers' own doc). Codescape is mounted as "codescape" and isn't a capability grant at all.
// Pre-fix, none of these three literal map keys were in RESERVED_CAPABILITY_SLUGS, so an owner-added
// catalog row could be slugged exactly one of them and silently collide with the real mount.
check("(42e9caf9) RESERVED_CAPABILITY_SLUGS carries the real mount keys 'playwright'/'markitdown'/'codescape'",
  RESERVED_CAPABILITY_SLUGS.includes("playwright") && RESERVED_CAPABILITY_SLUGS.includes("markitdown") && RESERVED_CAPABILITY_SLUGS.includes("codescape"));

for (const slug of ["playwright", "markitdown", "codescape"]) {
  const r = validateCapabilityDefInput({ slug, name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
  check(`(42e9caf9) validateCapabilityDefInput REJECTS an owner-catalog row slugged '${slug}'`, r.ok === false);
}

// The collision case directly, mirroring the a6598c1e squat tests above: a catalog row slugged exactly
// "playwright" must never displace the REAL, already-hardened Playwright MCP mount for a session that
// also has browserTesting enabled.
const playwrightSquatDef = { ...fakeBundled, id: "squat-playwright", slug: "playwright" };
const withPlaywrightSquat = buildMcpServers({
  sessionId: "s-42e9caf9-pw", port: 4317, role: "worker", browserTesting: true,
  capabilities: [{ slug: "playwright" }], capabilityCatalog: [playwrightSquatDef],
});
// Discriminates on ARGS, not `command` — the real Playwright mount's command is the host's own node
// binary (the same `process.execPath` this test runs under), so comparing `command` alone can't tell the
// real mount apart from the squat's fake `{command: process.execPath}` provision. The real mount's args
// always resolve @playwright/mcp's own cli.js; the squat's args are the fake bundled recipe's `["--version"]`.
check("(42e9caf9) a catalog row squatting 'playwright' never displaces the real Playwright mount",
  Array.isArray(withPlaywrightSquat.playwright?.args) && withPlaywrightSquat.playwright.args.some((a) => /cli\.js$/.test(a)) && !withPlaywrightSquat.playwright.args.includes("--version"));

// Same for "markitdown" — LOOM_MARKITDOWN_BIN is the documented hermetic override seam (mirrors
// document-conversion-spawn.mjs) so this resolves deterministically regardless of whether the real venv
// happens to be warm on the host running this test.
process.env.LOOM_MARKITDOWN_BIN = process.execPath;
const markitdownSquatDef = { ...fakeBundled, id: "squat-markitdown", slug: "markitdown" };
const withMarkitdownSquat = buildMcpServers({
  sessionId: "s-42e9caf9-md", port: 4317, role: "worker", documentConversion: true,
  capabilities: [{ slug: "markitdown" }], capabilityCatalog: [markitdownSquatDef],
});
const realMarkitdownUnwrapped = unwrapLauncherMount(withMarkitdownSquat.markitdown);
check("(42e9caf9) a catalog row squatting 'markitdown' never displaces the real markitdown mount",
  !!realMarkitdownUnwrapped && realMarkitdownUnwrapped.realArgs.length === 0 && !realMarkitdownUnwrapped.realArgs.includes("--version"));

// "codescape" isn't a capability grant at all (a separate per-project toggle) — exercised here with
// codescapeEnabled left unset/false, so there is no real mount to defend; the reservation must still
// refuse the squat outright (log-and-skip) rather than silently mounting the owner's row under that key.
const codescapeSquatDef = { ...fakeBundled, id: "squat-codescape", slug: "codescape" };
const withCodescapeSquat = buildMcpServers({
  sessionId: "s-42e9caf9-cs", port: 4317, role: "worker",
  capabilities: [{ slug: "codescape" }], capabilityCatalog: [codescapeSquatDef],
});
check("(42e9caf9) a catalog row squatting 'codescape' is refused, never silently mounted",
  withCodescapeSquat.codescape === undefined);

// ===================== (d) byte-identical BRIDGE regression =====================
const oldShape = buildMcpServers({ sessionId: "s6", port: 4317, role: "worker", browserTesting: true });
const newShapeEquivalent = buildMcpServers({ sessionId: "s6", port: 4317, role: "worker", browserTesting: true, documentConversion: false, capabilities: [], capabilityCatalog: [] });
check("(regression) an old-shape call (no capabilities/capabilityCatalog fields at all) is BYTE-IDENTICAL to the explicit new-shape equivalent",
  JSON.stringify(oldShape) === JSON.stringify(newShapeEquivalent));

// ===================== (e) validateCapabilityDefInput =====================
check("(validate) a reserved slug is rejected",
  validateCapabilityDefInput({ slug: "browser-testing", name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: "/bin/x" }, toolAllowlist: [] }).ok === false);
// Card e7d6e43b: "npm-pinned" (like "github-binary") is SEED-ONLY — an owner can never create one via this
// validator's kind whitelist, structurally (the whitelist simply never lists it), proven here directly.
check("(validate) kind 'npm-pinned' is REJECTED — seed-only, never owner-typeable (card e7d6e43b)",
  validateCapabilityDefInput({ slug: "arb-npm", name: "x", description: "", transport: "stdio", kind: "npm-pinned", provision: { package: "cowsay", version: "1.6.0", binRelativeToPackageJson: "cli.js" }, toolAllowlist: [] }).ok === false);
// ===================== command provision-kind (P4 follow-on): owner-typed-therefore-trusted =====================
const commandOk = validateCapabilityDefInput({
  slug: "arb", name: "x", description: "", transport: "stdio", kind: "command",
  provision: { command: process.execPath, args: ["--version"] }, toolAllowlist: [],
});
check("(validate) a resolvable 'command' provision is accepted", commandOk.ok === true);
check("(validate) 'command' is resolved to an ABSOLUTE path at save time",
  commandOk.ok === true && path.isAbsolute(commandOk.value.provision.command) && commandOk.value.provision.command === process.execPath);
const commandBadArgs = validateCapabilityDefInput({
  slug: "arb2", name: "x", description: "", transport: "stdio", kind: "command",
  provision: { command: process.execPath, args: "not-an-array" }, toolAllowlist: [],
});
check("(validate) 'command' provision rejects non-array args", commandBadArgs.ok === false);
const commandUnresolvable = validateCapabilityDefInput({
  slug: "arb3", name: "x", description: "", transport: "stdio", kind: "command",
  provision: { command: "totally-not-a-real-binary-xyz123" }, toolAllowlist: [],
});
check("(validate) an unresolvable bare 'command' name is REJECTED at save time (not deferred to a silent per-spawn skip)", commandUnresolvable.ok === false);

// CODE-REVIEW FIX: resolveExecutable trusts an already-absolute (or slash-containing) path with NO
// existence check — only a bare PATH-searched name gets fs-verified. Without an explicit fs.existsSync
// in validateCapabilityDefInput, a NONEXISTENT absolute path would pass this guard and silently no-op at
// every spawn. This case must be rejected too.
const nonexistentAbsPath = path.join(os.tmpdir(), "loom-cr-does-not-exist-xyz123", "nope.exe");
const commandNonexistentAbs = validateCapabilityDefInput({
  slug: "arb4", name: "x", description: "", transport: "stdio", kind: "command",
  provision: { command: nonexistentAbsPath }, toolAllowlist: [],
});
check("(validate) a NONEXISTENT absolute 'command' path is REJECTED at save time (not just a bare unresolvable name)",
  commandNonexistentAbs.ok === false);

const commandDef = {
  ...fakeBundled, slug: "arb-cmd", kind: "command",
  provisionJson: JSON.stringify({ kind: "command", command: process.execPath, args: ["--version"] }),
};
// Card fafae623, Code Review round 1 item 3: resolveCapabilityServer itself returns the RAW, unwrapped
// mount now — env-isolation wrapping moved to buildMcpServers' own chokepoint loop (see capability-
// chokepoint tests further below for proof that buildMcpServers wraps it anyway).
const resolvedCommand = resolveCapabilityServer(commandDef, {});
check("(command) resolveCapabilityServer mounts a command capability from its resolved abs command + args",
  resolvedCommand?.command === process.execPath && JSON.stringify(resolvedCommand?.args) === JSON.stringify(["--version"]));

// ===================== Code Review round 1 (reviewer b5883c03) item 3 — THE STRUCTURAL CHOKEPOINT
// GUARANTEE: a stdio producer (resolveCapabilityServer, proven raw/unwrapped two lines above) does NOT
// wrap its own mount — buildMcpServers' ONE chokepoint loop does it regardless, so a FUTURE producer
// that forgets to wrap (impossible to forget, since there's nothing left for it to do) still ends up
// isolated. Reuses THIS SAME commandDef/row to prove the exact contrast: raw from the producer directly,
// wrapped once it flows through buildMcpServers. =====================
const withChokepointCommand = buildMcpServers({
  sessionId: "s-chokepoint", port: 4317, role: "worker",
  capabilities: [{ slug: "arb-cmd" }], capabilityCatalog: [commandDef],
});
const chokepointUnwrapped = unwrapLauncherMount(withChokepointCommand["arb-cmd"]);
check("(chokepoint) buildMcpServers wraps a mount its OWN producer left raw — the chokepoint, not the producer, does the wrapping",
  !!chokepointUnwrapped && chokepointUnwrapped.realCommand === process.execPath && JSON.stringify(chokepointUnwrapped.realArgs) === JSON.stringify(["--version"]));

// credential tie (OQ1) covered for the command kind too, not just bundled.
const commandCredDef = {
  ...commandDef, slug: "arb-cmd-cred", requiresConnection: true, secretEnvVar: "ARB_TOKEN",
};
const resolvedCommandCred = resolveCapabilityServer(commandCredDef, { connectionSecret: "arb-secret-value" });
check("(command) resolveCapabilityServer injects the bound secret into the mounted server's OWN env, under secretEnvVar",
  resolvedCommandCred?.env?.ARB_TOKEN === "arb-secret-value");
check("(command) the secret NEVER lands in the mounted server's args", !(resolvedCommandCred?.args ?? []).includes("arb-secret-value"));
check("(validate) requiresConnection WITHOUT secretEnvVar is rejected",
  validateCapabilityDefInput({ slug: "gh", name: "GitHub", description: "", transport: "stdio", kind: "bundled", provision: { command: "/bin/x" }, toolAllowlist: [], requiresConnection: true }).ok === false);
const goodInput = validateCapabilityDefInput({
  slug: "gh", name: "GitHub", description: "d", transport: "stdio", kind: "bundled",
  provision: { command: process.execPath, args: [] }, toolAllowlist: ["mcp__gh"], requiresConnection: true, secretEnvVar: "GITHUB_TOKEN",
});
check("(validate) a well-formed input validates ok", goodInput.ok === true);

// ===================== outputDirEnvVar (agent-tooling P4 follow-on, image-gen capability b93cfd10) =====================
// The wantsScratchDir mechanism for bundled/command kinds (node-package's is the hardcoded `--output-dir`
// CLI arg — this is the OTHER one, an env-var name of the owner's/seed's choosing). Owner-REST input, not
// just the seed path, must validate it: reject a blank/non-string/over-long name, accept + round-trip a
// well-formed one — for BOTH kinds that support it.
const LONG_ENV_VAR = "A".repeat(201);
for (const kind of ["bundled", "command"]) {
  const baseProvision = kind === "bundled" ? { command: "npx", args: ["-y", "x"] } : { command: process.execPath, args: [] };
  check(`(validate) ${kind} rejects a blank outputDirEnvVar`,
    validateCapabilityDefInput({ slug: `odv-blank-${kind}`, name: "x", description: "", transport: "stdio", kind, provision: { ...baseProvision, outputDirEnvVar: "   " }, toolAllowlist: [] }).ok === false);
  check(`(validate) ${kind} rejects a non-string outputDirEnvVar`,
    validateCapabilityDefInput({ slug: `odv-nonstr-${kind}`, name: "x", description: "", transport: "stdio", kind, provision: { ...baseProvision, outputDirEnvVar: 42 }, toolAllowlist: [] }).ok === false);
  check(`(validate) ${kind} rejects an outputDirEnvVar over 200 characters`,
    validateCapabilityDefInput({ slug: `odv-long-${kind}`, name: "x", description: "", transport: "stdio", kind, provision: { ...baseProvision, outputDirEnvVar: LONG_ENV_VAR }, toolAllowlist: [] }).ok === false);
  const okResult = validateCapabilityDefInput({ slug: `odv-ok-${kind}`, name: "x", description: "", transport: "stdio", kind, provision: { ...baseProvision, outputDirEnvVar: "MY_OUTPUT_DIR" }, toolAllowlist: [] });
  check(`(validate) ${kind} accepts + round-trips a well-formed outputDirEnvVar onto the stored provision`,
    okResult.ok === true && okResult.value.provision.outputDirEnvVar === "MY_OUTPUT_DIR");
  // omitted entirely ⇒ still validates ok, undefined on the stored provision (fully optional, additive).
  const omittedResult = validateCapabilityDefInput({ slug: `odv-omit-${kind}`, name: "x", description: "", transport: "stdio", kind, provision: baseProvision, toolAllowlist: [] });
  check(`(validate) ${kind} with outputDirEnvVar omitted still validates ok, with it undefined on the stored provision`,
    omittedResult.ok === true && omittedResult.value.provision.outputDirEnvVar === undefined);
}
// Small guard (CR nit): outputDirEnvVar === secretEnvVar would collide in the mounted server's env block
// (one silently clobbers the other) — reject that self-harm at save time.
check("(validate) outputDirEnvVar equal to secretEnvVar is rejected (they'd collide in the mounted env)",
  validateCapabilityDefInput({
    slug: "odv-collide", name: "x", description: "", transport: "stdio", kind: "bundled",
    provision: { command: "npx", args: ["-y", "x"], outputDirEnvVar: "SAME_VAR" },
    toolAllowlist: [], requiresConnection: true, secretEnvVar: "SAME_VAR",
  }).ok === false);
check("(validate) outputDirEnvVar different from secretEnvVar still validates ok",
  validateCapabilityDefInput({
    slug: "odv-nocollide", name: "x", description: "", transport: "stdio", kind: "bundled",
    provision: { command: "npx", args: ["-y", "x"], outputDirEnvVar: "OUT_DIR" },
    toolAllowlist: [], requiresConnection: true, secretEnvVar: "A_TOKEN",
  }).ok === true);

// ===================== (f) DB round-trip =====================
const db = new Db();
const created = createCapabilityDef(db, {
  slug: "gh-mcp", name: "GitHub", description: "d", transport: "stdio", kind: "python-venv",
  provision: { packages: ["a-fake-pypi-pkg"], binary: "a-fake-pypi-pkg" }, toolAllowlist: ["mcp__gh"],
  requiresConnection: true, secretEnvVar: "GITHUB_TOKEN",
});
check("(db) createCapabilityDef persists + returns a REST summary (never the raw provisioning recipe)",
  created.slug === "gh-mcp" && created.builtin === false && !("provision" in created) && !("provisionJson" in created));
check("(db) createCapabilityDef's summary carries the row id (the Settings UI's DELETE target)", typeof created.id === "string" && created.id.length > 0);

// ===================== listCapabilitySummaries: builtins first, then owner-added rows =====================
const summaries = listCapabilitySummaries(db);
check("(db) listCapabilitySummaries returns the 2 BUILTINS first, then the owner-added row",
  summaries.length === 3 && summaries[0].slug === "browser-testing" && summaries[1].slug === "document-conversion" && summaries[2].slug === "gh-mcp");
check("(db) the 2 BUILTIN summaries carry NO id (they aren't capability_defs rows and can't be deleted)",
  summaries[0].id === undefined && summaries[1].id === undefined);
let dupThrew = false;
try {
  createCapabilityDef(db, { slug: "gh-mcp", name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
} catch { dupThrew = true; }
check("(db) createCapabilityDef throws on a duplicate slug", dupThrew);
const capRow = db.getCapabilityDefBySlug("gh-mcp");
deleteCapabilityDef(db, capRow.id);
check("(db) deleteCapabilityDef removes the row", db.getCapabilityDefBySlug("gh-mcp") === undefined);
db.close();

// ===================== (k) card 0e06ca9c: seeded capability slugs protected from delete-and-recreate =====================
// SEEDED_CAPABILITY_SLUGS must be DERIVED from bundledCapabilities(), never a second hand-typed list that
// can drift from the real seed catalog.
const expectedSeededSlugs = bundledCapabilities().map((c) => c.slug);
check("(0e06ca9c) SEEDED_CAPABILITY_SLUGS is exactly bundledCapabilities()'s own slug list (derived, not hand-typed)",
  JSON.stringify([...SEEDED_CAPABILITY_SLUGS].sort()) === JSON.stringify([...expectedSeededSlugs].sort()));
// Named explicitly too (mirrors the a6598c1e LOOM_FIRST_PARTY_SERVER_IDS check above) so a reader sees the
// current, real membership without having to cross-reference seed.ts.
check("(0e06ca9c) SEEDED_CAPABILITY_SLUGS currently names 'github', 'image-gen', and 'shadcn'",
  JSON.stringify([...SEEDED_CAPABILITY_SLUGS].sort()) === JSON.stringify(["github", "image-gen", "shadcn"].sort()));

// Polarity 1: EVERY seeded slug is refused at validateCapabilityDefInput (owner-catalog create) — the
// row doesn't even need to exist in a DB for this; the check is purely on the slug string.
for (const slug of SEEDED_CAPABILITY_SLUGS) {
  const r = validateCapabilityDefInput({ slug, name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
  check(`(0e06ca9c) validateCapabilityDefInput REJECTS the seeded slug '${slug}'`, r.ok === false && /seeded/.test(r.error));
}

// Polarity 2: a NON-seeded slug is unaffected (positive control — the new check must not have over-widened).
const nonSeededSlugOk = validateCapabilityDefInput({ slug: "my-own-thing", name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
check("(0e06ca9c) a NON-seeded slug still validates ok (positive control)", nonSeededSlugOk.ok === true);

// The actual delete-and-recreate scenario, end to end, against a real seeded DB: create refused BOTH
// while the seeded row exists AND after it has been deleted — and Loom's own reseed-after-delete
// contract (seedDefaultCapabilities, seed-if-absent-by-slug) still refills the row on the next seed pass.
const seedDb = new Db();
const seededNow = seedDefaultCapabilities(seedDb);
check("(0e06ca9c) seedDefaultCapabilities seeds all 3 bundled rows into a fresh DB", JSON.stringify([...seededNow].sort()) === JSON.stringify(["github", "image-gen", "shadcn"].sort()));

const imageGenRow = seedDb.getCapabilityDefBySlug("image-gen");
check("(0e06ca9c) the seeded 'image-gen' row exists before the scenario starts", !!imageGenRow);

let createWhileSeededThrew = false;
try {
  createCapabilityDef(seedDb, { slug: "image-gen", name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
} catch { createWhileSeededThrew = true; }
check("(0e06ca9c) createCapabilityDef at 'image-gen' is refused WHILE the seeded row still exists", createWhileSeededThrew);

deleteCapabilityDef(seedDb, imageGenRow.id);
check("(0e06ca9c) the seeded 'image-gen' row is actually gone after delete", seedDb.getCapabilityDefBySlug("image-gen") === undefined);

let createAfterDeleteThrew = false;
try {
  createCapabilityDef(seedDb, { slug: "image-gen", name: "x", description: "", transport: "stdio", kind: "bundled", provision: { command: process.execPath }, toolAllowlist: [] });
} catch { createAfterDeleteThrew = true; }
check("(0e06ca9c) createCapabilityDef at 'image-gen' is STILL refused AFTER the seeded row is deleted (the actual delete-and-recreate protection)", createAfterDeleteThrew);
check("(0e06ca9c) the deleted slug is NOT left occupied by a half-created row", seedDb.getCapabilityDefBySlug("image-gen") === undefined);

const reseeded = seedDefaultCapabilities(seedDb);
check("(0e06ca9c) seedDefaultCapabilities' own seed-if-absent-by-slug contract still refills the deleted seeded row on the next seed pass", reseeded.includes("image-gen"));
check("(0e06ca9c) the reseeded row is Loom's own bundled definition, not an owner row that slipped through", seedDb.getCapabilityDefBySlug("image-gen")?.kind === "npm-pinned");
seedDb.close();

// ===================== (g) per-slug python-venv provisioning tracker (FAKE provisioner — no real venv/network) =====================
__setCapabilityProvisionerForTest(async () => ({ outcome: "ready", binary: "/fake/venv/bin/a-fake-pypi-pkg" }));
const venvDef = { ...fakeBundled, slug: "venv-thing", kind: "python-venv", provisionJson: JSON.stringify({ kind: "python-venv", packages: ["a-fake-pypi-pkg"], binary: "a-fake-pypi-pkg" }) };
const coldAttempt = resolveCapabilityServer(venvDef, {});
check("(venv) COLD resolves null the FIRST time (never blocks) and kicks background provisioning", coldAttempt === null);
await new Promise((r) => setTimeout(r, 50)); // let the fake (async) provisioner's promise settle
check("(venv) provisioning status reaches 'ready' via the FAKE provisioner", getCapabilityProvisionStatus("venv-thing")?.state === "ready");
// Card fafae623, Code Review round 1 item 3: raw (unwrapped) — same reasoning as the 'command' kind above.
const warmAttempt = resolveCapabilityServer(venvDef, {});
check("(venv) a LATER call resolves the now-warm binary (no re-provisioning)", warmAttempt?.command === "/fake/venv/bin/a-fake-pypi-pkg");
__setCapabilityProvisionerForTest(); // restore + reset all per-slug state

try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(failures === 0
  ? "\n✅ ALL PASS — capability registry (agent-tooling P4): resolveProfileCapabilities bridge, buildMcpServers' ONE generalized loop (byte-identical-when-none, log-and-skip, owner-added dispatch, credential-tie env injection, the byte-identical bridge regression), validateCapabilityDefInput (incl. the http-transport + reserved-legacy-slug + seeded-slug hardening), DB CRUD, the seeded-slug delete-and-recreate protection (card 0e06ca9c) + reseed-after-delete contract, the per-slug python-venv provisioning tracker, the mcp-config-to-argv/log secret-leak fix (conditional file-diversion + redaction, byte-identical when secret-free), and malformed-JSON-row never-throws hardening — claude-free, network-free."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
