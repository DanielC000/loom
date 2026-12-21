// Hermetic unit test for lib/inboundWebhooks.ts, the pure half of Settings → Inbound webhooks (card
// ce4b3b31): the create form's validation, the secret generator, the URL and the create body.
//
// The validation MIRRORS the daemon (packages/daemon/src/webhooks/store.ts `validateWebhookEndpointInput`
// and gateway/server.ts's mode↔target check). The web package cannot import the daemon, so the bounds are
// asserted here as literals read from that source: name ≤ 200, secret ≤ 8192, both trimmed and non-blank.
// If the daemon changes a bound this file goes stale silently; the e2e spec
// (e2e/inbound-webhooks.spec.ts) drives the real daemon and is what catches drift.
//
// Run: node --experimental-strip-types packages/web/test/inbound-webhooks.mjs
import assert from "node:assert/strict";
import {
  WEBHOOK_NAME_MAX, WEBHOOK_SECRET_MAX,
  defaultSecretSource, emptyWebhookDraft, generateWebhookSecret, validateWebhookDraft, webhookCreateBody, webhookUrl,
} from "../src/lib/inboundWebhooks.ts";

const draft = (over = {}) => ({ ...emptyWebhookDraft(), name: "Game server", targetSessionId: "sess-1", ...over });

// §1 bounds pinned to the daemon's literals.
assert.equal(WEBHOOK_NAME_MAX, 200);
assert.equal(WEBHOOK_SECRET_MAX, 8192);

// §2 a complete wake draft with a generated secret is valid.
assert.deepEqual(validateWebhookDraft(draft()), {});

// §3 name: blank, whitespace-only, over the cap; exactly the cap passes.
assert.ok(validateWebhookDraft(draft({ name: "" })).name);
assert.ok(validateWebhookDraft(draft({ name: "   " })).name);
assert.ok(validateWebhookDraft(draft({ name: "x".repeat(201) })).name);
assert.equal(validateWebhookDraft(draft({ name: "x".repeat(200) })).name, undefined);
// The daemon trims before it stores, so surrounding whitespace never counts against the cap.
assert.equal(validateWebhookDraft(draft({ name: `  ${"x".repeat(200)}  ` })).name, undefined);

// §4 mode↔target coherence: wake needs a session, spawn needs an agent, and the OTHER side is irrelevant.
assert.ok(validateWebhookDraft(draft({ targetSessionId: "" })).target);
assert.ok(validateWebhookDraft(draft({ mode: "spawn", targetSessionId: "sess-1", agentId: "" })).target);
assert.deepEqual(validateWebhookDraft(draft({ mode: "spawn", targetSessionId: "", agentId: "agent-1" })), {});
assert.match(validateWebhookDraft(draft({ targetSessionId: "" })).target, /session/i);
assert.match(validateWebhookDraft(draft({ mode: "spawn", agentId: "" })).target, /agent/i);

// §5 pasted secret: blank, whitespace-only, over the cap; exactly the cap passes.
assert.ok(validateWebhookDraft(draft({ secretSource: "paste", pastedSecret: "" })).secret);
assert.ok(validateWebhookDraft(draft({ secretSource: "paste", pastedSecret: " \t " })).secret);
assert.ok(validateWebhookDraft(draft({ secretSource: "paste", pastedSecret: "s".repeat(8193) })).secret);
assert.equal(validateWebhookDraft(draft({ secretSource: "paste", pastedSecret: "s".repeat(8192) })).secret, undefined);
// A generated secret never reads the paste box, even when it holds junk.
assert.equal(validateWebhookDraft(draft({ secretSource: "generate", pastedSecret: "" })).secret, undefined);

// §6 Stripe issues its own secret: generate is refused, and a paste must look like Stripe's.
assert.equal(defaultSecretSource("stripe"), "paste");
for (const t of ["generic", "github", "standard"]) assert.equal(defaultSecretSource(t), "generate");
assert.ok(validateWebhookDraft(draft({ sourceType: "stripe", secretSource: "generate" })).secret);
assert.ok(validateWebhookDraft(draft({ sourceType: "stripe", secretSource: "paste", pastedSecret: "abc" })).secret);
assert.equal(validateWebhookDraft(draft({ sourceType: "stripe", secretSource: "paste", pastedSecret: "whsec_abc" })).secret, undefined);

// §7 every failing field is reported at once, not one at a time.
assert.deepEqual(
  Object.keys(validateWebhookDraft(draft({ name: "", targetSessionId: "", secretSource: "paste", pastedSecret: "" }))).sort(),
  ["name", "secret", "target"],
);

// §8 the generator: 256 bits from the injected source, hex for the HMAC-key schemes, whsec_<base64> for
// Standard Webhooks (the daemon strips that prefix and base64-decodes the rest).
const fixed = (n) => { assert.equal(n, 32); return Uint8Array.from({ length: n }, (_, i) => i); };
const hex = generateWebhookSecret("generic", fixed);
assert.equal(hex, Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join(""));
assert.equal(generateWebhookSecret("github", fixed), hex);
const std = generateWebhookSecret("standard", fixed);
assert.ok(std.startsWith("whsec_"));
assert.deepEqual([...Buffer.from(std.slice(6), "base64")], [...fixed(32)]);
// The default source is the real CSPRNG: two calls differ and are the right shape.
const a = generateWebhookSecret("generic");
const b = generateWebhookSecret("generic");
assert.match(a, /^[0-9a-f]{64}$/);
assert.notEqual(a, b);

// §9 URL: one slash between origin and path whatever the origin ends with, and the path is encoded.
assert.equal(webhookUrl("http://127.0.0.1:4317", "abc_-1"), "http://127.0.0.1:4317/hooks/abc_-1");
assert.equal(webhookUrl("http://127.0.0.1:4317/", "abc"), "http://127.0.0.1:4317/hooks/abc");
assert.equal(webhookUrl("http://h", "a/b"), "http://h/hooks/a%2Fb");

// §10 create body: trimmed, and only the ACTIVE mode's target is sent.
assert.deepEqual(webhookCreateBody(draft({ name: "  Game  ", agentId: "agent-1" }), "  s3cret "), {
  name: "Game", sourceType: "generic", secret: "s3cret", mode: "wake", targetSessionId: "sess-1",
});
assert.deepEqual(webhookCreateBody(draft({ mode: "spawn", agentId: "agent-1" }), "s"), {
  name: "Game server", sourceType: "generic", secret: "s", mode: "spawn", agentId: "agent-1",
});

console.log("inbound-webhooks: all assertions passed");
