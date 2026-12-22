// Hermetic unit test for lib/profileGrantReach.ts — the pre-save gate behind card 3c4e0df6 (the Profiles
// editor confirms a human-only grant's blast radius before it takes effect).
//
// ⚠️ SCOPE, stated up front: this covers the PLANNER and the two grant-slice ADAPTERS it is fed, nothing
// else. The defect class this gate exists to avoid is a caller sampling an unresolved query as if it were
// an empty answer, and a pure test structurally cannot see WHEN its caller samples state (the 654869e2
// lesson) — it supplies the inputs itself. The WIRING — that Profiles.tsx actually passes
// `isSuccess ? data : null` and not `data ?? []` — is proved by packages/web/e2e/profile-grant-reach.spec.ts,
// which ABORTS the agents request against a real daemon. Neither test substitutes for the other.
//
// The adapter half (card 6eb31db4) is here for a reason the §ADAPTERS block below states: a key pinned to
// a constant in `grantFieldsOfValues` reads as "nothing granted" forever, which the planner cannot see
// because the pin happens one layer above it.
//
// The web package has no test runner, so this is a self-contained node script importing the pure module
// directly (only `import type` is stripped), mirroring test/form-sync.mjs. Run it with:
//   node --experimental-strip-types packages/web/test/profile-grant-reach.mjs
import assert from "node:assert/strict";
import { AGENT_FORBIDDEN_PROFILE_KEYS, addedProfileGrants } from "@loom/shared";
import {
  planGrantSave, grantKeyList, GRANT_REACH_UNKNOWN,
  grantFieldsOfProfile, grantFieldsOfValues, parseAllowDelta,
} from "../src/lib/profileGrantReach.ts";

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log(`ok   ${name}`); };

// `role`/`restrictedTools` join the widening slice (card be447b3f) — BARE carries the "widens nothing"
// baseline for both, same posture as the original seven grant keys.
const BARE = { allowDelta: [], role: null, restrictedTools: false };
const fields = (over = {}) => ({ ...BARE, ...over });

const AGENTS = [
  { id: "a1", name: "Dev", projectId: "p1", projectName: "Alpha", profileId: "rig" },
  { id: "a2", name: "QA", projectId: "p2", projectName: "Beta", profileId: "rig" },
  { id: "a3", name: "Elsewhere", projectId: "p1", projectName: "Alpha", profileId: "other-rig" },
];

check("a grant-free edit plans a plain save, with no prompt", () => {
  const plan = planGrantSave(fields({ vaultWrite: true }), fields({ vaultWrite: true }), "rig", AGENTS);
  assert.equal(plan.kind, "save");
});

check("adding a grant with agents bound plans a confirm naming them", () => {
  const plan = planGrantSave(fields(), fields({ vaultWrite: true }), "rig", AGENTS);
  assert.equal(plan.kind, "confirm");
  assert.deepEqual(plan.addedKeys, ["vaultWrite"]);
  assert.equal(plan.agentCount, 2);
  assert.deepEqual(plan.agents.map((a) => `${a.projectName}/${a.name}`), ["Alpha/Dev", "Beta/QA"]);
});

check("an agent bound to a DIFFERENT profile is never counted", () => {
  const plan = planGrantSave(fields(), fields({ vaultWrite: true }), "rig", AGENTS);
  assert.ok(!plan.agents.some((a) => a.id === "a3"));
});

check("adding a grant with NOBODY bound plans a plain save — there is no blast radius to show", () => {
  // The daemon still files its event in this case; the UI simply has nothing worth interrupting for.
  const plan = planGrantSave(fields(), fields({ vaultWrite: true }), "unbound-rig", AGENTS);
  assert.equal(plan.kind, "save");
});

check("a genuinely empty install (loaded, zero agents) is a save, not an unknown", () => {
  // The whole point of the null/[] split: [] is a real answer and must not read as "could not load".
  const plan = planGrantSave(fields(), fields({ vaultWrite: true }), "rig", []);
  assert.equal(plan.kind, "save");
});

check("FAIL-CLOSED: an UNLOADED agent list still confirms, and never claims zero", () => {
  const plan = planGrantSave(fields(), fields({ vaultWrite: true }), "rig", null);
  assert.equal(plan.kind, "confirm-unknown");
  assert.deepEqual(plan.addedKeys, ["vaultWrite"]);
  // There must be no agent count anywhere on this plan — a "0 agents" reading is exactly the silent
  // fail-open this gate exists to prevent.
  assert.equal(plan.agentCount, undefined);
  assert.equal(plan.agents, undefined);
});

// Card 586a0efe — the SAME unloaded list, split by WHY it is unloaded. Both halves fail closed (nothing
// is written while the reach is unknown); they differ only in what the human is told and whether the save
// is held for a retry. The default-false 5th arg is itself a safety property: a caller that forgets it
// lands on the error confirm, never on a silent save.
check("STILL LOADING: an in-flight agent list HOLDS the save instead of claiming it could not load", () => {
  const plan = planGrantSave(fields(), fields({ vaultWrite: true }), "rig", null, true);
  assert.equal(plan.kind, "wait");
  assert.deepEqual(plan.addedKeys, ["vaultWrite"]);
  // Same fail-closed shape as confirm-unknown: no count, no agents, nothing that could read as "0 agents".
  assert.equal(plan.agentCount, undefined);
  assert.equal(plan.agents, undefined);
});

check("the loading flag DEFAULTS false, so an un-updated caller still gets the error confirm", () => {
  // The 4-arg call is every pre-586a0efe caller. It must not silently become a hold (which would hide a
  // real outage behind "checking…"), and it must certainly not become a save.
  assert.equal(planGrantSave(fields(), fields({ vaultWrite: true }), "rig", null).kind, "confirm-unknown");
  assert.equal(planGrantSave(fields(), fields({ vaultWrite: true }), "rig", null, false).kind, "confirm-unknown");
});

check("a RESOLVED list ignores a stale loading flag — a real answer outranks it", () => {
  // The flag is sampled from a live query, so it can lag the data by a render. A loaded list is an answer:
  // holding on it would strand the save with nothing left to wait for.
  assert.equal(planGrantSave(fields(), fields({ vaultWrite: true }), "rig", AGENTS, true).kind, "confirm");
  assert.equal(planGrantSave(fields(), fields({ vaultWrite: true }), "rig", [], true).kind, "save");
});

check("a LOADING list does not hold a save that widens nothing", () => {
  // The mirror of the confirm-unknown case below, and the reason `wait` lives in the planner rather than
  // in the caller: a rename must still land immediately while the agents list is in flight, or every
  // unrelated profile edit waits on a cross-project query it has no stake in.
  assert.equal(planGrantSave(fields({ vaultWrite: true }), fields({ vaultWrite: true }), "rig", null, true).kind, "save");
  assert.equal(planGrantSave(fields({ vaultWrite: true }), fields(), "rig", null, true).kind, "save");
});

check("an unloaded list does NOT invent a prompt when no grant is being added", () => {
  // Fail-closed applies to the REACH, not to the grant test itself — a rename must still save cleanly
  // even while the agents query is down, or an outage blocks every unrelated profile edit.
  const plan = planGrantSave(fields({ vaultWrite: true }), fields({ vaultWrite: true }), "rig", null);
  assert.equal(plan.kind, "save");
});

check("a grant being REMOVED is not a grant, loaded or not", () => {
  assert.equal(planGrantSave(fields({ vaultWrite: true }), fields(), "rig", AGENTS).kind, "save");
  assert.equal(planGrantSave(fields({ vaultWrite: true }), fields(), "rig", null).kind, "save");
});

// @decision afe1bc90 — the "SECOND connection still confirms" case is retired (connections are an agent
// field now); the same value-level lesson is pinned on a field the profile still owns: a SECOND allowDelta entry.
check("a SECOND allowDelta entry on a profile that already had one still confirms", () => {
  const plan = planGrantSave(fields({ allowDelta: ["Read(*)"] }), fields({ allowDelta: ["Read(*)", "Bash(ls)"] }), "rig", AGENTS);
  assert.equal(plan.kind, "confirm");
  assert.deepEqual(plan.addedKeys, ["allowDelta"]);
});

check("a stale profile-shaped connections change plans a plain save (retired field, not a profile grant)", () => {
  const plan = planGrantSave(fields({ connections: [] }), fields({ connections: ["c1", "c2"] }), "rig", AGENTS);
  assert.equal(plan.kind, "save");
});

check("grantKeyList reads as prose for one, two and three keys", () => {
  assert.equal(grantKeyList(["vaultWrite"]), "vault write");
  assert.equal(grantKeyList(["harness", "vaultWrite"]), "harness (which CLI binary spawns) and vault write");
  assert.equal(
    grantKeyList(["browserTesting", "documentConversion", "vaultWrite"]),
    "browser testing, document conversion and vault write",
  );
  assert.equal(grantKeyList([]), "");
});

check("the unknown-reach copy says it could not load, never that nobody is bound", () => {
  assert.match(GRANT_REACH_UNKNOWN, /could not load/i);
  assert.doesNotMatch(GRANT_REACH_UNKNOWN, /\b(no|zero|0)\s+agents?\b/i);
});

// ── §ADAPTERS — the two projections the planner is fed (card 6eb31db4) ──────────────────────────────
//
// The planner above is only as good as the slices handed to it, and `grantFieldsOfValues` is where a
// FAIL-OPEN hides: `vaultWrite` used to be pinned `false` there (honestly, while no control exposed it),
// so once card 6eb31db4 shipped the toggle a ticked box would have reported `false`, `addedProfileGrants`
// would have seen no added grant, and the save would have landed with no confirm at all. Every check
// below is about one property — the adapter reports the LIVE field, never a constant.

/** The editor's full ProfileFields record — a superset of ProfileGrantFormValues, as the real call site
 *  passes. Everything off/empty, so each check turns exactly one thing on. */
const FORM = {
  name: "Rig", role: "", description: "", icon: "", model: "",
  allowText: "", connections: [], capabilities: [], vaultWrite: false,
  harness: "claude", browserTesting: false, documentConversion: false,
  restrictedTools: false, noCommit: false, skills: [], codexProvider: null, mailAccess: null,
};
const form = (over = {}) => ({ ...FORM, ...over });

check("ADAPTER: grantFieldsOfValues reports the LIVE vaultWrite, not a pinned constant", () => {
  // The regression this card fixed, asserted at the layer that carried it.
  assert.equal(grantFieldsOfValues(form({ vaultWrite: true })).vaultWrite, true);
  assert.equal(grantFieldsOfValues(form()).vaultWrite, false);
});

check("ADAPTER: a vaultWrite false→true flip is an ADDED grant end to end", () => {
  // The whole chain the toggle depends on: stored row → baseline slice, form → after slice, planner.
  const stored = { connections: [], capabilities: [], allowDelta: [], vaultWrite: false };
  const plan = planGrantSave(
    grantFieldsOfProfile(stored),
    grantFieldsOfValues(form({ vaultWrite: true })),
    "rig",
    AGENTS,
  );
  assert.equal(plan.kind, "confirm");
  assert.deepEqual(plan.addedKeys, ["vaultWrite"]);
  assert.equal(plan.agentCount, 2);
});

check("ADAPTER: turning vaultWrite OFF again is not a grant", () => {
  const stored = { connections: [], capabilities: [], allowDelta: [], vaultWrite: true };
  const plan = planGrantSave(grantFieldsOfProfile(stored), grantFieldsOfValues(form()), "rig", AGENTS);
  assert.equal(plan.kind, "save");
});

check("ADAPTER: NO grant key is pinned — each one alone is detected as added", () => {
  // The generalisation of the vaultWrite pin, so the next key added cannot repeat it: for every member of
  // AGENT_FORBIDDEN_PROFILE_KEYS, flipping ONLY that field in the FORM must make the adapter pair report
  // exactly that key. A constant anywhere in grantFieldsOfValues fails here rather than in production.
  const FLIP = {
    vaultWrite: { vaultWrite: true },
    harness: { harness: "codex" },
    browserTesting: { browserTesting: true },
    documentConversion: { documentConversion: true },
    allowDelta: { allowText: "Read(*)" },
    codexProvider: { codexProvider: { id: "ollama" } }, // card 2ef54430
    mailAccess: { mailAccess: { folders: [{ account: "imap:a@b.example.test", path: "INBOX" }] } }, // card dd0f334b
  };
  // Positive control on the loop itself: a missing key would silently test fewer fields than it claims.
  assert.deepEqual(Object.keys(FLIP).sort(), [...AGENT_FORBIDDEN_PROFILE_KEYS].sort());
  const baseline = grantFieldsOfValues(form());
  for (const key of AGENT_FORBIDDEN_PROFILE_KEYS) {
    const after = grantFieldsOfValues(form(FLIP[key]));
    assert.deepEqual(addedProfileGrants(baseline, after), [key], `flipping ${key} alone must add ${key}`);
  }
});

check("a mail SEND widening (card 28d28ae5) plans a confirm through the adapters; a narrowing plans a plain save", () => {
  const folders = [{ account: "imap:a@b.example.test", path: "INBOX" }];
  const send = { connectionId: "c1", mode: "draft", recipients: { addresses: [], domains: ["example.com"] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5 };
  const stored = grantFieldsOfProfile({ ...form(), allowDelta: [], role: null, id: "rig", mailAccess: { folders, send } });
  const widen = (over) => planGrantSave(stored, grantFieldsOfValues(form({ mailAccess: { folders, send: { ...send, ...over } } })), "rig", AGENTS, true);
  for (const over of [{ mode: "send" }, { anyRecipient: true }, { connectionId: "c2" }, { maxPerHour: 11 }, { recipients: { addresses: ["x@y.test"], domains: ["example.com"] } }]) {
    const plan = widen(over);
    assert.equal(plan.kind, "confirm", JSON.stringify(over));
    assert.deepEqual(plan.addedKeys, ["mailAccess"]);
  }
  assert.equal(widen({}).kind, "save");
  assert.equal(widen({ maxPerHour: 9 }).kind, "save");
  assert.equal(planGrantSave(stored, grantFieldsOfValues(form({ mailAccess: { folders } })), "rig", AGENTS, true).kind, "save");
});

check("ADAPTER: allowText is PARSED, so a whitespace-only edit grants nothing", () => {
  const before = grantFieldsOfValues(form({ allowText: "Read(*)\nBash(pnpm *)" }));
  const after = grantFieldsOfValues(form({ allowText: "  Read(*)  \n\n  Bash(pnpm *)\n" }));
  assert.deepEqual(after.allowDelta, ["Read(*)", "Bash(pnpm *)"]);
  assert.deepEqual(addedProfileGrants(before, after), []);
  assert.deepEqual(parseAllowDelta(""), []);
});

check("ADAPTER: grantFieldsOfProfile narrows to the widening keys and drops computed state", () => {
  // A whole ProfileSummary carries bundled/customized/updateAvailable; none of it is any part of a grant.
  const slice = grantFieldsOfProfile({
    allowDelta: ["Read(*)"], vaultWrite: true,
    harness: "codex", browserTesting: false, documentConversion: true,
    role: "worker", restrictedTools: false,
    name: "Rig", bundled: true, customized: true, updateAvailable: true,
  });
  assert.deepEqual(Object.keys(slice).sort(), [...AGENT_FORBIDDEN_PROFILE_KEYS, "role", "restrictedTools"].sort());
  assert.equal(slice.vaultWrite, true);
  assert.equal(slice.role, "worker");
});

// ── §be447b3f — role change + restrictedTools relaxing join the SAME widening computation ──────────────
//
// Neither is a human-only grant key (both stay agent-writable, @decision 8c27ae8e) — this is the
// reach/audit VISIBILITY layer on top, same mechanism as the §ADAPTERS block above, extended to two more
// keys. Mirrors that block's shape: a positive control (the widening direction fires), a negative control
// (the narrowing direction does not), and the end-to-end planner chain.

check("role: ANY change is a widening — not only an 'escalating' one", () => {
  const up = planGrantSave(fields({ role: "worker" }), fields({ role: "manager" }), "rig", AGENTS);
  assert.equal(up.kind, "confirm");
  assert.deepEqual(up.addedKeys, ["role"]);
  assert.deepEqual(up.roleChange, { from: "worker", to: "manager" });

  // The computation does not judge direction — a "narrowing" role change is reported identically.
  const down = planGrantSave(fields({ role: "manager" }), fields({ role: "worker" }), "rig", AGENTS);
  assert.equal(down.kind, "confirm");
  assert.deepEqual(down.addedKeys, ["role"]);
  assert.deepEqual(down.roleChange, { from: "manager", to: "worker" });
});

check("role: NEGATIVE CONTROL — an unchanged role, including null<->'' normalization, widens nothing", () => {
  assert.equal(planGrantSave(fields({ role: "worker" }), fields({ role: "worker" }), "rig", AGENTS).kind, "save");
  // grantFieldsOfValues normalizes the editor's "" to null — a never-set role stays a non-change.
  assert.equal(grantFieldsOfValues({ ...FORM, role: "" }).role, null);
  assert.equal(planGrantSave(fields({ role: null }), fields({ role: null }), "rig", AGENTS).kind, "save");
});

check("restrictedTools: true->false (removing the restriction) is a widening", () => {
  const plan = planGrantSave(fields({ restrictedTools: true }), fields({ restrictedTools: false }), "rig", AGENTS);
  assert.equal(plan.kind, "confirm");
  assert.deepEqual(plan.addedKeys, ["restrictedTools"]);
  assert.equal(plan.roleChange, undefined); // no role key, so no roleChange on the plan
});

check("restrictedTools: NEGATIVE CONTROL — false->true (ADDING the restriction) is a narrowing, not reported", () => {
  const plan = planGrantSave(fields({ restrictedTools: false }), fields({ restrictedTools: true }), "rig", AGENTS);
  assert.equal(plan.kind, "save");
});

check("role + restrictedTools: both widening at once are reported together, in the fixed order", () => {
  const plan = planGrantSave(
    fields({ role: "worker", restrictedTools: true }),
    fields({ role: "manager", restrictedTools: false }),
    "rig", AGENTS,
  );
  assert.equal(plan.kind, "confirm");
  assert.deepEqual(plan.addedKeys, ["role", "restrictedTools"]);
  assert.deepEqual(plan.roleChange, { from: "worker", to: "manager" });
});

check("grantKeyList reads role/restrictedTools as prose too", () => {
  assert.equal(grantKeyList(["role"]), "a role change");
  assert.equal(grantKeyList(["role", "restrictedTools"]), "a role change and unrestricted tool access");
});

check("ADAPTER: a role/restrictedTools flip is detected end to end, through grantFieldsOfProfile + grantFieldsOfValues", () => {
  const stored = { connections: [], capabilities: [], allowDelta: [], role: "worker", restrictedTools: true };
  const plan = planGrantSave(
    grantFieldsOfProfile(stored),
    grantFieldsOfValues(form({ role: "manager", restrictedTools: false })),
    "rig",
    AGENTS,
  );
  assert.equal(plan.kind, "confirm");
  assert.deepEqual(plan.addedKeys, ["role", "restrictedTools"]);
  assert.deepEqual(plan.roleChange, { from: "worker", to: "manager" });
  assert.equal(plan.agentCount, 2);
});

console.log(`\n${pass} check(s) passed`);
