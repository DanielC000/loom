// Seams for scenarios that read what a recycled session leaves behind: the live sessions, a session's MCP client once its engine has booted, and a session's live successor.
import { waitFor } from "./client.mjs";

export const sessionsOf = async (c) => (await c.api.get("/api/sessions")).json;

export const orchOf = async (c, id, server = "loom-orchestration") => {
  await waitFor(() => c.bootOf(id), { what: `engine boot of ${id}`, timeoutMs: 60000 });
  const m = c.mcp({ id, boot: () => c.bootOf(id) }, server);
  await m.init();
  return m;
};

export const successorOf = (c, id) => waitFor(async () => (await sessionsOf(c)).find((s) => s.recycledFrom === id && s.processState === "live"), { what: `the successor of ${id}`, timeoutMs: 60000 });
