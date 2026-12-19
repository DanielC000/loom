// B1 WS round 6, orchestration events pushed on /ws/fleet (TS test ws-fleet-event-push): each audit row a manager's own tools append arrives as one event frame equal to the row REST reads, the durable kinds stamped with their project.
import { Feed } from "../lib/feed.mjs";
import { wsProtocols } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("ws-fleet-event-push-is-one-frame-per-audit-row-and-equals-the-row-rest-reads", "on /ws/fleet an idle_report event and a durable manager_manage event each push exactly one {t,managerId,event} frame whose event deep-equals the row GET /api/orchestration/events returns, the durable one carrying its stamped projectId", ["WS /ws/fleet", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const f = await new Feed(`${c.daemon.wsBase}/ws/fleet`, wsProtocols(c.daemon.token)).open();
    await f.next((x) => x?.t === "hello", { what: "hello" });
    c.onDone(() => f.close());
    const from = f.mark();
    const tag = c.uniq("push");
    const idle = await mgr.orch.call("idle_report", { state: "working", detail: tag });
    c.eq("(setup) the idle_report is accepted", idle.isError ?? false, false);
    const patched = await mgr.orch.call("agent_update", { agentId: mgr.agent.id, appendToStartupPrompt: ` ${tag}` });
    c.eq("(setup) the agent_update is accepted", patched.isError ?? false, false);
    const mineIdle = (x) => x?.t === "event" && x.event?.kind === "idle_report" && x.event.detail?.detail === tag;
    const mineManage = (x) => x?.t === "event" && x.event?.kind === "manager_manage" && x.event.detail?.action === "agent_update" && x.event.detail?.agentId === mgr.agent.id;
    const idleFrame = await f.next(mineIdle, { from, what: "the idle_report event frame" });
    const manageFrame = await f.next(mineManage, { from, what: "the manager_manage event frame" });
    const sentinelTag = c.uniq("end");
    await mgr.orch.call("idle_report", { state: "working", detail: sentinelTag });
    await f.next((x) => x?.t === "event" && x.event?.detail?.detail === sentinelTag, { from, what: "the closing sentinel" });
    const rows = (await c.api.get(`/api/orchestration/events?managerId=${mgr.sess.id}`)).json;
    const rowOf = (frame) => rows.filter((r) => r.id === frame.event.id);

    c.eq("(1) the idle_report frame is exactly {t, managerId, event}, its managerId the row's manager", [Object.keys(idleFrame).sort(), idleFrame.t, idleFrame.managerId], [["event", "managerId", "t"], "event", mgr.sess.id]);
    c.eq("(1) the idle_report frame's event deep-equals the one row REST reads for that id, which carries no seq", [rowOf(idleFrame).length, rowOf(idleFrame)[0], "seq" in idleFrame.event], [1, idleFrame.event, false]);
    c.eq("(1) the idle_report row is the one this manager's tool call wrote", [idleFrame.event.managerSessionId, idleFrame.event.detail?.state, idleFrame.event.detail?.detail], [mgr.sess.id, "working", tag]);
    c.eq("(2) the manager_manage frame is exactly {t, managerId, event} for the same manager", [Object.keys(manageFrame).sort(), manageFrame.t, manageFrame.managerId], [["event", "managerId", "t"], "event", mgr.sess.id]);
    c.eq("(2) the durable row REST reads carries the project it was stamped with (so the next check proves the frame was built from the stamped row)", [rowOf(manageFrame).length, rowOf(manageFrame)[0]?.detail?.projectId], [1, mgr.p.id]);
    c.eq("(2) the manager_manage frame's event deep-equals that stamped REST row, detail and all", manageFrame.event, rowOf(manageFrame)[0]);
    const pushed = f.frames.slice(from).filter((x) => x?.t === "event" && x.managerId === mgr.sess.id);
    const count = (id) => pushed.filter((x) => x.event.id === id).length;
    c.eq("(3) each of the two rows was pushed exactly once", [count(idleFrame.event.id), count(manageFrame.event.id)], [1, 1]);
    c.eq("(3) the idle_report frame arrived before the manager_manage one (the order the tool calls ran in)", pushed.findIndex((x) => x.event.id === idleFrame.event.id) < pushed.findIndex((x) => x.event.id === manageFrame.event.id), true);
  }),
];
