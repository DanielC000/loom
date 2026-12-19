/** The exit code of an in-process run: 0 only when every scenario passed, no bound was exceeded and no rejection went uncharged (one that landed outside every scenario). */
export const runExitCode = ({ passed, total, tooManyStartRetries, teardownRetries, maxTeardownRetries, orphanLeaks }) =>
  passed === total && !tooManyStartRetries && teardownRetries <= maxTeardownRetries && orphanLeaks === 0 ? 0 : 1;
