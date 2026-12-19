# fc7cc11d: the session and credential env a start resolves (P8-5 3c-4b-2b-1)

Scope: the two env inputs of `PrepareInput` (`session_env`, `credential_env`) and their sources. `crates/loom/src/spawn/start_env.rs`, `crates/loom-store/src/credential_sources.rs`. TS reference (this tree's copy): `keys/credentialSessionEnv.ts`, `db.ts` 11487 (`listCredentialSessionEnvSources`), 11577 and 11593 (`markCredentialUndeliverableNotified`, `markCredentialUndeliverableAndAudit`), `pty/host.ts` 9923-9924, `index.ts` 832, `shared/src/config.ts` 2556 (the `sessionEnv` merge). The claude binary, the cached version and `hook_assets` are card `310e1572`. Nothing calls these yet: the caller is `5e4b0230` (it awaits them and moves the results into `ResolvedStart.assemble`).

## What is built

- `Store::credential_sources(project)`: the project's not-revoked `delivered_credentials`, `ORDER BY delivered_at ASC, id ASC`, so a rotated key (one name delivered twice) has its newest delivery last and wins.
- `Store::credential_mark_undeliverable(id, project, var)`: ONE transaction, the `undeliverable_notified_at` stamp and then the `credential_undeliverable` event, the event only when this call stamped the row. A failed append rolls the stamp back, so a later spawn retries both halves.
- `StoreCredentialSources` implements `loom_keys::CredentialSourceStore` over those two calls (`Handle::block_on`, on a blocking thread only). The decrypt, the name check and the per-row fail-closed handling are `loom_keys::resolve_credential_session_env`, unchanged.
- `resolve_credential_env(store, loom_home, project_id)`: runs it on `spawn_blocking`, key file `<LOOM_HOME>/secret.key`; no project (or an empty id) reads nothing and returns an empty map. It never fails a spawn.
- `session_env_pairs(&SessionEnv)`: the merged `sessionEnv` (`resolve_config` already layers the platform default, the project override, then the dedicated obsidian and python keys) as string pairs.

## Deviations from the reference

1. **A non-string `sessionEnv` value is dropped, and its name logged** (cut at its first `=` or NUL). Validated writes keep every value a string; the reference would hand a legacy non-string value to the child as it stands. Fail closed.
2. **The credentials resolve BEFORE the prepare step.** The reference resolves them inside `createPty`, after the trust write, the skills and the settings file. A spawn refused later (no claude binary, a trust failure) can therefore already have stamped a reserved-name row and filed its once-per-row `credential_undeliverable` notice. A spawn refused later can also already have created `secret.key` (the decrypt path creates a missing key file) and decrypted plaintext in memory before refusing. Benign: the notice is once per row and says only that a stored name is reserved, and the plaintext is dropped with the refused input.
3. **`loom-keys` logged an invalid env-var NAME whole, as it was stored, until `310e1572`** (TS parity). A name that fails the identifier check, which `question_ask` refuses at ask time but a row written before that check may still hold, reached the log whole, `Debug`-escaped but not cut at `=` (TS logs it raw); `310e1572` now logs `{:?}` of `loggable_dropped_key(name)` instead (deviation 10 of its record). A credential VALUE never reaches a log, an error or a `Debug` (`Secret` has no `Debug`; the source row prints no blob).
4. `StoreError` is the adapter's error type, so a store failure prints the store's own message (never a value) in the resolver's "failed to read credential rows" line, where the reference prints the SQLite message.
5. **A `JoinError` of the resolver's blocking task delivers NO credentials**, with only a `tracing` error line and no durable event (Lead ruling: accepted). It fails closed for secrecy and needs a bug (a panic in the resolver) to reach. TS would fail the spawn.
6. **A `secret_blob` stored as a SQLite BLOB fails the whole project's read** (`row.get::<String>`), where TS drops that one row. Unreachable: the column is TEXT and its only writer stores a string.

## Not covered

- Nothing starts a session with these yet; the order of the merge with the post-merge pins is `ad41d0dc` (`spawn_env`), already built.
- A store read that fails (the DB thread gone) is covered by the resolver's own fail-closed path and its tests in `loom-keys`, not by a test here.
- The adapter's `block_on` waits on the DB thread with no timeout, as the reference's synchronous read has none.

## Verdicts on the TS records and guards met

- 82b22817 (the credential env is merged first so a deliberate `sessionEnv` entry wins): KEEP, in `spawn_env::merge_credentials`.
- f44cc187 (the reserved-name deny list, and, from its code-review round 3, the once-per-row notice with its audit event in ONE transaction, db.ts:11583-11591): KEEP, in `loom-keys` (the list) and `credential_mark_undeliverable` (the transaction).
- 0ab1593a (only the exact-name rulings: no `NODE_` prefix, the allow-exact carve-outs): KEEP, in `loom-keys`.
- af08f7e8 (credentials live in `delivered_credentials`, with revocation): KEEP, the read excludes revoked rows.

## Do not

- Do not log, `Debug` or put in an error text a credential value or a `sessionEnv` value; a `sessionEnv` name is cut at its first `=` first.
- Do not read the store for a spawn with no project.
- Do not stamp the undeliverable mark and file its event in two transactions.
- Do not order the credential read newest-first: the last row of a name wins in the resolver.
