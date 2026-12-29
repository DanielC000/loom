import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ba4a3a35 — a git call that ends without answering refuses a landing. This part: the owed landing of a held
// branch, a merge commit's own content, the looks before a checkout is written and merge_batch's reachability
// answer. The rows are in _unanswered-landing-rows.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/git-unanswered-landing-owed.mjs
await import("./_unanswered-landing-rows.mjs").then((m) => m.runPart("owed")).catch((e) => { console.error(e); process.exit(1); });
