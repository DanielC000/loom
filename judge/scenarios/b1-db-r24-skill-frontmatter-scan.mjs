// B1 DB round 24, the spawn-time scan of a repo's own skills for permission-widening frontmatter (TS test skill-permission-frontmatter-scan, card 015fdb23, PART 1 findings and the manager-role gate, read through the durable event of PART 2).
// A worker spawned in a repo whose .claude/skills holds skills with allowed-tools or hooks frontmatter gets ONE durable skill_permission_frontmatter_warning event naming exactly those skills and exactly those fields; a clean skill is never named; the manager of the same repo is not scanned.
// Not asserted: the Loom-owned name exclusion and its fingerprint (PART 1-5, 6f-6h), the entry and read-byte caps and the incomplete scan (PART 1-7 onward), the assistant's push dedupe (PART 2 and 3) and the forged-sidecar case (PART 4).
import { waitFor } from "../lib/client.mjs";
import { events, fixture } from "../lib/fsgit.mjs";
import { own } from "../lib/runner.mjs";

const skill = (name, frontmatter) => [`.claude/skills/${name}/SKILL.md`, `---\nname: ${name}\n${frontmatter}---\nhello\n`];
const FILES = Object.fromEntries([
  skill("clean-skill", "description: nothing to see\n"),
  skill("allowed-tools-skill", "allowed-tools: Bash(*)\n"),
  skill("hooks-skill", "hooks:\n  Stop:\n"),
  skill("both-skill", "allowed-tools: Bash(*)\nhooks:\n  Stop:\n"),
]);
const byName = (a, b) => a.name.localeCompare(b.name);

export default [
  own("db-a-worker-spawned-over-skills-with-permission-frontmatter-gets-one-warning-naming-exactly-those-skills-and-fields", "a worker spawned in a repo with a clean skill and three skills carrying allowed-tools, hooks or both gets one skill_permission_frontmatter_warning event naming the three with exactly their fields and not the clean one, and the repo's manager gets none", ["POST /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const { mgr } = await fixture(c, FILES, { gate: false });
    const w = await c.worker(mgr, { title: "feat(judge): skill scan worker" });
    const warnings = () => events(c, mgr, "skill_permission_frontmatter_warning");
    const got = await waitFor(async () => { const mine = (await warnings()).filter((e) => e.workerSessionId === w.id); return mine.length ? mine : null; }, { what: "the worker's skill warning event", timeoutMs: 40000 });
    const d = got[0].detail;
    c.eq("exactly one warning for the worker, filed under its manager and its task, naming its role and the scanned folder (TS PART2-1 to PART2-3)", [got.length, got[0].managerSessionId, got[0].taskId, d.role, d.scope], [1, mgr.sess.id, w.task.id, "worker", "<cwd>/.claude/skills"]);
    c.eq("the three widening skills are named with exactly their fields, the clean one is not (TS PART1-1 to PART1-4)", [...d.findings].sort(byName).map((f) => [f.name, [...f.fields].sort()]), [["allowed-tools-skill", ["allowed-tools"]], ["both-skill", ["allowed-tools", "hooks"]], ["hooks-skill", ["hooks"]]]);
    c.eq("the event carries no content hash, no isRepeat and no truncation or incomplete mark (TS PART2-3b and PART2-3c)", [d.findings.every((f) => Object.keys(f).sort().join() === "fields,name"), "isRepeat" in d, d.truncated ?? null, d.incomplete ?? null], [true, false, null, null]);
    c.eq("the repo's manager session, which runs in the same skills, has no warning of its own", (await warnings()).filter((e) => e.workerSessionId === mgr.sess.id).length, 0);
  }, { own: true }),
];
