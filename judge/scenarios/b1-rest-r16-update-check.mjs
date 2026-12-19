// B1 REST round 16, the npm update check (TS test update-check, the watcher half over a real registry stand-in): GET /api/update-status serves what the daemon read from the registry's dist-tags for the persisted channel, and a from-source daemon never asks.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { freePort } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";

const NEWER = "99.0.0";
const NEWER_BETA = "99.1.0-beta.1";

/** A registry stand-in on loopback: answers every request with `state` and records the request lines. */
async function registry() {
  const state = { status: 200, tags: { latest: NEWER, beta: NEWER_BETA } };
  const hits = [];
  const done = { count: 0 };
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, accept: req.headers.accept });
    res.on("finish", () => { done.count++; });
    res.writeHead(state.status, { "content-type": "application/json" });
    res.end(state.status === 200 ? JSON.stringify(state.tags) : "{}");
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { state, hits, done, port, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

const status = async (c) => (await c.api.get("/api/update-status")).json;

export default [
  own("rest-update-status-follows-the-registry-dist-tag-of-the-persisted-channel", "a packaged daemon asks the registry for the loomctl dist-tags at boot and serves them at /api/update-status: the stable channel reads the latest tag and the beta channel (persisted in update-config.json) the beta tag, an update is available only when that tag is newer than the installed version, and a registry that fails leaves the status packaged with no latest and no check time", ["GET /api/update-status"], async (c) => {
    const reg = await registry();
    c.onDone(() => reg.close());
    const boot = async (env) => {
      c.daemon.extraEnv = { LOOM_PACKAGED: "1", LOOM_NPM_REGISTRY: `http://127.0.0.1:${reg.port}`, ...env };
      reg.hits.length = 0;
      await c.daemon.restart();
    };

    await boot({});
    const installed = (await c.api.get("/api/version")).json.version;
    await waitFor(async () => (await status(c)).latest !== null, { what: "the boot check's result at /api/update-status" });
    const newerRes = await c.api.get("/api/update-status");
    const newer = newerRes.json;
    c.eq("(a) /api/update-status answers 200", newerRes.status, 200);
    c.eq("(a) a newer stable tag is served whole: packaged, stable, the installed version, the tag, available", [newer.packaged, newer.channel, newer.installed, newer.latest, newer.updateAvailable], [true, "stable", installed, NEWER, true]);
    c.check("(a) and the check time is an ISO timestamp", typeof newer.checkedAt === "string" && new Date(newer.checkedAt).toISOString() === newer.checkedAt, String(newer.checkedAt));
    c.eq("(a) the daemon asked the registry for the loomctl dist-tags as JSON", reg.hits.map((h) => [h.url, h.accept]), [["/-/package/loomctl/dist-tags", "application/json"]]);

    reg.state.tags = { latest: installed, beta: NEWER_BETA };
    await boot({});
    await waitFor(async () => (await status(c)).latest !== null, { what: "the check against the up-to-date registry" });
    const same = await status(c);
    c.eq("(b) a stable tag equal to the installed version is served and is no update", [same.latest, same.updateAvailable], [installed, false]);

    reg.state.tags = { latest: NEWER, beta: NEWER_BETA };
    fs.writeFileSync(path.join(c.daemon.loomHome, "update-config.json"), JSON.stringify({ channel: "beta" }));
    await boot({});
    await waitFor(async () => (await status(c)).latest !== null, { what: "the beta check" });
    const beta = await status(c);
    c.eq("(b) the persisted beta channel reads the beta tag", [beta.channel, beta.latest, beta.updateAvailable], ["beta", NEWER_BETA, true]);

    fs.writeFileSync(path.join(c.daemon.loomHome, "update-config.json"), "{ not json");
    reg.state.status = 500;
    await boot({});
    await waitFor(() => reg.done.count > 0, { what: "the failing registry's response to have been sent" });
    await c.api.get("/api/version");
    const failedRes = await c.api.get("/api/update-status");
    const failed = failedRes.json;
    c.eq("(c) a registry error leaves a packaged stable status with no latest, update or check time; malformed config reads stable (timing-dependent)", [failedRes.status, failed.packaged, failed.channel, failed.latest, failed.updateAvailable, failed.checkedAt], [200, true, "stable", null, false, null]);
  }),

  own("rest-update-status-of-a-from-source-daemon-never-asks-the-registry", "a daemon that is not packaged serves packaged false, no latest and no update at /api/update-status and never sends the registry a request", ["GET /api/update-status"], async (c) => {
    const reg = await registry();
    c.onDone(() => reg.close());
    c.daemon.extraEnv = { LOOM_PACKAGED: "0", LOOM_NPM_REGISTRY: `http://127.0.0.1:${reg.port}` };
    await c.daemon.restart();
    const installed = (await c.api.get("/api/version")).json.version;
    const s = await status(c);
    c.eq("a from-source daemon's status is packaged false with the installed version and nothing else", s, { packaged: false, channel: "stable", installed, latest: null, updateAvailable: false, checkedAt: null });
    // The boot check runs once, fire-and-forget; a request, if one were sent, lands within milliseconds on loopback. The window is the only thing that makes this absence readable.
    await new Promise((r) => setTimeout(r, 3000));
    c.eq("the registry saw no request after boot (timing-dependent: a 3 s window)", reg.hits.length, 0);
    c.eq("and the status is still the from-source one", (await status(c)).packaged, false);
  }),
];
