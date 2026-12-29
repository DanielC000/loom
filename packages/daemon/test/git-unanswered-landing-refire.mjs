import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ba4a3a35 — a git call that ends without answering refuses a landing. This part: a merge_batch asked again
// while or after its first run stands quarantined. The rows are in _unanswered-landing-rows.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/git-unanswered-landing-refire.mjs
await import("./_unanswered-landing-rows.mjs").then((m) => m.runPart("refire")).catch((e) => { console.error(e); process.exit(1); });
