// Regenerates corpus/expected.json from the compiled TS host (v0.32.0). Run: node scripts/gen-expected.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = path.join(here, "..", "corpus");
const hostJs = path.join(here, "..", "..", "..", "packages", "daemon", "dist", "pty", "host.js");
const host = await import(pathToFileURL(hostJs).href);

const screenCase = (text) => {
  const flat = host.collapseBoot(text);
  return {
    collapse_boot: host.redactedExcerpt(flat),
    mode: host.detectPermissionMode(text).mode,
    dialog: host.detectBlockingDialogSignature(flat),
  };
};

const expected = { recordings: {}, synthetic_screens: [], echo: [] };
for (const f of fs.readdirSync(corpus).filter((n) => n.endsWith(".bin")).sort()) {
  const text = new TextDecoder().decode(fs.readFileSync(path.join(corpus, f)));
  expected.recordings[f] = screenCase(text);
}
for (const t of JSON.parse(fs.readFileSync(path.join(corpus, "synthetic-screens.json"), "utf8"))) {
  expected.synthetic_screens.push(screenCase(t));
}
for (const t of JSON.parse(fs.readFileSync(path.join(corpus, "echo-texts.json"), "utf8"))) {
  expected.echo.push(host.redactedExcerpt(t));
}
fs.writeFileSync(path.join(corpus, "expected.json"), JSON.stringify(expected, null, 2) + "\n");
console.log("wrote expected.json:", Object.keys(expected.recordings).length, "recordings");
