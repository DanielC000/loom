// B1 pty round 6, the Lead's escalation notice carries the count of the OTHER escalations still open on the Platform board as of its own filing (TS test platform-escalate-co-pending).
// The count reads the whole Platform board, so the scenario owns its daemon: no other scenario's open escalation can enter it.
import { waitFor } from "../lib/client.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { own } from "../lib/runner.mjs";

const TAG = "[loom:escalation]";
const COLUMN = " · column as of ";

export default [
  own("pty-escalation-notice-counts-the-other-escalations-still-open-on-the-platform-board-as-of-its-own-filing-and-never-merges-or-drops-one", "each escalation filed with a Lead live draws its own notice, whose suffix counts only the OTHER escalations still open at its filing, singular and plural, and none when everything else is resolved", ["POST /api/tasks/:id"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = await c.session(home.agents[0].id, "platform");
    await c.idle(lead.id);
    const a = await c.manager(await c.project(c.uniq("escA")));
    const b = await c.manager(await c.project(c.uniq("escB")));
    const file = async (m, title) => {
      const r = (await m.orch.call("platform_escalate", { title, detail: `detail of ${title}`, severity: "low" })).data;
      if (!r.taskId) throw new Error(`platform_escalate failed: ${JSON.stringify(r)}`);
      await waitFor(() => notesOf(c.promptsOf(lead.id), TAG).some((n) => n.includes(r.taskId)), { what: `the notice of ${title} reaching the Lead`, timeoutMs: 30000 }).catch(() => null);
      return r.taskId;
    };
    const noticeOf = (m, id) => {
      const note = notesOf(c.promptsOf(lead.id), TAG).find((n) => n.includes(id)) ?? "";
      const head = ` ${m.p.name} manager escalated a Loom issue → Platform board task ${id} (filed `;
      const after = note.indexOf("): ", head.length);
      return [note.startsWith(`${TAG}${head}`), after < 0 ? note : note.slice(after + 3, note.indexOf(COLUMN))];
    };
    const resolve = async (id) => c.status("(setup) the Lead resolves the escalation", await c.api.post(`/api/tasks/${id}`, { columnKey: "done" }), 200);
    const expectNotice = (label, m, id, title, suffix) => c.eq(label, noticeOf(m, id), [true, `${title} (severity: low)${suffix}`]);

    const t1 = await file(a, "gate lane starves under a slow build");
    expectNotice("a solo escalation's notice names its origin and task and carries no count", a, t1, "gate lane starves under a slow build", "");
    await resolve(t1);
    const t2 = await file(b, "an unrelated issue");
    expectNotice("with the first escalation resolved a new one again carries no count", b, t2, "an unrelated issue", "");
    const t3 = await file(a, "queue depth spikes under load");
    expectNotice("an escalation filed while one other is open counts one, singular", a, t3, "queue depth spikes under load", " (+1 other escalation currently open)");
    const t4 = await file(b, "a third distinct issue");
    expectNotice("with two others open the count is two, plural", b, t4, "a third distinct issue", " (+2 other escalations currently open)");
    await resolve(t2);
    await resolve(t3);
    const t5 = await file(a, "a fourth distinct issue");
    expectNotice("after two of the three are resolved only the one still open is counted", a, t5, "a fourth distinct issue", " (+1 other escalation currently open)");
    await resolve(t4);
    await resolve(t5);
    const t6 = await file(b, "a fifth distinct issue");
    expectNotice("once everything else is resolved the count is gone again", b, t6, "a fifth distinct issue", "");
    await afterQueued(c, lead.id);
    c.eq("the Lead got one notice per escalation, none merged or dropped, each naming its own task", notesOf(c.promptsOf(lead.id), TAG).map((n) => [t1, t2, t3, t4, t5, t6].filter((id) => n.includes(id)).length), [1, 1, 1, 1, 1, 1]);
  }),
];
