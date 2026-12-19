// B1 REST round 8, the repos registry against a repoPath or vaultPath rebind and differently spelled paths (TS test repos-registry-rebind-conflict): the human PATCH and POST routes of a multi-repo project, with the legacy registry keys PLANTED in the judge-owned DB (a stale-leftover-shaped key and a case-only-distinct pair cannot be created over REST). The loom-platform project_update twins of the rebind checks are not driven here.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { DatabaseSync } from "node:sqlite";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const real = (p) => fs.realpathSync.native(p);
const CASE = (key, partner) => ({ error: `repos entry key "${key}" differs only in case from entry key "${partner}" — case-only-distinct keys are rejected (they would collide on a case-insensitive filesystem, e.g. the win32 worktree axis dir)` });
const ALIAS = (key) => ({ error: `repos entry "${key}" path aliases the project's primary repoPath — give it a distinct repo or drop it (use the reserved "primary" key implicitly instead)` });

export default [
  own("rest-repos-registry-refuses-a-rebind-onto-an-entry-path-a-differently-spelled-alias-and-a-registry-edit-beside-a-live-worktree-and-grandfathers-only-the-stored-legacy-keys", "a repoPath or vaultPath rebind that omits repos is checked against the stored registry and refused with the conflict named, leaving both unchanged, while a distinct repo rebinds with the registry untouched; a forward-slash, case-flipped or trailing-separator spelling of the primary repo as an entry is an alias, two spellings of one directory are a duplicate and a distinct forward-slash repo is accepted and stored in its canonical form; a registry edit or removal is a 400 naming the live worktree session until it exits; a stored legacy stale-shaped key and a stored case-only-distinct pair survive a rebind and an echo, and a new key of either shape is still refused, whatever its position in the payload", ["PATCH /api/projects/:id", "POST /api/projects"], async (c) => {
    const vault = tempDir("jr-rv-");
    c._cleanup.push(vault);
    const primary = c.makeRepo(), svcA = c.makeRepo(), svcB = c.makeRepo(), svcC = c.makeRepo(), np = c.makeRepo();
    const mk = (name, repos, repoPath = primary) => c.api.post("/api/projects", { name: c.uniq(name), repoPath, vaultPath: vault, repos });
    const get = async (id) => (await c.api.get("/api/projects")).json.find((p) => p.id === id);
    const patch = (id, body) => c.api.patch(`/api/projects/${id}`, body);
    const plant = (id, repos) => {
      const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
      try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("UPDATE projects SET repos = ? WHERE id = ?").run(JSON.stringify(repos), id); } finally { db.close(); }
    };
    const entry = (key, p) => ({ key, path: real(p) });

    const a = await mk("rb", [{ key: "api", path: svcA }]);
    c.eq("(A0) the project is created with its registry entry at svcA", [a.status, a.json.repos], [201, [entry("api", svcA)]]);
    const id = a.json.id;
    const before = await get(id);
    const bad = await patch(id, { repoPath: svcA });
    const after1 = await get(id);
    c.eq("(A1) a repoPath rebind onto an entry's path is a 400 naming the conflict, with the repoPath and the registry unchanged", [bad.status, bad.json, after1.repoPath, after1.repos], [400, { error: `repoPath/vaultPath rebind conflicts with the existing repos registry: ${ALIAS("api").error}` }, before.repoPath, before.repos]);
    const badVault = await patch(id, { vaultPath: svcA });
    const afterV = await get(id);
    c.eq("(A3) a vaultPath rebind onto an entry's path is a 400 naming the conflict, with the vaultPath and the registry unchanged", [badVault.status, badVault.json, afterV.vaultPath, afterV.repos], [400, { error: `repoPath/vaultPath rebind conflicts with the existing repos registry: repos entry "api" path aliases the project's vaultPath` }, before.vaultPath, before.repos]);
    const good = await patch(id, { repoPath: np });
    const after2 = await get(id);
    c.eq("(A2) a rebind to a distinct repo is a 200 that moves the repoPath and leaves the registry as it was", [good.status, good.json.repoPath, after2.repoPath, after2.repos], [200, np, np, before.repos]);

    const fwd = svcA.replace(/\\/g, "/");
    const c1 = await mk("c1", [{ key: "same", path: fwd }], svcA);
    c.eq("(C1) the forward-slash spelling of the primary repo as an entry is a 400 alias", [c1.status, c1.json], [400, ALIAS("same")]);
    if (process.platform === "win32") {
      const flip = svcA.charAt(0) === svcA.charAt(0).toUpperCase() ? svcA.charAt(0).toLowerCase() + svcA.slice(1) : svcA.charAt(0).toUpperCase() + svcA.slice(1);
      const c2 = await mk("c2", [{ key: "same", path: flip }], svcA);
      c.eq("(C2) the case-flipped spelling of the primary repo as an entry is a 400 alias (a Windows directory is the same one in either case)", [flip !== svcA, c2.status, c2.json], [true, 400, ALIAS("same")]);
    } else c.skip("(C2) the case-flipped spelling", "a POSIX path in another case is a different directory, so it is not an alias there");
    const c3 = await mk("c3", [{ key: "same", path: svcA + path.sep }], svcA);
    c.eq("(C3) a trailing separator on the primary repo as an entry is a 400 alias", [c3.status, c3.json], [400, ALIAS("same")]);
    const c4 = await mk("c4", [{ key: "one", path: svcA }, { key: "two", path: fwd }]);
    c.eq("(C4) two spellings of one directory as two entries are a 400 duplicate naming the canonical path", [c4.status, c4.json], [400, { error: `repos entry "two" path duplicates another registry entry's path: ${real(svcA)}` }]);
    const c5 = await mk("c5", [{ key: "distinct", path: np.replace(/\\/g, "/") }]);
    c.eq("(C5) a distinct repo spelled with forward slashes is accepted and stored in its canonical form", [c5.status, c5.json.repos], [201, [entry("distinct", np)]]);

    const i1 = await patch(c5.json.id, { repos: [{ key: "distinct", path: np }, { key: "DISTINCT", path: svcB }] });
    c.eq("(I1) adding a key that differs only in case from the single stored key is a 400 and the registry is unchanged", [i1.status, i1.json, (await get(c5.json.id)).repos], [400, CASE("DISTINCT", "distinct"), [entry("distinct", np)]]);

    const live = await c.project(c.uniq("live"), { repos: [{ key: "api", path: svcA }], vaultPath: vault });
    const mgr = await c.manager(live);
    const w = await c.worker(mgr, { title: "feat(judge): live worktree" });
    const named = { error: `cannot make this change while 1 live worktree session(s) exist for this project — stop them first (${w.id})`, liveSessions: [{ sessionId: w.id, branch: w.branch, worktreePath: w.worktreePath }] };
    const d1 = await patch(live.id, { repos: [{ key: "api", path: np }] });
    c.eq("(D1) repathing the registry beside a live worktree session is a 400 naming that session, the registry unchanged", [d1.status, d1.json, (await get(live.id)).repos], [400, named, [entry("api", svcA)]]);
    const d2 = await patch(live.id, { repos: [] });
    c.eq("(D2) removing the entry beside a live worktree session is the same 400, the registry unchanged", [d2.status, d2.json, (await get(live.id)).repos], [400, named, [entry("api", svcA)]]);
    const stopped = await mgr.orch.call("worker_stop", { workerSessionId: w.id });
    c.check("(setup) the manager stops the worker", !stopped.isError, JSON.stringify(stopped.data));
    await waitFor(async () => { const row = await c.sessionRow(w.id); return row ? row.processState === "exited" : (await c.api.get(`/api/archived-sessions/${w.id}`)).status === 200; }, { what: `worker ${w.id} exited` });
    const d3 = await patch(live.id, { repos: [{ key: "api", path: np }] });
    c.eq("(D3) the same edit is a 200 once the worktree session has exited and the registry holds the new path", [d3.status, (await get(live.id)).repos], [200, [entry("api", np)]]);

    const legacy = await mk("legacy", [{ key: "api", path: svcA }]);
    plant(legacy.json.id, [{ key: "svc.stale-1", path: svcA }]);
    c.eq("(setup) the legacy stale-shaped key is PLANTED and reads back", (await get(legacy.json.id)).repos, [{ key: "svc.stale-1", path: svcA }]);
    const e1 = await patch(legacy.json.id, { repoPath: np });
    const afterE1 = await get(legacy.json.id);
    c.eq("(E1) a repoPath-only rebind succeeds beside the stored stale-shaped key, which survives unchanged", [e1.status, afterE1.repoPath, afterE1.repos], [200, np, [{ key: "svc.stale-1", path: svcA }]]);
    const e2 = await patch(legacy.json.id, { repos: [{ key: "svc.stale-1", path: svcA }] });
    c.eq("(E2) echoing the unchanged legacy registry is a 200 and the key is still stored", [e2.status, (await get(legacy.json.id)).repos.map((r) => r.key)], [200, ["svc.stale-1"]]);
    const e3 = await patch(legacy.json.id, { repos: [{ key: "svc.stale-1", path: svcA }, { key: "new.stale-2", path: svcB }] });
    c.eq("(E3) a NEW stale-shaped key beside the legacy one is a 400 naming the rule and the registry is unchanged", [e3.status, e3.json, (await get(legacy.json.id)).repos], [400, { error: 'repos entry key "new.stale-2" looks like a renamed-aside stale worktree leftover (matches the .stale-<ts> suffix) — this shape is reserved to avoid colliding with that leftover-detection machinery' }, [{ key: "svc.stale-1", path: svcA }]]);

    const cs = await mk("cs", [{ key: "Svc", path: svcA }]);
    const pair = [{ key: "Svc", path: svcA }, { key: "svc", path: svcB }];
    plant(cs.json.id, pair);
    const g1 = await patch(cs.json.id, { repoPath: np });
    const afterG1 = await get(cs.json.id);
    c.eq("(G1) a repoPath-only rebind succeeds beside the stored case-only-distinct pair, which survives", [g1.status, afterG1.repoPath, afterG1.repos], [200, np, pair]);
    const g2 = await patch(cs.json.id, { repos: pair });
    c.eq("(G2) echoing the unchanged pair is a 200 and both keys are still stored", [g2.status, (await get(cs.json.id)).repos.map((r) => r.key)], [200, ["Svc", "svc"]]);
    const g3 = await patch(cs.json.id, { repos: [...pair, { key: "SVC", path: svcC }] });
    c.eq("(G3) a NEW key that collides in case with the pair is a 400 naming the collision and the registry is unchanged", [g3.status, g3.json, (await get(cs.json.id)).repos], [400, CASE("SVC", "Svc"), pair]);
    const g4 = await patch(cs.json.id, { repos: [{ key: "SVC", path: svcC }, ...pair] });
    c.eq("(G4) the same new key first in the payload is a 400 too, naming the first colliding entry in the other direction", [g4.status, g4.json, (await get(cs.json.id)).repos], [400, CASE("Svc", "SVC"), pair]);
  }),
];
