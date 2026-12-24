// Card 6e50f704 — main adds a path whose name is not UTF-8. git writes such a byte to disk as other characters,
// so an ordinary draft can BE the file git writes. Real git, no stubs; the draft's bytes compared.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-pfo-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, ignore, head, hasMain, setup, reuse } = f;

const folds = process.platform === "win32" || process.platform === "darwin";
/** main adds `name` (latin-1 bytes, so `\xE9` is one byte) without ever writing it to a checkout. */
function mainAdds(s, name) {
  const run = (args, input) => {
    const r = spawnSync("git", args, { cwd: s.repo, input });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
    return r.stdout.toString().trim();
  };
  const blob = run(["hash-object", "-w", "--stdin"], "from-main\n");
  run(["update-index", "-z", "--index-info"], Buffer.concat([Buffer.from(`100644 ${blob}\t`), Buffer.from(name, "latin1"), Buffer.from([0])]));
  run(["commit", "-qm", "odd"]);
}
const whyOf = (r) => { const b = r.staleBase?.notForwarded ?? r.recutBlocked; return b ? `${b.why} ${b.remedy}` : r.reason ?? ""; };
/** `via`: the 0-ahead re-cut, the reuse forward, or the confirm's own merge. */
async function write(via, name, drafts, { ignored = false } = {}) {
  const s = await setup({ ahead: via !== "re-cut" });
  if (ignored) ignore(s, "*.txt", "*.md", "*.bak");
  for (const d of drafts) put(s.wt, d, "DRAFT\n");
  mainAdds(s, name);
  const before = head(s.wt);
  const r = via === "merge" ? await f.mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch) : await reuse(s);
  return { s, r, before };
}

const CASES = [
  { label: "a latin-1 byte", name: "d/caf\xE9.txt", draft: "d/café.txt", shown: "d/caf", byBytes: true },
  ...(folds ? [{ label: "other letter case", name: "d/caf\xE9.txt", draft: "d/CAFÉ.txt", shown: "d/caf" }] : []),
  { label: "an odd folder name", name: "o\xE9d/in.txt", draft: "oéd/in.txt", shown: "o", byBytes: true },
  // What git writes for a byte in 0x80-0x9f is not one character: on Windows, its two hex digits.
  { label: "a byte in 0x80-0x9f", name: "d/x\x80y.txt", draft: "d/x80y.txt", shown: "d/x", byBytes: true },
  { label: "regex characters", name: "d/a(1)+\xE9.txt", draft: "d/a(1)+é.txt", shown: "d/a(1)+", byBytes: true },
  // A lead byte before a combining mark: NFC merges what git writes, so only the raw name fits.
  ...(folds ? [
    { label: "C5 before a combining mark", name: "d/\xC5\xCC\x81x.txt", draft: "d/\u00C5\u0301x.txt", shown: "d/" },
    { label: "E2 before a combining mark", name: "d/\xE2\xCC\x81x.txt", draft: "d/\u00E2\u0301x.txt", shown: "d/" },
  ] : []),
];
// Only a normalised comparison fits a name the file system holds decomposed.
if (folds) CASES.push({ label: "a decomposed draft", name: "d/\xE9\xC3\xA9x.txt", draft: "d/\u00E9e\u0301x.txt", shown: "d/" });
/**
 * Whether this file system keeps the file git writes for the tracked name apart from the draft, as one that takes names
 * as bytes does: nothing is in the way there, so nothing blocks. Tried with git's own write, not read off the platform.
 */
function keptApart(c) {
  const repo = f.initRepo();
  mainAdds({ repo }, c.name);
  git(repo, "checkout-index -a -f");
  const files = () => fs.readdirSync(repo, { recursive: true }).filter((p) => !String(p).startsWith(".git")).length;
  const before = files();
  put(repo, c.draft, "DRAFT\n");
  return files() > before;
}
for (const c of CASES) {
  const apart = c.byBytes === true && keptApart(c);
  if (c.byBytes) console.log(`INFO  (${c.label}) the two names are ${apart ? "two files" : "one file"} here`);
  for (const ignored of [false, true]) {
    for (const via of ["re-cut", "forward", "merge"]) {
      const { s, r, before } = await write(via, c.name, [c.draft], { ignored });
      const tag = `${c.label}, ${ignored ? "ignored" : "untracked"}, ${via}`;
      // An untracked draft already stops a forward as uncommitted work, before anything is looked at.
      const uncommitted = !ignored && via !== "re-cut";
      const lands = apart && !uncommitted;
      check(`(${tag}) the draft survives: ${JSON.stringify(read(s.wt, c.draft))}`, read(s.wt, c.draft) === "DRAFT\n");
      check(`(${tag}) ${lands ? "main lands" : "nothing written"}: HEAD ${before.slice(0, 8)} -> ${head(s.wt).slice(0, 8)}`, lands ? hasMain(s) : head(s.wt) === before);
      const why = whyOf(r);
      if (uncommitted) { check(`(${tag}) refused as uncommitted`, /uncommitted changes/.test(why)); continue; }
      if (apart) check(`(${tag}) not refused as an odd name, the draft still there: ${why.slice(0, 150)}`, !/odd-name/.test(why) && read(s.wt, c.draft) === "DRAFT\n");
      else check(`(${tag}) blocked as an odd name, with the folder and what shows of it: ${why.slice(0, 150)}`, /odd-name/.test(why) && why.includes(c.shown) && /visible part/.test(why));
    }
  }
}
// The ordinary side: nothing there fits, so the write goes ahead and every draft stays.
for (const [label, name, drafts] of [
  ["unrelated drafts", "d/caf\xE9.txt", ["d/one.md", "d/cafe.md", "d/xcaf1.txt", "d/caf.txt.bak"]],
  ["regex characters are literal", "d/a(1)+\xE9.txt", ["d/a1.txt", "d/a11é.txt", "d/a(1)é.txt"]],
  ["no such folder", "d/caf\xE9.txt", ["other/café.txt"]],
]) {
  for (const via of ["re-cut", "forward", "merge"]) {
    const { s, r } = await write(via, name, drafts, { ignored: via !== "re-cut" });
    check(`(${label}, ${via}) not blocked: ${whyOf(r).slice(0, 150)}`, hasMain(s) && drafts.every((d) => read(s.wt, d) === "DRAFT\n"));
  }
}
// The comparison takes one look per literal part, however many runs there are (a backtracking pattern took a minute).
{
  const { fitsUnreadableName } = await import("../dist/git/forward-preflight.js");
  const pattern = "\uFFFDa\uFFFDa\uFFFDa\uFFFDa\uFFFDa\uFFFDb";
  let looks = 0;
  const real = String.prototype.indexOf;
  String.prototype.indexOf = function (...args) { looks++; return real.apply(this, args); };
  let fit;
  try { fit = fitsUnreadableName(`${"a".repeat(160)}b`, pattern); }
  finally { String.prototype.indexOf = real; }
  check(`(linear) ${looks} looks for 6 runs`, fit === true && looks <= 5);
  check("(linear) and a miss", fitsUnreadableName("a".repeat(160), pattern) === false);
  check("(ends) prefix and suffix do not overlap", fitsUnreadableName("aba", "ab\uFFFDba") === false && fitsUnreadableName("abba", "ab\uFFFDba") === true);
}
process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
