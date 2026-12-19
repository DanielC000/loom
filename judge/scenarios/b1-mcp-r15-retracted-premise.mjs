// B1 MCP round 15: worker_merge warns when a fix( card's body declares its premise retracted on a line of its own, never otherwise (TS test merge-retracted-premise).
import { S } from "../lib/runner.mjs";
import { doneWorker, events, fixture, tasklessWorker } from "../lib/fsgit.mjs";

const warn = (marker) => `RETRACTED-PREMISE: this card's body carries a retraction marker ("${marker}") but its title still claims \`fix(…)\` — retitle before confirming (title = squash subject).`;
const FIX = "fix(orchestration): the idle-watchdog nudge lacks the card id";
const FP1 = "⚠️ This is a floor on the instrument's INPUT, not on the measurement — categorically different from the retracted count-floor idea (which failed because executed-test count doesn't track coverage).";
const FP2 = "The Codescape peer did it for three failures, then caught themselves — 'I never established WHEN that number is sampled' — and retracted before I'd checked.";
const BARE = "Refresh the dashboard";
const CASES = [
  ["a standalone RETRACTED line under a heading", FIX, "## Root cause\n\nRETRACTED\n\nThe premise never held up under real load — keeping the added regression test as coverage.", "retracted"],
  ["a standalone WON'T-DO heading", FIX, "## WON'T-DO\n\nClosing this — it was never real.", "won't-do"],
  ["a standalone NOT A BUG line", FIX, "NOT A BUG\n\nTurns out this is expected behavior.", "not a bug"],
  ["an emoji-prefixed RETRACTED BY THE MANAGER heading", FIX, '## ❌ RETRACTED BY THE MANAGER: the "false `ALREADY_MERGED` via trailer mismatch" explanation was WRONG.', "retracted"],
  ["a bold RETRACTED with a date and a reason", FIX, "**RETRACTED 2026-06-26 — DUPLICATE.** Superseded by the manager's own card.", "retracted"],
  ["a RETRACTED with a colon and an explanation", FIX, '🔴 **RETRACTED: this card previously called 8.3 collision "a candidate amplifier of aa5365c5\'s teardown race." It is not.**', "retracted"],
  ["a RETRACTED with an em-dash explanation", FIX, "## RETRACTED — the card's WARRANT, not its numbers", "retracted"],
  ["a PREMISE RETRACTED heading with a timestamp", FIX, "## 🔴 PREMISE RETRACTED 2026-07-30 ~22:0xZ — RETITLED BY MGR #80 BEFORE MERGE", "premise retracted"],
  ["a PREMISE PARTLY RETRACTED heading with a backtick timestamp", FIX, "## 🔴🔴 PREMISE PARTLY RETRACTED `06:20Z` 2026-08-28 by mgr `fb8d49ee` — MEASURED BY WORKER 0aef7139", "premise retracted"],
  ["the first live false-positive prose plus a real marker line", FIX, `${FP1}\n\nRETRACTED\n\nExplanation.`, "retracted"],
  ["the second live false-positive prose plus a real marker line", FIX, `${FP2}\n\nRETRACTED\n\nExplanation.`, "retracted"],
  ["the quoted warning template plus a real marker line", FIX, "> `RETRACTED-PREMISE: this card's body carries a retraction marker...`\n\nRETRACTED\n\nExplanation.", "retracted"],
  ["an unrelated body", FIX, "Implemented the fix as described.", null],
  ["the word retract, not retracted", FIX, "We may need to retract this claim later.", null],
  ["the first live false positive, mid-sentence", FIX, FP1, null],
  ["the second live false positive, mid-sentence", FIX, FP2, null],
  ["premise retracted buried in a sentence", FIX, "We discussed whether the premise retracted here was actually correct, and decided it was.", null],
  ["the quoted warning template alone", FIX, "> `RETRACTED-PREMISE: this card's body carries a retraction marker (\"retracted\") but its title still claims fix(…) — retitle before confirming.`", null],
  ["a RETRACTION checked verdict (the premise held)", FIX, "- **RETRACTION checked and did NOT fire:** the premise survived intact and in full.", null],
  ["a RETRACTION tick verdict (the premise held)", FIX, "**RETRACTION ✅** — the premise survived in full.", null],
  ["won't-do and not a bug inside a sentence", FIX, "The report said it was not a bug, so we considered it won't-do for now.", null],
  ["an empty body", FIX, "", null],
  ["a marker line under a feat( title", "feat(daemon): the retitled card", "RETRACTED", null],
  ["a marker line under a title with no type", BARE, "RETRACTED", null],
  ["the marker words only inside a test( title and a sentence", "test(daemon): regression coverage for the nudge text (premise retracted, not a bug)", "premise retracted, not a bug — see title.", null],
];

export default [
  S("mcp-worker-merge-warns-of-a-retracted-premise-only-for-a-fix-card-whose-body-declares-it-on-a-line-of-its-own", "worker_merge on one worker whose card is rewritten case by case answers a RETRACTED-PREMISE warning naming the marker for each declared retraction under a fix( title and no warning for a mid-sentence mention, a quoted template, a checklist verdict, an empty body or a title that is not fix(, leaving the subject preview unchanged", ["worker_merge"], async (c) => {
    const f = await fixture(c, { "README.md": "# mrp\n" });
    const w = await doneWorker(c, f.mgr, { "watchdog.ts": "export const x = 1;\n" }, "feat(judge): keep regression test");
    for (const [what, title, body, marker] of CASES) {
      c.status(`(setup, PLANTED) the card is rewritten: ${what}`, await c.api.post(`/api/tasks/${w.task.id}`, { title, body }), 200);
      const r = (await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
      c.eq(`(${marker ? "A" : "B"}) ${what}: the whole warning`, r.warning, marker ? warn(marker) : undefined);
      const bare = title === BARE;
      c.eq(`(${marker ? "A" : "B"}) ${what}: the subject preview is the card title, ${bare ? "coerced to chore:" : "uncoerced"}`, [r.rawTitle, r.commitSubject, r.coerced], [title, bare ? `chore: ${title}` : title, bare]);
    }
  }),
  S("mcp-worker-merge-gives-a-taskless-worker-no-retracted-premise-warning-and-composes-it-with-the-deny-glob-warning", "worker_merge on a worker with no card answers no warning and no subject preview, and on a card with a standalone won't-do line whose branch adds a mockup answers the retracted-premise and the deny-glob warnings in one string, with the merge request event counting one denied add", ["worker_merge"], async (c) => {
    const f = await fixture(c, { "README.md": "# mrp\n" });
    const t = await tasklessWorker(c, f.mgr, { "orphan.ts": "export const w = 4;\n" });
    const r = (await f.mgr.orch.call("worker_merge", { workerSessionId: t.id })).data;
    c.eq("(C) a worker with no card is reviewed with no warning and no subject preview", [r.warning, r.rawTitle, r.commitSubject, r.coerced], [undefined, undefined, undefined, undefined]);

    const w = await doneWorker(c, f.mgr, { "mockups/direction-1.html": "<html></html>\n" }, "feat(judge): add mockup");
    c.status("(setup, PLANTED) the card is rewritten with a won't-do line", await c.api.post(`/api/tasks/${w.task.id}`, { title: "fix(daemon): the retitle warning is missing", body: "WON'T-DO\n\nClosing this — the premise didn't hold up. Merging only to keep the added regression test as coverage." }), 200);
    const d = (await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    const deny = "DENY-GLOB: branch adds 1 file(s) under a project-configured deny path (mockups/**): mockups/direction-1.html. This commonly means a mockup or other deliverable landed in the code repo instead of the vault. Not a hard block — confirming will merge it as-is; verify that's intended before proceeding.";
    c.eq("(D) the deny-glob and the retracted-premise warnings are one string, in that order", d.warning, `${deny} ${warn("won't-do")}`);
    c.eq("(D) the subject preview is still the card title, uncoerced", [d.rawTitle, d.commitSubject, d.coerced], ["fix(daemon): the retitle warning is missing", "fix(daemon): the retitle warning is missing", false]);
    c.eq("(D) the merge request event for it counts one denied add", (await events(c, f.mgr, "merge_request")).filter((e) => e.workerSessionId === w.id).map((e) => e.detail?.deniedAdds), [1]);
  }),
];
