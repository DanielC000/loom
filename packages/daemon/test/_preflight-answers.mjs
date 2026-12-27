// What a fake `gitFactory` answers to mergeMainIntoWorktree's read-only checks (card 6e50f704): a clean worktree on
// `branch`, nothing in the way, and a merge that lands on `main`. `undefined` = not one of those reads.
export function preflightAnswer(a, { main, branch = "main", head = "c".repeat(40), status }) {
  // A mock that simulates a dirty tree answers `status` itself and passes none here.
  // Asked with `--branch`, git always prints its branch line first; the union refuses a status without it.
  if (status !== undefined && a[0] === "status") return a.includes("--branch") ? `## ${branch}\0${status}` : status;
  if (a[0] === "symbolic-ref") return `refs/heads/${branch}\n`;
  if (a[0] === "version") return "git version 2.47.0\n";
  if (a[0] === "rev-parse" && a[1] === "--verify" && a[2] === "HEAD") return `${head}\n`;
  if (a[0] === "ls-files" && a[1] === "-v") return "";
  // The ignored listing of Loom's places: real git prints nothing, exit 0, when nothing there is ignored.
  if (a[0] === "ls-files" && a.includes("--others") && a.includes("--ignored")) return "";
  if (a[0] === "merge-tree") return `${"1".repeat(40)}\n`;
  if (a[0] === "diff" && (a[1] === "--raw" || a[1] === "--cached")) return "";
  if (a[0] === "rev-list" && a[1] === "--parents") return `${main}\n`;
  // An empty diff is checked against the two trees, which real git always prints.
  if (a[0] === "rev-parse" && a.at(-1).endsWith("^{tree}")) return `${"2".repeat(40)}\n`;
  return undefined;
}
