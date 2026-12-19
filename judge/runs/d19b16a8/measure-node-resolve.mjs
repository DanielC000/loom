// Usage: node judge/runs/d19b16a8/measure-node-resolve.mjs
// Prints path.win32.resolve for each spelling (fake fixed dirs, so no real path), then existsSync for the same shapes against a scratch dir
// created and removed here (labels and booleans only, never its path). Keep SPELLINGS in step with the Rust measurement test.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SPELLINGS = [
  String.raw`C:\x\D:\repo`,
  String.raw`C:\x\D:repo`,
  String.raw`C:\x\a\..\D:\repo`,
  String.raw`\\?\C:\x\D:\repo`,
  String.raw`\\?\C:\fake\x./../repo`,
  String.raw`\\?\C:\fake\repo/.`,
  String.raw`\\?\C:\fake\repo/./`,
  String.raw`\\?\UNC\srv\share\x./../repo`,
  String.raw`\\?\UNC\srv\share\repo/.`,
  String.raw`\\?\C:/../x`,
  String.raw`\\?\C:\a/../../x`,
  String.raw`\\?\UNC\srv\share/../x`,
  String.raw`\\?\UNC\srv\share\a/../../x`,
];
console.log("== path.win32.resolve ==");
SPELLINGS.forEach((s, i) => console.log(`${i + 1} | ${s} | ${path.win32.resolve(s)}`));

const base = fs.mkdtempSync(path.join(os.tmpdir(), "d19b16a8-"));
try {
  fs.mkdirSync(path.join(base, "repo"));
  const verbatim = `\\\\?\\${base}`;
  const exists = (p) => {
    try { return fs.existsSync(p); } catch (e) { return e.code; }
  };
  console.log("== existsSync against a scratch dir holding repo ==");
  console.log(`plain base\\x\\D:\\repo | ${exists(`${base}\\x\\D:\\repo`)}`);
  console.log(`plain base\\D:\\repo | ${exists(`${base}\\D:\\repo`)}`);
  console.log(`verbatim base\\x./../repo | ${exists(`${verbatim}\\x./../repo`)}`);
  console.log(`verbatim base\\repo/. | ${exists(`${verbatim}\\repo/.`)}`);
  console.log(`verbatim base\\repo/./ | ${exists(`${verbatim}\\repo/./`)}`);
  console.log(`verbatim base\\repo | ${exists(`${verbatim}\\repo`)}`);
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
