import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ba4a3a35 — a git call that ends without answering refuses a landing. This part: the ways a batch leaves
// after its fast-forward, the clean-up of a failed squash and the batch's staged list. The rows are in
// _unanswered-landing-rows.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/git-unanswered-landing-exits.mjs
await import("./_unanswered-landing-rows.mjs").then((m) => m.runPart("exits")).catch((e) => { console.error(e); process.exit(1); });
