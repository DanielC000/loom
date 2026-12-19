// B1 DB round 16, how the mainline check reads a move of main (TS test mainline-watch-reads), through the boot pass: a real rewind, a watermark that no longer resolves and a forged divergent move alert, porcelain moves stay silent.
// The TS test calls the readers and the check in process; the judge plants the watermark in a stopped daemon's DB and boots, so every alert here is the boot-sourced one, which never stores the watermark.
import { alertsOf, bootPass, branchOf, head, humanCommit, oneProject, plantW, watermark } from "../lib/mainline.mjs";
import { git, gitOk } from "../lib/fsgit.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["GET /api/orchestration/events", "POST /api/projects", "PATCH /api/projects/:id"];
const DANGLING = "0123456789abcdef0123456789abcdef01234567";
const MISSING_REASON = "watermark commit no longer resolvable (possible reflog expire/prune or force-rewrite)";

export default [
  own("db-mainline-boot-reads-a-rewind-a-dangling-watermark-and-a-forged-divergent-move-as-high-alerts-and-keeps-porcelain-moves-silent", "at boot a bare rewind of main, a watermark naming no commit and a porcelain-looking move onto a loom branch's own commit each file one high alert naming their evidence and leave the watermark alone, while a forward commit, a porcelain reset and an amend file nothing and move the watermark", COVERS, async (c) => {
    const { repo, p } = await oneProject(c, "mw-reads");
    const main = branchOf(repo);
    const once = (attempt, work) => { if (attempt === 0) work(); };
    const boot = (edit, until) => bootPass(c, p.id, edit, { until });
    const seen = new Set();
    const filed = async () => (await alertsOf(c, p.id)).filter((e) => !seen.has(e.id));
    const take = async () => { const fresh = await filed(); for (const e of fresh) seen.add(e.id); return fresh; };
    const shape = (e) => [e?.detail?.severity, e?.detail?.source, e?.detail?.evidence, e?.detail?.from, e?.detail?.to, e?.managerSessionId];

    let h1;
    await boot((db, a) => once(a, () => { h1 = humanCommit(repo, "chore(judge): forward step"); }), () => watermark(c, p.id)?.sha === h1);
    c.eq("a forward move by a porcelain commit files nothing and the watermark follows it", [(await take()).length, watermark(c, p.id)?.sha], [0, h1]);

    let h2;
    await boot((db, a) => {
      once(a, () => { h2 = humanCommit(repo, "chore(judge): step two"); git(repo, "update-ref", `refs/heads/${main}`, h1); git(repo, "reset", "-q", "--hard"); });
      plantW(db, p.id, main, h2);
    }, async () => (await filed()).length > 0);
    const rewind = await take();
    c.eq("a bare rewind of main files ONE high boot event: rewind evidence, old watermark as from, rewound tip as to and only suspect, no manager", [rewind.length, ...shape(rewind[0]), rewind[0]?.detail?.suspectShas], [1, "high", "boot", ["rewind-raw-write"], h2, h1, "", [h1]]);
    c.eq("and the boot leaves the watermark at the old tip", watermark(c, p.id)?.sha, h2);

    let c1;
    await boot((db, a) => {
      once(a, () => { c1 = humanCommit(repo, "chore(judge): reset target"); humanCommit(repo, "chore(judge): reset source"); });
      plantW(db, p.id, main, head(repo));
      once(a, () => git(repo, "reset", "-q", "--hard", c1));
    }, () => watermark(c, p.id)?.sha === c1);
    c.eq("a porcelain reset to an older commit files nothing and the watermark follows it", [(await take()).length, watermark(c, p.id)?.sha], [0, c1]);

    let amended;
    await boot((db, a) => {
      plantW(db, p.id, main, head(repo));
      once(a, () => { git(repo, "commit", "-q", "--amend", "--allow-empty", "-m", "chore(judge): amended"); amended = head(repo); });
    }, () => watermark(c, p.id)?.sha === amended);
    c.eq("a commit --amend on main files nothing and the watermark follows the replaced tip", [amended !== c1, (await take()).length, watermark(c, p.id)?.sha], [true, 0, amended]);

    await boot((db) => plantW(db, p.id, main, DANGLING), async () => (await filed()).length > 0);
    const missing = await take();
    c.eq("a watermark naming no commit files ONE high boot event with the missing-watermark evidence, the tip as its only suspect and the reason", [missing.length, ...shape(missing[0]), missing[0]?.detail?.suspectShas, missing[0]?.detail?.reason], [1, "high", "boot", ["watermark-missing"], DANGLING, amended, "", [amended], MISSING_REASON]);
    c.eq("and the boot leaves that watermark in place", watermark(c, p.id)?.sha, DANGLING);

    let x1, b;
    await boot((db, a) => {
      once(a, () => {
        x1 = git(repo, "commit-tree", "-p", amended, "-m", "work x1", `${amended}^{tree}`);
        git(repo, "update-ref", "-m", "commit: work x1", "refs/heads/loom/x-judge", x1);
        b = humanCommit(repo, "chore(judge): main moves on while the worker runs");
      });
      plantW(db, p.id, main, b);
      once(a, () => { git(repo, "update-ref", "-m", "merge loom/x-judge: Fast-forward", `refs/heads/${main}`, x1); git(repo, "reset", "-q", "--hard"); });
    }, async () => (await filed()).length > 0);
    const forged = await take();
    c.eq("a divergent move onto a loom branch's own commit under a porcelain-looking message files ONE high boot event, loom-branch evidence", [forged.length, ...shape(forged[0]), forged[0]?.detail?.suspectShas], [1, "high", "boot", ["loom-branch-reachable"], b, x1, "", [x1]]);
    c.eq("(control) the move was not a forward one and its reflog message was porcelain, so only the loom branch could tell", [head(repo), git(repo, "reflog", "show", "--format=%gs", "-n1", `refs/heads/${main}`), gitOk(repo, "merge-base", "--is-ancestor", b, x1)], [x1, "merge loom/x-judge: Fast-forward", false]);
  }),
];
