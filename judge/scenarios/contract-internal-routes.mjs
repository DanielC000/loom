// The loopback `/internal/*` routes the management CLI and the hook relay drive: their full status and body, for refusals and for answers.
import { own } from "../lib/runner.mjs";
import { postHook } from "../lib/client.mjs";
import { RESPONSE, pinRoute } from "../lib/contract.mjs";

export default [
  own("contract-internal-routes", "the loopback internal routes answer with their full pinned status and body (update refusal, quarantine list/clear, shutdown without credentials, hook refusals)", ["POST /internal/update", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear", "POST /internal/merge-quarantine/clear-broad-union", "POST /internal/shutdown", "POST /internal/hook"], async (c) => {
    const p = await c.project("Contract Internal Project");
    await pinRoute(c, "update-no-credential", "POST", "/internal/update", {}, { auth: false });
    await pinRoute(c, "update-from-source", "POST", "/internal/update", {});
    await pinRoute(c, "shutdown-no-credential", "POST", "/internal/shutdown", {}, { auth: false });
    await pinRoute(c, "quarantine-list", "GET", "/internal/merge-quarantine/list");
    await pinRoute(c, "quarantine-list-no-credential", "GET", "/internal/merge-quarantine/list", undefined, { auth: false });
    await pinRoute(c, "quarantine-clear", "POST", "/internal/merge-quarantine/clear", { projectId: p.id });
    await pinRoute(c, "quarantine-clear-no-project", "POST", "/internal/merge-quarantine/clear", {});
    await pinRoute(c, "quarantine-broad-union-dry-run", "POST", "/internal/merge-quarantine/clear-broad-union", { repoPath: p.repoPath, dryRun: true });
    const sess = await c.session((await c.agent(p.id, "Contract Internal Agent")).id);
    const bad = await postHook(c.daemon, sess.id, { hook_event_name: "Stop" }, "not-the-token");
    c.golden("hook-wrong-token", bad, RESPONSE);
    const none = await postHook(c.daemon, sess.id, { hook_event_name: "Stop" }, undefined);
    c.golden("hook-missing-token", none, RESPONSE);
  }),
];
