// Shared "is <workflow> green for a given commit sha" evidence-check against the GitHub Actions REST
// API. Used by scripts/check-main-ci.mjs (the release-cut `npm version` preversion hook) and
// scripts/check-release-ci.mjs (the release.yml structural gate, card b854b35f) so both consumers read
// the same GitHub evidence the same way instead of drifting into two independently-maintained copies.
import { execFileSync } from "node:child_process";

export function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// Parses `owner/repo` out of a git remote's URL (https or ssh form).
export function originOwnerRepo(remote = "origin") {
  const url = git(["config", "--get", `remote.${remote}.url`]);
  const m = url.match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/);
  if (!m) throw new Error(`could not parse owner/repo from remote.${remote}.url: ${url}`);
  return { owner: m[1], repo: m[2] };
}

// Resolves whether `workflowFile` is green for `sha`. FAIL-CLOSED: `ok` is true ONLY when a run for
// `sha` exists, is `completed`, AND concluded exactly `"success"` — every other outcome (no run found,
// still running, any other conclusion, a fetch/API error) returns `ok:false`, with no fallthrough to
// success for any of them. `subject` is the human-readable label used in the returned reason/detail
// text (callers pass e.g. `HEAD (abc1234567)` or `the released commit (abc1234567)`); it defaults to
// the sha's short form. `fetchImpl` is injectable so tests can substitute a fake without hitting the
// network; production callers omit it and get the real global `fetch`.
export async function checkCiGreenForSha({ owner, repo, sha, workflowFile, token, subject, fetchImpl = fetch, apiBase = "https://api.github.com" }) {
  const label = subject ?? sha.slice(0, 10);
  const apiUrl = `${apiBase}/repos/${owner}/${repo}/actions/workflows/${workflowFile}/runs?head_sha=${sha}&per_page=1`;
  const headers = { "User-Agent": "loom-release-check", Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  let res;
  try {
    res = await fetchImpl(apiUrl, { headers });
  } catch (err) {
    return {
      ok: false,
      reason: `could not reach GitHub to check ${workflowFile} for ${label}`,
      detail: String(err.message || err),
      retryable: true,
    };
  }

  if (!res.ok) {
    // 403/429 (rate limit) and 5xx are transient; everything else (404, 401, ...) is a hard refusal.
    const retryable = res.status === 403 || res.status === 429 || res.status >= 500;
    const out = { ok: false, reason: `GitHub API returned ${res.status} ${res.statusText} for ${apiUrl}`, retryable };
    const retryAfter = Number(res.headers?.get?.("retry-after"));
    if (retryable && Number.isFinite(retryAfter) && retryAfter > 0) out.retryAfterMs = retryAfter * 1000;
    return out;
  }

  const body = await res.json();
  const run = body.workflow_runs && body.workflow_runs[0];

  if (!run) {
    return {
      ok: false,
      reason: `no ${workflowFile} run found for ${label} yet`,
      detail: "CI may not have started for this commit yet — wait for it to appear, then retry.",
    };
  }

  if (run.status !== "completed") {
    return {
      ok: false,
      reason: `${workflowFile} for ${label} hasn't finished yet (status: ${run.status})`,
      detail: `This is NOT a red run — it just hasn't completed. Wait for it, then retry: ${run.html_url}`,
      run,
      pending: true,
    };
  }

  if (run.conclusion !== "success") {
    return {
      ok: false,
      reason: `${workflowFile} for ${label} is RED`,
      detail: `conclusion: ${run.conclusion}\ncompleted: ${run.updated_at}\nrun: ${run.html_url}`,
      run,
    };
  }

  return { ok: true, run };
}

// Like checkCiGreenForSha, but POLLS while the run exists and hasn't completed (queued/in_progress/...),
// or while GitHub answers with a transient error (network, 403/429 rate limit, 5xx), until `timeoutMs`
// elapses. Still FAIL-CLOSED: `ok` is true only for a completed `success` run; a missing run, any other
// conclusion, a non-transient API error and the timeout itself all return `ok:false` (a timeout carries
// the last observed status). `intervalMs`, `timeoutMs`, `sleepImpl` and `nowImpl` are injectable so tests
// run in milliseconds with no real clock or network. A rate-limit `Retry-After` stretches one sleep but is
// always clamped to the time remaining.
export async function waitForCiGreenForSha({
  timeoutMs = 50 * 60 * 1000,
  intervalMs = 45 * 1000,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowImpl = () => Date.now(),
  onWait = () => {},
  ...checkArgs
}) {
  const deadline = nowImpl() + timeoutMs;
  for (;;) {
    const result = await checkCiGreenForSha(checkArgs);
    if (!result.pending && !result.retryable) return result;
    const remaining = deadline - nowImpl();
    if (remaining <= 0) {
      const what = result.pending ? `status: ${result.run.status}` : result.reason;
      return {
        ok: false,
        reason: `timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${checkArgs.workflowFile} to complete (${what})`,
        detail: "This is NOT a red run — it did not finish in time. Check it by hand, then re-run the release job.",
        run: result.run,
        timedOut: true,
      };
    }
    const wait = Math.min(Math.max(intervalMs, result.retryAfterMs ?? 0), remaining);
    onWait(result, wait);
    await sleepImpl(wait);
  }
}
