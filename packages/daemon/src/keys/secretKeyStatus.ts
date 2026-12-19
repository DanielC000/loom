import type { SecretKeyRowStatus, SecretKeyStatus } from "@loom/shared";
import type { SealedSecretRow } from "../db.js";
import { SECRET_KEY_PATH } from "../paths.js";
import { decryptSecret, secretKeyFileState, startFreshSecretKey, type SealedSecretProbe } from "./envelope.js";
import { observeSecretKeyHealth, type SecretKeyHealthStore } from "./secretKeyHealth.js";

/**
 * Settings → Secret key (card 6ad95cfe): the status read and the deliberate, human-only "start a fresh key".
 * Both are reached ONLY from loopback REST (`GET /api/secret-key`, `POST /api/secret-key/fresh`); no MCP
 * router registers either.
 *
 * @decision 6ad95cfe — a fresh key never deletes a sealed row; "re-enter" is DERIVED (fails to decrypt
 * under the current key), never a stored flag; nothing here returns a resolved path or any ciphertext.
 */

/** The key file as the owner should read it: never the resolved host path (it names the user's profile). */
export const SECRET_KEY_DISPLAY_PATH = "<LOOM_HOME>/secret.key";
/** app_meta key holding the ISO time the owner last started a fresh key. */
export const FRESH_KEY_STARTED_META = "secret-key:fresh-started-at";
/** The phrase the owner types to confirm; the route re-checks it server-side. */
export const FRESH_KEY_CONFIRM_PHRASE = "start a fresh key";

/** The narrow `Db` surface this module reads (the real `Db` satisfies it). */
export interface SecretKeyStatusStore extends SealedSecretProbe, SecretKeyHealthStore {
  listSealedSecretRows(): SealedSecretRow[];
  listDeliveredCredentials(projectId: string): Array<{ id: string; effective: boolean }>;
  getProject(id: string): { name: string } | undefined;
}

/**
 * Read the key file state and every sealed row, deriving `reenter` per row. Never throws for a bad key.
 * Also observes the missing-key episode (card 832463ae), so every read raises or clears it live; that is
 * idempotent bookkeeping, safe on a GET.
 */
export function readSecretKeyStatus(db: SecretKeyStatusStore, keyPath: string = SECRET_KEY_PATH, now: Date = new Date()): SecretKeyStatus {
  const health = observeSecretKeyHealth(db, keyPath, now);
  const file = secretKeyFileState(keyPath);
  const sealed = db.listSealedSecretRows();

  // A delivered credential needs re-entering only while it is the EFFECTIVE (delivered) row for its env var:
  // a superseded or revoked row is never delivered again, so flagging it would be noise that never clears.
  const effective = new Set<string>();
  for (const pid of new Set(sealed.filter((r) => r.kind === "delivered" && r.projectId).map((r) => r.projectId as string))) {
    for (const d of db.listDeliveredCredentials(pid)) if (d.effective) effective.add(d.id);
  }
  const projectNames = new Map<string, string | null>();
  const projectName = (id: string | null): string | null => {
    if (!id) return null;
    if (!projectNames.has(id)) projectNames.set(id, db.getProject(id)?.name ?? null);
    return projectNames.get(id) ?? null;
  };

  const rows: SecretKeyRowStatus[] = sealed.map((r) => {
    // THE "will need re-entering" predicate — shipped on the row so the UI's pre-fresh-key counts and the
    // post-fresh-key `reenter` flags can never disagree (a rotated env var's superseded row is never counted).
    const reenterable = r.kind === "connection" || r.kind === "webhook" || r.kind === "companion" || (r.kind === "delivered" && effective.has(r.id));
    let reenter = false;
    if (file.state === "present" && reenterable) {
      try {
        decryptSecret(r.blob, keyPath);
      } catch {
        reenter = true; // sealed under a different key (or damaged): either way it must be saved again
      }
    }
    return {
      kind: r.kind === "question" ? "delivered" : r.kind,
      id: r.id,
      // A credential request whose env var was never recorded still gets a readable label.
      name: r.name || (r.kind === "question" ? `credential request ${r.id.slice(0, 8)}` : r.id.slice(0, 8)),
      projectId: r.projectId,
      projectName: projectName(r.projectId),
      revoked: r.revoked,
      reenterable,
      reenter,
    };
  });

  return {
    state: file.state,
    reason: file.state === "unreadable" ? file.message : null,
    file: SECRET_KEY_DISPLAY_PATH,
    checkedAt: now.toISOString(),
    freshKeyStartedAt: db.getMeta(FRESH_KEY_STARTED_META) ?? null,
    missingSince: file.state === "missing" ? health.missingSince : null,
    unusable: health.unusable,
    rows,
    canStartFresh: file.state === "missing" && db.hasSealedSecretRows(),
  };
}

export type StartFreshKeyResult =
  | { ok: true; status: SecretKeyStatus }
  | { ok: false; code: "CONFIRM_MISMATCH" | "KEY_PRESENT" | "KEY_UNREADABLE" | "NOTHING_SEALED" | "WRITE_FAILED"; error: string };

/**
 * Start a fresh key. Refuses unless the typed phrase matches, the key file is MISSING (a present or
 * unreadable file is never replaced) and sealed rows exist (with none, the next save creates the key as
 * usual). Deletes nothing: the old rows stay and read as "re-enter".
 */
export function startFreshKey(db: SecretKeyStatusStore, confirm: unknown, keyPath: string = SECRET_KEY_PATH, now: Date = new Date()): StartFreshKeyResult {
  if (confirm !== FRESH_KEY_CONFIRM_PHRASE) {
    return { ok: false, code: "CONFIRM_MISMATCH", error: `type "${FRESH_KEY_CONFIRM_PHRASE}" to confirm` };
  }
  const file = secretKeyFileState(keyPath);
  if (file.state === "present") return { ok: false, code: "KEY_PRESENT", error: "the secret key file is present; there is nothing to replace" };
  if (file.state === "unreadable") {
    return { ok: false, code: "KEY_UNREADABLE", error: `${file.message} Move it aside yourself before starting a fresh key; Loom never overwrites it.` };
  }
  if (!db.hasSealedSecretRows()) {
    return { ok: false, code: "NOTHING_SEALED", error: "no secrets are stored yet; the next save creates the key" };
  }
  try {
    startFreshSecretKey(keyPath);
  } catch (err) {
    return { ok: false, code: "WRITE_FAILED", error: (err as Error).message };
  }
  db.setMeta(FRESH_KEY_STARTED_META, now.toISOString());
  const status = readSecretKeyStatus(db, keyPath, now);
  const flagged = status.rows.filter((r) => r.reenter).length;
  // eslint-disable-next-line no-console
  console.log(`[secret-key] a fresh secret key was started by the owner; ${status.rows.length} sealed row(s) kept, ${flagged} flagged re-enter (none deleted).`);
  return { ok: true, status };
}
