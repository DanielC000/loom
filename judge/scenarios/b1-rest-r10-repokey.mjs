// B1 REST round 10, the repos registry key that has the shape of a task worktree key (TS test repokey-taskkey-collision, its REST legs A1-A6): POST /api/projects and PATCH /api/projects/:id, with the one grandfathered 12-hex key PLANTED in the judge-owned DB (it cannot be created over REST).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tempDir } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";

const SHAPE = (key) => ({ error: `repos entry key "${key}" matches the shape of a task worktree key (12 hex characters) — this shape is reserved to avoid colliding with a primary task's worktree directory` });

export default [
  own("rest-repos-registry-refuses-a-new-twelve-hex-key-and-keeps-a-stored-one", "a repos entry key of exactly twelve hex characters is a 400 with the task-worktree-key message on create and on a PATCH that changes it, creating no project and changing no stored registry, while an eleven-hex, a thirteen-hex and a twelve-character non-hex key are created and round-trip, and a twelve-hex key already stored on the project (planted) may be re-submitted with a new field", ["POST /api/projects", "PATCH /api/projects/:id", "GET /api/projects"], async (c) => {
    const vault = tempDir("jr-rk-");
    c._cleanup.push(vault);
    const primary = c.makeRepo(), svc = c.makeRepo(), svcB = c.makeRepo();
    const real = (p) => fs.realpathSync.native(p);
    const mk = (name, key) => c.api.post("/api/projects", { name, repoPath: primary, vaultPath: vault, repos: [{ key, path: svc }] });
    const all = async () => (await c.api.get("/api/projects")).json;
    const keysOf = (p) => (p?.repos ?? []).map((r) => r.key);

    const twelve = "fa6c83240b61";
    const refused = c.uniq("rk-bad");
    const a1 = await mk(refused, twelve);
    c.eq("(A1) a twelve-hex repos key on create is a 400 with the whole task-worktree-key message", [a1.status, a1.json], [400, SHAPE(twelve)]);
    c.eq("(A1) no project was created for it", (await all()).some((p) => p.name === refused), false);
    const upper = await mk(c.uniq("rk-upper"), twelve.toUpperCase());
    c.eq("(A1) the same key in upper case is the same 400 for its own spelling", [upper.status, upper.json], [400, SHAPE(twelve.toUpperCase())]);

    const cases = [["(A2) an eleven-hex", "fa6c83240b6", 11, true], ["(A3) a thirteen-hex", "fa6c83240b611", 13, true], ["(A4) a twelve-character non-hex", "fa6c8324-b6g", 12, false]];
    for (const [label, key, len, hex] of cases) {
      c.eq(`${label} key has the length and the hex-ness the case names`, [key.length, /^[0-9a-f]+$/i.test(key)], [len, hex]);
      const name = c.uniq("rk-ok");
      const r = await mk(name, key);
      c.eq(`${label} key is created, 201`, r.status, 201);
      c.eq(`${label} key round-trips verbatim through the project list`, keysOf((await all()).find((p) => p.name === name)), [key]);
    }

    const base = await c.api.post("/api/projects", { name: c.uniq("rk-patch"), repoPath: primary, vaultPath: vault, repos: [{ key: "svc", path: svc }] });
    c.eq("(A5 setup) the project to patch is created", base.status, 201);
    const id = base.json.id;
    const get = async () => (await all()).find((p) => p.id === id);
    const changed = await c.api.patch(`/api/projects/${id}`, { repos: [{ key: twelve, path: svc }] });
    c.eq("(A6) a PATCH that replaces a stored key with a new twelve-hex one is the same 400", [changed.status, changed.json], [400, SHAPE(twelve)]);
    c.eq("(A6) and the stored registry is unchanged", keysOf(await get()), ["svc"]);

    const legacy = "deadbeef1234";
    const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
    try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("UPDATE projects SET repos = ? WHERE id = ?").run(JSON.stringify([{ key: legacy, path: real(svcB) }]), id); } finally { db.close(); }
    c.eq("(A5 setup) the twelve-hex key is PLANTED in the stored registry and read back through the route", keysOf(await get()), [legacy]);
    const same = await c.api.patch(`/api/projects/${id}`, { repos: [{ key: legacy, path: svcB, gateCommand: "npm test" }] });
    c.eq("(A5) re-submitting the stored twelve-hex key with a new field is a 200", same.status, 200);
    const kept = (await get()).repos;
    c.eq("(A5) the stored key is kept and now carries the new field", [kept.map((r) => r.key), kept[0]?.gateCommand], [[legacy], "npm test"]);
    const other = await c.api.patch(`/api/projects/${id}`, { repos: [{ key: "0123456789ab", path: svcB }] });
    c.eq("(A6) a different new twelve-hex key is not grandfathered: the same 400 and the stored key stays", [other.status, other.json, keysOf(await get())], [400, SHAPE("0123456789ab"), [legacy]]);
  }),
];
