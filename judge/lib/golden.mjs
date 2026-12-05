import fs from "node:fs";
import path from "node:path";
import { makeNormalizer } from "./normalize.mjs";
import { scrubHome } from "./scrub.mjs";

const CI_ENV = ["CI", "GITHUB_ACTIONS", "TF_BUILD", "BUILDKITE", "JENKINS_URL", "GITLAB_CI"];

/** Why `--update-goldens` must not run here, or null. A regenerated golden is a deliberate, reviewed commit against the reference daemon only. */
export function updateRefusal(env = process.env) {
  const ci = CI_ENV.find((k) => env[k] && env[k] !== "0" && env[k] !== "false");
  if (ci) return `--update-goldens refuses to run in CI-like mode (${ci} is set)`;
  if (env.JUDGE_DAEMON_CMD) return "--update-goldens refuses to run against JUDGE_DAEMON_CMD: goldens are recorded from the reference TS daemon only, never the daemon being judged";
  return null;
}

const clip = (s, around, w = 90) => {
  const from = Math.max(0, around - w);
  return `${from ? "..." : ""}${s.slice(from, around + w)}${around + w < s.length ? "..." : ""}`;
};

/** A readable diff: the differing lines (golden `-`, actual `+`) with two lines of context; long lines are cut around their first differing character. */
export function diffText(want, got) {
  const a = want.split("\n");
  const b = got.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const cutA = a.slice(head, a.length - tail);
  const cutB = b.slice(head, b.length - tail);
  const out = [`golden ${a.length} lines, actual ${b.length} lines; first difference at line ${head + 1}`];
  for (const l of a.slice(Math.max(0, head - 2), head)) out.push(`    ${clip(l, 0)}`);
  const firstChar = (x, y) => { let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++; return i; };
  const at = cutA.length && cutB.length ? firstChar(cutA[0], cutB[0]) : 0;
  const MAX = 12;
  for (const l of cutA.slice(0, MAX)) out.push(`  - ${clip(l, at)}`);
  if (cutA.length > MAX) out.push(`  - ... ${cutA.length - MAX} more golden line(s)`);
  for (const l of cutB.slice(0, MAX)) out.push(`  + ${clip(l, at)}`);
  if (cutB.length > MAX) out.push(`  + ... ${cutB.length - MAX} more actual line(s)`);
  for (const l of a.slice(a.length - tail, a.length - tail + 2)) out.push(`    ${clip(l, 0)}`);
  return out.join("\n");
}

/** Deep copy without the named keys, at any depth. */
export function scrub(value, keys) {
  if (Array.isArray(value)) return value.map((x) => scrub(x, keys));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k)).map(([k, v]) => [k, scrub(v, keys)]));
  return value;
}

/** Render a value the way its golden file stores it: a string as text (`.txt`), anything else as JSON in the value's own key order (`.json`). */
export function renderGolden(value, normalizerOpts, scrubOpts) {
  const { normalize, str } = makeNormalizer(normalizerOpts);
  return typeof value === "string"
    ? { ext: "txt", text: `${scrubHome(str(value).replace(/\r\n/g, "\n"), scrubOpts)}\n` }
    : { ext: "json", text: `${scrubHome(JSON.stringify(normalize(value), null, 2), scrubOpts)}\n` };
}

/** Compare (or, with updateGoldens, write) one golden, whole and on every platform; returns `{ ok, detail }`. */
export function checkGolden({ dir, name, value, normalizerOpts, updateGoldens }) {
  const { ext, text } = renderGolden(value, normalizerOpts);
  const file = path.join(dir, `${name}.${ext}`);
  if (updateGoldens) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text);
    return { ok: true, updated: true };
  }
  if (!fs.existsSync(file)) return { ok: false, detail: `missing ${path.basename(file)} (run with --update-goldens against the reference daemon)` };
  const want = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  return want === text ? { ok: true } : { ok: false, detail: `${path.basename(file)}\n${diffText(want, text)}` };
}
