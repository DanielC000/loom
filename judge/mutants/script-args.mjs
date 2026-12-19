// Shared front door for the mutant scripts that do real work on argv: `--help`/`-h` prints the usage and exits 0, an unknown flag exits 2 with the usage on stderr,
// both before anything is read, spawned or written (run-mutants.mjs does the same through parseArgs in ./cli.mjs).
// `eq` lists the value flags whose `--flag=value` form the script itself parses; every other value flag is read by exact match only, so its `=` form would be silently ignored.
export function refuseUnknownFlags(argv, { value = [], eq = [], bool = [], positional = false, usage }) {
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); process.exit(0); }
  const valueFlags = new Set(value);
  const boolFlags = new Set(bool);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      // pnpm forwards the literal `--` of `pnpm run x -- --flag`: it is a no-op, dropped (from argv and process.argv, so positionals still sit at argv[2]) while the rest parses as usual.
      argv.splice(i--, 1);
      const at = process.argv.indexOf("--", 2);
      if (at >= 0) process.argv.splice(at, 1);
      continue;
    }
    if (valueFlags.has(a)) i++;
    else if (boolFlags.has(a) || (positional && !a.startsWith("-")) || eq.some((f) => a.startsWith(`${f}=`))) continue;
    else { console.error(`unknown argument: ${a}\n${usage}`); process.exit(2); }
  }
}
