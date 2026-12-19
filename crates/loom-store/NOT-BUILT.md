# loom-store: aggregate 18 (questions, credentials) left out

Card `1fea9e90`. Reference lines are the pinned copy's `packages/daemon/src/db.ts` (`judge/reference.json`).

## Port-later (owner scope mark, `docs/port-order.md` line 10)

Card policies (T03), step P8-12: `upsertCardPolicyWaiver`, `listCardPolicyMatches`, `listCardPolicyMatchesForProject`, `recordCardPolicyMatches`,
`deleteCardPolicyWaiver`, `listCardPolicyWaivers`, `listCardPolicyWaiversForProject` (db.ts:12067-12135), and their two readers
`listAnsweredPermissionQuestionsForProject` (12137) and `listReviewSessionsOfTask` (12154).

## Already ported before this card

`insertQuestion`, `cancelQuestionForAgent`, `countRecentNoticesForAgent`, `listCredentialSessionEnvSources`,
`markCredentialUndeliverableAndAudit`, `reparentQuestions`, `putMergeGateState` (`merge_gate_state.rs`) and the sealed-secret inventory
(`sealed.rs`).

## Ported by card `1fb8c521`

`listQuestionsForAudit` (12238), `listOpenQuestions` (12296), `getQuestionInboxItem` (12350) in `question_inbox.rs`; `getQuestionAttachmentRecord`,
`markQuestionAttachmentOpened` (11890, 11910) in `question_attachments.rs`; `insertQuestion`'s `attachments` as `NewQuestion::attachments`.
`question_ask` still refuses attachments (the resolve-and-copy step is not ported). Card policies (T03) above stay port-later (P8-12).

## Seams left to the caller (no `loom-keys` below `loom-store`)

- `credentialByteLength`: `QuestionRow::credential_byte_length` takes the measuring function; the wire projection passes `secret_envelope_byte_length`.
- `deliverable` / `reason: "reserved-name"` on a delivered-credential summary: derived from `credential_env_var` by the caller
  (`is_valid_credential_env_var_name`), then ANDed into the wire `effective`. The store field is `wins_among_live`, so it cannot be serialised as `effective`.

- Wire `effective` for a delivered credential (list, get and revoke responses alike) must come from ONE projection function:
  `wins_among_live && is_valid_credential_env_var_name(credential_env_var)`. Three call sites each ANDing it by hand would drift.

## Dropped (round 3)

`pullAnsweredQuestions` (db.ts:11595) and `pullAnsweredQuestionsForAgent` (11622): no production caller in the reference. Grep over `packages/daemon/src`
for `pullAnsweredQuestions\b` and `pullAnsweredQuestionsForAgent\b`, excluding the two definitions: only comments (`db.ts:1504`, `11620`, `11639`, `11660`,
`11819`, `sessions/service.ts:12629`, `mcp/platform.ts:3586`) and test files (`test/answered-stuck-watcher.mjs:251`,
`test/credential-provisioning-migration.mjs:156,191`). The live path is `pullAnsweredQuestionsForAgentBounded` (`mcp/questionTool.ts:530`), which card
`91fef05a` made the replacement of the unbounded drain. Ported: the bounded pull and `hasPullableAnsweredQuestionForAgent`. A test-only caller stays
unported; if one is needed it reads through the bounded pull with an unbounded budget.

## Reviewed and deliberately skipped (Rust Port Reviewer, card `1fea9e90` round 2)

- N4 (DRY): the guarded-edit shape and the `stamp_each` loops stay as they are; merging them would hide which `WHERE` guard each method owns.
- N5: `pending_permission_by_prefix` counts chars, TS counts UTF-16 units; the only prefix is the ASCII `ssh_exec connection=`.
- The wire projection of a `QuestionRow` (JSON columns are kept as stored text; TS `JSON.parse`s `options_json`, `provision_target`, `fulfillment_target`). **REQUIREMENT: the future projection also parses `attachments_json` and drops `originalPath` and `storedFilename` (TS `toQuestion`), because `QuestionRow`, and so `QuestionInboxItem::row` and `QuestionAudit::row`, carry the raw text with both.**
- `notifyQuestionsChanged`: no listener exists yet.
