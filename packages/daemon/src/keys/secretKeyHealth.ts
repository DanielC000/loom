import type { SecretKeyUnusableReason } from "@loom/shared";
import { SECRET_KEY_PATH } from "../paths.js";
import { decryptSecret, secretKeyFileState, type SealedSecretProbe } from "./envelope.js";

/**
 * The daemon-level "secret key missing" health state (card 832463ae): the shell banner's signal.
 *
 * Missing means `secret.key` is absent WHILE sealed rows exist. A missing key with nothing sealed is a fresh
 * install (the first save creates it), never an episode. The episode's onset lives in app_meta, so a restart
 * neither re-raises it nor resets "missing since". Nothing here marks or deletes a row: the decrypt path
 * reads the key file fresh on every call, so the rows deliver again the moment the original file is back.
 *
 * @decision 832463ae — never reuse the permanent per-row `credential_undeliverable` mark for a missing key, and
 * never add an await inside `observeSecretKeyHealth`: two concurrent observers would both raise one episode.
 */

/** app_meta key holding the ISO time Loom first saw the key missing in the current episode. */
export const SECRET_KEY_MISSING_SINCE_META = "secret-key:missing-since";

/** The narrow `Db` surface this module reads and writes (the real `Db` satisfies it). */
export interface SecretKeyHealthStore extends SealedSecretProbe {
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  deleteMeta(key: string): void;
  /** Read once per CLEAR, to say how many sealed rows open under the key that came back. */
  listSealedSecretRows(): Array<{ blob: string }>;
}

/** app_meta key holding WHY the key is unusable in the current episode (card ffd3b52e). Absent = "missing" (an
 *  episode raised before this key existed). It carries the reason enum only: never a path, a code or a byte. */
export const SECRET_KEY_UNUSABLE_REASON_META = "secret-key:unusable-reason";

export interface SecretKeyHealth {
  /** Onset of the current MISSING-key episode, else null (null for a wrong-length / read-error episode). */
  missingSince: string | null;
  /** The whole episode (card ffd3b52e): why the key is unusable over sealed rows, and since when. */
  unusable: { reason: SecretKeyUnusableReason; since: string } | null;
  /** What THIS observation changed: "raised" opens an episode, "cleared" closes one, "changed" moves an open
   *  episode to another reason (same onset), null changed nothing. */
  transition: "raised" | "cleared" | "changed" | null;
}

const REASON_TEXT: Record<SecretKeyUnusableReason, string> = {
  missing: "missing",
  "wrong-length": "the wrong length",
  "read-error": "unreadable (an I/O error on read)",
};

function parseReason(raw: string | undefined): SecretKeyUnusableReason {
  return raw === "wrong-length" || raw === "read-error" ? raw : "missing";
}

/**
 * Observe the key file and update the episode: raise it once (onset + one log line) when the key is missing
 * over sealed rows, clear it once (one log line) when the file is back. Idempotent between transitions, so
 * any caller may run it as often as it likes (boot, the status GET, every credential resolve). A key file that
 * is present but UNREADABLE (wrong length, I/O error; card ffd3b52e) is the same episode with another reason:
 * the onset is kept when the reason changes, and one line is logged for the change.
 */
export function observeSecretKeyHealth(db: SecretKeyHealthStore, keyPath: string = SECRET_KEY_PATH, now: Date = new Date()): SecretKeyHealth {
  const file = secretKeyFileState(keyPath);
  const onset = db.getMeta(SECRET_KEY_MISSING_SINCE_META) ?? null;
  if (file.state !== "present") {
    const reason: SecretKeyUnusableReason =
      file.state === "missing" ? "missing" : file.code === "WRONG_LENGTH" ? "wrong-length" : "read-error";
    if (!db.hasSealedSecretRows()) {
      // Nothing sealed is left to strand (or never was): not an episode. Close a stale one quietly.
      if (onset) {
        db.deleteMeta(SECRET_KEY_MISSING_SINCE_META);
        db.deleteMeta(SECRET_KEY_UNUSABLE_REASON_META);
      }
      return { missingSince: null, unusable: null, transition: onset ? "cleared" : null };
    }
    if (onset) {
      const stored = parseReason(db.getMeta(SECRET_KEY_UNUSABLE_REASON_META));
      const view = { missingSince: reason === "missing" ? onset : null, unusable: { reason, since: onset } };
      if (stored === reason) return { ...view, transition: null };
      db.setMeta(SECRET_KEY_UNUSABLE_REASON_META, reason);
      // eslint-disable-next-line no-console
      console.error(`[secret-key] secret.key is now ${REASON_TEXT[reason]} (still unusable since ${onset}); this clears by itself once a valid secret.key is back. (logged once per change)`);
      return { ...view, transition: "changed" };
    }
    const at = now.toISOString();
    db.setMeta(SECRET_KEY_MISSING_SINCE_META, at);
    db.setMeta(SECRET_KEY_UNUSABLE_REASON_META, reason);
    // eslint-disable-next-line no-console
    console.error(
      reason === "missing"
        ? "[secret-key] secret.key is missing while stored secrets are sealed with it: agents start without their delivered " +
            "credentials and new secrets can't be saved. Put the original secret.key back in the Loom home folder; this clears by itself. (logged once per episode)"
        : `[secret-key] secret.key is ${REASON_TEXT[reason]} while stored secrets are sealed with it: agents start without their delivered ` +
            "credentials and new secrets can't be saved. Put the original secret.key back in the Loom home folder; this clears by itself. (logged once per episode)",
    );
    return { missingSince: reason === "missing" ? at : null, unusable: { reason, since: at }, transition: "raised" };
  }
  if (onset) {
    db.deleteMeta(SECRET_KEY_MISSING_SINCE_META);
    db.deleteMeta(SECRET_KEY_UNUSABLE_REASON_META);
    // The FILE is back; that is all this proves. It may be a fresh key or another machine's, so count what
    // actually opens under it rather than claim the secrets read again (once per episode, so cheap enough).
    let opened = 0;
    let total = 0;
    try {
      for (const r of db.listSealedSecretRows()) {
        total++;
        try { decryptSecret(r.blob, keyPath); opened++; } catch { /* sealed under another key, or damaged */ }
      }
    } catch { /* the count is best-effort; the episode still closes */ }
    const unopened = total - opened;
    // eslint-disable-next-line no-console
    console.log(
      `[secret-key] secret.key is present again (unusable since ${onset}): ${opened} of ${total} sealed secret(s) open with it` +
        // No re-enter instruction here: Settings → Secret key is the one list of what needs re-entering
        // (it excludes revoked/superseded history, which this raw count includes).
        (unopened > 0 ? `, ${unopened} don't open.` : "."),
    );
    return { missingSince: null, unusable: null, transition: "cleared" };
  }
  return { missingSince: null, unusable: null, transition: null };
}
