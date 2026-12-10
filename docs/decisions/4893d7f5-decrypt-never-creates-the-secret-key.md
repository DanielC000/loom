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
- `keys/credentialSessionEnv.ts` drops the row, separately from the auth-failure line. Since card 832463ae
  the key-missing drop is logged once per missing-key episode (count + env-var names), not per row per spawn.
- Every other decrypt caller already caught any decrypt throw (companion store, connections request/oauth/
  sshExec/resolveScopedConnectionSecret, webhooks ingress, hosts remote-run/doctor) or let it propagate as it
  did for an auth failure; none treats the new error differently from before.

## Not done

No human-facing surface was added here. The existing `credential_undeliverable` mark/audit is permanent and
once-per-row, which is wrong for a recoverable missing key, so the visible notice became its own non-sticky
health state plus a shell banner in card 832463ae; see
`docs/decisions/832463ae-secret-key-missing-is-a-non-sticky-health-state.md`.

The encrypt-side hazard (the first encrypt on a restored host minting a fresh key over rows sealed under the old
one) and the two remediation texts that steered the owner into it are closed by card 6ad95cfe; see
`docs/decisions/6ad95cfe-encrypt-refuses-to-mint-a-key-over-sealed-rows.md`.

## Do not

- Do not make `decryptSecret` (or any read path) call `loadOrCreateKey`.
- Do not swallow `SecretKeyMissingError` into a generic "decrypt failed" where the caller can name the cause.
