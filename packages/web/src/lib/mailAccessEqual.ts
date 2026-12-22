// Value identity of a Profile's `mailAccess` for the editor's three-way field reconcile (lib/formSync.ts).
//
// It MUST cover the `send` grant, not only the readable folders: a server-side change that touches only `send`
// (a revoked or narrowed grant) has to read as "the row moved", or the editor keeps the stale local `send` and
// PATCHes it back on the next folder edit, resurrecting a grant the owner took away. `null` equals `{folders: []}`
// only when there is no `send` (both then store "no mail access").
import type { MailAccess } from "@loom/shared";

const key = (account: string, path: string) => `${account}\u0000${path}`;

/** The folder keys of a value — order-insensitive identity. */
export const mailAccessKeys = (m: MailAccess | null | undefined): string[] =>
  (m?.folders ?? []).map((f) => key(f.account, f.path)).sort();

/** JSON with sorted object keys and sorted string arrays, so key or list order never reads as an edit. */
const canonical = (v: unknown): string => {
  if (Array.isArray(v)) {
    const items = v.map(canonical);
    return `[${(v.every((x) => typeof x === "string") ? items.sort() : items).join(",")}]`;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
};

export const mailAccessEqual = (a: MailAccess | null | undefined, b: MailAccess | null | undefined): boolean =>
  JSON.stringify(mailAccessKeys(a)) === JSON.stringify(mailAccessKeys(b)) && canonical(a?.send ?? null) === canonical(b?.send ?? null);
