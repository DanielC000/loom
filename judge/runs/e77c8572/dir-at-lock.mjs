// Measures what Node does with a DIRECTORY at the trust-lock path: the calls `withTrustLock` and its helpers make in
// `packages/daemon/src/pty/claude-config.ts` (card e77c8572). Run it with plain node on each OS; it prints one `<platform> <call>: <result>` line per call.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "dirlock-"));
const lock = path.join(root, ".claude.json.loom-lock");
const out = (k, v) => console.log(`${process.platform} ${k}: ${v}`);
const code = (fn) => {
  try {
    const r = fn();
    return `ok ${r === undefined ? "" : r}`;
  } catch (e) {
    return `throws ${e.code}`;
  }
};

fs.mkdirSync(lock);
out("openSync(wx) on dir", code(() => fs.closeSync(fs.openSync(lock, "wx"))));
out("statSync(bigint) on dir", code(() => {
  const s = fs.statSync(lock, { bigint: true });
  return `isDirectory=${s.isDirectory()} ino!=0=${s.ino !== 0n}`;
}));
out("readFileSync on dir", code(() => fs.readFileSync(lock, "utf8")));
const aside = `${lock}.aside-1-x`;
out("renameSync dir aside", code(() => fs.renameSync(lock, aside)));
out("statSync(aside)", code(() => fs.statSync(aside, { bigint: true }).isDirectory()));
out("rmSync(aside,{force:true}) on dir", code(() => fs.rmSync(aside, { force: true })));
out("aside still exists after rmSync", fs.existsSync(aside));
out("linkSync(dir)", code(() => fs.linkSync(aside, lock)));
out("unlinkSync on dir", code(() => fs.unlinkSync(aside)));
out("rmdirSync on empty dir", code(() => fs.rmdirSync(aside)));
fs.rmSync(root, { recursive: true, force: true });
