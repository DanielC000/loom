// B1 idle round 9: a Platform Lead parked with idle_report('waiting') is still woken at once by a manager's escalation (TS test platform-escalate-parked-wake).
// The TS test drives the real PtyHost with a faked pty; here a real Lead on the real engine seam is parked over its own MCP surface, then a manager escalates. The control is a Lead that is busy: the same escalation is held (queued), not delivered live.
import { waitFor } from "../lib/client.mjs";
import { calm, holdManager } from "../lib/idle.mjs";
import { notesOf } from "../lib/notes.mjs";
import { own } from "../lib/runner.mjs";

const TAG = "[loom:escalation]";

export default [
  own("lead-parked-by-idle-report-is-woken", "a manager's escalation reaches a Lead that called idle_report('waiting') as delivered-live with one escalation notice naming its task, and the same escalation filed while the Lead is mid-turn is queued and still reaches it once", ["platform_escalate", "idle_report"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = await c.session(home.agents[0].id, "platform");
    await c.idle(lead.id);
    const L = c.mcp(lead, "loom-platform");
    await L.init();
    const park = await L.call("idle_report", { state: "waiting", minutes: 60 });
    c.check("(setup) the Lead parks itself with idle_report waiting", park.isError !== true && park.data?.recorded === true, JSON.stringify(park.data));
    const mgr = await c.manager(await c.project(c.uniq("escPark")));
    const file = async (title) => {
      const r = (await mgr.orch.call("platform_escalate", { title, detail: `detail of ${title}`, severity: "low" })).data;
      if (!r.taskId) throw new Error(`platform_escalate failed: ${JSON.stringify(r)}`);
      return r;
    };
    const arrived = (id) => waitFor(() => notesOf(c.promptsOf(lead.id), TAG).some((n) => n.includes(id)), { what: `the notice of ${id} reaching the Lead`, timeoutMs: 30000 }).then(() => true, () => false);
    const seen = (id) => notesOf(c.promptsOf(lead.id), TAG).filter((n) => n.includes(id)).length;

    const parked = await file("gate lane starves while the Lead is parked");
    c.eq("the escalation of a parked, idle Lead is delivered live", parked.deliveryStatus, "delivered-live");
    c.eq("(L125) the escalation was filed on the Lead's own home project", parked.projectId, home.project.id);
    const card = await c.api.get(`/api/tasks/${parked.taskId}`);
    c.status("(L125) the escalation's board card is readable by its id", card, 200);
    c.eq("(L125) the card is the escalation's own, on the Lead's home project, titled as filed", [card.json.id, card.json.projectId, card.json.title], [parked.taskId, home.project.id, "gate lane starves while the Lead is parked"]);
    c.check("(L125) the card body ends with the detail section holding the filed detail whole", String(card.json.body).endsWith("## Detail / evidence\n\ndetail of gate lane starves while the Lead is parked"), String(card.json.body).slice(-200));
    const board = await c.api.get(`/api/projects/${home.project.id}/tasks`);
    c.status("(L125) the Lead's home board is readable", board, 200);
    c.eq("(L125) the home board lists the card exactly once", board.json.filter((t) => t.id === parked.taskId).length, 1);
    c.check("(setup) the parked Lead's notice arrived", await arrived(parked.taskId));
    await calm(c, lead.id);
    c.eq("once the Lead is calm again it has taken exactly one escalation notice for it", seen(parked.taskId), 1);

    await calm(c, lead.id);
    await holdManager(c, { sess: lead }, 20000);
    const held = await file("a second issue filed while the Lead is mid-turn");
    c.eq("the escalation of a busy Lead is queued, not delivered live", held.deliveryStatus, "queued");
    c.check("(setup) the held notice still reaches the Lead", await arrived(held.taskId));
    await calm(c, lead.id);
    c.eq("once the Lead is calm again it has taken exactly one notice for the held escalation, and still one for the first", [seen(held.taskId), seen(parked.taskId)], [1, 1]);
  }),
];
