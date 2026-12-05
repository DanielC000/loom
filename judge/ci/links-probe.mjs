// Whether this session can create the links a Windows-only test needs: a file symlink and a directory symlink (each an elevated session, or Developer Mode) and a directory junction (no privilege).
// provenance.mjs records the outcome, so a test that fails for want of a link reads as an environment fact. Never throws; the probe's scratch folder is removed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const attempt = (make, link, expected) => {
  try {
    make();
    return fs.readFileSync(path.join(link, expected.through ?? ""), "utf8") === expected.text ? "ok" : "failed (link does not lead to its target)";
  } catch (e) {
    return `failed (${e.code ?? "error"})`;
  }
};

/** `symlink` is fs.symlinkSync, a parameter so a test can refuse one link kind. { fileSymlink, dirSymlink, junction }: "ok", or "failed (<code>)" per link kind; all three "unavailable (<code>)" when no scratch folder can be made under `base`. */
export function probeLinks(base = os.tmpdir(), symlink = fs.symlinkSync) {
  let dir;
  try { dir = fs.mkdtempSync(path.join(base, "links-")); } catch (e) { const r = `unavailable (${e.code ?? "error"})`; return { fileSymlink: r, dirSymlink: r, junction: r }; }
  try {
    const target = path.join(dir, "target.txt");
    const targetDir = path.join(dir, "target-dir");
    fs.writeFileSync(target, "x");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "inside.txt"), "x");
    const file = path.join(dir, "file-link");
    const junction = path.join(dir, "junction");
    const dirLink = path.join(dir, "dir-link");
    return {
      fileSymlink: attempt(() => symlink(target, file, "file"), file, { text: "x" }),
      dirSymlink: attempt(() => symlink(targetDir, dirLink, "dir"), dirLink, { through: "inside.txt", text: "x" }),
      junction: attempt(() => symlink(targetDir, junction, "junction"), junction, { through: "inside.txt", text: "x" }),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
