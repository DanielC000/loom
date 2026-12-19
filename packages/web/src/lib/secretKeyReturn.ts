import type { SecretKeyRowStatus } from "@loom/shared";

// Card 832463ae: which line the shell banner shows once the secret key FILE is back. Pure, so the one rule
// that matters is unit-tested: "read again" is claimed only for rows the daemon actually opened (`reenter` is
// derived from a real decrypt under the current key), never on the file's presence alone.

export type ReturnedKeyLine =
  /** Every row Settings would flag opened under this key: the secrets read again. */
  | { kind: "restored"; count: number }
  /** Some rows Settings would flag don't open: another machine's key, or a damaged copy. */
  | { kind: "wrong-key"; count: number; unread: number }
  /** Nothing reenterable is stored (only revoked/superseded history): no decrypt was checked, so no claim. */
  | { kind: "found" };

export function returnedKeyLine(rows: readonly Pick<SecretKeyRowStatus, "reenterable" | "reenter">[]): ReturnedKeyLine {
  const live = rows.filter((r) => r.reenterable);
  if (live.length === 0) return { kind: "found" };
  const unread = live.filter((r) => r.reenter).length;
  return unread > 0 ? { kind: "wrong-key", count: live.length, unread } : { kind: "restored", count: live.length };
}
