import http from "node:http";
import { freePort } from "./daemon.mjs";
import { HostFeed } from "./feed.mjs";
import { wsProtocols } from "./client.mjs";

export const REMOTE_HOST = "box.tail1.ts.net";

/**
 * Turn the scenario's own daemon into one that serves a trusted-proxy listener, the way `tailscale serve` fronts it: create a gateway token and the
 * remoteAccess config over the loopback human surface, restart (the listener opens at boot), and find the listener's port from the daemon's log.
 * Requests to it carry the trusted Host and x-forwarded-proto, so the daemon classes them remote.
 */
export async function startRemote(c, { rateLimit, origin = `http://${REMOTE_HOST}` } = {}) {
  const entryHost = new URL(origin).host;
  const made = await c.api.post("/api/gateway-tokens", { name: "judge" });
  if (made.status !== 201) throw new Error(`gateway token create ${made.status}: ${made.text}`);
  const proxyPort = await freePort();
  const cfg = { enabled: true, bindHost: "127.0.0.1", proxyPort, trustedProxyOrigins: [origin], ...(rateLimit ? { rateLimit } : {}) };
  const set = await c.api.patch("/api/platform/config", { config: { remoteAccess: cfg } });
  if (set.status !== 200) throw new Error(`remoteAccess config ${set.status}: ${set.text}`);
  await c.daemon.restart();
  const port = Number(/trusted-proxy listener: http:\/\/127\.0\.0\.1:(\d+)/.exec(c.daemon.stdoutTail)?.[1]);
  if (port !== proxyPort) throw new Error(`proxy listener did not open on ${proxyPort} (log said ${port})`);
  const secret = made.json.plaintext;
  const tokenId = made.json.token.id;
  const req = (path, { method = "GET", token = secret, headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const h = { host: entryHost, "x-forwarded-proto": "http", ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (body !== undefined) h["content-type"] = "application/json";
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: h, agent: false }, (res) => {
      const ch = [];
      res.on("data", (d) => ch.push(d));
      res.on("end", () => {
        const text = Buffer.concat(ch).toString();
        let json; try { json = text ? JSON.parse(text) : null; } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, text, json, raw: Buffer.concat(ch) });
      });
    });
    r.on("error", reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const ws = (path, { token = secret, query = "", headers } = {}) => new HostFeed(`ws://127.0.0.1:${port}${path}${query}`, { host: entryHost, protocols: token ? wsProtocols(token) : undefined, headers });
  return { port, secret, tokenId, origin, entryHost, req, ws };
}
