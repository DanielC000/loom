// `_eol-policy.mjs` git calls: output beyond Node's 1 MB default maxBuffer is handled, and a failed git
// call throws instead of reading as "nothing found". HERMETIC: git + fs only, no daemon, no build.
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { checkAttrsBatch, resolveTrackedGitEolStates, listTrackedFiles, listUntrackedFiles, coreAutocrlfTrue } from "./_eol-policy.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const throwsWith = (fn, re) => { try { fn(); return false; } catch (err) { return re.test(err.message); } };

const DEFAULT_MAX_BUFFER = 1024 * 1024;
const FILE_COUNT = 20000;
const names = Array.from({ length: FILE_COUNT }, (_, i) => `dir/${"x".repeat(80)}-${String(i).padStart(6, "0")}.txt`);

const root = mkdtempManaged("loom-eol-bigout-");
const git = (args, input) => execFileSync("git", ["-C", root, ...args], { input: Buffer.from(input ?? ""), encoding: "buffer", maxBuffer: 512 * 1024 * 1024 });
git(["init", "-q"]);
const emptyBlob = git(["hash-object", "-w", "--stdin"], "").toString("utf8").trim();
git(["update-index", "--add", "--index-info"], names.map((n) => `100644 ${emptyBlob}\t${n}\n`).join(""));

const attrs = checkAttrsBatch(root, names);
check(`check-attr over ${FILE_COUNT} paths (output > 1 MB) resolves every path`, attrs.size === FILE_COUNT);

const eolStates = resolveTrackedGitEolStates(root);
check(`ls-files --eol over ${FILE_COUNT} tracked paths (output > 1 MB) resolves every path`, eolStates.size === FILE_COUNT);

const rawEol = git(["ls-files", "--eol", "-z"]).length;
check(`synthetic output really exceeds the 1 MB default (ls-files --eol = ${rawEol} bytes)`, rawEol > DEFAULT_MAX_BUFFER);

check("ls-files -z over the same tree lists every path", listTrackedFiles(root).length === FILE_COUNT);
check("untracked listing of a tree with nothing untracked is empty, not an error", listUntrackedFiles(root).length === 0);

const notARepo = mkdtempManaged("loom-eol-notrepo-");
const missing = path.join(notARepo, "does-not-exist");
check("ls-files --eol in a non-repo throws instead of returning an empty map", throwsWith(() => resolveTrackedGitEolStates(notARepo), /ls-files --eol -z failed/));
check("check-attr in a non-repo throws", throwsWith(() => checkAttrsBatch(notARepo, ["a"]), /check-attr .* failed/));
check("untracked listing in a non-repo throws instead of returning null", throwsWith(() => listUntrackedFiles(notARepo), /ls-files --others .* failed/));
check("a nonexistent root throws", throwsWith(() => listTrackedFiles(missing), /failed/));
git(["config", "--local", "core.autocrlf", "true"]);
check("core.autocrlf=true reads as true", coreAutocrlfTrue(root) === true);
git(["config", "--local", "core.autocrlf", "false"]);
check("core.autocrlf=false reads as false", coreAutocrlfTrue(root) === false);
check("coreAutocrlfTrue throws on a nonexistent root (only exit 1 is tolerated)", throwsWith(() => coreAutocrlfTrue(missing), /failed/));

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
