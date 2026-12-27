// ALL pictures, not single states (decision f6e67afa): the judgement is a pure function of one picture of the disk, so
// every picture is built here, ONE field of it is set to "could not tell", and the two answers are held against each
// other. No disk, no git, no daemon.
// Run: 1) pnpm build, 2) node test/review-sparse-model.mjs
import path from "node:path";

const { classify, advise, askedMarkers, earlierWrite } = await import(process.env.RSM_VERDICT ?? "../dist/git/review-verdict.js");

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || detail === undefined ? "" : `  -- ${detail}`}`);
  if (!cond) failures++;
};

const ROOT = path.resolve("/model/repo/.git/worktrees");
const FOLDER = path.resolve("/model/wt");
const HERE = path.join(FOLDER, ".git");
const ELSEWHERE = path.resolve("/model/other/.git");
const entryPath = (i) => path.join(ROOT, `e${i}`);

// A slot of the disk: an entry of git's, or none. `began` is what its marker says, where it has one (or may have).
const NAMES = ["yes", "no", "silent", "failed", "uncompared"];
const MARKS = [["yes", "yes"], ["yes", "no"], ["yes", "unread"], ["no", null], ["unknown", "unread"]];
// `real`: the back-pointer names the folder by its REAL path, not as Loom spells it, so it needs the parent resolved to
// say yes. `same`: it names another folder of the SAME name, which only the parent tells apart; a folder of another
// name is "no" by its name alone (`takePicture`).
const SPELLED = NAMES.flatMap((names) => (names === "yes" ? [{ names }, { names, real: true }] : names === "no" ? [{ names }, { names, same: true }] : [{ names }]));
const SLOTS = [null, ...SPELLED.flatMap((spelled) => MARKS.map(([marked, began]) => ({ marked, began, ...spelled })))];
const UNREAD = { unread: "Loom's marker file cannot be read (unreadable)" };
const backOf = (names, target) => (names === "silent" || names === "failed" ? { read: names } : { read: "ok", target });

/** What `.git` is, and where it leads. The first slot is the entry it leads to. */
const DOT_GIT = [
  { dotGit: "none", led: null },
  { dotGit: "directory", led: null },
  { dotGit: "file", led: { kind: "entry", gitDir: entryPath(0) } },
  { dotGit: "file", led: { kind: "no", why: "its .git file names no git folder" } },
  { dotGit: "unknown", led: { kind: "unknown", why: "its .git file could not be read (EPERM)" } },
];

/** The picture of a disk: the markers are the ones the judgement asks for. */
function picture(world) {
  const p = {
    root: ROOT, worktreePath: FOLDER, dotGit: world.dotGit, led: world.led, gone: world.gone, began: new Map(),
    ...(world.unlisted ? { unlisted: "EPERM" } : {}),
    entries: world.unlisted ? [] : world.slots.flatMap((s, i) => (s === null ? [] : [{
      path: entryPath(i), marked: s.marked, names: s.names, back: backOf(s.names, s.names === "yes" ? HERE : ELSEWHERE),
    }])),
  };
  for (const entry of askedMarkers(p)) {
    const began = world.slots[Number(path.basename(entry).slice(1))].began;
    // A marker asked where none is (`began` null, so it could not be looked for): the open finds nothing, which is "no".
    p.began.set(entry, began === null ? "no" : began === "yes" || began === "no" ? began : UNREAD);
  }
  return p;
}

/** Everything said of a picture. `again`: the reader is told that another try may answer. */
function judged(p) {
  const verdict = classify(p);
  if (verdict.kind === "none") return { kind: "none", told: false, again: false, recipe: null };
  const { wrote } = earlierWrite(p);
  // What is said: "unknown" says nothing of cut-off files, so a begun that was told has to stay at least a "may".
  const told = wrote === "yes" || wrote === "may";
  if (verdict.kind === "cut") return { kind: "cut", told, again: false, recipe: null, state: verdict.gitDir };
  const said = advise(p, verdict.state, wrote, verdict.again);
  return { kind: "refused", state: verdict.state, told, again: verdict.again || said.text.startsWith("Try again once."), recipe: said.mixed ? null : said.text };
}

/** Every way ONE read of this disk can fail, as the disk the picture then sees. */
function* failed(world) {
  const slot = (i, change) => ({ ...world, slots: world.slots.map((s, j) => (j === i ? { ...s, ...change } : s)) });
  yield ["the listing", { ...world, unlisted: true }, null];
  for (const [i, s] of world.slots.entries()) {
    if (s === null) continue;
    if (s.marked !== "unknown") yield [`the marker's lstat of e${i}`, slot(i, { marked: "unknown" }), i];
    if (s.names !== "failed") yield [`the back-pointer of e${i}`, slot(i, { names: "failed" }), i];
    if (s.marked === "yes" && s.began !== "unread") yield [`the marker's text of e${i}`, slot(i, { began: "unread" }), i];
  }
  // The folder's parent, one read for all entries: of those that end in the folder's name, a pointer spelled as the
  // folder is still says yes and every other cannot be compared, those that name it by its real path with them.
  const apart = (s) => s !== null && (s.same === true || s.real === true);
  if (world.slots.some(apart)) {
    yield ["the parent's realpath", { ...world, gone: world.gone === "no" ? "no" : "unknown", slots: world.slots.map((s) => (apart(s) ? { marked: s.marked, began: s.began, names: "uncompared" } : s)) }, null];
  }
  if (world.dotGit !== "unknown") yield ["the lstat of .git", { ...world, dotGit: "unknown", led: DOT_GIT[4].led }, null];
  if (world.dotGit === "file" && world.led.kind !== "unknown") yield ["the text of .git", { ...world, led: DOT_GIT[4].led }, null];
  if (world.gone !== "unknown" && world.led?.kind === "entry" && world.slots[0]?.names === "no") yield ["the other folder's lstat", { ...world, gone: "unknown" }, null];
}

// Let through, each a condition over the picture, with its reason: a stranger whose back-pointer stays unreadable must
// not stop every other folder of the repository. Both begin where a SECOND entry names the folder, or may (it could not
// be compared), beside the one `.git` leads to, and the read of its back-pointer is what fails.
const secondClaimant = (world, then, i) =>
  i !== null && i !== 0 && world.led?.kind === "entry" && world.slots[0].names === "yes" &&
  (world.slots[i].names === "yes" || world.slots[i].names === "uncompared") && then.slots[i].names === "failed";
const EXCEPTIONS = {
  "S1: .git leads to a marked entry naming the folder, so the restore goes on": (world, then, i, before, after) =>
    secondClaimant(world, then, i) && world.slots[0].marked === "yes" && before.kind === "refused" && after.kind === "cut",
  "X2: the folder's own entry is unmarked, and the second one carries a marker or cannot be looked at": (world, then, i, before, after) =>
    secondClaimant(world, then, i) && world.slots[0].marked === "no" && world.slots[i].marked !== "no" && before.kind === "refused" && after.kind === "none",
  // Nothing is known then and every folder is refused, an ordinary one too: its refusal claims no cut-off files. Only
  // the "begun" is let go: the refusal asks for another try and prints no way out.
  "the failed read is the listing": (world, then, i, before, after) =>
    then.unlisted === true && after.kind === "refused" && after.again && after.recipe === null && before.told && !after.told,
  // A marker nobody ever saw and nobody can read says nothing of Loom: no "may" is claimed for it.
  "the look for a marker fails and its text cannot be read either, so it is never seen": (world, then, i, before, after) =>
    i !== null && world.slots[i].marked === "yes" && then.slots[i].marked === "unknown" && then.slots[i].began === "unread" &&
    after.kind === "refused" && after.again && after.recipe === null && before.told && !after.told,
};

function* worlds() {
  for (let a = 0; a < SLOTS.length; a++) {
    for (let b = 0; b < SLOTS.length; b++) {
      // The two entries `.git` does not lead to are alike: each pair once.
      for (let c = b; c < SLOTS.length; c++) {
        const slots = [SLOTS[a], SLOTS[b], SLOTS[c]];
        for (const { dotGit, led } of DOT_GIT) {
          // `.git` leading to an entry the listing does not have is "could not tell" before the picture is judged.
          if (led?.kind === "entry" && slots[0] === null) continue;
          const gones = led?.kind === "entry" && slots[0].names === "no" ? ["yes", "no", "unknown"] : ["no"];
          for (const gone of gones) yield { slots, dotGit, led, gone };
        }
      }
    }
  }
}

const shown = (world) => `.git ${world.dotGit}${world.led ? `/${world.led.kind}` : ""} ${world.slots.map((s, i) => (s === null ? "" : `e${i}[${s.marked}${s.began ? `,${s.began}` : ""},${s.names}${s.real ? " by real path" : ""}${s.same ? " same name" : ""}]`)).filter(Boolean).join(" ")} gone=${world.gone}`;
const RULES = ["the verdict is the same, or refused with 'again'", "no way out, or the same text", "a begun that was told is still told"];
const broken = RULES.map(() => new Map());
const counts = RULES.map(() => 0);
const covered = Object.fromEntries(Object.keys(EXCEPTIONS).map((name) => [name, 0]));
let pictures = 0, pairs = 0;
const started = Date.now();
for (const world of worlds()) {
  pictures++;
  const before = judged(picture(world));
  for (const [what, then, i] of failed(world)) {
    pairs++;
    const after = judged(picture(then));
    const same = after.kind === before.kind && after.state === before.state;
    const bad = [
      !same && !(after.kind === "refused" && after.again),
      after.recipe !== null && after.recipe !== before.recipe,
      before.told && !after.told,
    ];
    if (!bad.some(Boolean)) continue;
    const let_ = Object.entries(EXCEPTIONS).find(([, is]) => is(world, then, i, before, after))?.[0];
    if (let_) { covered[let_]++; continue; }
    for (const [rule, is] of bad.entries()) {
      if (!is) continue;
      counts[rule]++;
      // One example for each kind of break: which read, from which answer to which.
      const kind = `${what.replace(/e\d/, "an entry")} on .git ${world.dotGit}: ${before.kind} -> ${after.kind}${after.kind === "refused" && !after.again ? " without again" : ""}`;
      if (!broken[rule].has(kind)) broken[rule].set(kind, shown(world));
    }
  }
}
console.log(`      ${pictures} pictures, ${pairs} pairs, ${Math.round((Date.now() - started) / 1000)}s`);
for (const [rule, name] of RULES.entries()) {
  check(`model: with one read failed, ${name}`, counts[rule] === 0, `${counts[rule]} pairs of ${broken[rule].size} kinds:\n${[...broken[rule]].map(([kind, example]) => `        ${kind}   e.g. ${example}`).join("\n")}`);
}
for (const [name, count] of Object.entries(covered)) check(`model: the exception "${name}" covers pairs (${count})`, count > 0);
process.exitCode = failures;
