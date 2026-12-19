// Session fixtures for the two human-spawned operator surfaces: the Platform Lead (loom-platform) and the Setup
// Assistant (loom-setup). Both run on the workspace home's seeded agent; every call is a real MCP call.
export async function operator(c, role) {
  const home = (await c.api.get("/api/setup/home")).json;
  const sess = await c.session(home.agents[0].id, role);
  const mcp = c.mcp(sess, role === "platform" ? "loom-platform" : "loom-setup");
  await mcp.init();
  const call = async (tool, args = {}) => (await mcp.call(tool, args)).data;
  return { home, homeProjectId: home.project?.id ?? home.agents[0].projectId, sess, mcp, call, raw: (tool, args = {}) => mcp.call(tool, args) };
}

export const lead = (c) => operator(c, "platform");
export const setup = (c) => operator(c, "setup");

export const isRefusal = (d) => typeof d?.error === "string" && d.error.length > 0;

/** Agents of one project over REST, by name. */
export const agentNames = async (c, projectId) => (await c.api.get(`/api/projects/${projectId}/agents`)).json.map((a) => a.name).sort();
