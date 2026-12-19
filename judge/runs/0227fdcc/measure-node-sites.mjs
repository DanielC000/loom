// Card 0227fdcc: what Node does with a trailing dot or space where the Rust sites reach it. Usage: node measure-node-sites.mjs <empty-scratch-dir>
// Part 1 is pure string work (path.win32 runs on any OS); part 2 touches a temp dir on THIS host and is only meaningful on Windows.
import fs from "node:fs";
import path from "node:path";

const scratch = process.argv[2];
if (!scratch) throw new Error("need a scratch dir argument");
const w = path.win32;
const show = (label, fn) => {
  let out;
  try {
    out = JSON.stringify(fn());
  } catch (e) {
    out = `THROWS ${e.code ?? e.name}`;
  }
  console.log(`${label} => ${out}`);
};

console.log(`node ${process.version} ${process.platform} ${process.arch}`);

console.log("\n# path.win32.resolve (the strings the Rust tests expect, lower-cased where the Rust key lower-cases)");
for (const p of [
  String.raw`C:\Wt\a.`,
  String.raw`C:\Wt\a `,
  String.raw`C:\Wt\x. \..\b`,
  "C:\\Wt\\a.\\",
  String.raw`C:\Repo\X.`,
  "C:\\Repo\\X \\",
  String.raw`C:\Repo\x. \..\Y`,
]) {
  show(`resolve(${JSON.stringify(p)})`, () => w.resolve(p));
}
show(`resolve("")`, () => w.resolve("") === process.cwd());
show(`resolve of the extended spelling after the prefix fold`, () => w.resolve(String.raw`C:\Wt\a.`));

console.log("\n# path.win32.relative(base, cwd) for isWorktreeCwd");
for (const [b, c] of [
  [String.raw`C:\w\trees`, String.raw`C:\w\trees\a.`],
  [String.raw`C:\w\trees`, String.raw`C:\w\trees\a `],
  [String.raw`C:\w\trees`, String.raw`C:\w\trees.\a`],
  [String.raw`C:\w\trees`, String.raw`C:\w\trees \a`],
  [String.raw`C:\w\trees`, String.raw`C:\w\x. \..\trees\a`],
  [String.raw`C:\..\w\trees`, String.raw`C:\w\trees\a`],
]) {
  show(`relative(${JSON.stringify(b)}, ${JSON.stringify(c)})`, () => w.relative(b, c));
}

console.log("\n# real fs on this host (Windows only meaningful)");
const root = path.join(scratch, "m");
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(path.join(root, "vault", "sub"), { recursive: true });
fs.mkdirSync(path.join(root, "repo", ".git"), { recursive: true });
fs.writeFileSync(path.join(root, "vault", "note.md"), "hello\n");
fs.writeFileSync(path.join(root, "vault", "sub", "deep.md"), "deep");
fs.writeFileSync(path.join(root, "vault", "index.html"), "<html>");
const rel = (p) => p.replace(root, "<root>");
for (const dir of ["vault", "vault.", "vault "]) {
  const d = path.join(root, dir);
  show(`existsSync(${rel(d)})`, () => fs.existsSync(d));
  show(`existsSync(${rel(d)}\\index.html)`, () => fs.existsSync(path.join(d, "index.html")));
  show(`readdirSync(${rel(d)})`, () => fs.readdirSync(d).sort());
  show(`realpathSync.native(${rel(d)}\\note.md)`, () => rel(fs.realpathSync.native(path.join(d, "note.md"))));
}
for (const seg of ["sub", "sub.", "sub "]) {
  const f = path.join(root, "vault", seg, "deep.md");
  show(`realpathSync(${rel(f)})`, () => rel(fs.realpathSync(f)));
  show(`realpathSync.native(${rel(f)})`, () => rel(fs.realpathSync.native(f)));
}
for (const dir of ["repo", "repo.", "repo "]) {
  const g = path.join(root, dir, ".git");
  show(`existsSync(${rel(g)})`, () => fs.existsSync(g));
}
fs.rmSync(root, { recursive: true, force: true });
