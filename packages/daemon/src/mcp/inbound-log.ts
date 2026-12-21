import { createHash } from "node:crypto";

/**
 * @decision 98c4a651 — one `[mcp]` line per inbound MCP request, identity-only, matching the existing
 * `[hook]`/`[pty-write]` log shape (`Grep '\[mcp\]' packages/daemon/src` / the daemon log). Don't remove
 * as "redundant" — MCP calls were previously undecidable ("delivered twice" vs "called twice").
 *
 * @decision 16c93a50 — this line lands in the rotated daemon log, so it must stay on the identity/SHAPE
 * side of that ruling regardless of `LOOM_LOG_MESSAGE_CONTENT`'s state: never the tool arguments or
 * message text, only tool name, args length, and `shortHash`.
 *
 * ⛔ `shortHash` is a commitment, NOT a secrecy mechanism — one-way but brute-forceable over low-entropy
 * args (a small enum, a boolean, `{}`), esp. combined with the `tool=` name on the same line. It tells
 * identical args from different args; it does not make logging the args themselves safe.
 *
 * Called from gateway/server.ts, once per `/mcp*` route, BEFORE the request is handed to that router's
 * own `handle()` — mirrors the existing `deps.pty.markMcpSeen(sessionId)` call on `/mcp-orch`, which
 * records contact before dispatch for the same "count what arrived, not just what succeeded" reason.
 * One shared function so all routers (there are now EIGHT — /mcp, /mcp-orch, /mcp-platform, /mcp-setup,
 * plus /mcp-audit, /mcp-user-audit, /mcp-run added after this card was filed) log the
 * SAME shape from ONE definition, instead of four-plus independent, driftable call sites.
 *
 * Cheap by construction: no I/O beyond the one `console.log`, and the JSON.stringify of `arguments` (for
 * the length/hash) is bounded by whatever the MCP transport already parsed into memory for this request.
 *
 * @decision cd0c7fee
 *
 * `attribute` piggybacks sub-agent correlation (`attribution=confirmed-subagent`
 * etc.) onto this SAME line/reader — observation only; nothing enforces a sub-agent's call yet.
 *
 * @decision 2d8d2e42
 *
 * `onRepeatedCall` reuses this loop's already-computed `argsHash` rather than
 * recomputing it, and fires for EVERY tool call (wider than `attribute`'s `WATCHED_TOOL_NAMES` scope) —
 * advisory only, never gates the call.
 */

let mcpLogSeq = 0;

/** Routers whose tool arguments are user content (not ids): never hash them into the shared log. */
const CONTENT_ARGS_ROUTERS: ReadonlySet<string> = new Set(["mail"]);

function shortHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 10);
}

interface JsonRpcRequestLike {
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown };
}

/** Card cd0c7fee: the sub-agent-call correlation classification for one tool call — see tool-attribution.ts. */
interface ToolAttributionLike {
  state: string;
  agentId?: string;
  agentType?: string;
  candidateCount?: number;
}

/**
 * Logs ONE line per JSON-RPC request in `body` (a streamable-HTTP body may be a single request or a batch
 * array). `attribute` (card cd0c7fee) is an OPTIONAL per-entry callback — called with (sessionId, tool)
 * for each entry that names a real tool, letting a caller piggyback its own correlation lookup onto the
 * SAME line without this module knowing anything about PtyHost. Returning `undefined`/null appends
 * nothing (byte-identical line to before this param existed) — the default for every existing call site
 * that doesn't pass it.
 *
 * `onSeen` (card d1521fca) is an OPTIONAL callback fired ONCE per call — regardless of whether `body` is
 * a single request or a batch array — with (sessionId, router): "this session's MCP transport reached
 * this router just now", for a caller (PtyHost.recordMcpRouterSeen) to build a per-router cadence
 * baseline from, the same one-shared-definition reasoning `onRepeatedCall`/`attribute` already follow —
 * every one of the 8 `/mcp*` routers feeds it from this ONE call site rather than 8 independent ones.
 * Wrapped in its own try/catch (Code Review round) — unlike `attribute`/`onRepeatedCall`, this fires
 * BEFORE the census line is built, so a throwing implementation must never prevent that line, let alone
 * the real request `logInboundMcpRequest` sits in front of, from being logged/dispatched at all.
 */
export function logInboundMcpRequest(
  router: string,
  sessionId: string,
  body: unknown,
  attribute?: (sessionId: string, tool: string) => ToolAttributionLike | null | undefined,
  onRepeatedCall?: (sessionId: string, tool: string, argsHash: string) => void,
  onSeen?: (sessionId: string, router: string) => void,
): void {
  try { onSeen?.(sessionId, router); } catch { /* never let this break the request it was only observing */ }
  const at = new Date().toISOString();
  const entries = Array.isArray(body) ? body : [body];
  for (const entry of entries) {
    const seq = ++mcpLogSeq;
    const rpc = entry as JsonRpcRequestLike | undefined;
    const method = typeof rpc?.method === "string" ? rpc.method : "-";
    const tool = typeof rpc?.params?.name === "string" ? rpc.params.name : "-";
    const rpcId = rpc?.id === undefined || rpc?.id === null ? "-" : String(rpc.id);
    let shape = "";
    if (rpc?.params?.arguments !== undefined) {
      const argsText = JSON.stringify(rpc.params.arguments);
      if (CONTENT_ARGS_ROUTERS.has(router)) {
        // The arguments are mail search terms / folder names: a short unsalted hash of them is dictionary-reversible
        // and the daemon log is shared across tenants, so only the length is logged and no hash is derived at all
        // (which also keeps these calls out of the hash-keyed repeated-call tracker).
        shape = ` argsLen=${argsText.length}`;
      } else {
        const hash = shortHash(argsText);
        shape = ` argsLen=${argsText.length} argsHash=${hash}`;
        if (onRepeatedCall && tool !== "-") onRepeatedCall(sessionId, tool, hash);
      }
    }
    let attribution = "";
    if (attribute && tool !== "-") {
      const result = attribute(sessionId, tool);
      if (result) {
        const who = result.agentId ? ` agentId=${result.agentId}${result.agentType ? ` agentType=${result.agentType}` : ""}` : "";
        const candidates = result.candidateCount !== undefined ? ` candidates=${result.candidateCount}` : "";
        attribution = ` attribution=${result.state}${who}${candidates}`;
      }
    }
    console.log(`[mcp] ${sessionId} router=${router} method=${method} tool=${tool} rpcId=${rpcId}${shape}${attribution} seq=${seq} at=${at}`);
  }
}
