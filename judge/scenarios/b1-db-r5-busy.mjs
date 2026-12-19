// B1 DB round 5, a failing busy write (TS test pty-setbusy-persistence-non-fatal): the daemon's own busy flag still flips and no spawn or delivery fails when the database refuses the write.
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("db-a-refused-busy-write-fails-neither-a-spawn-nor-a-delivery", "with a database trigger that refuses every write of busy=true, starting a session with a startup prompt still answers 200 with a live session whose engine boots and takes its kickoff turn and records no error, and a composer message sent to the idle session is delivered while the next one sent during that turn is queued, which only happens if the daemon's own busy flag flipped", ["POST /api/agents/:id/sessions", "POST /api/sessions/:id/input", "GET /api/sessions"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id, "Busyless");
    c.status("the agent has a startup prompt", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: "PLAIN_DOCTRINE" }), 200);
    await downgradeAndBoot(c, (db) => {
      db.exec("CREATE TRIGGER judge_refuse_busy BEFORE UPDATE OF busy ON sessions WHEN NEW.busy = 1 BEGIN SELECT RAISE(ABORT, 'simulated SQLITE_BUSY'); END");
    });

    const started = await c.api.post(`/api/agents/${agent.id}/sessions`, {});
    c.eq("the start still answers 200 with a live session", [started.status, started.json?.processState], [200, "live"]);
    const id = started.json.id;
    await waitFor(() => c.bootOf(id), { what: "the engine boot" });
    const row = await c.sessionRow(id);
    c.eq("the stored row is live and carries no error", [row.processState, row.lastError ?? null], ["live", null]);
    await waitFor(() => c.promptsOf(id).length >= 1, { what: "the kickoff turn" });
    c.check("the kickoff turn carries the agent's startup prompt", c.promptsOf(id)[0].includes("PLAIN_DOCTRINE"), c.promptsOf(id)[0]);
    const boot = c.bootOf(id);
    const stops = () => c.eventsOfBoot(boot).filter((e) => e.ev === "hook" && e.event === "Stop").length;
    await waitFor(() => stops() >= 1, { what: "the kickoff turn ended", timeoutMs: 30000 });

    const first = await c.api.post(`/api/sessions/${id}/input`, { text: "FAKE:SLEEP 6000" });
    c.eq("a message to the idle session is delivered", [first.status, first.json?.delivered], [200, true]);
    const second = await c.api.post(`/api/sessions/${id}/input`, { text: "SECOND_MSG" });
    c.eq("and the next one sent during that turn is queued, so the daemon's busy flag did flip", [second.status, second.json?.delivered, second.json?.position], [200, false, 1]);
    await waitFor(() => c.promptsOf(id).some((x) => x.includes("SECOND_MSG")), { what: "the queued message delivered after the sleep", timeoutMs: 30000 });
    c.check("the queued message is delivered once the first turn ends", c.promptsOf(id).some((x) => x.includes("SECOND_MSG")));
  }, { own: true }),
];
