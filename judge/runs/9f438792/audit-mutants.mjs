// Card 9f438792 audit: node judge/runs/9f438792/audit-mutants.mjs <card> (cwd: repo root). Reads judge/runs/<card>/mutants/*.txt and mutant-patches/*.patch, orders the logs by their RAM-GATE time and,
// for each, lists every EARLIER mutated crate that the log's test package depends on but the log did not recompile: a stale mutant build that the run could have reused.
import fs from "node:fs";
import path from "node:path";

const card = process.argv[2];
const dir = `judge/runs/${card}`;
const crates = fs.readdirSync("crates").filter((c) => fs.existsSync(`crates/${c}/Cargo.toml`));
const deps = Object.fromEntries(crates.map((c) => [c, new Set([...fs.readFileSync(`crates/${c}/Cargo.toml`, "utf8").split(/\[dev-dependencies\]|\[build-dependencies\]/)[0].matchAll(/^(loom[a-z-]*)\s*[.=]/gm)].map((m) => m[1]).filter((d) => d !== c && crates.includes(d)))]));
const closure = (c, seen = new Set([c])) => { for (const d of deps[c] ?? []) if (!seen.has(d)) closure(d, seen); return seen; };
const patchCrate = (id) => { const f = fs.readdirSync(`${dir}/mutant-patches`).find((p) => p.startsWith(id)); return f ? /crates\/([a-z-]+)\//.exec(fs.readFileSync(`${dir}/mutant-patches/${f}`, "utf8"))?.[1] : undefined; };
const logs = fs.readdirSync(`${dir}/mutants`).filter((f) => f.endsWith(".txt")).map((f) => {
  const t = fs.readFileSync(`${dir}/mutants/${f}`, "utf8");
  const id = /^(m\d+)/.exec(f)?.[1];
  const pkg = /(?:cargo test|run.*cargo test)[^\n]*? -p ([a-z-]+)/.exec(t)?.[1] ?? /-p ([a-z-]+)/.exec(t.split("\n").find((l) => /cargo test/.test(l)) ?? "")?.[1];
  const compiled = new Set([...t.matchAll(/Compiling (loom[a-z-]*) v/g)].map((m) => m[1]));
  const exit = /^EXIT=(\d+)/m.exec(t)?.[1] ?? "?";
  const killLine = (/^thread '.*' (?:\(\d+\) )?panicked at ([^\n]+)/m.exec(t)?.[1] ?? (/^test (\S+) \.\.\. FAILED/m.exec(t)?.[1] ?? "no failure"));
  return { f, id, crate: patchCrate(id), pkg, compiled, exit, killLine, at: /at (\S+)$/m.exec(t.split("\n")[0])?.[1] ?? "" };
}).sort((a, b) => a.at.localeCompare(b.at));
const earlier = [];
for (const l of logs) {
  const need = l.pkg ? closure(l.pkg) : new Set();
  const stale = [...new Set(earlier.filter((e) => e.crate && e.crate !== l.crate && need.has(e.crate) && !l.compiled.has(e.crate)).map((e) => `${e.id}:${e.crate}`))];
  console.log([l.f, l.id, `crate=${l.crate}`, `pkg=${l.pkg}`, `compiled=${[...l.compiled].join("+") || "none"}`, `exit=${l.exit}`, `kill=${l.killLine}`, `STALE-CANDIDATES=${stale.length ? stale.join(",") : "none"}`].join(" | "));
  earlier.push(l);
}
