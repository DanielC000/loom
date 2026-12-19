// Card f120b18f: what Node does with a trailing dot or space at the canonicalize-only Rust sites. Usage: node measure-node-sites.mjs <empty-scratch-dir>
// Only meaningful on Windows. Every output path is printed relative to the scratch root.
import fs from "node:fs";
import path from "node:path";

const scratch = process.argv[2];
if (!scratch) throw new Error("need a scratch dir argument");
const root = path.join(scratch, "m");
const rel = (p) => String(p).split(root).join("<root>");
const show = (label, fn) => {
  let out;
  try {
    out = JSON.stringify(fn(), (_, v) => (typeof v === "string" ? rel(v) : v));
  } catch (e) {
    out = `THROWS ${e.code ?? e.name}`;
  }
  console.log(`${label} => ${out}`);
};
const extended = (p) => "\\\\?\\" + path.resolve(p);
fs.rmSync(extended(root), { recursive: true, force: true });
console.log(`node ${process.version} ${process.platform} ${process.arch}`);

console.log("\n# web.ts: @fastify/static serves root/<segments>; the Rust site canonicalizes root, then the candidate");
fs.mkdirSync(path.join(root, "dist", "sub"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "sub", "x.js"), "x");
fs.writeFileSync(path.join(root, "dist", "app.js"), "a");
for (const seg of ["sub", "sub.", "sub "]) {
  const f = path.join(root, "dist", seg, "x.js");
  show(`statSync(dist\\${seg}\\x.js).isFile`, () => fs.statSync(f).isFile());
  show(`realpathSync(dist\\${seg}\\x.js)`, () => fs.realpathSync(f));
}
for (const leaf of ["app.js", "app.js.", "app.js "]) {
  const f = path.join(root, "dist", leaf);
  show(`statSync(dist\\${leaf}).isFile`, () => fs.statSync(f).isFile());
  show(`realpathSync(dist\\${leaf})`, () => fs.realpathSync(f));
}

console.log("\n# transcript.ts archivedTranscriptPath: realpath of <archives>/<project>/<session>.jsonl, then the callers' existsSync / mkdir / write");
fs.mkdirSync(path.join(root, "archives", "proj"), { recursive: true });
fs.writeFileSync(path.join(root, "archives", "proj", "s1.jsonl"), "{}\n");
for (const proj of ["proj", "proj.", "proj "]) {
  const f = path.join(root, "archives", proj, "s1.jsonl");
  show(`realpathSync(archives\\${proj}\\s1.jsonl)`, () => fs.realpathSync(f));
  show(`existsSync(archives\\${proj}\\s1.jsonl)`, () => fs.existsSync(f));
  show(`readFileSync(archives\\${proj}\\s1.jsonl).length`, () => fs.readFileSync(f).length);
}
for (const proj of ["wproj.", "wproj "]) {
  const dir = path.join(root, "archives", proj);
  show(`mkdirSync(archives\\${proj}, recursive)`, () => fs.mkdirSync(dir, { recursive: true }) ?? "ok");
  show(`writeFileSync(archives\\${proj}\\s2.jsonl)`, () => fs.writeFileSync(path.join(dir, "s2.jsonl"), "{}\n") ?? "ok");
  show(`readdirSync(archives) after`, () => fs.readdirSync(path.join(root, "archives")).sort());
}

console.log("\n# inject.ts escapedAncestor / injectSkills: cwd with a trailing dot or space");
fs.mkdirSync(path.join(root, "repo", ".claude", "skills"), { recursive: true });
for (const cwd of ["repo", "repo.", "repo "]) {
  const d = path.join(root, cwd);
  show(`realpathSync(${cwd})`, () => fs.realpathSync(d));
  show(`realpathSync(${cwd}\\.claude)`, () => fs.realpathSync(path.join(d, ".claude")));
}
for (const cwd of ["fresh.", "fresh "]) {
  const d = path.join(root, cwd, ".claude", "skills");
  show(`mkdirSync(${cwd}\\.claude\\skills, recursive)`, () => fs.mkdirSync(d, { recursive: true }) ?? "ok");
  show(`readdirSync(<root>) after`, () => fs.readdirSync(root).sort());
}

console.log("\n# vault/browser.ts listVaultTree: a child directory literally named with a trailing dot or space (made through the extended prefix)");
fs.mkdirSync(path.join(root, "vault2"), { recursive: true });
for (const name of ["a.", "b "]) {
  fs.mkdirSync(extended(path.join(root, "vault2", name)), { recursive: true });
  fs.writeFileSync(extended(path.join(root, "vault2", name, "n.md")), "n");
}
show(`readdirSync(vault2)`, () => fs.readdirSync(path.join(root, "vault2")).sort());
for (const name of ["a.", "b "]) {
  show(`readdirSync(path.join(vault2, ${JSON.stringify(name)}))`, () => fs.readdirSync(path.join(root, "vault2", name)));
}

fs.rmSync(extended(root), { recursive: true, force: true });
