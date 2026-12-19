Card 6d9fa1ff: GET /api/sessions carries modalHold and drainBlock as present nulls, after pendingMerge.

Tip under test: bd48896889dc199560131c9dded6c203af9c5aa5 (git archive uploaded to judgebox; the mutant leg ran on a throwaway copy of that tree, the mutants applied and reverted with git apply).
Legs (gated-run --remote judgebox, scrubbed):
- box-fmt-clippy-test.txt: cargo fmt --check, clippy -D warnings, cargo test --workspace --locked, all exit 0. (Its xtask step failed only because the uploaded tree had no .git; the next file reruns it.)
- box-xtask-slice-compare.txt: cargo xtask ci exit 0, then pnpm build, cargo build -p loom and slice-compare: 105 equal, 0 differ, slice exit 0.
- box-mutants.txt: three crate-local mutants of crates/loom-gateway/src/api.rs, each red by the named gateway tests, plus the restored tree green (15 passed).
  - mutant-modal-hold-dropped: every_session_row_carries_a_present_null_modal_hold and the key-order test fail.
  - mutant-drain-block-dropped: every_session_row_carries_a_present_null_drain_block and the key-order test fail.
  - mutant-key-order-reversed: the_session_row_ends_with_pending_merge_modal_hold_drain_block_in_that_order fails.

Slice fixtures hold no live PTY session: the slice-compare reads GET /api/sessions before it spawns anything (judge/tools/slice-compare.mjs, the session start comes after the list read), so a TS null for both fields is what the reference answers there. The compare agreeing 105/105 is the evidence.
Windows (win/, collected with --tree 823b92ebe4bc0c9f90ad67d2623f24fe225ef178): GitHub run 47598280384, cargo mode, windows-2025, package loom-gateway, 413 + 15 passed, 0 failed, EXIT=0, the 3 new gateway tests ran ok. It ran a trial merge of tip afda9d3f9 onto rust-port at 0afead7e2 (merge object d5c803ca6), not the tip alone.
Not covered: a TS session in a modal hold or with a queued drain (needs the P8-5 PTY host), /ws/fleet session:upsert and GET /api/sessions/:id/queue (no Rust surface exists).
No Rust agent/MCP session view exists on this tip, so the MCP-absence test is dropped; the TS MCP projections exclude both fields (mcp/orchestration.ts SESSION_ROW_FIELDS, mcp/sessionView.ts SESSION_LIST_FIELDS).
