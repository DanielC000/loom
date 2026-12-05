// B1 REST round 4, the writable repo registry on the human project routes (TS test repos-registry-rest, part A): create, update and project-init validate every entry and refuse a bad one with a 400 and nothing written.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("rest-project-repos-registry-round-trips-and-refuses-bad-entries-on-create-update-and-init", "the human project create and update routes store a repos registry with per-entry gate settings and answer it back, default it to empty, and refuse a non-repo or relative path, the reserved or malformed keys, duplicates, a case-only twin, a path that aliases the project's own repo, vault or another entry, and a bad per-entry gate setting, each with a 400 naming the rule and no project written", ["POST /api/projects", "PATCH /api/projects/:id", "POST /api/setup/project-init", "GET /api/projects"], async (c) => {
    const primary = c.makeRepo();
    const vault = c.makeRepo();
    const svcA = c.makeRepo();
    const svcB = c.makeRepo();
    const plain = tempDir("ljr-plain-");
    c.onDone(() => fs.rmSync(plain, { recursive: true, force: true }));
    const count = async () => (await c.api.get("/api/projects")).json.length;
    const base = (extra = {}) => ({ name: c.uniq("reg"), repoPath: primary, vaultPath: vault, ...extra });
    const create = (repos, extra = {}) => c.api.post("/api/projects", base({ repos, ...extra }));
    const stored = async (id) => (await c.api.get("/api/projects")).json.find((x) => x.id === id)?.repos;

    const a1 = await create([{ key: "svc-a", path: svcA, gateCommand: "npm test" }]);
    c.eq("(A1) a create with one entry answers 201 and the entry round-trips with its gate command", [a1.status, a1.json?.repos], [201, [{ key: "svc-a", path: svcA, gateCommand: "npm test" }]]);
    c.eq("(A1) and it is stored", await stored(a1.json.id), [{ key: "svc-a", path: svcA, gateCommand: "npm test" }]);
    const a2 = await c.api.post("/api/projects", base());
    c.eq("(A2) a create omitting repos defaults to an empty registry", [a2.status, a2.json?.repos], [201, []]);
    const a3 = await create([{ key: "svc-a", path: svcA }]);
    c.eq("(A3) an entry with no gate command round-trips without one", [a3.status, a3.json?.repos?.[0]?.gateCommand], [201, undefined]);
    const a3b = await create([{ key: "svc-a", path: svcA, noGateByDesign: true }, { key: "svc-b", path: svcB }]);
    c.eq("(A3b) a per-entry noGateByDesign true is stored on that entry only", [a3b.status, a3b.json?.repos?.[0]?.noGateByDesign, a3b.json?.repos?.[1]?.noGateByDesign, (await stored(a3b.json.id))?.[0]?.noGateByDesign], [201, true, undefined, true]);

    const refusals = [];
    const refuse = async (label, repos, rule, extra = {}) => {
      const before = await count();
      const r = await create(repos, extra);
      refusals.push([label, r.status, (r.json?.error ?? "").includes(rule) ? "named" : `got ${JSON.stringify(r.json?.error)}`, (await count()) === before]);
    };
    await refuse("A3c non-boolean noGateByDesign", [{ key: "svc-a", path: svcA, noGateByDesign: "yes" }], "noGateByDesign must be a boolean");
    await refuse("A3d && only gate command", [{ key: "svc-a", path: svcA, gateCommand: "&&" }], "must split into at least one non-empty step");
    await refuse("A4 a path that is not a git repository", [{ key: "svc-a", path: plain }], "not an existing git repository");
    await refuse("A5 a relative path", [{ key: "svc-a", path: "relative/svc" }], "absolute");
    await refuse("A6 the reserved key primary", [{ key: "primary", path: svcA }], "reserved");
    await refuse("A6b a slash in the key", [{ key: "svc/a", path: svcA }], "[A-Za-z0-9._-]");
    await refuse("A6c a backslash in the key", [{ key: "svc\\a", path: svcA }], "[A-Za-z0-9._-]");
    await refuse("A6d the key ..", [{ key: "..", path: svcA }], "reserved");
    await refuse("A6e the key .", [{ key: ".", path: svcA }], "reserved");
    await refuse("A7 a duplicate key", [{ key: "svc", path: svcA }, { key: "svc", path: svcB }], "duplicat");
    await refuse("A7b a case-only twin names both keys", [{ key: "svc", path: svcA }, { key: "Svc", path: svcB }], '"svc"');
    await refuse("A8 a path aliasing the repo path", [{ key: "alias", path: primary }], "alias");
    await refuse("A9 a path aliasing the vault path", [{ key: "alias2", path: vault }], `repos entry "alias2" path aliases the project's vaultPath`);
    await refuse("A10 two entries on one path", [{ key: "one", path: svcA }, { key: "two", path: svcA }], "duplicates another registry entry's path");
    c.eq("(A3c-A10) every bad registry is a 400 naming its rule and creates no project", refusals.filter(([, status, named, kept]) => status !== 400 || named !== "named" || kept !== true), []);
    c.eq("(A3c-A10) all fourteen bad registries were tried", refusals.length, 14);
    const stale = await create([{ key: "svc.stale-1", path: svcA }]);
    c.eq("(A6g) a key shaped like a renamed-aside leftover is refused naming the rule", [stale.status, /stale-<ts>|renamed-aside/.test(stale.json?.error ?? "")], [400, true]);
    const caseTwin = await create([{ key: "svc", path: svcA }, { key: "Svc", path: svcB }]);
    c.eq("(A7b) the case-only twin refusal names both colliding keys", [/"svc"/.test(caseTwin.json?.error ?? ""), /"Svc"/.test(caseTwin.json?.error ?? "")], [true, true]);
    const good = await create([{ key: "svc-a.v2_beta", path: svcA }]);
    c.eq("(A6f) control: a key using the whole allowed charset is accepted verbatim", [good.status, good.json?.repos?.[0]?.key], [201, "svc-a.v2_beta"]);
    const goodStale = await create([{ key: "stale-service", path: svcA }]);
    c.eq("(A6h) control: a key that merely contains stale is accepted", [goodStale.status, goodStale.json?.repos?.[0]?.key], [201, "stale-service"]);
    const goodTwo = await create([{ key: "one", path: svcA }, { key: "two", path: svcB }]);
    c.eq("(A7c) control: two entries with distinct keys and paths are accepted", goodTwo.status, 201);
    const goodGate = await create([{ key: "svc-a", path: svcA, gateCommand: "npm test && npm run lint" }]);
    c.eq("(A3d) control: a real gate command is accepted", goodGate.status, 201);

    const patch = (id, body) => c.api.patch(`/api/projects/${id}`, body);
    const p = a1.json;
    const u = await patch(p.id, { repos: [{ key: "svc-a", path: svcA }, { key: "svc-b", path: svcB, gateCommand: "pytest" }] });
    c.eq("(A11) an update stores two entries and answers them back", [u.status, u.json?.repos?.length, u.json?.repos?.[1]?.gateCommand, (await stored(p.id))?.length], [200, 2, "pytest", 2]);
    const flag = await patch(p.id, { repos: [{ key: "svc-a", path: svcA, noGateByDesign: true }, { key: "svc-b", path: svcB, gateCommand: "pytest" }] });
    c.eq("(A11b) an update setting noGateByDesign leaves the sibling's gate command alone", [flag.status, flag.json?.repos?.[0]?.noGateByDesign, flag.json?.repos?.[1]?.gateCommand, (await stored(p.id))?.[0]?.noGateByDesign], [200, true, "pytest", true]);
    const unflag = await patch(p.id, { repos: [{ key: "svc-a", path: svcA, noGateByDesign: false }, { key: "svc-b", path: svcB, gateCommand: "pytest" }] });
    c.eq("(A11c) clearing it with false round-trips false", [unflag.status, unflag.json?.repos?.[0]?.noGateByDesign, (await stored(p.id))?.[0]?.noGateByDesign], [200, false, false]);
    const bad = await patch(p.id, { repos: [{ key: "svc-a", path: plain }] });
    c.eq("(A12) an update with a non-repo entry is a 400 and the registry is unchanged", [bad.status, (await stored(p.id))?.length], [400, 2]);
    const aliasVault = await patch(p.id, { repos: [{ key: "svc-a", path: vault }] });
    c.eq("(A12b) an update whose entry aliases the project's vault is a 400 naming the vault alias rule and the registry is unchanged", [aliasVault.status, aliasVault.json?.error?.includes(`repos entry "svc-a" path aliases the project's vaultPath`), (await stored(p.id))?.length], [400, true, 2]);
    const omit = await patch(p.id, { name: "Renamed" });
    c.eq("(A13) an update that omits repos leaves them and still renames", [omit.status, (await stored(p.id))?.length, (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.name], [200, 2, "Renamed"]);
    const clear = await patch(p.id, { repos: [] });
    c.eq("(A14) an update with an empty list clears the registry", [clear.status, await stored(p.id)], [200, []]);

    const init = await c.api.post("/api/setup/project-init", { name: c.uniq("init"), repos: [{ key: "svc-a", path: svcA }] });
    c.eq("(A15) project-init round-trips a valid registry and stores it", [init.status, init.json?.repos?.map((r) => r.key), (await stored(init.json?.id))?.length], [201, ["svc-a"], 1]);
    const beforeInit = await count();
    const initBad = await c.api.post("/api/setup/project-init", { name: c.uniq("init-bad"), repos: [{ key: "bad", path: plain }] });
    c.eq("(A16) project-init with a non-repo entry is a 400 and creates no project", [initBad.status, await count()], [400, beforeInit]);
  }),
];
