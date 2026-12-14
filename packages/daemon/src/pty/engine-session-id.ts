import { createHash } from "node:crypto";

/**
 * The ONLY shape of engine session id Loom will capture, persist, or place on an engine argv (claude
 * `--resume`, codex `resume`). The id is attacker-influenced on capture (a SessionStart hook body, or a
 * codex rollout `session_meta` on disk), is persisted, later rides argv, names `<id>.jsonl`, and is logged.
 *
 * A deliberate, narrower departure from "canonical UUID" (every real claude/codex id IS a UUID and passes):
 * the test corpus uses hundreds of non-UUID synthetic ids, and this charset closes the same vectors — no
 * leading `-` (argv flag), no `=`/whitespace/newline/slash/backslash (argv/log injection, path traversal),
 * no leading `.`, and a 128-char cap (DB growth). Windows reserved device names (CON/NUL…) are NOT refused:
 * own-session blast radius only, and the Rust sibling uses the same rule (TS/Rust parity).
 */
const ENGINE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidEngineSessionId(id: unknown): id is string {
  return typeof id === "string" && ENGINE_SESSION_ID_RE.test(id);
}

/** A real codex conversation id is a full UUID (its rollout is `rollout-<ts>-<uuid>.jsonl`). */
const CODEX_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @decision 081a51d2 — every codex rollout lookup matches ONLY a full-UUID id against an exact `-<id>.jsonl`
 * filename suffix (case-sensitive); a fragment or non-UUID id resolves to nothing, never a victim's rollout.
 */
export function rolloutFileNamesConversation(fileName: string, conversationId: unknown): boolean {
  return typeof conversationId === "string" && CODEX_CONVERSATION_ID_RE.test(conversationId) && fileName.endsWith(`-${conversationId}.jsonl`);
}

/** Length + hash only (never the value) — for logging or erroring on an attacker-influenced field. */
export function untrustedFieldSignature(v: unknown): string {
  if (typeof v !== "string") return `<non-string ${typeof v}>`;
  return `<refused len=${v.length} hash=${createHash("sha256").update(v, "utf8").digest("hex").slice(0, 8)}>`;
}

/** The structured form of {@link untrustedFieldSignature} for a string id — same length + 8-hex hash, never the value. */
export function engineIdSignatureParts(id: string): { len: number; hash: string } {
  return { len: id.length, hash: createHash("sha256").update(id, "utf8").digest("hex").slice(0, 8) };
}

/** `SessionService.resume`'s STATIC refusal for an invalid stored id — static so it can sit on the fleet-nudge allowlist. */
export const RESUME_INVALID_ENGINE_ID_ERROR = "session is no longer resumable (stored engine session id is invalid)";

/** Throws (naming only length + hash) unless `id` is safe to put on an engine argv. */
export function assertEngineSessionIdForArgv(id: unknown, what: string): asserts id is string {
  if (!isValidEngineSessionId(id)) {
    throw new Error(`refusing to ${what}: the stored engine session id is not a valid id ${untrustedFieldSignature(id)}`);
  }
}
