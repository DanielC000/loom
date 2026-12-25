// Imported FIRST by _first-prompt-silent.mjs: the host reads this when it loads. No mode footer is ever painted on a
// fake pty, so the boot's footer poll (500 ms x 8 by default) only delays every kickoff write.
process.env.LOOM_MODE_LOG_POLL_MS = "20";
