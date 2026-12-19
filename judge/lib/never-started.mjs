// Engines that never send SessionStart (a recycle successor that dies before it started), and reads of a session whether it is live or archived.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "./client.mjs";

export const eventsOf = async (c, kinds) => (await c.api.get(`/api/orchestration/events?kinds=${kinds}`)).json;

/** A session's row whether it is live or already archived by its exit. */
export const rowOf = async (c, id) => (await c.api.get("/api/sessions")).json.find((s) => s.id === id) ?? (await c.api.get(`/api/archived-sessions/${id}`)).json;

/** While the file exists, every engine that boots sends no SessionStart (see fixtures/fake-claude.mjs). Returns the function that lifts it. */
export function withholdSessionStart(c) {
  const file = path.join(path.dirname(c.daemon.env.JUDGE_FAKE_CLAUDE_LOG), "withhold-sessionstart");
  fs.writeFileSync(file, "");
  const lift = () => fs.rmSync(file, { force: true });
  c.onDone(lift);
  return lift;
}

export const withheld = (c, id) => { const boot = c.bootOf(id); return !!boot && c.eventsOfBoot(boot).some((e) => e.ev === "sessionstart-withheld"); };

export const exited = (c, id, what) => waitFor(async () => (await rowOf(c, id))?.processState === "exited", { what, timeoutMs: 15000 }).then(() => true, () => false);

/** The live row whose recycled-from names `id`. */
export const nextOf = (c, id) => waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === id), { what: `the successor of ${id}`, timeoutMs: 30000 });

/** Waits for the engine boot of a session and for it to have withheld SessionStart; a timeout is a failed check, so a scenario never builds on a silent engine that was not. */
export async function bootedWithheld(c, id) {
  await waitFor(() => c.bootOf(id), { what: `the engine boot of ${id}`, timeoutMs: 40000 });
  const held = await waitFor(() => withheld(c, id), { what: `the engine of ${id} withholding SessionStart`, timeoutMs: 20000 }).then(() => true, () => false);
  c.check("(setup) the engine withheld SessionStart", held);
}
