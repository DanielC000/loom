// Seeds one-line bugs into judge/tools/rust-tests.mjs and check-row-notes.mjs, runs check-row-notes-selftest on each, restores the file.
//   node judge/runs/5ed7a04b/mutate-rust-tests.mjs   (from the repo root)
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const RT = "judge/tools/rust-tests.mjs";
const CR = "judge/tools/check-row-notes.mjs";
const MUTANTS = [
  ["M1 no whole-token lookahead on the fn name", RT, "fn\\\\s+${esc(name)}(?![\\\\w])", "fn\\\\s+${esc(name)}"],
  ["M2a the test attribute is not required", RT, "if (!attrs.some((t) => TEST_ATTR.test(t)))", "if (false)"],
  ["M2b a file-level #![cfg(test)] counts as a gate", RT, "return cfgHolds(m[1]) ? null : `${t} (cfg)`;", "return `${t} (cfg)`;"],
  ["M3 #[ignore] accepted", RT, "return attrs.some((t) => IGNORE_ATTR.test(t))", "return false"],
  ["M4 fn existence not checked", RT, "if (at < 0) return", "if (false) return"],
  ["M5 cfg_attr accepted", RT, "if (/^#\\[\\s*cfg_attr\\b/.test(t)) return", "if (false) return"],
  ["M6a crate roots dropped", RT, "if (isRoot) return null;", "if (false) return null;"],
  ["M6b the module tree never walked", RT, "?? moduleProblem(abs)", ""],
  ["M7 cfg(any(test, ..)) refused", RT, "return !!m && splitTop(m[1]).some(cfgHolds);", "return false;"],
  ["M7b any(..) reads only its first argument", RT, "splitTop(m[1]).some(cfgHolds)", "cfgHolds(splitTop(m[1])[0])"],
  ["M8 a gate is not found above a comment line (comments not blanked)", RT, "if (c === \"/\" && s[i + 1] === \"/\") {", "if (false) {"],
  ["M9 raw identifiers not read in a mod declaration", RT, "(?:r#)?${m.replace", "${m.replace"],
  ["M10 a declaration at any brace depth counts", RT, "if (depth === 0 && re.test(lines[i]))", "if (re.test(lines[i]))"],
  ["M11 greedy test-attribute args", RT, "(?:\\([^\\]]*\\))?\\]$/;", "(?:\\(.*\\))?\\]$/;"],
  ["M12 tests/ at any depth is a root", RT, "|| topTarget(dir);", "|| path.basename(dir) === \"tests\";"],
  ["M13 a gated `mod x;` in the parent is not seen", RT, "if (d.gate) return", "if (false) return"],
  ["N1 an ancestor file's #![cfg] is not read", RT, "if (inner) return `${path.basename(file)} is gated by ${inner}`;", ""],
  ["N2a block comments are not blanked", RT, "} else if (c === \"/\" && s[i + 1] === \"*\") {", "} else if (false) {"],
  ["N2b multi-line attributes are not joined", RT, "while (depth > 0 && j + 1 < lines.length", "while (false && j + 1 < lines.length"],
  ["N2c an unparseable cfg line is no gate", RT, "if (!m) return `${t} (a cfg attribute this tool cannot parse)`;", "if (!m) return null;"],
  ["N3a multi-line strings are not blanked", RT, "} else if (c === '\"') {", "} else if (false) {"],
  ["N3a2 raw strings are not blanked", RT, "} else if (raw && (i === 0", "} else if (false && (i === 0"],
  ["N3b a lint-only cfg_attr is a gate", RT, "if (LINT_CFG_ATTR.test(t)) return null;", ""],
  ["N3c a #[path] module is accepted", RT, "if (/^#\\[\\s*path\\b/.test(t)) return `${t} (#[path])`;", ""],
  ["N3d a main.rs is not a parent of its submodules", RT, "if (path.basename(grand) === \"bin\" || topTarget(grand)) parents.push(path.join(parentDir, \"main.rs\"));", ""],
  ["N4a benches and examples are roots", RT, "|| topTarget(dir);", "|| [\"benches\", \"examples\"].includes(base);"],
  ["N4b any Cargo.toml is a crate top", RT, "path.basename(path.dirname(dir)) === \"crates\" && fs.existsSync", "fs.existsSync"],
  ["R10 only the innermost inline mod's gate is read", RT, "return stack.find(Boolean) ?? null;", "return stack[stack.length - 1] ?? null;"],
  ["M14 a covered-by-crate row needs no clause", CR, "rowStatus === \"covered-by-crate\" &&", "false &&"],
  ["M15 a Rust error is hard only in a strict round", CR, "const fails = bad && (r.strict || r.hard);", "const fails = bad && r.strict;"],
  ["M16 a non-pinned row's Rust refs are not checked", CR, "if (errors.length) results.push({ file: f, test, strict, stale: null, pinned: false", "if (false) results.push({ file: f, test, strict, stale: null, pinned: false"],
  ["M17 a Rust range endpoint error is not hard", CR, "(name === \"Rust\" ? hardErrors : errors).push", "errors.push"],
];
const run = () => spawnSync(process.execPath, ["judge/tools/check-row-notes-selftest.mjs"], { encoding: "utf8" });
for (const [name, file, from, to] of MUTANTS) {
  const orig = fs.readFileSync(file, "utf8");
  if (!orig.includes(from)) { console.log(`SKIP ${name}: pattern not found`); continue; }
  fs.writeFileSync(file, orig.replace(from, to));
  const r = run();
  fs.writeFileSync(file, orig);
  const failed = r.stdout.split("\n").filter((l) => l.startsWith("FAIL"));
  console.log(`${r.status === 0 ? "SURVIVED" : "RED"} ${name}: ${failed.length} failing case(s)${failed[0] ? ` e.g. ${failed[0].slice(6, 90)}` : ""}`);
}
console.log(`restored: selftest exit ${run().status}`);
