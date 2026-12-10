# 832463ae — "secret key missing" is a non-sticky daemon health state behind a shell banner

Since card 4893d7f5, a spawn whose delivered credentials can't be decrypted because `secret.key` is missing drops them and only logged it. On a host restored from a DB backup (the key is deliberately not backed up) the owner saw agents silently running without their credentials. Owner decision, request `fb754ba5`: direction A (the app-shell banner) and dead rows kept, flagged "re-enter", never deleted. Mockups: vault `Mockups/2026-12-09 Secret key missing/`.

## Decision

- `keys/secretKeyHealth.ts` › `observeSecretKeyHealth` owns the episode. "Missing" means the key file is absent while sealed rows exist; a missing key with nothing sealed is a fresh install, never an episode.
- The onset lives in app_meta (`secret-key:missing-since`), so a restart neither re-raises the episode nor resets "missing since". RAISE writes the onset and logs one line, once per episode. CLEAR deletes it and logs one line when the file is present again. Every other observation is a no-op. An UNREADABLE file (wrong length, I/O) keeps the episode open; only a present key closes it.
- CLEAR proves only that the FILE is back: it may be a fresh key or another machine's. So its log line counts what actually opens under it ("N of T sealed secret(s) open with it, M don't open"), and never says the secrets "read again". It gives no re-enter instruction: its raw count includes revoked/superseded history, and Settings → Secret key is the one list of what needs re-entering.
- It is observed at boot (`index.ts`), on every `GET /api/secret-key` (idempotent bookkeeping, so it is safe on a read route) and on every `resolveCredentialSessionEnv` call that has rows. No fs watcher and no timer: decrypt already reads the key file fresh every call, so delivery resumes the moment the file is back, with no restart and no manual step.
- The "undeliverable: secret key missing" line is logged once per (episode onset, project) through an in-memory set holding only the current episode's pairs, so a boot-raised episode still names its dropped rows. It carries the count and env-var names, never values. The per-spawn drop itself is unchanged: rows are skipped, never marked.
- The web reads the same route (`SecretKeyStatus.missingSince`), with no second route and no ws push. The shell polls it every 30s while the key isn't present and every 5 min (plus window focus) while it is. `SecretKeyBanner` sits in `ShellBanners` next to `CredentialBanner`, with no dismiss while the key is missing. It links to `/home?tab=settings&section=secret-key`, and Workspace Settings honours `?section=`. Once the tab sees the key come back it shows one dismissable line, client-side only and DERIVED from the present status: "Secret key found. All N secrets read again" only when no reenterable row is `reenter`; just "Secret key file found." when nothing reenterable is stored (nothing was checked, so nothing is claimed); a warning ("Secret key file found, but M of N secrets can't be read with it", with the settings link and Check now) when some are; nothing when the owner started a fresh key during the episode (`freshKeyStartedAt` at or after the onset). The choice is the pure `lib/secretKeyReturn.ts` (unit-tested). The Settings index handles `?section=` as a click on that entry, and measures its "current section" line from the scroll container's top, so a shell banner above the column no longer marks the previous section.

## Not done

- (Closed by card ffd3b52e, below.) An UNREADABLE key file (wrong length, I/O error) was out of scope here.
- The dropped-rows dedupe is in-memory: after a daemon restart during an episode, each project's line is logged once more.

## Widened by card ffd3b52e: a present-but-unreadable key is the same episode

- One episode, one onset (`secret-key:missing-since`), plus `secret-key:unusable-reason` (`missing | wrong-length | read-error`; absent reads as `missing`). `GET /api/secret-key` gains `unusable: {reason, since} | null`; `missingSince` keeps its meaning (non-null only while the file is missing), so older readers are unaffected. A reason change inside an episode keeps the onset and logs one line (`transition: "changed"`). The same sealed-rows gate applies: an unreadable key with nothing sealed strands nothing and is not an episode.
- `resolveCredentialSessionEnv` routes `SecretKeyFileError` to the once-per-episode dropped-rows line (named by reason) instead of a per-row, per-spawn "failed to decrypt" line.
- The banner keeps its layout and testids; only the copy follows the reason (`data-state` is `unreadable` with `data-reason`). It never offers a fresh key (`canStartFresh` stays missing-only).
- Windows: a directory at the key path reads as `EISDIR`; a permission-denied read (`EACCES`) was not reproduced.

## Do not

- Do not put a resolved path, an errno-bearing message or key bytes into the stored reason, the banner copy or any episode log: the reason is the three-value enum, and the banner copy is fixed per reason.
- Do not offer "start a fresh key" for an unreadable file: Loom never overwrites it.

- Do not reuse the permanent once-per-row `credential_undeliverable` mark (or any stored per-row flag) for a missing key: restoring the original key must make every row deliverable again with no de-provisioning step.
- Do not add an await anywhere inside `observeSecretKeyHealth`: the file read and the meta read/write must run in one tick, or two concurrent observers can both raise one episode.
- Do not let the clear path (daemon log or web line) claim the secrets "read again" without checking: a present file may be a fresh or wrong key. Derive it from what decrypts (`reenter`).
- Do not turn `secretKeySettingsHref` (web `components/secretKey.tsx`) back into a module-level constant: nav.tsx imports that module through Settings, so calling into nav at import time throws a TDZ ReferenceError and blanks the whole app.
