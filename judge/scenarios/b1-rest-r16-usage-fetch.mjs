// B1 REST round 16, the plan-usage poll's bounded fetch (TS test usage-status-bounded-fetch): the poll sends the Claude OAuth bearer token to a constant endpoint, so a redirect
// is never followed, a hung endpoint resolves on its own timeout and an oversized body is capped. The endpoint is not configurable; the judge reaches it by routing the
// daemon's own fetch through a judge-owned proxy (NODE_USE_ENV_PROXY + HTTPS_PROXY) that answers only CONNECT api.anthropic.com:443, terminates TLS with a judge certificate
// (NODE_EXTRA_CA_CERTS) and never forwards anything upstream. Fail closed: the daemon is only started with the proxy variables and the planted FAKE credentials after the
// runtime was proven to honour them, so a runtime that ignores them (an older Node, a non-Node daemon) gets a labelled skip and never reaches a real host.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { daemonCommand } from "../lib/daemon-command.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { FAKE_TOKEN, REDIRECT_TARGET, USAGE_HOST, USAGE_PATH, nodeRuntime, proxyEnv, proxyHonoured, startUsageProxy } from "../lib/usage-proxy.mjs";
import { own } from "../lib/runner.mjs";

const NOT_POLLED = "not polled yet";
const settled = (c) => waitFor(async () => { const r = await c.api.get("/api/usage/limits"); return r.json?.reason && r.json.reason !== NOT_POLLED ? r.json : null; }, { what: "the usage poll's verdict", timeoutMs: 40000 }).catch(() => null);

export default [
  own("rest-usage-limits-poll-refuses-a-redirect-gives-up-on-a-hang-and-caps-an-oversized-body", "the plan-usage poll, reached through a judge-owned proxy standing in for the constant endpoint and sent a planted fake token, reports a clean unavailable status for a 302 (the redirect target is never contacted and the token never reaches it), for an endpoint that never answers (settled on the daemon's own timeout) and for a body past the byte cap, each with its own reason", ["GET /api/usage/limits"], async (c) => {
    const dir = tempDir("lju-");
    c._cleanup.push(dir);
    const runtime = nodeRuntime(daemonCommand());
    if (!runtime || !(await proxyHonoured(runtime, dir))) {
      c.skip("the usage poll legs", "the daemon's runtime was not proven to tunnel its fetch through NODE_USE_ENV_PROXY + HTTPS_PROXY (an older Node, or a daemon that is not a Node process); it is never started with the proxy variables and the planted credentials");
      return;
    }
    const proxy = await startUsageProxy(USAGE_HOST, dir);
    c.onDone(() => proxy.close());
    fs.mkdirSync(path.join(c.daemon.sandboxHome, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(c.daemon.sandboxHome, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, expiresAt: Date.now() + 3_600_000 } }));
    c.daemon.extraEnv = { ...c.daemon.extraEnv, ...proxyEnv(proxy) };

    const leg = async (mode) => { proxy.reset(mode); await c.daemon.restart(); return settled(c); };
    const clean = (name) => {
      c.eq(`(${name}) the only tunnel the daemon opened is the usage endpoint's`, [...new Set(proxy.state.connects.map((x) => x.target))], [USAGE_HOST]);
      c.eq(`(${name}) the proxy refused nothing`, proxy.state.refused, []);
    };
    const bearer = `Bearer ${FAKE_TOKEN}`;

    const redirect = await leg("redirect");
    c.eq("(1a) the usage endpoint was reached once, with the bearer token", proxy.state.requests.map((x) => [x.method, x.url, x.authorization]), [["GET", USAGE_PATH, bearer]]);
    c.eq("(1a) a 302 is a clean unavailable status naming the refused redirect and its code", [redirect?.available, redirect?.reason], [false, "usage endpoint refused a redirect (HTTP 302)"]);
    c.check("(1a) the reason names neither the redirect target nor the token", !!redirect && !redirect.reason.includes(new URL(REDIRECT_TARGET).hostname) && !redirect.reason.includes(FAKE_TOKEN), String(redirect?.reason));
    clean("1a, so the redirect target was never contacted");

    const hang = await leg("hang");
    const askedAt = proxy.state.requests[0]?.at;
    c.check("(2a) the hung endpoint was reached", askedAt !== undefined, JSON.stringify(proxy.state.requests));
    const closedAt = await waitFor(() => proxy.state.requests[0]?.closedAt, { what: "the daemon closing the hung tunnel", timeoutMs: 20000 }).catch(() => null);
    c.check("(2a) the daemon gave up on the hung request after about its 8 s bound (between 7 s and 15 s)", askedAt !== undefined && closedAt !== null && closedAt - askedAt >= 7000 && closedAt - askedAt <= 15000, String(closedAt === null ? null : closedAt - askedAt));
    c.eq("(2a) a hung endpoint is a clean unavailable status, settled by the daemon itself", [hang?.available, hang?.reason], [false, "usage fetch failed: request timed out"]);
    clean("2a");

    const big = await leg("oversize");
    c.eq("(3a) the oversized endpoint was reached once", proxy.state.requests.length, 1);
    c.eq("(3a) a body past the cap is a clean unavailable status naming the cap", [big?.available, big?.reason], [false, "usage fetch failed: response exceeded the 65536-byte cap"]);
    clean("3a");
  }),
];
