// B1 REST round 3, the vault-only fact and the reference repositories on project writes (TS tests vault-only-explicit-fact, vault-only-update-asymmetry, reference-repos-rest).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const git = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "ignore" });

const fixtures = (c) => {
  const plain = (tag) => { const d = tempDir(`ljvo-${tag}-`); c._cleanup.push(d); return d; };
  const repo = (tag) => { const d = plain(tag); fs.writeFileSync(path.join(d, "README.md"), `# ${tag}\n`); git(d, "init", "-q"); git(d, "add", "."); git(d, "commit", "-q", "-m", "init"); return d; };
  const project = async (dir) => { const r = await c.api.post("/api/projects", { name: c.uniq("vo"), vaultPath: dir }); if (r.status !== 201) throw new Error(`vault-only create ${r.status}: ${r.text}`); return r.json; };
  const row = async (id) => (await c.api.get("/api/projects")).json.find((x) => x.id === id);
  return { plain, repo, project, row };
};

export default [
  S("rest-vault-only-fact-is-stamped-at-creation-and-kept-through-a-git-init-or-a-nested-vault", "a project created from a vault folder alone is stamped vaultOnly: it stays vault-only after the folder is git-initialised and when the folder is nested in a notes repository, so unbinding its vault path is refused 400 naming the vault-only project and changing nothing, while a repoPath-only rebind to a real repository answers 200 and clears the fact, a relocation of both paths together keeps it, and the Platform Lead's project_update clears it the same way", ["POST /api/projects", "PATCH /api/projects/:id", "project_update"], async (c) => {
    const f = fixtures(c);
    const a = await f.project(f.plain("a"));
    c.eq("(A setup) a vault-only create stamps vaultOnly", a.vaultOnly, true);
    git(a.vaultPath, "init", "-q");
    const unbindA = await c.api.patch(`/api/projects/${a.id}`, { vaultPath: "" });
    c.eq("(A) unbinding the vault of a vault-only project whose folder is now a git repository is a 400 naming the vault-only project", [unbindA.status, /vault-only project/.test(unbindA.json?.error ?? "")], [400, true]);
    const afterA = await f.row(a.id);
    c.eq("(A) the refused unbind left the vault path and the fact alone", [afterA.vaultPath, afterA.vaultOnly], [a.vaultPath, true]);

    const notes = f.repo("notes");
    const nested = path.join(notes, "Projects", "SomeProject");
    fs.mkdirSync(nested, { recursive: true });
    const b = await f.project(nested);
    c.eq("(B setup) a vault folder nested in a git repository is still stamped vaultOnly", b.vaultOnly, true);
    const unbindB = await c.api.patch(`/api/projects/${b.id}`, { vaultPath: "" });
    c.eq("(B) unbinding it is a 400 naming the vault-only project", [unbindB.status, /vault-only project/.test(unbindB.json?.error ?? "")], [400, true]);
    c.eq("(B) and the vault path is unchanged", (await f.row(b.id)).vaultPath, nested);

    const c1 = await f.project(f.plain("c1"));
    const newRepo = f.repo("c1-new");
    const rebound = await c.api.patch(`/api/projects/${c1.id}`, { repoPath: newRepo });
    const afterC1 = await f.row(c1.id);
    c.eq("(C1) a repoPath-only rebind off a vault-only project is 200, rebinds, leaves the vault path and clears the fact in the same write", [rebound.status, afterC1.repoPath, afterC1.vaultPath, afterC1.vaultOnly], [200, newRepo, c1.vaultPath, false]);

    const c2 = await f.project(f.plain("c2"));
    const relocated = f.repo("c2-relocated");
    const moved = await c.api.patch(`/api/projects/${c2.id}`, { repoPath: relocated, vaultPath: relocated });
    const afterC2 = await f.row(c2.id);
    c.eq("(C2) relocating both paths together is 200, moves both and keeps the fact", [moved.status, afterC2.repoPath, afterC2.vaultPath, afterC2.vaultOnly], [200, relocated, relocated, true]);

    const L = await lead(c);
    const c3 = await f.project(f.plain("c3"));
    const newRepo3 = f.repo("c3-new");
    const viaLead = await L.call("project_update", { projectId: c3.id, repoPath: newRepo3 });
    c.eq("(C3) the Platform Lead's project_update of a repoPath-only rebind succeeds and clears the fact", [viaLead?.error, (await f.row(c3.id)).vaultOnly], [undefined, false]);
  }),

  S("rest-vault-only-pair-guard-runs-on-every-project-update-surface", "a vaultPath-only move that would unpair a vault-only project is refused with the fact and path unchanged on the REST patch, the Platform Lead's, the Setup Assistant's and a manager's project_update, a repoPath-only rebind clears the fact on REST and on the Lead, a relocation of both paths keeps it on both, and a vaultPath-only move on a project that is not vault-only still succeeds", ["PATCH /api/projects/:id", "project_update"], async (c) => {
    const f = fixtures(c);
    const L = await lead(c);
    const Su = await setup(c);
    const mgr = await c.manager();
    const refused = async (label, project, move) => {
      const before = project.vaultPath;
      const r = await move(project);
      const after = await f.row(project.id);
      return [label, r, after.vaultPath === before, after.vaultOnly];
    };
    const moves = [
      ["(A1) REST", async (p) => { const r = await c.api.patch(`/api/projects/${p.id}`, { vaultPath: f.plain("a1n") }); return r.status === 400; }],
      ["(A2) lead", async (p) => typeof (await L.call("project_update", { projectId: p.id, vaultPath: f.plain("a2n") }))?.error === "string"],
      ["(A4) setup", async (p) => typeof (await Su.call("project_update", { projectId: p.id, vaultPath: f.plain("a4n") }))?.error === "string"],
    ];
    const seen = [];
    for (const [label, move] of moves) seen.push(await refused(label, await f.project(f.plain(label.slice(1, 3))), move));
    c.eq("a vaultPath-only unpair is refused on REST, the Lead and the Setup Assistant, leaving the vault path and the fact alone", seen, moves.map(([label]) => [label, true, true, true]));

    const mgrProject = await c.api.post("/api/projects", { name: c.uniq("mgr-vo"), vaultPath: f.plain("a3") });
    c.eq("(A3 setup) a vault-only project for the manager", mgrProject.json?.vaultOnly, true);
    const mgrSess = await c.session((await c.agent(mgrProject.json.id, c.uniq("m"))).id, "manager");
    const mo = c.mcp(mgrSess, "loom-orchestration");
    await mo.init();
    const viaMgr = await mo.call("project_update", { projectId: mgrProject.json.id, vaultPath: f.plain("a3n") });
    const afterMgr = await f.row(mgrProject.json.id);
    c.eq("(A3) the manager's vaultPath-only unpair is refused naming the vault-only project, leaving the vault path and the fact alone", [viaMgr.isError, /vault-only project/.test(viaMgr.data?.error ?? ""), afterMgr.vaultPath === mgrProject.json.vaultPath, afterMgr.vaultOnly], [false, true, true, true]);

    const b1 = await f.project(f.plain("b1"));
    const b1Repo = f.repo("b1-new");
    const rb1 = await c.api.patch(`/api/projects/${b1.id}`, { repoPath: b1Repo });
    const ab1 = await f.row(b1.id);
    c.eq("(B1) REST repoPath-only rebind is 200, rebinds, leaves the vault path and clears the fact", [rb1.status, ab1.repoPath, ab1.vaultPath, ab1.vaultOnly], [200, b1Repo, b1.vaultPath, false]);
    const b2 = await f.project(f.plain("b2"));
    const b2Repo = f.repo("b2-new");
    const rb2 = await L.call("project_update", { projectId: b2.id, repoPath: b2Repo });
    const ab2 = await f.row(b2.id);
    c.eq("(B2) the Lead's repoPath-only rebind succeeds, rebinds, leaves the vault path and clears the fact", [rb2?.error, ab2.repoPath, ab2.vaultPath, ab2.vaultOnly], [undefined, b2Repo, b2.vaultPath, false]);

    const c1 = await f.project(f.plain("c1"));
    const rel1 = f.repo("c1-rel");
    const rc1 = await c.api.patch(`/api/projects/${c1.id}`, { repoPath: rel1, vaultPath: rel1 });
    const ac1 = await f.row(c1.id);
    c.eq("(C1) REST relocation of both paths together is 200 and keeps the fact", [rc1.status, ac1.repoPath, ac1.vaultPath, ac1.vaultOnly], [200, rel1, rel1, true]);
    const c2 = await f.project(f.plain("c2"));
    const rel2 = f.repo("c2-rel");
    const rc2 = await L.call("project_update", { projectId: c2.id, repoPath: rel2, vaultPath: rel2 });
    const ac2 = await f.row(c2.id);
    c.eq("(C2) the Lead's relocation of both paths together succeeds and keeps the fact", [rc2?.error, ac2.repoPath, ac2.vaultPath, ac2.vaultOnly], [undefined, rel2, rel2, true]);

    const codeRepo = f.repo("d");
    const d = (await c.api.post("/api/projects", { name: c.uniq("d"), repoPath: codeRepo, vaultPath: f.plain("d-old") })).json;
    const newVault = f.plain("d-new");
    const rd = await c.api.patch(`/api/projects/${d.id}`, { vaultPath: newVault });
    const ad = await f.row(d.id);
    c.eq("(D1) a vaultPath-only move on a project that is not vault-only is 200, moves the path and leaves the fact false", [rd.status, ad.vaultPath, ad.vaultOnly], [200, newVault, false]);
  }),

  S("rest-reference-repos-are-validated-on-human-writes-and-absent-from-agent-surfaces", "referenceRepos round-trips on the human create, patch and project-init routes with each entry an absolute path to a git repository (a non-repo or relative entry is a 400 that creates or changes nothing, an omitting patch leaves it, [] clears it), while the Setup Assistant's and the Platform Lead's project_create, project_init and project_update schemas carry no referenceRepos and hard-reject a call that smuggles it, and a profile may not carry it", ["POST /api/projects", "PATCH /api/projects/:id", "POST /api/setup/project-init", "POST /api/profiles"], async (c) => {
    const f = fixtures(c);
    const primary = f.repo("primary");
    const refA = f.repo("refA");
    const refB = f.repo("refB");
    const nonRepo = f.plain("nonrepo");
    const vault = f.plain("vault");
    const count = async () => (await c.api.get("/api/projects")).json.length;
    const refs = async (id) => (await f.row(id))?.referenceRepos;

    const before0 = await count();
    const badRepo = await c.api.post("/api/projects", { name: c.uniq("BadRepo"), repoPath: nonRepo, vaultPath: primary });
    c.eq("(A0) a non-repo repoPath is a 400 naming the missing repository and creates no row", [badRepo.status, /not an existing git repository/.test(badRepo.json?.error ?? ""), (await count()) === before0], [400, true, true]);
    const created = await c.api.post("/api/projects", { name: c.uniq("P"), repoPath: primary, vaultPath: vault, referenceRepos: [refA] });
    c.eq("(A1) a valid referenceRepos create answers 201 and round-trips and persists", [created.status, created.json?.referenceRepos, await refs(created.json?.id)], [201, [refA], [refA]]);
    const second = await c.api.post("/api/projects", { name: c.uniq("P2"), repoPath: primary, vaultPath: vault });
    c.eq("(A2) omitting referenceRepos defaults to an empty list", second.json?.referenceRepos, []);
    const before3 = await count();
    const badRef = await c.api.post("/api/projects", { name: c.uniq("Bad"), repoPath: primary, vaultPath: vault, referenceRepos: [nonRepo] });
    c.eq("(A3) a non-repo referenceRepos entry is a 400 naming the missing repository and creates no row", [badRef.status, /not an existing git repository/.test(badRef.json?.error ?? ""), (await count()) === before3], [400, true, true]);
    const rel = await c.api.post("/api/projects", { name: c.uniq("BadRel"), repoPath: primary, vaultPath: vault, referenceRepos: ["../some-relative-repo"] });
    c.eq("(A4) a relative entry is a 400 naming the absolute path requirement", [rel.status, /absolute path/.test(rel.json?.error ?? "")], [400, true]);
    const id = created.json.id;
    const patched = await c.api.patch(`/api/projects/${id}`, { referenceRepos: [refA, refB] });
    c.eq("(A5) a valid patch answers 200 and round-trips and persists", [patched.status, patched.json?.referenceRepos, await refs(id)], [200, [refA, refB], [refA, refB]]);
    const patchBad = await c.api.patch(`/api/projects/${id}`, { referenceRepos: [nonRepo] });
    c.eq("(A6) a patch with a non-repo entry is a 400 that leaves the list alone", [patchBad.status, await refs(id)], [400, [refA, refB]]);
    const patchOmit = await c.api.patch(`/api/projects/${id}`, { name: "Renamed" });
    c.eq("(A7) a patch omitting referenceRepos is 200, leaves the list and applies the rename", [patchOmit.status, await refs(id), (await f.row(id)).name], [200, [refA, refB], "Renamed"]);
    const patchClear = await c.api.patch(`/api/projects/${id}`, { referenceRepos: [] });
    c.eq("(A8) a patch with [] clears the list", [patchClear.status, await refs(id)], [200, []]);
    const initOk = await c.api.post("/api/setup/project-init", { name: c.uniq("InitWithRefs"), referenceRepos: [refA] });
    c.eq("(A9) project-init with a valid referenceRepos answers 201, round-trips and persists", [initOk.status, initOk.json?.referenceRepos, await refs(initOk.json?.id)], [201, [refA], [refA]]);
    const beforeInit = await count();
    const initBad = await c.api.post("/api/setup/project-init", { name: c.uniq("InitBad"), referenceRepos: [nonRepo] });
    c.eq("(A10) project-init with a non-repo entry is a 400 naming it and creates no row", [initBad.status, /not an existing git repository/.test(initBad.json?.error ?? ""), (await count()) === beforeInit], [400, true, true]);

    const existing = await f.project(f.plain("existing"));
    const surfaces = [["loom-setup", await setup(c)], ["loom-platform", await lead(c)]];
    const schemaSeen = [];
    for (const [label, op] of surfaces) {
      const tools = await op.mcp.listTools();
      for (const name of ["project_create", "project_init", "project_update"]) schemaSeen.push([label, name, "referenceRepos" in (tools.find((t) => t.name === name)?.inputSchema?.properties ?? { referenceRepos: "tool missing" })]);
    }
    c.eq("(B0) no operator project tool's input schema has referenceRepos", schemaSeen, schemaSeen.map(([l, n]) => [l, n, false]));
    const smuggles = [];
    for (const [label, op] of surfaces) {
      const attempts = [
        ["project_create", { name: c.uniq("Smuggled"), repoPath: primary, referenceRepos: [refA] }, () => count()],
        ["project_init", { name: c.uniq("SmuggledInit"), referenceRepos: [refA] }, () => count()],
        ["project_update", { projectId: existing.id, name: c.uniq("Smuggler"), referenceRepos: [refB] }, async () => [(await f.row(existing.id)).name, (await refs(existing.id)).length]],
      ];
      for (const [tool, args, observe] of attempts) {
        const before = JSON.stringify(await observe());
        const r = await op.raw(tool, args);
        smuggles.push([label, tool, r.isError === true && JSON.stringify(r.data).includes("referenceRepos"), JSON.stringify(await observe()) === before]);
      }
    }
    c.eq("(B1-B6) every smuggled referenceRepos call is hard-rejected naming the field and changes nothing, not even the other fields of the call", smuggles, smuggles.map(([l, t]) => [l, t, true, true]));
    const profile = await c.api.post("/api/profiles", { name: c.uniq("Rig"), role: "worker", referenceRepos: [refA] });
    c.eq("(C1) a profile carrying referenceRepos is a 400 naming the key", [profile.status, /referenceRepos/.test(profile.json?.error ?? "")], [400, true]);
    c.eq("(C1 control) the same payload without it is accepted", (await c.api.post("/api/profiles", { name: c.uniq("Rig"), role: "worker" })).status, 201);
  }),
];
