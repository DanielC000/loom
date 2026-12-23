import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * The ONE place every per-request MCP router (tasks, orchestration, platform, setup, audit, user-audit,
 * run, mail) decides whether a request can possibly read its tool surface, and builds the bare server for
 * one that cannot. A router's `handle()` calls {@link serverForRequest}; no router keeps its own copy.
 *
 * @decision dfc50ed2 — whitelist only (one object; initialize, ping, notifications/*); never widen it to
 * tools/call or tools/list, and never cache a built surface (registration reads mutable session state).
 */

/** Version every first-party router advertises; the single source for both the full and bare server. */
export const MCP_SERVER_VERSION = "0.1.0";

/** The `new McpServer(...)` every router's `buildServer` uses, so the full and bare servers share one identity. */
export function newRouterServer(name: string): McpServer {
  return new McpServer({ name, version: MCP_SERVER_VERSION });
}

/**
 * True only for a single JSON-RPC object whose method cannot read the tool surface. Fail-safe: a batch
 * array, a missing/non-string method, an unknown method or a non-object is NOT surface-free.
 */
export function isSurfaceFreeBody(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  const method = (body as { method?: unknown }).method;
  if (typeof method !== "string") return false;
  return method === "initialize" || method === "ping" || method.startsWith("notifications/");
}

/**
 * A server with no tools that still answers `initialize` identically to a fully built one: the SDK only
 * advertises the `tools` capability once a tool is registered, so it is declared here with the same
 * `listChanged` value the SDK's own tool registration uses.
 */
export function newHandshakeOnlyServer(name: string): McpServer {
  const server = newRouterServer(name);
  server.server.registerCapabilities({ tools: { listChanged: true } });
  return server;
}

/** The server for THIS request: the bare one for a surface-free body, else whatever `build` returns. */
export function serverForRequest(name: string, body: unknown, build: () => McpServer): McpServer {
  return isSurfaceFreeBody(body) ? newHandshakeOnlyServer(name) : build();
}
