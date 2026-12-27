import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card ba4a3a35 — config listings of a confirm and a merge_batch, killed one at a time: each refusal says git gave
// no answer, none reads as a trust refusal, and the same call with every git alive lands. By default only a named
// choice of listings runs ("ran k of N"), and the number of listings per path is pinned. The rows are the sweeps of
// git-unanswered-landing-refuses.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/git-unanswered-landing-sweep.mjs
// The whole sweep (some eighty landings, half an hour): the same with LOOM_FULL_LISTING_SWEEP=1.
process.env.ONLY ||= "^sweep";
await import("./git-unanswered-landing-refuses.mjs").catch((e) => { console.error(e); process.exit(1); });
