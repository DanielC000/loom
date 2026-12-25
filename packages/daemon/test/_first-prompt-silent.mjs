// Shared by the first-prompt-silent-*.mjs tests (card c4734171), on top of _first-prompt-fixture.mjs: real daemon
// modules, two boots on one database, fake pty, hand-written transcripts. No daemon and no real engine.
import "./_first-prompt-silent-env.mjs";
import fs from "node:fs";
import path from "node:path";
import { reach, spawnWorker, transcriptFile } from "./_first-prompt-fixture.mjs";

export * from "./_first-prompt-fixture.mjs";

/** A worker whose hook confirmed the kickoff. `file` is what the engine had written when the daemon went down. */
export const taken = async (w, tag, file) => {
  const s = await spawnWorker(w, tag);
  // "denied": a file that is there and cannot be looked at, so it has to be written.
  const eng = await reach(w, s, { t: file === "turn" ? "userturn" : file === "header" || file === "denied" ? "header" : "absent", write: true, confirm: true });
  const at = transcriptFile(s.worktreePath, eng);
  if (file === "empty") { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, ""); }
  if (file === "directory") fs.mkdirSync(at, { recursive: true });
  return { s, at };
};
