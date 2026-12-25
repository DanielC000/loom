// What `taken` rows cost at a plain restart with ten workers: whole-transcript reads (card c4734171, point 2). The
// one-time list of sessions from before the record also reads, once per install, so it is marked done.
import fs from "node:fs";
import { finishAndExit } from "./_tmp-fixture.mjs";
import { makeWorld, check, exitCode, reboot, got, taken, TAG } from "./_first-prompt-silent.mjs";

for (const [name, finished, most] of [["ten idle workers", true, 0], ["ten workers still in their first turn", false, 10]]) {
  const w = await makeWorld();
  w.db.setMeta("first_prompts_unrecorded_listed", new Date().toISOString());
  const files = new Set();
  for (let i = 0; i < 10; i++) {
    const { s, at } = await taken(w, `w${i}`, "turn");
    if (finished) w.host.deliverHook(s.id, { hook_event_name: "Stop", session_id: w.db.getSession(s.id).engineSessionId });
    files.add(at);
  }
  const real = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (p, ...rest) => { if (files.has(String(p))) reads++; return real(p, ...rest); };
  await reboot(w, { path: "intent" });
  fs.readFileSync = real;
  process.stdout.write(`COUNT 2. ${name}: ${reads} transcript reads\n`);
  check(`2. ${name}: ${most} whole-transcript reads at most, and no loss is said`, reads <= most && !TAG.test(got(w, "mgr-a")), { reads });
  w.db.close();
}

await finishAndExit(exitCode());
