// The one owner alert for sessions a boot could not check (card 96c8bd32): filed and ended under its own key, never
// under a session, whatever is read or deleted; and the narrow failure paths around it. Fake pty, no daemon.
import { finishAndExit } from "./_tmp-fixture.mjs";
import { makeWorld, check, exitCode, reach, reboot, got, row, resolved, spawnWorker, LOST } from "./_first-prompt-fixture.mjs";

const KEY = "first-prompt-not-checked";

/** What was filed under the alert's key, and whether it is still open. */
const owner = (w) => {
  const events = w.db.listEventsForWorkerKinds(KEY, ["manager_kickoff_dropped", "manager_kickoff_dropped_resolved"]);
  const last = events.at(-1);
  return {
    events,
    filed: events.filter((e) => e.kind === "manager_kickoff_dropped").length,
    open: last?.kind === "manager_kickoff_dropped" ? last.detail.sessionIds : [],
  };
};
const thrown = (f) => { try { f(); return ""; } catch (e) { return e.message; } };

/** Unmanaged sessions, one in each named project, each with a lost first prompt. */
async function auditors(...fleets) {
  const w = await makeWorld(["a", "b"]);
  const made = [];
  for (const f of fleets) {
    const s = w.svc.startAuditor(`am-${f}`);
    await reach(w, s);
    made.push(s);
  }
  return [w, ...made];
}

// ── filed once under its own key, however many of the listed sessions are read ──
{
  const [w, a, b, c] = await auditors("a", "a", "b");
  w.db.fileFirstPromptsNotChecked([a.id, b.id, c.id]);
  const first = owner(w);
  check("key: filed under the alert's key, under no session", first.events.length === 1 && first.events[0].managerSessionId === KEY, first.events);
  w.db.clearFirstPromptNotChecked(a.id);
  w.db.clearFirstPromptNotChecked(b.id);
  check("reads: not filed again while sessions are read", owner(w).filed === 1 && owner(w).events.length === 1, owner(w));
  check("reads: the rest are still listed for the next boot", w.db.firstPromptsNotChecked().join() === c.id, w.db.firstPromptsNotChecked());
  w.db.clearFirstPromptNotChecked(c.id);
  check("reads: the last one ends it", owner(w).open.length === 0 && resolved(w, KEY).length === 1 && w.db.firstPromptsNotChecked().length === 0, owner(w));
  w.db.close();
}

// ── an ended alert stays ended when a listed session's project is deleted ──
{
  const [w, a, b] = await auditors("a", "b");
  w.db.fileFirstPromptsNotChecked([b.id, a.id]);
  w.db.clearFirstPromptNotChecked(b.id);
  w.db.clearFirstPromptNotChecked(a.id);
  check("ended, then delete: it is ended", owner(w).open.length === 0, owner(w));
  await w.stopProcess(a.id);
  w.db.deleteProject("p-a");
  check("ended, then delete: the project's deletion does not bring it back", owner(w).open.length === 0, owner(w));
  w.db.close();
}

// ── deleting the listed sessions' project ends it, and it stays ──
{
  const [w, a, b] = await auditors("a", "a");
  w.db.fileFirstPromptsNotChecked([a.id, b.id]);
  await w.stopProcess(a.id);
  await w.stopProcess(b.id);
  w.db.deleteProject("p-a");
  check("delete all: ended, and the end is on record", owner(w).open.length === 0 && resolved(w, KEY).length === 1, owner(w));
  w.db.close();
}

// ── a listed session without a record that the boot does not resume: the closing pass ends the alert ──
{
  const [w, a] = await auditors("a");
  w.db.fileFirstPromptsNotChecked([a.id]);
  w.db.db.prepare("DELETE FROM first_prompts WHERE session_id = ?").run(a.id);
  await w.stopProcess(a.id);
  await reboot(w, { path: "crash" });
  check("no record, closing pass: the alert ends", !w.host.isAlive(a.id) && owner(w).open.length === 0, { alive: w.host.isAlive(a.id), owner: owner(w) });
  w.db.close();
}

// ── and the judging pass ends it too ──
{
  const [w, a] = await auditors("a");
  w.db.fileFirstPromptsNotChecked([a.id]);
  w.db.db.prepare("DELETE FROM first_prompts WHERE session_id = ?").run(a.id);
  w.svc.judgeFirstPromptsAtBoot([a.id], () => false);
  check("no record, judging pass: the alert ends", owner(w).open.length === 0, owner(w));
  w.db.close();
}

// ── a replaced session is not judged, even if the daemon died before its record was closed ──
{
  const [w, old, next] = await auditors("a", "a");
  await w.stopProcess(old.id);
  // The successor's link is written first and the predecessor's record closed after it: this is between the two.
  w.db.db.prepare("UPDATE sessions SET recycled_from = ? WHERE id = ?").run(old.id, next.id);
  w.svc.judgeFirstPromptsAtBoot([old.id], () => false);
  check("replaced, record still open: not judged", row(w, old.id)?.state === "given", row(w, old.id));
  w.db.close();
}

// ── a damaged entry counts as empty: nothing that passes it throws, and the next filing replaces it ──
for (const [how, stored] of [["not JSON", "{oops"], ["not a list", "{\"ids\":3}"]]) {
  const w = await makeWorld(["a", "b"]);
  const s = await spawnWorker(w, "dmg");
  await reach(w, s);
  const other = w.svc.startAuditor("am-b");
  await reach(w, other);
  w.db.setMeta(KEY, stored);
  let error = thrown(() => w.svc.redirectWorker("mgr-a", s.id, "do this instead"));
  check(`damaged, ${how}: a redirect does not throw`, error === "", error);
  await w.stopProcess(s.id);
  error = thrown(() => w.db.deleteSession(s.id));
  check(`damaged, ${how}: deleting a session does not throw`, error === "", error);
  await w.stopProcess(other.id);
  error = thrown(() => w.db.deleteProject("p-b"));
  check(`damaged, ${how}: deleting a project does not throw`, error === "", error);
  error = thrown(() => w.db.fileFirstPromptsNotChecked(["someone"]));
  check(`damaged, ${how}: the next filing replaces it`, error === "" && owner(w).open.join() === "someone", { error, owner: owner(w) });
  w.db.close();
}

// ── closing pass: a record already ended or told is not reported when a later read of it fails ──
for (const how of ["ended", "told", "untold"]) {
  const [w, a] = await auditors("a");
  if (how === "ended") w.db.closeFirstPrompt(a.id, "ended");
  else w.db.updateFirstPrompt(a.id, { state: "lost", lostAt: new Date().toISOString(), toldAt: how === "told" ? new Date().toISOString() : null });
  await w.stopProcess(a.id);
  let hits = 0;
  await reboot(w, {
    path: "crash",
    beforeAdopt: () => {
      const real = w.db.getSession.bind(w.db);
      w.db.getSession = (id) => {
        if (id === a.id && new Error().stack.includes("finishFirstPromptsAtBoot")) { hits++; throw new Error("injected getSession failure"); }
        return real(id);
      };
    },
  });
  const listed = owner(w).open.includes(a.id);
  check(`closing pass, ${how}: ${how === "untold" ? "said as not checked" : "not reported"}`, hits > 0 && listed === (how === "untold"), { hits, row: row(w, a.id), owner: owner(w) });
  w.db.close();
}

// ── a manager's note whose sending fails after the record: the failure is not answered by a second send ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "send");
  await reach(w, s);
  w.db.updateFirstPrompt(s.id, { state: "lost", lostAt: new Date().toISOString() });
  w.svc.resume("mgr-a"); // only a running manager is written to
  const lines = w.svc.claimFirstPromptLines("mgr-a");
  let sends = 0;
  const error = thrown(() => lines.around(() => { sends++; throw new Error("send failed"); }));
  check("send fails: claimed", !!lines.around && lines.text.includes(s.id), lines.text);
  check("send fails: sent once, the failure passed on", sends === 1 && error === "send failed", { sends, error });
  check("send fails: the row stays untold", !row(w, s.id).told_via && !row(w, s.id).told_at, row(w, s.id));
  check("send fails: no other loss notice went out", !got(w, "mgr-a").includes(LOST), got(w, "mgr-a"));
  w.db.close();
}

await finishAndExit(exitCode());
