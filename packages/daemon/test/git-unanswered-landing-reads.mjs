import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ba4a3a35 — a git call that ends without answering refuses a landing. This part: the single reads (signatures,
// HEAD, the merge preview, the merge-driver listings, the squash's stamps, the union and the card policy). The rows
// are in _unanswered-landing-rows.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/git-unanswered-landing-reads.mjs
await import("./_unanswered-landing-rows.mjs").then((m) => m.runPart("reads")).catch((e) => { console.error(e); process.exit(1); });
