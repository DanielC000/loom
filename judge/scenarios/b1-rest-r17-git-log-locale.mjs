// B1 REST round 17, the git log under a foreign host locale (TS test git-log-locale-pin, its end-to-end leg L94-L119): a daemon started with a non-English LC_ALL and LANG still answers a commitless
// repository's log routes with 200 and an empty list, and a repository with a commit with its commit. The reference-repo log route is port-later (P06) and is not driven, and no referenceRepos key is sent.
import { execFileSync } from "node:child_process";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";

const FOREIGN = { LC_ALL: "fr_FR.UTF-8", LANG: "fr_FR.UTF-8" };

export default [
  S("rest-git-log-answers-a-commitless-repository-with-an-empty-list-under-a-foreign-host-locale", "a daemon started under LC_ALL and LANG fr_FR.UTF-8 answers the project and registered-repo log routes of a commitless repository with 200 and an empty list, and a repository with a commit with that commit", ["GET /api/projects/:id/git/log", "GET /api/projects/:id/git/repos/:index/log"], async (c) => {
    const empty = (tag) => { const d = tempDir(`ljl-${tag}-`); c._cleanup.push(d); execFileSync("git", ["init", "-q"], { cwd: d }); return d; };
    const p = await c.project(undefined, { repoPath: empty("p"), repos: [{ key: "svc-commitless", path: empty("g") }, { key: "svc-committed", path: c.makeRepo() }] });
    c.eq("(0) the daemon under test really runs with the foreign locale", [c.daemon.env.LC_ALL, c.daemon.env.LANG], [FOREIGN.LC_ALL, FOREIGN.LANG]);
    const read = async (url) => { const r = await c.api.get(url); return [r.status, r.json]; };
    c.eq("(1) the project's own commitless repository answers 200 with an empty list", await read(`/api/projects/${p.id}/git/log`), [200, []]);
    c.eq("(2) a registered commitless repository answers 200 with an empty list", await read(`/api/projects/${p.id}/git/repos/0/log`), [200, []]);
    const committed = await c.api.get(`/api/projects/${p.id}/git/repos/1/log`);
    c.eq("(3) a registered repository with one commit answers 200 and lists exactly that commit's message", [committed.status, committed.json?.length, committed.json?.[0]?.message], [200, 1, "init"]);
  }, { own: true, env: FOREIGN }),
];
