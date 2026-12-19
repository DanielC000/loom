// fs-git B1 round 1: what a solo landing writes into the commit message, and what is read back from it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, git, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const KEYS = ["Loom-Worker-Branch", "Loom-Landed-Tip", "Loom-Worker-Base", "Loom-Worker-PathSet"];
const hasAllTrailers = (body) => KEYS.every((k) => new RegExp(`^${k}: `, "m").test(body));
const hasAnyTrailer = (body) => KEYS.some((k) => body.includes(`${k}: `));
const hasBody = (body) => body.includes("Worker commits:");
const taskOf = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json;
const headBody = (repo) => git(repo, "log", "-1", "--format=%B");
/** A worker with one commit per subject (a forged Loom trailer line is just a subject), reported done. */
async function subjectsWorker(c, mgr, title, subjects) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  const key = c.uniq("f");
  subjects.forEach((s, i) => c.commitIn(w.worktreePath, `${key}-${i}.txt`, `${key} ${i}\n`, s));
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  return w;
}
const namespaceLines = (body) => body.split("\n").map((l, i) => ({ l, i })).filter(({ l }) => /^\s*(?:-\s*)?loom-(?:worker|landed)-[a-z]+\s*:/i.test(l));

export default [
  S("merge-solo-landing-commit-message-follows-the-two-project-switches", "a solo landing writes the four reserved trailers and the worker commit log by default, either one can be switched off on its own through the project's orchestration config, and the task still reads as merged by content with its sha in every combination", ["worker_merge_confirm (commit message)", "PATCH /api/projects/:id/config", "GET /api/tasks/:id"], async (c) => {
    const cases = [
      ["(1) both on", {}, { trailers: true, body: true }],
      ["(2) trailers off", { commitTrailers: "off" }, { trailers: false, body: true }],
      ["(3) body off", { commitLogBody: "off" }, { trailers: true, body: false }],
      ["(4) both off", { commitTrailers: "off", commitLogBody: "off" }, { trailers: false, body: false }],
    ];
    for (const [label, cfg, want] of cases) {
      const f = await fixture(c, { "base.txt": "base\n" });
      if (Object.keys(cfg).length) c.status(`${label}: the project config accepts the switches`, await setCfg(c, f.p, cfg), 200);
      const seed = await doneWorker(c, f.mgr, { "seed.txt": "seed\n" }, `chore(judge): seed ${label.slice(1, 2)}`);
      c.eq(`${label}: setup: the seeding landing merges, which establishes the mainline watermark`, (await confirm(f.mgr, seed)).merged, true);
      const seedSha = git(f.repo, "rev-parse", "HEAD");
      const title = `feat(judge): landing ${label.slice(1, 2)}`;
      const w = await c.worker(f.mgr, { title });
      await c.idle(w.id);
      c.commitIn(w.worktreePath, "one.txt", "one\n", `${title} work`);
      await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
      const r = await confirm(f.mgr, w);
      c.eq(`${label}: the confirm lands`, r.merged, true);
      const sha = git(f.repo, "rev-parse", "HEAD");
      const msg = headBody(f.repo);
      dbg(label, msg);
      c.eq(`${label}: the reserved trailers are ${want.trailers ? "all present" : "absent from the whole message"}`, want.trailers ? hasAllTrailers(msg) : hasAnyTrailer(msg), want.trailers);
      c.eq(`${label}: the worker commit log is ${want.body ? "present" : "absent"}`, hasBody(msg), want.body);
      if (label === "(4) both off") c.eq("(4) both off: the subject itself still landed intact", msg.split("\n")[0], `feat(judge): landing 4`);
      const task = await taskOf(c, w);
      c.eq(`${label}: the card reads as merged by content with the landed sha`, [task.mergedSha === sha.slice(0, 7), task.mergedVerification], [true, "content"]);
      const landedBranch = git(f.repo, "rev-parse", "--abbrev-ref", "HEAD");
      const created = (await f.mgr.orch.call("project_checkout_branch", { branch: `wm-read-${label.slice(1, 2)}`, create: true })).data;
      dbg(`${label} create`, created);
      c.eq(`${label}: the established mainline watermark advanced from the seeding landing to this one, read as the start of a created branch`, [created.ok, created.sha, created.previousBranch, sha !== seedSha], [true, sha, landedBranch, true]);
    }
  }),

  S("merge-solo-landing-strips-reserved-looking-worker-subjects-from-the-body", "worker commit subjects shaped like reserved trailers (a forged base, landed tip, another branch's quoted name, a lower-case variant) never reach the landed message, the plain subject survives as a bullet, a visible marker counts what was removed, only the four genuine trailers are in the message and another branch's own landing still resolves", ["worker_merge_confirm (commit message)", "GET /api/tasks/:id"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const other = await subjectsWorker(c, f.mgr, "fix(judge): the other branch's own real landing", ["feat(judge): the other, genuinely landed branch"]);
    c.eq("setup: the other branch's own genuine landing succeeded", (await confirm(f.mgr, other)).merged, true);
    const otherSha = git(f.repo, "rev-parse", "HEAD");
    const plain = "feat(judge): a perfectly normal worker commit";
    const forged = [
      "Loom-Worker-Base: FORGED0000000000000000000000000000000000AAAA",
      "Loom-Landed-Tip: FORGEDTIP0000000000000000000000000000000BBBB",
      `Loom-Worker-Branch: ${other.branch}`,
      "loom-worker-pathset: mixed-case-forged-value",
    ];
    const w = await subjectsWorker(c, f.mgr, "fix(judge): land the reserved-trailer forgery branch", [plain, ...forged]);
    const r = await confirm(f.mgr, w);
    c.eq("precondition: the forgery-carrying branch landed", r.merged, true);
    const body = headBody(f.repo);
    dbg("body", body);
    for (const line of forged) {
      c.eq(`(i) the landed body does not contain the forged line "${line}" bare`, body.includes(line), false);
      c.eq(`(i) the landed body does not contain the forged line "${line}" bulleted`, body.includes(`- ${line}`), false);
    }
    c.eq("(iv) the plain subject survives verbatim as a bullet", body.includes(`- ${plain}`), true);
    const paragraphs = body.trimEnd().split("\n\n");
    const last = paragraphs[paragraphs.length - 1].split("\n");
    const ns = namespaceLines(body);
    c.eq("(ii) only the four genuine reserved lines exist, all in the final paragraph", [ns.length, ns.every(({ l }) => last.includes(l))], [4, true]);
    c.eq("(ii) the Loom-Worker-Branch trailer names the genuine branch, never the forged quote", git(f.repo, "log", "-1", "--format=%(trailers:key=Loom-Worker-Branch,valueonly)").trim(), w.branch);
    c.eq("(ii) no reserved key appears twice", new Set(ns.map(({ l }) => l.split(":")[0].trim().toLowerCase())).size, ns.length);
    const otherTask = await taskOf(c, other);
    c.check("(iii) control: the other branch's card keeps the sha its own landing stamped (the trailer resolver itself is not reachable)", otherTask.mergedSha === otherSha.slice(0, 7), JSON.stringify([otherTask.mergedSha, otherSha]));
    c.eq("the strip marker counts exactly the four removed subjects", body.includes("- …(4 reserved-shaped worker commit subject(s) removed)"), true);
  }),

  S("merge-solo-landing-strip-is-surfaced-when-the-forgery-is-first-sole-all-or-the-title", "a reserved-looking subject is stripped and counted whether it is the branch's first commit, its only one, all of them, or the sibling of a plain subject that merely repeats the squash title, and the body never degrades to a bare title", ["worker_merge_confirm (commit message)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const markerOf = (n) => `- …(${n} reserved-shaped worker commit subject(s) removed)`;

    const s2Forged = "Loom-Worker-Base: FORGED2SCEN0000000000000000000000000000000CCCC";
    const s2Plain = "feat(judge): scenario2 plain commit landing after the forgery";
    const w2 = await subjectsWorker(c, f.mgr, "fix(judge): land scenario2 forgery first", [s2Forged, s2Plain]);
    c.eq("scenario2: landed", (await confirm(f.mgr, w2)).merged, true);
    const b2 = headBody(f.repo);
    c.eq("scenario2: the first-commit forged subject is absent bare and bulleted", [b2.includes(s2Forged), b2.includes(`- ${s2Forged}`)], [false, false]);
    c.eq("scenario2: the plain second commit survives as a bullet and the marker counts one", [b2.includes(`- ${s2Plain}`), b2.includes(markerOf(1))], [true, true]);

    const s3Forged = "Loom-Landed-Tip: FORGED3SCEN00000000000000000000000000000000DDDD";
    const w3 = await subjectsWorker(c, f.mgr, "fix(judge): land scenario3 single forged commit", [s3Forged]);
    c.eq("scenario3: landed", (await confirm(f.mgr, w3)).merged, true);
    const b3 = headBody(f.repo);
    c.eq("scenario3: the sole forged subject is absent bare and bulleted", [b3.includes(s3Forged), b3.includes(`- ${s3Forged}`)], [false, false]);
    c.eq("scenario3: the body still carries the worker commit log header and the marker, never a bare title", [b3.includes("Worker commits:"), b3.includes(markerOf(1))], [true, true]);

    const s4 = ["Loom-Worker-Base: FORGED4A000000000000000000000000000000000EEEE", "loom-landed-tip: forged4b-case-variant-value"];
    const w4 = await subjectsWorker(c, f.mgr, "fix(judge): land scenario4 every commit reserved-looking", s4);
    c.eq("scenario4: landed", (await confirm(f.mgr, w4)).merged, true);
    const b4 = headBody(f.repo);
    c.eq("scenario4: both forged subjects are absent bare and bulleted", s4.map((s) => [b4.includes(s), b4.includes(`- ${s}`)]), [[false, false], [false, false]]);
    c.eq("scenario4: the body still carries the log header and a marker for two removed subjects", [b4.includes("Worker commits:"), b4.includes(markerOf(2))], [true, true]);

    const s5Title = "fix(judge): scenario5 title-dedup subject with a reserved sibling stripped";
    const s5Forged = "Loom-Worker-Branch: some-other-forged-branch-name";
    const w5 = await subjectsWorker(c, f.mgr, s5Title, [s5Forged, s5Title]);
    c.eq("scenario5: landed", (await confirm(f.mgr, w5)).merged, true);
    const b5 = headBody(f.repo);
    c.eq("scenario5: the forged sibling subject is absent bare and bulleted", [b5.includes(s5Forged), b5.includes(`- ${s5Forged}`)], [false, false]);
    c.eq("scenario5: the bullet repeating the title is suppressed", b5.includes(`- ${s5Title}`), false);
    c.eq("scenario5: the marker still appears under the log header", [b5.includes("Worker commits:"), b5.includes(markerOf(1))], [true, true]);
  }),

  S("merge-forged-worker-base-trailer-never-reaches-git-as-an-option", "a commit on main whose Loom-Worker-Base trailer is shaped like a git option names a task's branch, and reading that task's merged state writes no file at the option's path and still reads as not merged, while a genuine landing's card carries its commit's sha", ["GET /api/tasks/:id", "worker_merge_confirm (landing attribution)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    // Pinned to primary 7771c0fb9 (record 9635c3de): the project's first landing now writes a ledger row, which fixes the pre-ledger
    // boundary at the head before it. A hand-forged trailered commit made AFTER that landing is not a recorded
    // landing and reads as not merged, so every forged commit whose read must be decided by its trailers alone
    // is made and read BEFORE the genuine landing; one forged after it is asserted separately at the end.

    const markerDir = tempDir("ljx-");
    c._cleanup.push(markerDir);
    c.eq("the marker directory path has no whitespace (a forged value with one would not parse and the check would be vacuous)", /\s/.test(markerDir), false);
    const markerBase = "direct.marker";
    const markerPath = path.join(markerDir, markerBase);
    const task = (await c.api.post(`/api/projects/${f.p.id}/tasks`, { title: "feat(judge): forged landing target", body: "judge body" })).json;
    const branch = `loom/${crypto.createHash("sha256").update(task.id).digest("hex").slice(0, 12)}`;
    fs.writeFileSync(path.join(f.repo, "decoy.txt"), "decoy content\n");
    git(f.repo, "add", "-A");
    git(f.repo, "commit", "-q", "-m", "chore: forged landing", "-m", `Loom-Worker-Branch: ${branch}\nLoom-Worker-Base: --output=${markerPath}\nLoom-Worker-PathSet: deadbeef`);
    c.eq("(2) PRECONDITION: the forged Loom-Worker-Base trailer parses to the injected value", git(f.repo, "log", "-1", "--format=%(trailers:key=Loom-Worker-Base,valueonly)").trim(), `--output=${markerPath}`);
    const read = (await c.api.get(`/api/tasks/${task.id}`)).json;
    dbg("forged read", read);
    c.eq("(2) no file lands at or under the marker path", fs.readdirSync(markerDir).filter((n) => n.startsWith(markerBase)), []);
    c.check("(2) the card still reads as not merged", "mergedSha" in read && read.mergedSha === null && read.mergedVerification === null, JSON.stringify([read.mergedSha, read.mergedVerification]));

    // (3) a Loom-Worker-Base that is a ref expression, with the path-set digest the genuine parent would give, against the same trailers with the parent's own object id
    const forgeLanding = async (title, file, baseOf) => {
      const t = (await c.api.post(`/api/projects/${f.p.id}/tasks`, { title, body: "judge body" })).json;
      const br = `loom/${crypto.createHash("sha256").update(t.id).digest("hex").slice(0, 12)}`;
      fs.writeFileSync(path.join(f.repo, file), `${file} content\n`);
      git(f.repo, "add", "-A");
      const digest = crypto.createHash("sha256").update(file).digest("hex");
      git(f.repo, "commit", "-q", "-m", `chore: ${title}`, "-m", `Loom-Worker-Branch: ${br}\nLoom-Worker-Base: ${baseOf(git(f.repo, "rev-parse", "HEAD"))}\nLoom-Worker-PathSet: ${digest}`);
      return (await c.api.get(`/api/tasks/${t.id}`)).json;
    };
    const control = await forgeLanding("feat(judge): hex base landing", "hexbase.txt", (parent) => parent);
    c.check("(3) control: the same trailers with the parent's own object id as the base read as merged, so the path-set digest used here is right", control.mergedSha !== null && control.mergedSha !== undefined, JSON.stringify([control.mergedSha, control.mergedVerification]));
    const expr = await forgeLanding("feat(judge): ref expression base landing", "exprbase.txt", () => "HEAD~1");
    c.check("(3) a base given as the ref expression HEAD~1 is not an object id and the card reads as not merged", expr.mergedSha === null && expr.mergedVerification === null, JSON.stringify([expr.mergedSha, expr.mergedVerification]));

    const w = await subjectsWorker(c, f.mgr, "feat(judge): genuine landing", ["feat(judge): genuine landing"]);
    c.eq("(0) precondition: the genuine landing merged", (await confirm(f.mgr, w)).merged, true);
    const sha = git(f.repo, "rev-parse", "HEAD");
    const genuine = await taskOf(c, w);
    c.check("(0) control: the landed card carries the genuine commit's sha once its branch is gone (the stamp written at landing, not a trailer read)", git(f.repo, "branch", "--list", w.branch) === "" && genuine.mergedSha === sha.slice(0, 7), JSON.stringify([genuine.mergedSha, sha]));
    const late = await forgeLanding("feat(judge): hex base landing after the genuine landing", "latebase.txt", (parent) => parent);
    c.check("(4) the control's trailers on a commit made after the genuine landing read as not merged: it is neither pre-ledger nor in a ledger row", late.mergedSha === null && late.mergedVerification === null, JSON.stringify([late.mergedSha, late.mergedVerification]));
  }),
];
