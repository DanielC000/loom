#!/usr/bin/env node
// Seeded, stratified sample of curated mutant ids for a rule-3 re-grade.
//   node judge/mutants/sample-curated.mjs [--n 60] [--seed 17] [--json]
// Strata are the target file's top-level dist directory (the file its first edit mutates); draws go round-robin across the strata, each
// stratum shuffled by a mulberry32 PRNG from the seed, so every stratum is represented before any is drawn twice. Controls, no-ops,
// platform-excluded and git-version-gated mutants are not candidates.
import mutants from "./mutants.mjs";
import { runsOn } from "./cli.mjs";
import { refuseUnknownFlags } from "./script-args.mjs";

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const stratumOf = (m) => {
  const file = m.file ?? m.edits?.[0]?.file ?? "";
  return file.startsWith("bin/") ? "bin" : file.includes("/") ? file.split("/")[0] : "(root)";
};

export function sample(list, n, seed) {
  const rand = mulberry32(seed);
  const strata = new Map();
  for (const m of list.filter((x) => !x.control && !x.noop && !x.requires && runsOn(x))) {
    const s = stratumOf(m);
    strata.set(s, [...(strata.get(s) ?? []), m]);
  }
  const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  const pools = new Map([...strata.keys()].sort().map((k) => [k, shuffle(strata.get(k))]));
  const order = shuffle([...pools.keys()]);
  const picked = [];
  while (picked.length < n && [...pools.values()].some((p) => p.length)) {
    for (const k of order) {
      if (picked.length >= n) break;
      const m = pools.get(k).shift();
      if (m) picked.push({ id: m.id, stratum: k });
    }
  }
  return { picked, strata: Object.fromEntries([...strata].map(([k, v]) => [k, v.length])) };
}

if (process.argv[1]?.endsWith("sample-curated.mjs")) {
  const args = process.argv.slice(2);
  refuseUnknownFlags(args, { value: ["--n", "--seed"], bool: ["--json"], usage: "usage: node judge/mutants/sample-curated.mjs [--n 60] [--seed 17] [--json] [--help]" });
  const opt = (k, d) => (args.includes(k) ? Number(args[args.indexOf(k) + 1]) : d);
  const s = sample(mutants, opt("--n", 60), opt("--seed", 17));
  if (args.includes("--json")) console.log(JSON.stringify({ seed: opt("--seed", 17), n: s.picked.length, strata: s.strata, picked: s.picked }, null, 1));
  else console.log(s.picked.map((p) => p.id).join(","));
}
