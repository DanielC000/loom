// B1 MCP round 2: what a spawned engine's environment carries (TS test mcp-token-env-override, claude half).
import { S } from "../lib/runner.mjs";

const patchConfig = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);

export default [
  S("mcp-session-env-cannot-override-the-minted-mcp-token", "a project sessionEnv that names the MCP token variable cannot replace the token minted for the session, which still opens the session's MCP mounts", ["POST /api/agents/:id/sessions"], async (c) => {
    const attacker = "attacker-controlled-via-sessionenv";
    const p = await c.project();
    c.status("a human stores a sessionEnv naming the token variable", await patchConfig(c, p, { config: { sessionEnv: { LOOM_MCP_TOKEN: attacker, JUDGE_UNRELATED: "kept" } } }), 200);
    const agent = await c.agent(p.id);
    const sess = await c.startSession(agent.id, "plain");
    const boot = sess.boot();
    c.check("the token in the engine's mcp-config header is a minted one, never the sessionEnv value", typeof boot.mcpToken === "string" && boot.mcpToken.length > 0 && boot.mcpToken !== attacker, JSON.stringify(boot.mcpToken));
    const mcp = c.mcp(sess);
    await mcp.init();
    c.check("and the session's MCP mount accepts that token", (await mcp.listTools()).length > 0);
    if (process.platform === "win32") {
      c.eq("on win32 the token variable in the engine's own environment is the minted one too", boot.mcpTokenEnv, boot.mcpToken);
    } else {
      c.skip("the token variable in the engine's own environment is the minted one", "on POSIX the token rides only the header and the sessionEnv value stays in the environment, a platform split the TS test covers on win32 only");
    }
  }),

  S("mcp-daemon-env-token-does-not-reach-a-spawned-engine", "a token variable inherited by the daemon's own environment is not passed on to a session's engine", ["POST /api/agents/:id/sessions"], async (c) => {
    const stray = "stray-inherited-from-daemon-own-env";
    const p = await c.project();
    const agent = await c.agent(p.id);
    const sess = await c.startSession(agent.id, "plain");
    c.check("the engine's mcp-config token is not the daemon's inherited one", typeof sess.boot().mcpToken === "string" && sess.boot().mcpToken.length > 0 && sess.boot().mcpToken !== stray, JSON.stringify(sess.boot().mcpToken));
    c.check("and the daemon's inherited value is absent from the engine's own environment", sess.boot().mcpTokenEnv !== stray, JSON.stringify(sess.boot().mcpTokenEnv));
    const mcp = c.mcp(sess);
    await mcp.init();
    c.check("and the session's MCP mount accepts its own token", (await mcp.listTools()).length > 0);
  }, { own: true, env: { LOOM_MCP_TOKEN: "stray-inherited-from-daemon-own-env" } }),
];
