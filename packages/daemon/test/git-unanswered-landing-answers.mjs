import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ba4a3a35 — a git call that ends without answering refuses a landing. This part: what a batch says of a
// landing it cannot confirm, a preview ended by a signal, a cut-off parents line and an ignored submodule. The rows
// are in _unanswered-landing-rows.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/git-unanswered-landing-answers.mjs
await import("./_unanswered-landing-rows.mjs").then((m) => m.runPart("answers")).catch((e) => { console.error(e); process.exit(1); });
