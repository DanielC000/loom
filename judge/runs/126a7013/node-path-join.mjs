// Measures Node's path.join for the per-project work dir (TS: packages/daemon/src/paths.ts projectWorkDir = path.join(PROJECTS_WORK_ROOT, id)).
// Run: node judge/runs/126a7013/node-path-join.mjs   Output: node-path-join.txt in this folder. The Rust tables in
// crates/loom-engine/src/project_work_dir/tests.rs copy these values.
import path from "node:path";

const win = [
  "C:\\w\\x.\\..\\y",
  "C:\\w\\x\\..\\y",
  "C:\\w\\\\a\\.\\b\\",
  "C:\\w\\x.",
  "C:\\w\\x ",
  "C:\\w\\x. \\..\\y",
  "C:\\w\\a..\\..\\b",
  "C:\\w\\.",
  "\\\\srv\\sh\\a\\..\\b",
  "C:/w/a/../b",
  "rel\\a\\..\\b",
  "C:\\..\\..",
  "C:\\w\\x...\\..\\y",
  "\\w\\x",
  "\\w\\x\\..\\y",
  "C:w\\x",
  "C:w\\x\\..\\y",
];
const posix = ["/w/a/../b", "/w//a/./b/", "/w/x./../y", "/w/x /../y", "/w/..", "/..", "/w/a/..", "rel/a/../b"];

console.log(`node ${process.version}`);
for (const root of win) console.log(`win32 ${JSON.stringify(root)} -> ${JSON.stringify(path.win32.join(root, "id"))}`);
for (const root of posix) console.log(`posix ${JSON.stringify(root)} -> ${JSON.stringify(path.posix.join(root, "id"))}`);
