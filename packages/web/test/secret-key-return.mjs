// Hermetic unit test for card 832463ae: which line the shell banner shows once the secret key FILE is back
// (`lib/secretKeyReturn.ts`). The rule under test: "read again" is claimed only for rows the daemon actually
// opened under the current key (`reenter` false), never on the file's presence alone. In particular, when
// nothing reenterable is stored (only revoked/superseded history), no decrypt was checked, so the line makes
// no read-again claim at all. The banner's wiring to this function is proved by
// e2e/settings-secret-key.spec.ts (the restored and wrong-key variants).
//   node --experimental-strip-types packages/web/test/secret-key-return.mjs
import assert from "node:assert/strict";
import { returnedKeyLine } from "../src/lib/secretKeyReturn.ts";

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

const row = (reenterable, reenter) => ({ reenterable, reenter });

check("every reenterable row opened: restored, counted over reenterable rows only", () => {
  assert.deepEqual(returnedKeyLine([row(true, false), row(true, false), row(false, false)]), { kind: "restored", count: 2 });
});

check("some reenterable rows don't open: wrong-key, with the unread count", () => {
  assert.deepEqual(returnedKeyLine([row(true, true), row(true, false), row(true, true)]), { kind: "wrong-key", count: 3, unread: 2 });
});

check("sealed rows exist but none is reenterable (all history): found, no read-again claim", () => {
  assert.deepEqual(returnedKeyLine([row(false, false), row(false, false)]), { kind: "found" });
});

check("no rows at all: found", () => {
  assert.deepEqual(returnedKeyLine([]), { kind: "found" });
});

check("a reenter flag on a NON-reenterable row never counts (Settings doesn't list it)", () => {
  assert.deepEqual(returnedKeyLine([row(false, true), row(true, false)]), { kind: "restored", count: 1 });
});

console.log(`\nsecret-key-return: ${checks} checks passed`);
