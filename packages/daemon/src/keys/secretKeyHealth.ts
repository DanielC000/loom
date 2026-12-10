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

export interface SecretKeyHealth {
  /** Onset of the current missing-key episode, else null. */
  missingSince: string | null;
  /** What THIS observation changed: "raised" opens an episode, "cleared" closes one, null changed nothing. */
  transition: "raised" | "cleared" | null;
}

/**
 * Observe the key file and update the episode: raise it once (onset + one log line) when the key is missing
 * over sealed rows, clear it once (one log line) when the file is back. Idempotent between transitions, so
 * any caller may run it as often as it likes (boot, the status GET, every credential resolve). An UNREADABLE
 * file (wrong length, I/O) changes nothing here: it is not the missing-key case this signal covers.
 */
export function observeSecretKeyHealth(db: SecretKeyHealthStore, keyPath: string = SECRET_KEY_PATH, now: Date = new Date()): SecretKeyHealth {
  const file = secretKeyFileState(keyPath);
  const onset = db.getMeta(SECRET_KEY_MISSING_SINCE_META) ?? null;
  if (file.state === "missing") {
    if (!db.hasSealedSecretRows()) {
      // Nothing sealed is left to strand (or never was): not an episode. Close a stale one quietly.
      if (onset) db.deleteMeta(SECRET_KEY_MISSING_SINCE_META);
      return { missingSince: null, transition: onset ? "cleared" : null };
    }
    if (onset) return { missingSince: onset, transition: null };
    const at = now.toISOString();
    db.setMeta(SECRET_KEY_MISSING_SINCE_META, at);
    // eslint-disable-next-line no-console
    console.error(
      "[secret-key] secret.key is missing while stored secrets are sealed with it: agents start without their delivered " +
        "credentials and new secrets can't be saved. Put the original secret.key back in the Loom home folder; this clears by itself. (logged once per episode)",
    );
    return { missingSince: at, transition: "raised" };
  }
  if (file.state === "present" && onset) {
    db.deleteMeta(SECRET_KEY_MISSING_SINCE_META);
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
      `[secret-key] secret.key is present again (missing since ${onset}): ${opened} of ${total} sealed secret(s) open with it` +
        // No re-enter instruction here: Settings → Secret key is the one list of what needs re-entering
        // (it excludes revoked/superseded history, which this raw count includes).
        (unopened > 0 ? `, ${unopened} don't open.` : "."),
    );
    return { missingSince: null, transition: "cleared" };
  }
  return { missingSince: file.state === "present" ? null : onset, transition: null };
}
