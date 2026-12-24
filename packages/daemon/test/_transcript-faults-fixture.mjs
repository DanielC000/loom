// Injected faults on the claude transcript folders for the card 20ddf9da tests. Import after the pause-restart
// fixture, which redirects HOME to a throwaway folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

export const projects = path.join(os.homedir(), ".claude", "projects");

/** Make every filesystem call under the claude projects folder fail with `code`. Returns the undo. */
export function deny(code) {
  const root = path.resolve(projects).toLowerCase();
  const hit = (p) => { const r = path.resolve(String(p)).toLowerCase(); return r === root || r.startsWith(root + path.sep); };
  const err = () => Object.assign(new Error(code), { code });
  const saved = [];
  const patch = (o, k, f) => { const real = o[k]; saved.push([o, k, real]); o[k] = (p, ...a) => (hit(p) ? f() : real.call(o, p, ...a)); };
  patch(fs, "existsSync", () => false);
  for (const k of ["readdirSync", "statSync", "lstatSync"]) patch(fs, k, () => { throw err(); });
  for (const k of ["readdir", "stat", "lstat"]) patch(fs.promises, k, () => Promise.reject(err()));
  syncBuiltinESMExports();
  return () => { for (const [o, k, f] of saved) o[k] = f; syncBuiltinESMExports(); };
}

/** A folder `dir` that stays unreadable for good: a link whose target is away. */
export function danglingLink(dir) {
  const target = path.join(os.homedir(), `away-${path.basename(dir)}`);
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.symlinkSync(target, dir, "junction");
  fs.rmdirSync(target);
}
