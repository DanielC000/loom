// Hermetic unit test for lib/mailAccessEqual.ts — the Profiles editor's `mailAccess` comparer (card 20eee6b2).
// A row update that changes ONLY the `send` grant (a revoke, a narrowing, null <-> send-only) must read as a
// change, or useFormSync keeps the stale local `send` and PATCHes it back, resurrecting a revoked grant.
// It also drives the real reconcile (lib/formSync.ts) with that comparer to prove the row is ADOPTED.
// Scope: the comparer + reconcile algebra; the wiring into ProfileEditor is not exercised here.
// Run: node --experimental-strip-types packages/web/test/mail-access-equal.mjs
import assert from "node:assert/strict";
import { mailAccessEqual } from "../src/lib/mailAccessEqual.ts";
import { reconcileSeed } from "../src/lib/formSync.ts";

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log(`ok   ${name}`); };

const F = [{ account: "a1", path: "INBOX" }];
const send = (over = {}) => ({ connectionId: "c1", mode: "send", recipients: { addresses: ["a@x.test"], domains: ["corp.test"] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5, ...over });

check("identical values are equal, folder order is irrelevant", () => {
  const two = [{ account: "a1", path: "INBOX" }, { account: "a1", path: "Sent" }];
  assert.ok(mailAccessEqual({ folders: two }, { folders: [...two].reverse() }));
});
check("null equals {folders: []} when there is no send grant", () => {
  assert.ok(mailAccessEqual(null, { folders: [] }));
  assert.ok(mailAccessEqual(undefined, null));
});
check("null is NOT equal to a send-only value", () => {
  assert.equal(mailAccessEqual(null, { folders: [], send: send() }), false);
  assert.equal(mailAccessEqual({ folders: [], send: send() }, null), false);
});
check("a send-only change (revoke) is a change", () => {
  assert.equal(mailAccessEqual({ folders: F, send: send() }, { folders: F }), false);
});
check("a send-only narrowing (cap, recipients, mode) is a change", () => {
  assert.equal(mailAccessEqual({ folders: F, send: send() }, { folders: F, send: send({ maxPerHour: 1 }) }), false);
  assert.equal(mailAccessEqual({ folders: F, send: send() }, { folders: F, send: send({ recipients: { addresses: [], domains: ["corp.test"] } }) }), false);
  assert.equal(mailAccessEqual({ folders: F, send: send() }, { folders: F, send: send({ mode: "draft" }) }), false);
});
check("key order and recipient list order are not a change", () => {
  const a = send();
  const b = { maxRecipientsPerMail: 5, maxPerHourProfile: 30, maxPerHour: 10, recipients: { domains: ["corp.test"], addresses: ["a@x.test"] }, mode: "send", connectionId: "c1" };
  assert.ok(mailAccessEqual({ folders: F, send: a }, { folders: F, send: b }));
});
check("a folder change is still a change", () => {
  assert.equal(mailAccessEqual({ folders: F }, { folders: [] }), false);
});

// The reconcile: seed holds a send grant, the user has not touched the field, the server row drops/narrows it.
const eq = { mailAccess: mailAccessEqual };
const reconcile = (seed, local, row) => reconcileSeed({ mailAccess: seed }, { mailAccess: local }, { mailAccess: row }, eq);
check("a row that revokes only `send` is ADOPTED over an untouched local value", () => {
  const seed = { folders: F, send: send() };
  const r = reconcile(seed, seed, { folders: F });
  assert.deepEqual(r.adopted, ["mailAccess"]);
  assert.deepEqual(r.values.mailAccess, { folders: F });
});
check("null -> send-only and send-only -> null rows are adopted", () => {
  assert.deepEqual(reconcile(null, null, { folders: [], send: send() }).adopted, ["mailAccess"]);
  assert.deepEqual(reconcile({ folders: [], send: send() }, { folders: [], send: send() }, null).adopted, ["mailAccess"]);
});
check("a narrowed send is adopted", () => {
  const seed = { folders: F, send: send() };
  const r = reconcile(seed, seed, { folders: F, send: send({ maxPerHour: 1 }) });
  assert.deepEqual(r.adopted, ["mailAccess"]);
  assert.equal(r.values.mailAccess.send.maxPerHour, 1);
});

console.log(`\n${pass} checks passed`);
