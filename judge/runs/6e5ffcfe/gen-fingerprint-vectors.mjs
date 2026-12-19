// Generates crates/loom-skills/src/inject/fingerprint/vectors.json: fingerprints computed by the reference algorithm (skills/inject.ts
// listFilesRecursiveSorted + fingerprintSkillDir, copied verbatim below) over small trees. Run: node judge/runs/6e5ffcfe/gen-fingerprint-vectors.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function listFilesRecursiveSorted(dir) {
  const out = [];
  const walk = (d, prefix) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  walk(dir, "");
  return out.sort();
}
function fingerprintSkillDir(dir) {
  let rels;
  try { rels = listFilesRecursiveSorted(dir); } catch { return null; }
  const h = crypto.createHash("sha256");
  for (const rel of rels) {
    let content;
    try { content = fs.readFileSync(path.join(dir, ...rel.split("/"))); } catch { return null; }
    h.update(`${rel}:${crypto.createHash("sha256").update(content).digest("hex")}\n`);
  }
  return h.digest("hex");
}

const cases = {
  "a-single-skill-file": { "SKILL.md": "---\nname: x\n---\nbody\n" },
  "an-empty-directory": {},
  "nested-paths-and-a-dot-before-a-slash": { "a.md": "1", "a/b.md": "2", "a-b.md": "3", "references/deep/x.md": "4", "SKILL.md": "s" },
  "an-astral-name-sorts-before-a-bmp-name-in-utf16-and-after-it-in-utf8": { "\u{1d49c}.md": "astral", "ｱ.md": "bmp", "SKILL.md": "s" },
  "binary-bytes-and-crlf": { "SKILL.md": "a\r\nb\r\n", "bin/blob": Buffer.from([0, 255, 1, 2, 0]) },
};
const out = {};
for (const [name, files] of Object.entries(cases)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fpvec-"));
  const listed = [];
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    fs.writeFileSync(p, buf);
    listed.push({ rel, hex: buf.toString("hex") });
  }
  out[name] = { files: listed, fingerprint: fingerprintSkillDir(dir) };
  fs.rmSync(dir, { recursive: true, force: true });
}
const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "crates", "loom-skills", "src", "inject", "fingerprint", "vectors.json");
fs.writeFileSync(target, JSON.stringify(out, null, 1) + "\n");
console.log("wrote", target);
