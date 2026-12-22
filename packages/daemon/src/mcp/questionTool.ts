import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { QUESTION_TYPES, PERMISSION_SCOPES, PERMISSION_ANSWERS, SSH_APPROVAL_ACTION_PREFIX, isPermissionLapsed, resolveConfig, type Question, type QuestionType, type PermissionScope, type ProvisionTarget, type FulfillmentTarget, type SessionRole } from "@loom/shared";
import { resolveIdPrefix } from "../id-prefix.js";
import type { Db, StoredQuestionAttachment } from "../db.js";
import { resolveAlias } from "./arg-alias.js";
import { PROFILE_FIELD_NAMES } from "../profiles/validate.js";
import { isValidCredentialEnvVarName, describeReservedEnvVarNames } from "../keys/credentialSessionEnv.js";
import { SPILL_INLINE_BUDGET_CHARS, spillTextIfLarge } from "../spill.js";
import { questionAttachmentDir } from "../paths.js";
import { prepareQuestionAttachments, type AttachmentInput } from "./attachments.js";

/** Roles allowed to set `provisionTo` on a `type:"credential"` ask (card 193de09e Q1) — manager and
 *  platform (the Lead) only. Enforced in `buildQuestionAsk` below so both `question_ask` registrations
 *  (`mcp/orchestration.ts`, `mcp/platform.ts`) share the ONE check and can never drift. Today `question_ask`
 *  itself is only ever registered for these two roles anyway (a worker's MCP surface has no `question_ask`
 *  at all — see `mcp/orchestration.ts`'s `role === "worker"` branch), so this is a structural belt-and-
 *  suspenders backstop against a future surface change, not a live workaround. */
const PROVISIONING_ROLES: readonly SessionRole[] = ["manager", "platform"];

/**
 * `question_ask`'s Requests-object input shape (card 695ebab0), shared verbatim by the manager
 * (`mcp/orchestration.ts`) and Platform Lead (`mcp/platform.ts`) tool surfaces so their validation
 * behavior can never drift. `type` defaults to "decision" (today's exact shape) for backward compat — an
 * existing caller that never passes it is byte-identical to before this card. The per-type fields
 * (`options`/`recommendation` for "decision"; `action`/`scope`/`expiresAt` for "permission"; `envVar`/
 * `provisionTo` for "credential") are all optional here — `buildQuestionAsk` below is what enforces which
 * are REQUIRED for the resolved type, and silently drops any that don't apply to it.
 */
export const QUESTION_ASK_INPUT_SHAPE = {
  type: z.enum(QUESTION_TYPES).optional(),
  title: z.string(),
  // `body` is the canonical param; `detail` (platform_escalate's name for the same concept) is
  // accepted as an ALIAS for it — resolved in buildQuestionAsk below (card fix(mcp): accept
  // arg-name aliases). Both optional here so a caller passing only `detail` still validates; buildQuestionAsk
  // rejects the case where NEITHER is given.
  body: z.string().optional(),
  detail: z.string().optional(),
  options: z.array(z.string()).optional(),
  recommendation: z.string().optional(),
  taskId: z.string().optional(),
  action: z.string().optional(),
  scope: z.enum(PERMISSION_SCOPES).optional(),
  expiresAt: z.string().optional(),
  envVar: z.string().optional(),
  // Card feat(orchestration): add an explicit supersedes:<id> param to question_ask — the questionId of a
  // still-PENDING ask (asked by the SAME caller) that this new ask replaces. Resolved in the tool handlers
  // (mcp/orchestration.ts, mcp/platform.ts) via `applySupersede` below, NOT here — this shape only carries
  // the raw param through validation.
  supersedes: z.string().optional(),
  // Credential auto-provisioning v1 (card 193de09e) — STATING INTENT only; see ProvisionTarget's own doc.
  // Restricted to manager/platform roles (buildQuestionAsk's role gate below).
  provisionTo: z
    .object({
      connection: z.object({ name: z.string(), host: z.string() }),
      binding: z.object({ profileId: z.string() }).optional(),
    })
    .optional(),
  // Grant-fulfilment observation (card 3880f783) — OPT-IN, "permission" type only: the asker declaring a
  // live-checkable profile field that would prove the authorized human-only write actually happened. See
  // FulfillmentTarget's own doc. No role gate (unlike provisionTo): this never performs or enables a
  // write, and "permission" asks are already structurally manager/platform-only.
  fulfillmentTarget: z
    .object({
      profileId: z.string(),
      key: z.string(),
      expectedValue: z.unknown().optional(),
    })
    .optional(),
  // Card 432765ab (epic 7d1d66ab phase 1) — files to attach, valid on every type including "notice". The
  // agent supplies ONLY `path` + `label`; everything else (kind/size/dimensions/availability) is DERIVED
  // server-side at send time (see `prepareQuestionAttachments`, `mcp/attachments.ts`) — an agent cannot
  // mislabel a type or claim a file exists. `path` MUST be absolute (card 432765ab owner ruling): a
  // relative path is ambiguous across the allowed roots, and every real producer (a worker report, a
  // vault note, a screenshot) already hands a manager an absolute path. Bounded so a pathological string
  // can't be fed through the resolver's canonicalization machinery: 4096 chars for `path` (generous for
  // any real filesystem path, well short of Windows' own ~32767 extended-length ceiling — a sanity bound,
  // not an attempt to express that exact limit), 200 for `label`.
  attachments: z
    .array(z.object({ path: z.string().max(4096), label: z.string().max(200).optional() }))
    .optional(),
} as const;

/**
 * Non-blocking advisory for a `type:"notice"` ask that also carries `action` or `fulfillmentTarget` — fields
 * that only mean something on a "permission" ask and are silently dropped on a notice. Passing one is a
 * strong sign the asker wanted the owner to DO something, which a notice never asks for. Deliberately a
 * structural signal only: prose is never inspected, so an owner action described only in the body is not
 * caught here (the doctrine line covers that). The notice is still filed either way.
 */
export function noticeOwnerActionAdvisory(
  input: Pick<QuestionAskInput, "type" | "action" | "fulfillmentTarget">,
): string | undefined {
  if (input.type !== "notice") return undefined;
  if (!input.action?.trim() && !input.fulfillmentTarget) return undefined;
  return 'this was filed as type:"notice", which asks the owner for nothing and is dropped from question_pull — ' +
    "`action`/`fulfillmentTarget` were ignored. This notice stays as an FYI (a notice cannot be superseded " +
    "or cancelled). If the owner must approve or do something, file a NEW ask with the right type: " +
    'type:"permission" (action + optional fulfillmentTarget) or type:"input"/"decision".';
}

export interface QuestionAskInput {
  type?: QuestionType;
  title: string;
  body?: string;
  detail?: string;
  options?: string[];
  recommendation?: string;
  taskId?: string;
  action?: string;
  scope?: PermissionScope;
  expiresAt?: string;
  envVar?: string;
  provisionTo?: ProvisionTarget;
  fulfillmentTarget?: FulfillmentTarget;
  supersedes?: string;
  attachments?: { path: string; label?: string }[];
}

/**
 * Validate + shape a `question_ask` call into an insertable `Question` row (card 695ebab0). Returns
 * `{error}` for a caller mistake the tool should reject outright (today: a "permission" ask with no
 * `action` — there is nothing for the human to authorize/deny without one). Per-type fields NOT relevant
 * to the resolved `type` are silently dropped rather than rejected, so an agent that always passes every
 * field it knows about (harmless extras) never gets a spurious error.
 *
 * `taskId` (card 9be9784a) is resolved to a FULL task id here — via the same `resolveIdPrefix` the
 * `loom-tasks` tools use, scoped to `ctx.projectId`'s own tasks — and the RESOLVED id is what's stored.
 * Every other `loom-tasks` tool accepts an unambiguous 8-char id-prefix (the form Loom displays), so a
 * manager naturally passes one here too; storing it verbatim used to orphan the Request from its card
 * (the connected-requests read matches on the full id). An ambiguous or unknown `taskId` is now rejected
 * outright rather than silently stored as a dead link.
 */
export function buildQuestionAsk(
  input: QuestionAskInput,
  ctx: { sessionId: string; projectId: string; db: Db; role: SessionRole; /** daemon-internal callers only (connections/sshApproval.ts) — never set from an MCP tool */ daemonFiled?: boolean },
): { question: Question } | { error: string } {
  const type: QuestionType = input.type ?? "decision";
  const body = resolveAlias(input.body, input.detail);
  if (body === undefined) return { error: "body (or detail) is required" };
  if (type === "permission" && !input.action?.trim()) {
    return { error: 'type:"permission" requires a non-empty `action` describing what you want authorized' };
  }
  // Reserved: only the daemon files an ssh_exec hold. A hand-built one would let an agent mint its own
  // approval target; matched on the trimmed, case-folded text so spacing/case cannot dodge the prefix.
  if (!ctx.daemonFiled && type === "permission" && input.action!.trim().toLowerCase().startsWith(SSH_APPROVAL_ACTION_PREFIX)) {
    return { error: "this `action` text is reserved for the daemon's own ssh command holds — choose a different description" };
  }
  if (input.provisionTo && !PROVISIONING_ROLES.includes(ctx.role)) {
    return { error: `provisionTo (auto-provisioning) is restricted to ${PROVISIONING_ROLES.join("/")} roles` };
  }
  // Code-review finding (card 82b22817, post-gate): reject a bad env-var NAME here, at ask time — before
  // Loom's own credential UI ever presents it to a human as a legitimate destination for their secret.
  // `isValidCredentialEnvVarName` is the SAME check `resolveCredentialSessionEnv` re-applies as a backstop
  // (a row written before this check existed still gets caught there); see that function's own doc.
  // Card f44cc187: the error text used to hand-copy the denylist as a literal string here, which drifted
  // the moment a name was added to the real sets without a matching edit to this message — now built from
  // those same sets via `describeReservedEnvVarNames()`, so the two can never again disagree.
  if (type === "credential" && input.envVar !== undefined && !isValidCredentialEnvVarName(input.envVar.trim())) {
    return {
      error: `envVar "${input.envVar}" is not a valid credential env-var name — it must match ` +
        `^[A-Za-z_][A-Za-z0-9_]*$ and ${describeReservedEnvVarNames()} (load-bearing, host-launch, ` +
        "native/JS code-injection, billing/API-redirect, or network-interception names)",
    };
  }
  if (type === "credential" && input.provisionTo) {
    if (!input.provisionTo.connection?.name?.trim() || !input.provisionTo.connection?.host?.trim()) {
      return { error: "provisionTo.connection requires non-empty `name` and `host`" };
    }
    if (input.provisionTo.binding && !input.provisionTo.binding.profileId?.trim()) {
      return { error: "provisionTo.binding requires a non-empty `profileId`" };
    }
  }
  if (input.fulfillmentTarget) {
    if (!input.fulfillmentTarget.profileId?.trim() || !input.fulfillmentTarget.key?.trim()) {
      return { error: "fulfillmentTarget requires non-empty `profileId` and `key`" };
    }
  }
  // Card 59fa6403 — `type:"notice"` rate limit: a notice has no answer to wait on, so nothing else
  // backpressures a chatty asker the way an awaited answer backpressures every other type. Refuse LOUDLY
  // over the limit (never silently drop — same "never silently swallow the caller's intent" posture as
  // applySupersede's own failed-supersede reporting below) — the only real fix for a repeat status update
  // is simply not filing a fresh notice for every increment.
  if (type === "notice") {
    const askerSession = ctx.db.getSession(ctx.sessionId);
    const agentId = askerSession?.agentId;
    if (agentId) {
      const limit = resolveConfig(ctx.db.getProject(ctx.projectId)?.config).orchestration.maxNoticesPerHour;
      const sinceIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const recent = ctx.db.countRecentNoticesForAgent(agentId, sinceIso);
      if (recent >= limit) {
        return {
          error: `notice rate limit reached: ${limit} notice(s) per hour per agent lineage (you've already ` +
            `filed ${recent} in the last hour) — this is a human-tunable project setting, not something you ` +
            `can raise yourself. Consolidate repeated status updates into fewer, more meaningful notices ` +
            `instead of filing one per increment.`,
        };
      }
    }
  }
  let taskId: string | null = null;
  if (input.taskId) {
    const r = resolveIdPrefix(ctx.db.listTasks(ctx.projectId), input.taskId);
    if (r.kind === "ambiguous") {
      return { error: `ambiguous task id-prefix '${input.taskId}' — it matches ${r.ids.join(", ")}; pass more characters or the full id` };
    }
    if (r.kind === "none") {
      return { error: `taskId '${input.taskId}' does not match any task on this project's board — pass a full task id, an unambiguous 8-char prefix, or omit taskId` };
    }
    taskId = r.record.id;
  }
  const now = new Date().toISOString();
  return {
    question: {
      id: randomUUID(),
      sessionId: ctx.sessionId,
      // Card cb7d6998 — immutable filer provenance, identical to sessionId at ask time (before any
      // recycle can have run) and never touched again — see Question.filedBySessionId's own doc.
      filedBySessionId: ctx.sessionId,
      projectId: ctx.projectId,
      type,
      title: input.title,
      body,
      options: type === "decision" && input.options && input.options.length > 0 ? input.options : null,
      recommendation: type === "decision" ? (input.recommendation ?? null) : null,
      taskId,
      permissionAction: type === "permission" ? (input.action as string) : null,
      permissionScopeHint: type === "permission" ? (input.scope ?? null) : null,
      permissionExpiresAt: type === "permission" ? (input.expiresAt ?? null) : null,
      // decidedScope/decidedExpiresAt (fix(mcp): persist/surface permission scope+expiry) are an
      // ANSWER-time payload only — always null at ask time, written later by answerQuestion.
      decidedScope: null,
      decidedExpiresAt: null,
      // Stored TRIMMED — the SAME string the validation above just checked, so a caller can never sneak
      // leading/trailing whitespace past the check by relying on it being stored raw.
      credentialEnvVar: type === "credential" && input.envVar !== undefined ? input.envVar.trim() : null,
      // Answer-time-only derived field (card 82b22817) — always null at ask time; computed by `toQuestion`
      // from `secret_blob` once answered.
      credentialByteLength: null,
      provisionTarget: type === "credential" ? (input.provisionTo ?? null) : null,
      fulfillmentTarget: type === "permission" ? (input.fulfillmentTarget ?? null) : null,
      provisionConnectionId: null,
      provisionBindingState: "none",
      // A "notice" is SELF-TERMINAL: it lands directly in its OWN state, 'notice' (answeredAt =
      // createdAt, for age display), since there is nothing for a human to answer. Every other type
      // still starts 'pending'.
      //
      // @decision b13df292 — never 'answered' here: every "answered" reader in this codebase means "the
      // owner answered, not yet pulled," which is NOT true of a notice.
      state: type === "notice" ? "notice" : "pending",
      chosenOption: null,
      note: null,
      createdAt: now,
      answeredAt: type === "notice" ? now : null,
      consumedAt: null,
      cancelledReason: null,
      cancelledBy: null,
      cancelledAt: null,
      // Card 99d41588 — never escalated at ask time; stamped later, only by IdleWatcher.tickStaleRequests.
      escalatedAt: null,
      // Card 889ae619 — never snoozed at ask time; only a human can set this, via the acknowledge route.
      acknowledgedUntil: null,
      // Card 54007ab7 — never read at ask time; only a human can set this, via POST /api/questions/mark-read.
      readAt: null,
      // Card f549a0ae — never dismissed at ask time; only a human can set this, via POST /api/questions/dismiss-notices.
      dismissedAt: null,
      // Card 432765ab — always `[]` here: attachments are resolved+copied SEPARATELY (see
      // `prepareQuestionAttachments` below), asynchronously, AFTER this synchronous builder returns and
      // BEFORE `db.insertQuestion` — which takes the real, derived attachment list as its own 2nd param,
      // never reading this field. This placeholder only satisfies `Question`'s required field.
      attachments: [],
    },
  };
}

/**
 * `question_ask`'s attachment resolve+copy+insert tail (card 432765ab) — shared by BOTH `question_ask`
 * registrations (`mcp/orchestration.ts`, `mcp/platform.ts`), called with the FRESH `question` a
 * preceding `buildQuestionAsk` returned, AFTER that call and BEFORE anything else (supersede/event-
 * append/etc. in the caller) — mirrors `applySupersede`'s own "insert before anything else" ordering
 * contract, for the same reason: every failure mode here must leave the system in an obviously-safe
 * state, never a half-done one.
 *
 * Resolves+copies every attachment (`prepareQuestionAttachments`, `mcp/attachments.ts` — see its own doc
 * for the resolve-all-then-copy-all ordering and the TOCTOU-safe cap enforcement), then calls
 * `db.insertQuestion`. If the INSERT itself throws (a DB error after a successful copy), the just-created
 * attachment store dir is removed before the error propagates — closing the "no orphan store dir on a
 * failed insert" half of the atomicity contract that `prepareQuestionAttachments` doesn't itself cover
 * (it only owns the copy-phase failures).
 */
export async function finalizeQuestionAsk(
  db: Db,
  projectId: string,
  question: Question,
  attachmentInputs: AttachmentInput[] | undefined,
): Promise<{ question: Question } | { error: string }> {
  const project = db.getProject(projectId);
  if (!project) return { error: "project not found" };
  const caps = resolveConfig(project.config).orchestration;
  const attachResult = await prepareQuestionAttachments(project, question.id, attachmentInputs, {
    maxBytes: caps.attachmentMaxBytes,
    maxCount: caps.attachmentMaxCount,
  });
  if (!attachResult.ok) return { error: attachResult.error };
  try {
    db.insertQuestion(question, attachResult.attachments);
  } catch (err) {
    if (attachResult.attachments.length > 0) {
      try {
        fs.rmSync(questionAttachmentDir(question.id), { recursive: true, force: true });
      } catch { /* best-effort cleanup */ }
    }
    return { error: (err as Error).message };
  }
  return { question };
}

/**
 * Append the `question_asked` orchestration event for a freshly-filed question — the attention-push
 * signal source (companion/attention-push.ts's `classify()`/`alertLine()`) for both a manager's and the
 * Platform Lead's `question_ask`. Card c0c9ca4a: before this helper, the Lead's own registration
 * (mcp/platform.ts) never appended this event (only the manager's, mcp/orchestration.ts, did), so the
 * Lead's decisions/notices never reached attention-push. Shared here — not hand-copied per caller — so
 * the two can never drift apart again. `sessionId` (the manager's own id, or the Lead's platform session
 * id) is also what `Db.appendEvent`'s `DURABLE_AUDIT_EVENT_KINDS` stamping derives `detail.projectId`
 * from, so the event's project always matches the project the question was filed against. `detail.type`
 * (card 68f27faf) lets classify() tell a self-terminal "notice" apart from an ordinary pending decision.
 * Side effect (intended, LOOM_DEV only): an UNSCOPED event trigger (no `projectId`,
 * `orchestration/event-triggers.ts`) subscribed to `"question_asked"` now also matches a Lead question —
 * before this helper, the Lead filed no such event at all, so one could never have fired for it.
 */
export function appendQuestionAskedEvent(db: Db, sessionId: string, question: Question): void {
  db.appendEvent({
    id: randomUUID(), ts: question.createdAt, managerSessionId: sessionId,
    kind: "question_asked", detail: { questionId: question.id, title: question.title, type: question.type },
  });
}

/**
 * The `type:"credential"` ack text — factored out of `questionPullItem` (card 988bb585) so
 * `taskRequestGetItem`'s full-detail read can share the EXACT same never-echo phrasing without
 * duplicating it and risking drift. Never touches `secret_blob` — only `credentialEnvVar`/
 * `credentialByteLength`/`provisionTarget`/`provisionConnectionId`/`provisionBindingState` (ask-time-
 * hint, derived-size, or non-secret answer-time metadata — never the answer itself).
 *
 * Branches on `provisionTarget` (card 193de09e): a requested profile binding is only ever PENDING human
 * confirmation, never applied — must never read as "wired up and ready to use." With no `provisionTarget`
 * but a `credentialEnvVar` (card 82b22817), delivery is now real (`keys/credentialSessionEnv.ts`, merged
 * at spawn) — so the ack says so, but names its two failure modes (not-yet-resumed; undecryptable-blob
 * dropped) rather than promising more than this mechanism guarantees (card 3f8bd560's honest-ack lesson).
 */
function credentialAck(q: Question): string {
  if (q.provisionTarget) {
    // card 298b826e: a profile's `connections` allowlist is pinned on a session ROW at spawn and stays
    // frozen across resume/fork/recycle (the documented contract, packages/shared/src/types.ts) — so even
    // once an operator applies the binding below, it reaches only a session spawned FRESH afterward, never
    // one that was already resumed or recycled. Stated plainly here, not just at the profile-edit route,
    // since this is the asking agent's own first (and sometimes only) signal.
    const freshSpawnNote = " Once applied, the grant reaches only a session spawned FRESH afterward — a " +
      "session that is merely resumed or recycled keeps whatever connections it already had.";
    const bindingNote =
      q.provisionBindingState === "pending"
        ? ` A binding to profile "${q.provisionTarget.binding?.profileId}" is PENDING human confirmation — ` +
          "it is NOT yet wired to any session; an operator must apply it before an agent can use it." + freshSpawnNote
        : " No profile binding was requested — an operator must still bind this Connection to a profile " +
          "before any agent session can use it." + freshSpawnNote;
    return (
      `Provided and stored securely — not returned via this tool. It was provisioned into Connection ` +
      `"${q.provisionTarget.connection.name}" (id ${q.provisionConnectionId}).` + bindingNote
    );
  }
  if (!q.credentialEnvVar) {
    return "Provided and stored securely — not returned via this tool. It is NOT auto-injected into any " +
      "session env; ask your operator how (or whether) it's made available to you.";
  }
  // Length only — never the value, never a hash of it (manager directive 2026-09-18). Surfaced
  // unconditionally when known so an implausibly short paste (e.g. a truncated service-account JSON) is
  // visible to whoever reads this ack, not just to someone who happens to go looking. Code-review
  // correction: this is a SIZE AS STORED, not a decryptability check — a tampered blob can still report a
  // real number here and still get silently dropped at delivery, so the ack must not let a number read as
  // confirmation that the value is usable.
  const sizeNote = q.credentialByteLength !== null
    ? ` The stored value is ${q.credentialByteLength} byte(s) as stored (size only, not a check that it ` +
      `will actually decrypt) — if that looks too short for what you meant to paste, ask the human to re-answer this request.`
    : "";
  return (
    `Provided and stored securely — not returned via this tool. It is delivered automatically as ` +
    `${q.credentialEnvVar} into every new or resumed session of this project — no human re-typing needed.` +
    ` A session already running right now will only see it on its NEXT resume or restart, not immediately.` +
    ` If the stored value can't be decrypted at spawn time it is silently DROPPED rather than delivered —` +
    ` ask your operator to re-answer this request if the env var never shows up.${sizeNote}`
  );
}

/**
 * Derive a permission answer's structured grant fields — `{scope, expiresAt, lapsed}` — from the
 * human's ANSWER-TIME `decidedScope`/`decidedExpiresAt`, never the ask-time `permissionScopeHint`/
 * `permissionExpiresAt` hint. Shared by `questionPullItem` and `questionAnswerByType` so the two read
 * surfaces can never drift. NULL-SAFE for a pre-card row (both `decided*` fields null): surfaces
 * `{scope:null, expiresAt:null, lapsed:false}`, never mistaken for an expired one.
 * @decision sha:61533eab — advisory-display only: Loom never itself enforces, revokes, or re-checks a
 * live grant against `lapsed` — the manager holding the grant must read it and honor it.
 */
export function permissionGrant(q: Question): { scope: PermissionScope | null; expiresAt: string | null; lapsed: boolean } {
  return {
    scope: q.decidedScope,
    expiresAt: q.decidedExpiresAt,
    lapsed: isPermissionLapsed(q.decidedExpiresAt),
  };
}

/** True for a daemon-filed ssh_exec hold's action text (the reserved prefix). */
export function isSshApprovalAction(action: string | null | undefined): boolean {
  return typeof action === "string" && action.startsWith(SSH_APPROVAL_ACTION_PREFIX);
}

/** The ONE lapse predicate lives in `@loom/shared` so the Requests UI's Revoke offer reads the same rule the
 *  `ssh_exec` hold's redemption (`connections/sshApproval.ts`) enforces; re-exported here for its callers. */
export { isPermissionLapsed };

/** A profile field's live value counts as "set" — the generic presence check `computeFulfillment` below
 *  falls back to when the asker didn't declare an `expectedValue`: null/undefined is never present, an
 *  array is present only once non-empty (mirrors `capabilities`/`connections`'s empty-array default),
 *  a boolean is present only when `true` (mirrors every opt-in boolean's off-by-default), and anything
 *  else (a non-empty string, an enum member like `harness`) is present outright. */
function isProfileValuePresent(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "boolean") return v === true;
  return true;
}

/**
 * An approval is an AUTHORIZATION, not evidence the write happened (card 3880f783) — this derives
 * `fulfillment: {state, detail}` for ONE "permission" answer, from the asker's declared `fulfillmentTarget`
 * (see its own doc) checked against the LIVE profile row, recomputed fresh on EVERY call — never cached on
 * the `Question` row, so the answer self-corrects the moment the human write actually lands.
 *
 * Four DISJOINT string states (never a boolean+null, so "nothing measured" can never be misread as "measured
 * false"):
 *   - "unknown" — no `fulfillmentTarget` was declared at ask time. Today's status quo, unconditionally —
 *     the overwhelming majority of permission asks (nothing here changes for them).
 *   - "unwritable" — the declared target can never be observed: `key` doesn't name a real `Profile` field
 *     (checked LIVE against `PROFILE_FIELD_NAMES`, the schema-derived enumeration — never hand-copied, so
 *     this can't itself drift from the real schema), or `profileId` no longer resolves to an existing
 *     profile. `detail` names which.
 *   - "not_yet_done" — the target resolves and was checked, but the live value doesn't (yet) match: an
 *     `expectedValue` was given and the live value differs, or none was given and `isProfileValuePresent`
 *     is false. A MEASURED false, never conflated with "unknown".
 *   - "fulfilled" — the live value matches.
 *
 * @decision 3880f783 — "unwritable" is not a full audit of every profile write path: `Db.insertProfile`/
 * `updateProfile`'s manual per-column binding isn't covered — a field dropped there reads "not_yet_done"
 * forever, indistinguishable from "just not done yet".
 */
export function computeFulfillment(db: Db, q: Question): { state: "unknown" | "unwritable" | "not_yet_done" | "fulfilled"; detail: string | null } {
  if (q.type !== "permission" || !q.fulfillmentTarget) return { state: "unknown", detail: null };
  const { profileId, key, expectedValue } = q.fulfillmentTarget;
  if (!(PROFILE_FIELD_NAMES as readonly string[]).includes(key)) {
    return { state: "unwritable", detail: `"${key}" is not a recognized profile field` };
  }
  const profile = db.getProfile(profileId);
  if (!profile) {
    return { state: "unwritable", detail: `profile ${profileId} no longer exists` };
  }
  const value = (profile as unknown as Record<string, unknown>)[key];
  const fulfilled = "expectedValue" in q.fulfillmentTarget
    ? JSON.stringify(value) === JSON.stringify(expectedValue)
    : isProfileValuePresent(value);
  return fulfilled ? { state: "fulfilled", detail: null } : { state: "not_yet_done", detail: null };
}

/**
 * Shape ONE pulled-and-consumed `Question` into `question_pull`'s agent-facing payload (card 695ebab0),
 * branching by `type`. A "credential" answer NEVER surfaces a secret here — there is none to surface: the
 * `Question` object itself never carries it (db.ts's `toQuestion` deliberately never maps `secret_blob`)
 * — the agent only ever gets an ack. A "permission" answer surfaces `approved` (derived from
 * `chosenOption`) instead of a raw option string, since the REST answer route constrains a permission's
 * `chosenOption` to exactly one of `PERMISSION_ANSWERS` — the SAME shared const this derivation compares
 * against, so the write-side validation and this read-side derivation can never drift apart. It also
 * surfaces the human's structured `{scope, expiresAt, lapsed}` grant (`permissionGrant` above) so a
 * recycled successor manager can re-check the actual decided grant instead of inheriting a belief. A
 * "permission" entry also surfaces `fulfillment: {state, detail}` (card 3880f783, `computeFulfillment`) —
 * whether the authorized write was actually OBSERVED to happen, computed fresh from `db` on every call.
 */
export function questionPullItem(q: Question, db: Db, noteFile?: string | null): Record<string, unknown> {
  if (q.type === "credential") {
    return { questionId: q.id, title: q.title, type: q.type, ack: credentialAck(q), attachments: q.attachments };
  }
  if (q.type === "permission") {
    return {
      questionId: q.id, title: q.title, type: q.type, approved: q.chosenOption === PERMISSION_ANSWERS[0], ...noteFields(q.note, noteFile),
      ...permissionGrant(q), fulfillment: computeFulfillment(db, q), attachments: q.attachments,
    };
  }
  return { questionId: q.id, title: q.title, type: q.type, chosenOption: q.chosenOption, ...noteFields(q.note, noteFile), attachments: q.attachments };
}

/**
 * Longest answer `note` any Requests read tool inlines, in chars. An owner's answer can be a pasted
 * document; past this the read surfaces return a `[TRUNCATED n of m chars]` excerpt plus `noteChars`
 * (the full length), and — where the full text is needed (`question_pull`, `task_request_get`) — a
 * `noteFile` pointing at the verbatim UTF-8 text in the CALLER's own Loom scratch dir. Sized well under
 * {@link SPILL_INLINE_BUDGET_CHARS} so a few such notes still fit one pull / one list page.
 */
export const NOTE_INLINE_MAX_CHARS = 12_000;

/**
 * Hard cap on an owner's answer `note` at the human REST answer route, in chars. Sized for the largest
 * legitimate answer (a pasted spec/log of ~40K words) with room to spare, yet far below the 465k-char
 * paste that was lost; anything bigger is refused 413 instead of being stored.
 */
export const REQUEST_ANSWER_NOTE_MAX_CHARS = 200_000;
/** Fastify body limit for the answer route: the note cap at 4 UTF-8 bytes/char worst case, plus slack. */
export const REQUEST_ANSWER_BODY_LIMIT_BYTES = 1_048_576 + REQUEST_ANSWER_NOTE_MAX_CHARS * 4;

const NOTE_SPILL_SUBDIR = "request-note-spills";

/** `{note}` as-is when within budget (byte-identical to the unbounded shape); otherwise the excerpt with its
 *  `[TRUNCATED n of m chars]` marker, plus `noteChars` and (when given) `noteFile`. Never logs the content. */
function noteFields(note: string | null, noteFile?: string | null): Record<string, unknown> {
  if (note === null || note.length <= NOTE_INLINE_MAX_CHARS) return { note };
  let cut = NOTE_INLINE_MAX_CHARS;
  const last = note.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1; // never split a surrogate pair
  const where = noteFile ? ` — full text at noteFile` : ` — full text not available inline`;
  return {
    note: `${note.slice(0, cut)}\n[TRUNCATED ${cut} of ${note.length} chars${where}]`,
    noteChars: note.length,
    ...(noteFile ? { noteFile } : {}),
  };
}

/** Write an oversized `note` verbatim (UTF-8) to the caller's own scratch dir and verify it landed. Returns the
 *  file path, `null` when within budget (nothing to spill), or `undefined` when the spill FAILED. */
function spillNote(sessionId: string, questionId: string, note: string): string | null | undefined {
  try {
    const r = spillTextIfLarge(sessionId, NOTE_SPILL_SUBDIR, `${questionId}.txt`, note, NOTE_INLINE_MAX_CHARS);
    if (r.inline) return null;
    if (fs.statSync(r.file).size !== Buffer.byteLength(note, "utf8")) return undefined;
    return r.file;
  } catch {
    return undefined;
  }
}

/** The `note` fragment appended to a question_pull result (shared by both routers' callers). */
export function pullResultNote(remaining: number, spillFailedIds: string[]): string | undefined {
  const parts: string[] = [];
  if (remaining - spillFailedIds.length > 0) {
    parts.push(`${remaining - spillFailedIds.length} more answered request(s) exist but didn't fit this pull's inline budget — they stay 'answered' (not lost, not re-nudged); call question_pull again to fetch them.`);
  }
  if (spillFailedIds.length > 0) {
    parts.push(`${spillFailedIds.length} answered request(s) (${spillFailedIds.join(", ")}) carry a note too large to inline and could not be written to your scratch dir, so they were NOT consumed — they stay 'answered'. Retry question_pull later, or read one non-consumingly with task_request_get.`);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/**
 * Per-pull char budget for {@link pullQuestionsForAgent} (card 91fef05a) — reuses
 * {@link SPILL_INLINE_BUDGET_CHARS} DIRECTLY (not a fraction of it), the same choice every other
 * list-shaped tool response in this codebase already makes for its own row-accumulation budget (e.g.
 * `spillRowsIfLarge`'s callers) — it's already sized with headroom for the surrounding envelope/JSON-
 * quoting overhead, and a `question_pull` payload's per-row shape is no larger than theirs.
 */
export const QUESTION_PULL_BUDGET_CHARS = SPILL_INLINE_BUDGET_CHARS;

/**
 * `question_pull`'s core: agent-lineage-scoped, BOUNDED, NO-LOSS pull-and-consume (card 91fef05a — see
 * {@link Db.pullAnsweredQuestionsForAgentBounded}'s own doc for why this can't just spill an overflow to
 * a scratch file like every other unbounded-response fix in that card). Shared by BOTH `question_pull`
 * registrations (`mcp/orchestration.ts`'s manager surface, `mcp/platform.ts`'s Lead surface) so the
 * budgeting logic can never drift between them — mirrors how `buildQuestionAsk`/`cancelQuestionForAgent`
 * are already shared.
 *
 * `sizeOf` is `questionPullItem`'s own SERIALIZED size per row (`JSON.stringify(questionPullItem(q, db)).
 * length` — consistent with the transcript truncation fix's `serializedLen`, card 91fef05a reviewer
 * finding 2) — the real cost of what actually reaches the tool-result cap, not an underestimate of it.
 *
 * Returns `items` (the projected, consumed rows — what the caller inlines as `questions`) and
 * `remaining` (answered rows left untouched, still `answered`, for a follow-up pull). `consumedIds` is
 * for the caller's own nudge-purge (`purgeAnsweredQuestionNudges`) — ONLY the ids actually consumed this
 * call, never the full answered set, since an un-consumed row's push-nudge is still live and must not be
 * purged out from under it.
 */
export function pullQuestionsForAgent(
  db: Db, agentId: string, consumedAt: string, callerSessionId: string,
): { items: Record<string, unknown>[]; consumedIds: string[]; remaining: number; spillFailedIds: string[] } {
  // ORDER IS THE SAFETY PROPERTY: an over-budget note is written verbatim to the CALLER's scratch dir
  // from inside `sizeOf`, i.e. BEFORE the DB layer flips that row to 'consumed'. A failed spill returns
  // null, which leaves the row 'answered' (un-consumed) so it can be pulled again.
  const files = new Map<string, string>();
  const spillFailedIds: string[] = [];
  const { consumed, remaining } = db.pullAnsweredQuestionsForAgentBounded(
    agentId, consumedAt, QUESTION_PULL_BUDGET_CHARS,
    (q) => {
      if (q.note !== null && q.note.length > NOTE_INLINE_MAX_CHARS && !files.has(q.id)) {
        const file = spillNote(callerSessionId, q.id, q.note);
        if (file === undefined) { if (!spillFailedIds.includes(q.id)) spillFailedIds.push(q.id); return null; }
        if (file !== null) files.set(q.id, file);
      }
      return JSON.stringify(questionPullItem(q, db, files.get(q.id))).length;
    },
    callerSessionId,
  );
  return {
    items: consumed.map((q) => questionPullItem(q, db, files.get(q.id))),
    consumedIds: consumed.map((q) => q.id), remaining, spillFailedIds,
  };
}

/**
 * The per-type ANSWER shape shared by `taskRequestGetItem` and `auditRequestItem` (card 59489267) — same
 * branching/fields as `questionPullItem`, but safe to call on a row in ANY state (not just a freshly-
 * answered one `question_pull` just drained). Same credential never-echo guarantee as `questionPullItem` —
 * see `credentialAck`. Exported so both non-consuming read surfaces (task-scoped and cross-project audit)
 * share this ONE branching implementation instead of drifting apart. The permission branch also surfaces
 * `permissionGrant`'s structured `{scope, expiresAt, lapsed}` and `fulfillment` (card 3880f783) regardless
 * of `hasAnswer` — an authorization can be declared as a checkable target before it's even answered.
 * @decision sha:b89531d1 — do not derive a pending/cancelled row's answer fields as a false-ish value
 * (`approved:false`, a fabricated credential ack) — surface `null`, so "never answered" is never misread
 * as "denied" or an empty ack.
 */
export function questionAnswerByType(q: Question, db: Db, noteFile?: string | null): Record<string, unknown> {
  const hasAnswer = q.state === "answered" || q.state === "consumed";
  // Card 432765ab — attachments are an ASK-time fact, independent of answer state/type, so every branch
  // surfaces the SAME `q.attachments` (the already-redacted public shape — see `toQuestion`'s own
  // mapping). Both callers of this function (`taskRequestGetItem`, `auditRequestItem`) get it for free.
  if (q.type === "credential") {
    return { ack: hasAnswer ? credentialAck(q) : null, attachments: q.attachments };
  }
  if (q.type === "permission") {
    return {
      approved: hasAnswer ? q.chosenOption === PERMISSION_ANSWERS[0] : null, ...noteFields(q.note, noteFile),
      ...permissionGrant(q), fulfillment: computeFulfillment(db, q), attachments: q.attachments,
    };
  }
  return { chosenOption: q.chosenOption, ...noteFields(q.note, noteFile), attachments: q.attachments };
}

/**
 * Shape ONE `Question` (any state) into `task_request_get`'s full-detail agent-facing payload (card
 * 988bb585) — the FULL ask (body/options/recommendation/type/state) plus its answer-by-type (see
 * `questionAnswerByType`). Distinct from `questionPullItem`: this is a NON-CONSUMING read reachable for
 * a request in ANY state, not just a freshly-pulled 'answered' one. NEVER returns `secret_blob` for a
 * "credential" request — mirrors `questionPullItem`'s credential branch exactly (shared `credentialAck`);
 * structurally guaranteed too, since the `Question` object this reads never carries it in the first place
 * (db.ts's `toQuestion` deliberately never maps `secret_blob`).
 *
 * `provisioning` (card 193de09e) surfaces the non-secret auto-provisioning audit trail — the REQUESTED
 * target (name/host/binding, ask-time) plus the RESULT (connectionId/bindingState, answer-time) — for the
 * Platform Auditor and the board's connected-requests read. Always present (even for a non-provisioning
 * credential ask, or a non-credential type) so callers don't have to branch on its absence; every field is
 * null/"none" when provisioning was never requested.
 */
export function taskRequestGetItem(q: Question, db: Db, callerSessionId?: string): Record<string, unknown> {
  // An oversized note is clamped inline; the full text goes to the caller's own scratch dir (a non-consuming
  // read, so a failed spill just leaves the excerpt — nothing is lost, the note stays in the DB).
  const file = callerSessionId && q.note !== null && q.note.length > NOTE_INLINE_MAX_CHARS
    ? spillNote(callerSessionId, q.id, q.note) : null;
  return {
    id: q.id, type: q.type, title: q.title, body: q.body,
    options: q.options, recommendation: q.recommendation,
    state: q.state, taskId: q.taskId,
    createdAt: q.createdAt, answeredAt: q.answeredAt,
    ...questionAnswerByType(q, db, file ?? null),
    provisioning: provisioningAudit(q),
    // question_cancel/dismiss — null unless state:"cancelled". Surfaced here (and in auditRequestItem
    // below) so a task/audit reader can tell WHY a request left the pending inbox without an answer.
    cancelledReason: q.cancelledReason, cancelledBy: q.cancelledBy,
  };
}

/**
 * The non-secret auto-provisioning audit shape (card 193de09e) shared by `taskRequestGetItem` and
 * `auditRequestItem` — NEVER the secret value, only the requested target + the created/updated
 * Connection's id + the binding's pending/applied/none state.
 */
function provisioningAudit(q: Question): Record<string, unknown> {
  return {
    requested: q.provisionTarget
      ? { connectionName: q.provisionTarget.connection.name, host: q.provisionTarget.connection.host, bindingProfileId: q.provisionTarget.binding?.profileId ?? null }
      : null,
    connectionId: q.provisionConnectionId,
    bindingState: q.provisionBindingState,
  };
}

/**
 * Shape ONE request (any state, any project) — enriched with its asking session's `agentId` (joined
 * server-side by `db.listQuestionsForAudit`; not a column on the `Question` row itself) — into the
 * Platform Auditor's cross-project `requests_list` payload (card 59489267). Title-altitude + answer-by-
 * type, NOT the full body/options/recommendation (that's `task_request_get`'s job): the audit LIST spans
 * every project's Requests at once, so it stays bounded the way `task_requests_list`'s rows do, plus the
 * identity fields (`projectId`/`loomSessionId`/`agentId`/`taskId`) a cross-project triage needs that a
 * single-project caller already knows from context. NON-CONSUMING; shares `questionAnswerByType` with
 * `taskRequestGetItem` so the credential never-echo guarantee (never `secret_blob`, only `ack`) can never
 * drift between the two read surfaces. `sessionId` → `loomSessionId` (the asking session's own DAEMON id,
 * see `Session`'s session-id naming policy doc in `@loom/shared`).
 * @decision 7fcb586a — never name a new/renamed output field carrying a Loom session id anything but
 * `loomSessionId` (never a bare `sessionId`); `test/audit-requests-list.mjs`, the only other consumer of
 * the pre-rename name, was updated in lockstep with this rename.
 *
 * `loomSessionId` here is the CURRENT routing target (`Question.sessionId`), NOT provenance — a reader
 * wanting the filer must use `filedBySessionId` instead.
 * @decision cb7d6998 — a `null` `filedBySessionId` on a pre-field row is genuinely unrecoverable, not
 * merely unmigrated — do not assume it can be backfilled.
 *
 * `stale` (card 5ea0153c, joined by `db.listQuestionsForAudit`) is `true` only for a still-`pending`
 * request whose current routing target isn't live right now — see that method's own doc for the exact
 * predicate. A soft flag, never an auto-cancel: a moot-LOOKING ask can still be one the owner wants to
 * answer, so this never suppresses or alters anything else in the row.
 */
export function auditRequestItem(q: Question & { agentId: string | null; stale: boolean }, db: Db): Record<string, unknown> {
  return {
    id: q.id, projectId: q.projectId, loomSessionId: q.sessionId, filedBySessionId: q.filedBySessionId,
    agentId: q.agentId, taskId: q.taskId,
    type: q.type, title: q.title, state: q.state,
    createdAt: q.createdAt, answeredAt: q.answeredAt, consumedAt: q.consumedAt,
    ...questionAnswerByType(q, db),
    provisioning: provisioningAudit(q),
    // question_cancel/dismiss — null unless state:"cancelled". See taskRequestGetItem's twin field.
    cancelledReason: q.cancelledReason, cancelledBy: q.cancelledBy,
    stale: q.stale,
  };
}

/**
 * Agent-lineage-scoped cancel — the shared implementation behind BOTH `question_cancel` MCP tool
 * registrations (mcp/orchestration.ts's manager surface, mcp/platform.ts's Lead surface) so the two
 * callers' ownership-check + error-shaping can never drift apart, mirroring how `buildQuestionAsk` is
 * shared for the ask side. Rejects a question asked by a DIFFERENT agent lineage, a genuinely unknown id,
 * and (via `Db.cancelQuestion`'s throw) one that already left 'pending'.
 * @decision sha:b89531d1 — scope the ownership check to `sessions.agent_id`, never the exact asking
 * session id, so a recycle successor can still cancel a predecessor's still-pending ask; and never throw
 * a generic rejection on a race — name the row's actual current state (e.g. "already answered").
 */
export function cancelQuestionForAgent(
  db: Db,
  askerSessionId: string,
  questionId: string,
  reason: string | undefined,
): { cancelled: true; questionId: string } | { error: string } {
  const asker = db.getSession(askerSessionId);
  if (!asker) return { error: "session not found" };
  const question = db.getQuestion(questionId);
  if (!question) return { error: "question not found" };
  const askingSession = db.getSession(question.sessionId);
  if (!askingSession || askingSession.agentId !== asker.agentId) {
    return { error: "you may only cancel a request asked by your own agent lineage — not another agent's" };
  }
  try {
    const cancelled = db.cancelQuestion(questionId, { reason: reason?.trim() || null, cancelledBy: "agent" });
    if (!cancelled) return { error: "question not found" };
    return { cancelled: true, questionId: cancelled.id };
  } catch (e) {
    const message = (e as Error).message;
    if (message.includes("already answered")) {
      return { error: "cannot cancel — this request was just answered; call question_pull to get the answer instead of discarding it" };
    }
    return { error: message };
  }
}

/**
 * `question_amend` (card 5ea0153c) — the shared implementation behind BOTH `question_amend` MCP tool
 * registrations (mcp/orchestration.ts's manager surface, mcp/platform.ts's Lead surface), mirroring how
 * `cancelQuestionForAgent` is shared. Updates a still-PENDING request's title/body/options IN PLACE
 * instead of a cancel-and-refile — a pending request has by definition not been answered, so there is no
 * answer to invalidate by editing the ask underneath it. Same agent-lineage ownership scope as
 * `cancelQuestionForAgent`/`question_pull` (a recycle successor can still amend a predecessor's still-
 * pending ask); same pending-only + observed-not-assumed discipline via `Db.amendQuestion`'s throw.
 *
 * `options` may only be amended on a `type:"decision"` request — every other type always carries `options:
 * null` (see `Question.options`'s own doc), so amending it there would silently manufacture a field the
 * type doesn't have.
 */
export function amendQuestionForAgent(
  db: Db,
  askerSessionId: string,
  questionId: string,
  patch: { title?: string; body?: string; options?: string[] },
): { amended: true; questionId: string; title: string } | { error: string } {
  const asker = db.getSession(askerSessionId);
  if (!asker) return { error: "session not found" };
  const question = db.getQuestion(questionId);
  if (!question) return { error: "question not found" };
  const askingSession = db.getSession(question.sessionId);
  if (!askingSession || askingSession.agentId !== asker.agentId) {
    return { error: "you may only amend a request asked by your own agent lineage — not another agent's" };
  }
  if (patch.title === undefined && patch.body === undefined && patch.options === undefined) {
    return { error: "at least one of title/body/options is required" };
  }
  if (isSshApprovalAction(question.permissionAction)) {
    return { error: "this request is a daemon-filed ssh command hold; it cannot be amended" };
  }
  if (patch.options !== undefined && question.type !== "decision") {
    return { error: `options can only be amended on a "decision" request (this one is type:"${question.type}")` };
  }
  try {
    const amended = db.amendQuestion(questionId, patch);
    if (!amended) return { error: "question not found" };
    // The POST-amend title (unchanged if only body/options were amended) — the caller's `question_amended`
    // event-emit twin (mcp/orchestration.ts, mcp/platform.ts) uses this directly rather than a second
    // `db.getQuestion` round-trip.
    return { amended: true, questionId: amended.id, title: amended.title };
  } catch (e) {
    const message = (e as Error).message;
    if (message.includes("already answered")) {
      return { error: "cannot amend — this request was just answered; call question_pull to get the answer instead of editing a moot ask" };
    }
    return { error: message };
  }
}

/**
 * The minimal pty surface `resolveOwnerTextForQuestionResolve` needs — structural, not `PtyHost` itself,
 * so this module stays pty-agnostic like every other function here. Every method is optional-chained by
 * the caller below, matching how both registrations already treat an absent `pty`.
 */
export interface OwnerTextPtySource {
  getActiveTurnOwnerText(sessionId: string): string | null;
  getRecentOwnerTurns?(sessionId: string): string[];
  hasRaceDiscardedOwnerSubmit?(sessionId: string): boolean;
  getOwnerSubmitDiscardReason?(sessionId: string): "race" | "unverified" | null;
}

/**
 * `question_resolve`'s ownerText/dropped-submit derivation, shared verbatim by BOTH registrations
 * (`mcp/orchestration.ts`, `mcp/platform.ts`) so they can never drift apart on this logic the way the
 * plain inline fallback expression once could have (card d326c3c2). The dropped-submit marker (a race
 * discard OR an unverified/superseded raw owner submit) is checked ONLY in
 * the fallback — see `resolveQuestionForAgent`'s own doc for why it's independent of whatever `ownerText`
 * resolves to.
 *
 * @decision 2400d0bc — RULED: the active-turn branch (`activeOwnerText !== null`) deliberately never
 * consults `hasRaceDiscardedOwnerSubmit`/rank, even if a marker was set since by a later, unrelated
 * submit — see that record's "Follow-up" section for why.
 */
export function resolveOwnerTextForQuestionResolve(
  pty: OwnerTextPtySource | undefined,
  sessionId: string,
): { ownerText: string | null; discard: OwnerSubmitDiscard } {
  const activeOwnerText = pty?.getActiveTurnOwnerText(sessionId) ?? null;
  const marked = activeOwnerText === null && (pty?.hasRaceDiscardedOwnerSubmit?.(sessionId) ?? false);
  const ownerText = activeOwnerText ?? pty?.getRecentOwnerTurns?.(sessionId)?.[0] ?? null;
  // @decision 1262d003 — the single source of the reason: a marker with no reason reader is the legacy "race".
  const discard: OwnerSubmitDiscard = marked ? (pty?.getOwnerSubmitDiscardReason?.(sessionId) ?? "race") : null;
  return { ownerText, discard };
}

/** @decision 1262d003 — why an owner terminal submit was dropped unattributed; null = nothing was dropped. */
export type OwnerSubmitDiscard = null | "race" | "unverified";

/**
 * `question_resolve` — the shared implementation behind BOTH manager (`mcp/orchestration.ts`) and Lead
 * (`mcp/platform.ts`) registrations, mirroring how `cancelQuestionForAgent` is shared. Lets an asker mark
 * its OWN still-pending Request answered from a live owner chat reply, instead of the file-then-cancel
 * workaround (the owner's reasoning otherwise only exists in chat scrollback, and the Requests history
 * shows "cancelled"/moot rather than "answered").
 * @decision 308259e5 — do not cancel-and-refile a conversationally-answered `question_ask` to mark it
 * resolved — that loses the owner's actual reasoning to chat scrollback (it lands 'cancelled'/moot);
 * use `question_resolve` instead to capture the owner's own words as the note.
 *
 * Do NOT "harden" this into a second confirm round-trip to match that ladder — it defends against an
 * injection-exposed relay channel this loopback-only composer path was never exposed to.
 *
 * **THE ANTI-FABRICATION INVARIANT (load-bearing — do not weaken):** `note` is ALWAYS `ownerText` — the
 * CALLER-SUPPLIED, server-captured-verbatim text of an owner-authored turn, never something the agent
 * writes or paraphrases. Falls back from the session's CURRENT in-flight turn to its single most-recent
 * owner-authored turn when the current turn isn't owner-formed; this is what lets an agent resolve its
 * OWN question's answer without reopening the self-answer hole the human-only
 * `POST /api/questions/:id/answer` route exists to close.
 * @decision ca341979 — never scan the whole owner-turn window for a match; always take `[0]` (the single
 * most-recent owner-authored turn), and never concatenate multiple turns into one string before matching
 * — mirrors why `isVerbatimOwnerSubstringRecent` checks each turn independently.
 *
 * Rejects (mirroring `cancelQuestionForAgent`'s ownership scoping + the REST answer route's per-type
 * validation): an unknown session/question; a question asked by a DIFFERENT agent lineage; a
 * non-'pending' question (an answered/consumed/cancelled question is never re-answered); `null`
 * `ownerText` (no owner-authored turn at all yet this session — nothing to attest, current or recent);
 * a dropped-owner-submit marker (a fresh raw-terminal owner reply raced an already-outstanding submit()
 * and was discarded, OR was never confirmed/was superseded by a Loom submit — either way never
 * misattributed; falling back to `getRecentOwnerTurns[0]` here would
 * silently quote a STALE, earlier owner turn as if it answered the owner's latest, lost reply — refused
 * instead, checked BEFORE the `ownerText === null` case so a stale fallback value is never reached);
 * `type:"credential"` (secrets stay on the encrypted human-only REST flow, never chat text); and a
 * `chosenOption` that doesn't match what the question actually offers (its `options` for "decision", or
 * `PERMISSION_ANSWERS` for "permission" — REQUIRED for "permission", optional-but-validated for
 * "decision", and refused outright for a question with no offered options at all).
 *
 * Reuses `db.answerQuestion` verbatim — the SAME write the human REST route makes, so the resulting
 * 'answered' row is identical in shape to a REST answer: `question_pull`/`listAnsweredStuckQuestions`/
 * history all behave exactly as they do for any other answer, no new terminal state.
 */
export function resolveQuestionForAgent(
  db: Db,
  askerSessionId: string,
  questionId: string,
  chosenOption: string | undefined,
  ownerText: string | null,
  discard: OwnerSubmitDiscard,
): { resolved: true; questionId: string; chosenOption: string | null; note: string } | { error: string } {
  if (discard === "unverified") {
    return {
      error: "a reply typed directly in the terminal could not be verified against what the engine " +
        "actually received (the terminal's keystrokes can't be replayed exactly — e.g. after editing, " +
        "pasting or recalling text) — rather than risk recording the wrong text, nothing was attributed. " +
        "Ask the owner to send the reply again from the chat composer, or have them answer via the web " +
        "Requests UI instead.",
    };
  }
  if (discard === "race") {
    return {
      error: "a reply typed directly in the terminal raced an in-flight agent turn and wasn't captured " +
        "— rather than risk recording the wrong turn's text, nothing was attributed. Ask the owner to " +
        "repeat their reply once nothing else is in flight, or have them answer via the web Requests UI " +
        "instead.",
    };
  }
  if (ownerText === null) {
    return {
      error: "no owner reply yet this session — question_resolve can only act on the owner's own " +
        "composer message, current turn or a recent one; wait for the owner's reply to land, then call " +
        "this again",
    };
  }
  const asker = db.getSession(askerSessionId);
  if (!asker) return { error: "session not found" };
  const question = db.getQuestion(questionId);
  if (!question) return { error: "question not found" };
  const askingSession = db.getSession(question.sessionId);
  if (!askingSession || askingSession.agentId !== asker.agentId) {
    return { error: "you may only resolve a request asked by your own agent lineage — not another agent's" };
  }
  if (question.state !== "pending") {
    return { error: `question is already ${question.state}, not pending` };
  }
  if (isSshApprovalAction(question.permissionAction)) {
    return { error: "an ssh command hold can only be answered by the owner in the decision inbox — question_resolve refuses it" };
  }
  if (question.type === "credential") {
    return {
      error: "a credential request must be answered via the secure human-only REST flow (the owner " +
        "provides the secret directly), never through chat text — question_resolve refuses type:\"credential\"",
    };
  }
  const hasOptions = !!(question.options && question.options.length > 0);
  let resolvedChosenOption: string | null = null;
  if (question.type === "permission") {
    if (!chosenOption || !(PERMISSION_ANSWERS as readonly string[]).includes(chosenOption)) {
      return { error: `chosenOption is required for a "permission" request and must be one of: ${PERMISSION_ANSWERS.join(", ")}` };
    }
    resolvedChosenOption = chosenOption;
  } else if (chosenOption != null) {
    if (!hasOptions) {
      return { error: "this question has no offered options — omit chosenOption; the owner's reply is captured verbatim as the note" };
    }
    if (!question.options!.includes(chosenOption)) {
      return { error: `chosenOption must be one of: ${question.options!.join(", ")}` };
    }
    resolvedChosenOption = chosenOption;
  }
  const updated = db.answerQuestion(questionId, { chosenOption: resolvedChosenOption, note: ownerText, answeredAt: new Date().toISOString() });
  if (!updated) return { error: "question was answered or changed concurrently — nothing to resolve" };
  return { resolved: true, questionId: updated.id, chosenOption: updated.chosenOption, note: updated.note ?? ownerText };
}

/**
 * `question_ask`'s optional `supersedes:<questionId>` handling — the asker names the exact prior ask
 * it's replacing, explicitly, at the moment it knows; never an auto-detected "obviously replaces" guess.
 * @decision sha:8839da43 — do not build an auto-detected "this ask obviously replaces that one"
 * heuristic — it will eventually guess wrong and silently cancel a live owner ask; require an explicit
 * `supersedes:<id>` instead.
 *
 * Reuses `cancelQuestionForAgent` VERBATIM — the identical agent-lineage ownership check, pending-only
 * constraint, and atomic answer-race refusal as the standalone `question_cancel` tool; this never forks a
 * parallel cancel implementation. The `reason` stamped on the cancelled row links back to the new ask
 * (id + title) so a human reading the retained history sees WHY it was withdrawn.
 *
 * Load-bearing: the new ask is filed **regardless** of whether the supersede succeeds. A failed supersede
 * (the named ask was already answered/cancelled in the meantime, is unknown, or belongs to another agent)
 * is reported back to the caller in the returned `supersede` field — never silently swallowed — but it
 * NEVER blocks or discards the caller's actual new ask, and it can never clobber an answer the human
 * already gave (the same guarantee `question_cancel` itself makes).
 *
 * **CALL-ORDER CONTRACT — not a transaction, an ordering guarantee:** both callers MUST `db.insertQuestion`
 * the new ask BEFORE calling this function, never after. There is no DB transaction spanning the two writes
 * (insert + cancel), so the ORDER is what makes every failure mode safe: if the insert itself throws
 * (constraint/IO error), nothing has been cancelled yet — the prior ask stays exactly as it was. If THIS
 * call fails/throws instead, the new ask is already filed and the prior ask simply stays `pending`
 * (visible, redundant, but never lost). Reversing the order would open a window where a failed insert
 * leaves the prior ask cancelled with NO replacement filed — the owner's pending decision would vanish with
 * nothing in its place, exactly the failure this whole feature exists to prevent. Always fail toward the
 * harmless outcome (a stale-but-present duplicate ask), never the unrecoverable one (a vanished ask).
 *
 * Called with the SAME `askerSessionId` as the new ask's own asker, from both `question_ask` registrations
 * (mcp/orchestration.ts's manager surface, mcp/platform.ts's Lead surface) so ownership is scoped to that
 * one caller's own agent lineage in both places, identically.
 */
export function applySupersede(
  db: Db,
  askerSessionId: string,
  supersedesId: string,
  newQuestion: Question,
): { cancelled: true; questionId: string } | { error: string } {
  const reason = `superseded by a newer ask: "${newQuestion.title}" (question ${newQuestion.id})`;
  return cancelQuestionForAgent(db, askerSessionId, supersedesId, reason);
}

/** The `{items,total,returned,offset,hasMore}` envelope shape both `requests_list` sites return. */
export interface PagedResult<T> {
  items: T[];
  total: number;
  returned: number;
  offset: number;
  hasMore: boolean;
}

/**
 * ONE shared pager for the two sibling `requests_list` tools (mcp/orchestration.ts's manager surface,
 * mcp/audit.ts's Auditor surface) — closes a two-path divergence where the manager side carried the
 * `{items,total,returned,offset,hasMore}` truncation-signal envelope (card a193398f) while the Auditor
 * side stayed a bare, silently-capped array (card requests-list-two-path-cap-asymmetry). Both call sites
 * now slice + shape through this ONE function so the envelope can't drift apart again; the caller still
 * does its own `db.listQuestionsForAudit` (scoping differs: project-scoped for the manager, cross-project
 * for the Auditor) and its own `.map(auditRequestItem)`, since `pageRequests` only knows about slicing —
 * generic over any row type, not the Requests shape specifically.
 */
export function pageRequests<T>(
  all: T[],
  opts: { limit?: number; offset?: number },
  defaultLimit: number,
): PagedResult<T> {
  const offset = opts.offset ?? 0;
  const limit = opts.limit ?? defaultLimit;
  const items = all.slice(offset, offset + limit);
  return { items, total: all.length, returned: items.length, offset, hasMore: offset + items.length < all.length };
}
