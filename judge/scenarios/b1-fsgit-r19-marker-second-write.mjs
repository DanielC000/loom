// fs-git B1 round 19: the last-shutdown marker is overwritten by the most recent stop call, in both orders (the second-write case of TS test shutdown-marker, which writes the signal first and the intentional record second).
// The judge holds the daemon's merge squash inside git (the git stand-in's "release" mode, released only by the judge) so that the first stop is held up by the merge-danger grace, then sends the second stop call during the grace.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { confirm, doneWorker, fixture } from "../lib/fsgit.mjs";
import { shimOwn } from "../lib/runner.mjs";

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return undefined; } };

/** A worker merge held inside git on its squash call, and the pieces to read the marker while the daemon is held up by it. */
async function heldMerge(c) {
  const marker = path.join(c.daemon.loomHome, "last-shutdown.json");
  const shim = c.daemon.gitShim;
  const f = await fixture(c, undefined, { gate: false });
  const w = await doneWorker(c, f.mgr, { "one.txt": "one\n" }, "feat(judge): held squash");
  const releaseFile = path.join(fs.mkdtempSync(path.join(shim.dir, "rel-")), "release.txt");
  c.onDone(async () => { fs.writeFileSync(releaseFile, "go\n"); });
  const held = () => shim.calls().filter((x) => x.mode === "release");
  const state = () => [c.daemon.exited, held().length, shim.calls().filter((x) => x.mode === "released").length];
  c.eq("(setup) no marker exists while the daemon runs", fs.existsSync(marker), false);
  shim.arm({ sub: "merge", has: ["--squash"], mode: "release", releaseFile, holdMs: 60000, once: true });
  const merging = confirm(f.mgr, w);
  merging.catch(() => null);
  await waitFor(() => held().length === 1, { what: "the squash held inside git", timeoutMs: 40000 });
  const firstMarker = async () => { await waitFor(() => readJson(marker) !== undefined, { what: "the first stop call wrote its marker", timeoutMs: 20000 }); return readJson(marker); };
  return { marker, pid: c.daemon.child.pid, state, firstMarker, post: () => fetch(`${c.daemon.base}/internal/shutdown`, { method: "POST", headers: { authorization: `Bearer ${c.daemon.token}` } }) };
}

const sigtermSkip = (c) => { c.skip("(signal) a SIGTERM during the grace", "a SIGTERM sent to a node child on Windows ends it without running its handlers, so a stop call cannot be a signal there"); };

export default [
  shimOwn("shutdown-marker-is-overwritten-by-a-signal-sent-while-an-earlier-stop-is-held-up-by-a-merge-in-flight", "while a canonical merge squash is held inside git, a stop through POST /internal/shutdown writes the intentional marker and the daemon stays up; a SIGTERM sent then replaces it with the signal-kind record naming SIGTERM and the daemon exits", ["POST /internal/shutdown", "worker_merge_confirm", "last-shutdown.json"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const h = await heldMerge(c);
    await h.post();
    const first = await h.firstMarker();
    c.eq("(first stop) the marker names an intentional stop through the shutdown route, no signal, and the daemon's pid", [first?.reason, first?.detail, first?.signal, first?.pid], ["intentional", "POST /internal/shutdown", null, h.pid]);
    c.eq("(first stop) the daemon is still running and the squash is still held when the marker is read", h.state(), [null, 1, 0]);
    if (process.platform === "win32") {
      sigtermSkip(c);
      await waitFor(() => c.daemon.exited, { what: "the daemon exited after its grace", timeoutMs: 30000 });
      return;
    }
    const sent = c.daemon.child.kill("SIGTERM");
    console.log(`margin: the first marker was ${Date.now() - Date.parse(first.at)} ms old when the SIGTERM was sent`);
    c.eq("(signal) the SIGTERM was sent to a daemon that was still running", [sent, c.daemon.exited], [true, null]);
    await waitFor(() => c.daemon.exited, { what: "the daemon exited", timeoutMs: 30000 });
    const second = readJson(h.marker);
    c.eq("(signal) the marker was replaced by the signal-kind record of the same daemon", [second?.reason, second?.detail, second?.signal, second?.pid], ["signal", "SIGTERM", "SIGTERM", h.pid]);
    c.check("(signal) the replacing record is not older than the first", Date.parse(second?.at) >= Date.parse(first?.at), `${second?.at} vs ${first?.at}`);
  }),

  shimOwn("shutdown-marker-is-overwritten-by-a-stop-request-sent-while-an-earlier-signal-is-held-up-by-a-merge-in-flight", "while a canonical merge squash is held inside git, a SIGTERM writes the signal-kind marker and the daemon stays up; a stop request through POST /internal/shutdown sent then replaces it with the intentional record and the daemon exits", ["POST /internal/shutdown", "worker_merge_confirm", "last-shutdown.json"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    if (process.platform === "win32") { sigtermSkip(c); return; }
    const h = await heldMerge(c);
    c.eq("(signal) the SIGTERM was sent to a daemon that was still running", [c.daemon.child.kill("SIGTERM"), c.daemon.exited], [true, null]);
    const first = await h.firstMarker();
    c.eq("(first stop) the marker names the signal, SIGTERM as its detail and signal, and the daemon's pid", [first?.reason, first?.detail, first?.signal, first?.pid], ["signal", "SIGTERM", "SIGTERM", h.pid]);
    c.eq("(first stop) the daemon is still running and the squash is still held when the marker is read", h.state(), [null, 1, 0]);
    const age = Date.now() - Date.parse(first.at);
    const answer = await h.post();
    console.log(`margin: the first marker was ${age} ms old when the stop request was sent`);
    c.eq("(request) the stop route accepts the request while the earlier stop is held up", [answer.status, await answer.json()], [202, { ok: true, stopping: true }]);
    await waitFor(() => c.daemon.exited, { what: "the daemon exited", timeoutMs: 30000 });
    const second = readJson(h.marker);
    c.eq("(request) the marker was replaced by the intentional record of the same daemon, with no signal", [second?.reason, second?.detail, second?.signal, second?.pid], ["intentional", "POST /internal/shutdown", null, h.pid]);
    c.check("(request) the replacing record is not older than the first", Date.parse(second?.at) >= Date.parse(first?.at), `${second?.at} vs ${first?.at}`);
  }),
];
