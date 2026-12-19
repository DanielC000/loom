// B1 REST round 9, the git push route's commit-identity vs origin-host warning (TS test git-identity-warning): POST /api/projects/:id/git/push on a repo whose branch tracks a real local bare remote and whose `origin` carries only the URL under test.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";

const ID = ["-c", "commit.gpgsign=false"];
const git = (cwd, ...a) => execFileSync("git", [...ID, ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const NOREPLY = "12345+judge@users.noreply.github.com";
const REAL = "judge@example.com";
const unroutable = (email, host) => `Commit identity ${email} is a GitHub noreply address, but origin (${host}) is self-hosted — this email is unroutable there. Consider a real identity for this remote.`;
const leak = (email, host) => `Commit identity ${email} is a real address being published to GitHub (${host}) — consider a @users.noreply.github.com identity to avoid leaking it.`;

export default [
  own("rest-git-push-warns-when-the-commit-identity-does-not-suit-the-origin-host-and-never-blocks-the-push", "the push route publishes to the branch's tracked remote and adds a warning only when a self-hosted origin meets a GitHub noreply identity or a GitHub origin (a subdomain included) meets a real address, parses scp-like, https and ssh origins, and a repo with no origin still pushes with no warning", ["POST /api/projects/:id/git/push"], async (c) => {
    const root = tempDir("ljr-gitid-");
    c._cleanup.push(root);
    const cases = [
      { name: "forgejo-noreply", email: NOREPLY, origin: "git@forgejo.example.com:owner/loom.git", warning: unroutable(NOREPLY, "forgejo.example.com") },
      { name: "github-real", email: REAL, origin: "https://github.com/owner/loom.git", warning: leak(REAL, "github.com") },
      { name: "github-noreply", email: NOREPLY, origin: "https://github.com/owner/loom.git", warning: null },
      { name: "forgejo-real", email: REAL, origin: "ssh://git@git.example.com:2222/owner/loom.git", warning: null },
      { name: "gist-real", email: REAL, origin: "git@gist.github.com:owner/loom.git", warning: leak(REAL, "gist.github.com") },
      { name: "ghe-noreply", email: NOREPLY, origin: "https://github.example.com/owner/loom.git", warning: unroutable(NOREPLY, "github.example.com") },
      { name: "no-origin", email: NOREPLY, origin: null, warning: null },
    ];
    for (const k of cases) {
      const repo = path.join(root, k.name);
      const bare = path.join(root, `${k.name}.git`);
      fs.mkdirSync(repo);
      git(repo, "init", "-q");
      git(repo, "config", "user.email", k.email);
      git(repo, "config", "user.name", "judge");
      fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "initial");
      const branch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
      git(root, "init", "-q", "--bare", bare);
      git(repo, "remote", "add", "upstream", bare);
      git(repo, "push", "-q", "-u", "upstream", branch);
      if (k.origin) git(repo, "remote", "add", "origin", k.origin);
      fs.writeFileSync(path.join(repo, "more.txt"), "more\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "second");
      const head = git(repo, "rev-parse", "HEAD");
      const before = git(bare, "rev-parse", branch);
      c.check(`(${k.name}) setup: the local branch is one commit ahead of the tracked remote`, before !== head, `${before} ${head}`);
      const p = await c.project(c.uniq(k.name), { repoPath: repo });
      const r = await c.api.post(`/api/projects/${p.id}/git/push`, {});
      c.eq(`(${k.name}) the push is a 200 whose whole body is ok, the branch${k.warning ? " and the warning text" : " and no warning key"}`, [r.status, r.json], [200, k.warning ? { ok: true, branch, warning: k.warning } : { ok: true, branch }]);
      c.eq(`(${k.name}) the tracked remote now holds the pushed commit`, git(bare, "rev-parse", branch), head);
    }
  }),
];
