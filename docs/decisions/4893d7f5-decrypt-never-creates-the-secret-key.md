# 4893d7f5 — the credential decrypt path never creates secret.key

`keys/envelope.ts`: `decryptSecret` used to call `loadOrCreateKey`, the same as `encryptSecret`. `loom.db` is
backed up; `secret.key` by design is not. Restoring the DB onto a fresh host and reading any stored secret
therefore minted a brand-new key, so every restored row failed GCM auth forever (restoring the real key then
needed a manual overwrite). This record closes only the DECRYPT-triggered mint; the encrypt-side hazard
(see "Not done") is still open.

## Decision

- `decryptSecret` loads the key with `loadKeyForDecrypt`: an absent key file throws the exported
  `SecretKeyMissingError` (`code: "SECRET_KEY_MISSING"`) and leaves no file behind.
- Only `encryptSecret` may create the key, and it never rewrites an existing one. Since card 6ad95cfe it also refuses to create one while any sealed row exists.
- `SecretKeyMissingError` is distinct from a GCM auth failure, so a caller can say "key missing" rather than
  "blob corrupt". Its message carries no key material.
- `keys/credentialSessionEnv.ts` drops the row with a log line naming the missing key, separate from the
  auth-failure line.
- Every other decrypt caller already caught any decrypt throw (companion store, connections request/oauth/
  sshExec/resolveScopedConnectionSecret, webhooks ingress, hosts remote-run/doctor) or let it propagate as it
  did for an auth failure; none treats the new error differently from before.

## Not done

No human-facing "credentials undeliverable: key missing" surface was added. The existing
`credential_undeliverable` mark/audit is permanent and once-per-row (it flips the row undeliverable), which is
wrong for a recoverable missing key: restoring `secret.key` must make the rows deliverable again. So this case
is log-only; a visible notice needs a new non-sticky signal and likely new UI (follow-up card 832463ae).

The encrypt-side hazard (the first encrypt on a restored host minting a fresh key over rows sealed under the old
one) and the two remediation texts that steered the owner into it are closed by card 6ad95cfe; see
`docs/decisions/6ad95cfe-encrypt-refuses-to-mint-a-key-over-sealed-rows.md`.

## Do not

- Do not make `decryptSecret` (or any read path) call `loadOrCreateKey`.
- Do not swallow `SecretKeyMissingError` into a generic "decrypt failed" where the caller can name the cause.
