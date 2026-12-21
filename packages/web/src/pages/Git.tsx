import { useState, type ReactNode } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { errorText } from "../lib/loopbackCredential";
import type { RepoRegistryEntry } from "@loom/shared";
import { api, type MainlineTrustRepo } from "../lib/api";
import { useActiveProject } from "../lib/activeProject";
import { MergeQuarantinePointer } from "../components/mergeQuarantine";
import { Panel, SectionLabel, Dot, Button, Input } from "../components/ui";
import { color, font, fs } from "../theme";

// Git view: branches + commit log (read), plus WRITE actions — checkout, create-branch, commit
// (stage-all + message), and push. Writes go through the daemon's HUMAN-only REST surface (no agent
// MCP tool); each returns a structured { ok, error } the UI shows. Scoped to the header's active project.
export default function Git() {
  const qc = useQueryClient();
  const { projectId, projects } = useActiveProject();
  const project = projects.find((p) => p.id === projectId) ?? null;
  // retry:false (matches Platform.tsx/MissionControl.tsx/requests.tsx's own expected-error queries): a
  // git read failure (corrupt repo, blocked env var) is deterministic, not transient — retrying 3x with
  // react-query's default backoff just delays the error by several seconds for no chance of success.
  const branches = useQuery({ queryKey: ["git-branches", projectId], queryFn: ({ signal }) => api.gitBranches(projectId, signal), enabled: !!projectId, retry: false });
  const log = useQuery({ queryKey: ["git-log", projectId], queryFn: ({ signal }) => api.gitLog(projectId, signal), enabled: !!projectId, retry: false });
  // Card ab5b7f05 — the standing "main moved outside Loom" read model. A failed read renders nothing
  // (this banner is advisory; the git panes below already surface a broken repo).
  const mainlineTrust = useQuery({ queryKey: ["mainline-trust", projectId], queryFn: ({ signal }) => api.gitMainlineTrust(projectId, signal), enabled: !!projectId, retry: false });

  // `mainlineTrustRisk` (card 40646822) mirrors the commit response's `willFreezeMainlineTrust` — set
  // only on an ok commit that landed on the branch Loom currently trusts, cleared once the human clicks
  // the re-adopt button below (never on its own).
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string; warning?: string; mainlineTrustRisk?: boolean } | null>(null);
  const [message, setMessage] = useState("");
  const [newBranch, setNewBranch] = useState("");

  // Every write refetches branches + log so the view reflects the new HEAD/commit, and surfaces the
  // structured result (ok or git's own error) in the shared feedback line. `warning` (card e9e7e467) is
  // GitWriter.commit's own non-blocking warning (oversized/stripped/residue) — rendered alongside an
  // OK commit, never instead of it.
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["git-branches", projectId] });
    qc.invalidateQueries({ queryKey: ["git-log", projectId] });
    qc.invalidateQueries({ queryKey: ["mainline-trust", projectId] });
  };
  const report = (ok: boolean, text: string, warning?: string, mainlineTrustRisk?: boolean) => setFeedback({ ok, text, warning, mainlineTrustRisk });

  const checkout = useMutation({
    meta: { inlineError: true },
    mutationFn: (branch: string) => api.gitCheckout(projectId, branch),
    onSuccess: (r) => { refresh(); report(r.ok, r.ok ? `Switched to ${r.branch}` : (r.error ?? "checkout failed")); },
    onError: (e) => report(false, errorText(e)),
  });
  const createBranch = useMutation({
    meta: { inlineError: true },
    mutationFn: (name: string) => api.gitCreateBranch(projectId, name),
    onSuccess: (r) => { refresh(); if (r.ok) setNewBranch(""); report(r.ok, r.ok ? `Created + switched to ${r.branch}` : (r.error ?? "create-branch failed")); },
    onError: (e) => report(false, errorText(e)),
  });
  const commit = useMutation({
    meta: { inlineError: true },
    mutationFn: (msg: string) => api.gitCommit(projectId, msg),
    onSuccess: (r) => { refresh(); if (r.ok) setMessage(""); report(r.ok, r.ok ? `Committed ${r.hash?.slice(0, 7)}` : (r.error ?? "commit failed"), r.ok ? r.warning : undefined, r.ok ? r.willFreezeMainlineTrust : undefined); },
    onError: (e) => report(false, errorText(e)),
  });
  const push = useMutation({
    meta: { inlineError: true },
    mutationFn: () => api.gitPush(projectId),
    onSuccess: (r) => { refresh(); report(r.ok, r.ok ? `Pushed ${r.branch}` : (r.error ?? "push failed")); },
    onError: (e) => report(false, errorText(e)),
  });
  // Human-only remedy for a frozen mainline trust record — fires ONLY on an explicit click (the one-shot
  // post-commit prompt, card 40646822, or the standing banner, card ab5b7f05), never automatically from a
  // response or a render effect. `repoKey` undefined ⇒ the route's own "primary" default.
  const resetMainlineTrust = useMutation({
    meta: { inlineError: true },
    mutationFn: (a: { repoKey?: string; expected?: { branch: string; tip: string } }) => api.gitMainlineWatermarkReset(projectId, a.repoKey, a.expected),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["mainline-trust", projectId] });
      const what = r.adopted ? ` — adopted ${r.adopted.branch} @ ${r.adopted.sha.slice(0, 8)}` : "";
      setFeedback((f) => (f?.mainlineTrustRisk
        ? { ...f, mainlineTrustRisk: false, text: `${f.text} — mainline trust re-adopted${what}` }
        : { ok: true, text: r.reset ? `Re-adopted — Loom now trusts the current head for future merges${what}` : "Nothing to re-adopt — Loom had no mainline record to reset" }));
    },
    onError: (e) => report(false, errorText(e)),
  });
  const busy = checkout.isPending || createBranch.isPending || commit.isPending || push.isPending;

  return (
    <div>
      {!projectId && <p style={{ color: color.text3 }}>No project selected.</p>}
      {projectId && (
        <>
          {feedback && (
            <Panel style={{ marginTop: 12, background: feedback.ok ? color.liveSoft : color.dangerSoft }}>
              <span style={{ fontSize: fs.sm, color: feedback.ok ? color.liveText : color.danger }}>
                {feedback.ok ? "✓ " : "✗ "}{feedback.text}
              </span>
              {feedback.warning && (
                <div data-git-commit-warning style={{ fontSize: fs.sm, color: color.attnText, marginTop: 6 }}>
                  ⚠ {feedback.warning}
                </div>
              )}
              {feedback.mainlineTrustRisk && (
                <div data-mainline-trust-prompt style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
                  <span style={{ fontSize: fs.sm, color: color.attnText }}>
                    ⚠ This commit landed on the branch Loom trusts for merges — landing trust will freeze
                    on the next landing unless you re-adopt this head.
                  </span>
                  <Button disabled={resetMainlineTrust.isPending} onClick={() => resetMainlineTrust.mutate({})}>
                    {resetMainlineTrust.isPending ? "Re-adopting…" : "Re-adopt this head"}
                  </Button>
                </div>
              )}
            </Panel>
          )}

          {mainlineTrust.data?.repos.filter((r) => r.frozen).map((r) => (
            <MainlineTrustBanner key={r.repoKey} repo={r} multiRepo={mainlineTrust.data!.repos.length > 1 || r.repoKey !== "primary"}
              pending={resetMainlineTrust.isPending} onReadopt={() => resetMainlineTrust.mutate({ repoKey: r.repoKey, ...(r.checkedOutBranch && r.checkedOutTip ? { expected: { branch: r.checkedOutBranch, tip: r.checkedOutTip } } : {}) })} />
          ))}

          {/* Card 77986602 (A's pointer): one line while any of this project's repos is quarantined; the
              list and its clears live on the Gates page. */}
          <MergeQuarantinePointer projectId={projectId} projects={projects} />

          <Panel style={{ marginTop: 12 }}>
            <SectionLabel>Branches</SectionLabel>
            {/* Panel doesn't forward arbitrary props to its DOM node, so the e2e address hook lives on
                this plain div instead — see the analogous note on the Commits panel below. */}
            <div data-git-pane="branches">
              {branches.isError && <ErrorLine error={branches.error} />}
              {!branches.isError && branches.data && (
                <BranchList data={branches.data} busy={busy} onCheckout={(b) => checkout.mutate(b)} />
              )}
            </div>
            <div style={{ display: "flex", gap: 6, marginTop: 12, paddingTop: 10, borderTop: `1px solid ${color.line}` }}>
              <Input mono placeholder="new-branch-name" value={newBranch} onChange={(e) => setNewBranch(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && newBranch.trim() && !busy) createBranch.mutate(newBranch.trim()); }}
                style={{ flex: 1, minWidth: 0 }} />
              <Button variant="primary" disabled={!newBranch.trim() || busy} onClick={() => createBranch.mutate(newBranch.trim())}>+ Branch</Button>
              <Button disabled={busy} onClick={() => push.mutate()}>{push.isPending ? "Pushing…" : "Push"}</Button>
            </div>
          </Panel>

          <Panel>
            <SectionLabel>Commit</SectionLabel>
            <div style={{ display: "flex", gap: 6 }}>
              <Input placeholder="commit message (stages all changes)" value={message} onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && message.trim() && !busy) commit.mutate(message.trim()); }}
                style={{ flex: 1, minWidth: 0 }} />
              <Button variant="primary" disabled={!message.trim() || busy} onClick={() => commit.mutate(message.trim())}>{commit.isPending ? "Committing…" : "Commit"}</Button>
            </div>
          </Panel>

          <Panel style={{ maxHeight: "50vh", overflow: "auto" }}>
            <SectionLabel>Commits</SectionLabel>
            {/* Panel (components/ui) doesn't spread arbitrary props onto its DOM node — a data attribute
                passed directly to it is accepted by TS (data- and aria- names bypass excess-property
                checks on any JSX element) but silently dropped at runtime, never reaching the DOM. The
                e2e address hook needs a plain element Panel actually renders, hence this wrapper div. */}
            <div data-git-pane="primary-log">
              {log.isError ? <ErrorLine error={log.error} /> : <CommitTable commits={log.data} />}
            </div>
          </Panel>

          {/* Reference repos (reference-repos epic Phase 5, card f4888775) — read-only git log per bound
              sibling repo, reusing the SAME CommitTable rendering as the primary repo above. Each panel is
              collapsed by default and fetches its log lazily (enabled:open) so mounting the Git tab doesn't
              eagerly shell out to git for every reference repo. */}
          {project && project.referenceRepos.length > 0 && (
            <Panel>
              <SectionLabel>Reference Repos</SectionLabel>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {project.referenceRepos.map((path, i) => (
                  <ReferenceRepoLog key={path} projectId={projectId} index={i} path={path} />
                ))}
              </div>
            </Panel>
          )}

          {/* Registered repos (multi-repo epic 49136451, phase 3) — the WRITABLE registry, distinct from
              the read-only reference repos above: a card can be routed at one of these, and it gets its
              own worktree, branch and gate. Read surfaces only this phase (the git-WRITE controls at the
              top of this page still act on the primary repo alone). Same lazy collapsed treatment. */}
          {project && project.repos.length > 0 && (
            <Panel>
              <SectionLabel>Registered Repos</SectionLabel>
              <span style={{ fontSize: fs.sm, color: color.text3 }}>
                writable · a card targets one by its key
              </span>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                {project.repos.map((r, i) => (
                  <RegisteredRepoLog key={r.key} projectId={projectId} index={i} entry={r} />
                ))}
              </div>
            </Panel>
          )}
        </>
      )}
    </div>
  );
}

// The branch list degrades gracefully at ~300 refs (card a044b33b). A healthy Loom project accumulates a
// worker branch (`loom/<id>`) per dispatched card, so the raw `git branch` list is dominated by opaque
// hashes a human can't scan. Three moves make it usable without hiding anything:
//   1. a substring FILTER over every branch name (the highest-value affordance);
//   2. the CURRENT branch pinned prominently at the top instead of buried alphabetically;
//   3. the `loom/*` worker branches folded into a collapsed "worker branches (N)" disclosure, so the
//      default view shows what a human actually NAMED — with the count always visible, never a silent
//      truncation. A live filter auto-expands the fold so a matching worker branch is never hidden.
// NOTE we fold ALL worker branches, not merged ones specifically — `GET …/git/branches` returns only
// { current, all } with no merged signal, and telling merged from unmerged is a daemon change owned
// elsewhere. Likewise a `loom/<hash>` is shown verbatim (no card-title resolution): that mapping has no
// endpoint today and resolving per-branch would be an N+1 — both were scoped out of this UI-only card.
const isWorkerBranch = (b: string) => b.startsWith("loom/");

function branchButtonStyle(c: string, busy: boolean) {
  return {
    display: "inline-flex", alignItems: "center", gap: 6, background: "none", border: "none",
    cursor: busy ? "default" : "pointer", padding: 0, textAlign: "left" as const,
    fontFamily: font.mono, fontSize: fs.mono, color: c,
  };
}

function BranchList({ data, busy, onCheckout }: {
  data: { current: string; all: string[] };
  busy: boolean;
  onCheckout: (b: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [workersOpen, setWorkersOpen] = useState(false);
  const q = query.trim().toLowerCase();
  const matches = (b: string) => q === "" || b.toLowerCase().includes(q);

  const current = data.current || null;
  // Partition into current / human-named / worker(`loom/*`) — current is pulled out of both lists so it
  // renders once, pinned, and never double-counts.
  const named = data.all.filter((b) => b !== current && !isWorkerBranch(b));
  const workers = data.all.filter((b) => b !== current && isWorkerBranch(b));
  const namedShown = named.filter(matches);
  const workersShown = workers.filter(matches);
  const otherTotal = named.length + workers.length;
  const otherShown = namedShown.length + workersShown.length;

  // A live filter forces the worker fold open so a matching `loom/*` branch is never hidden behind it.
  const showWorkers = q !== "" || workersOpen;

  const checkoutBtn = (b: string) => (
    <button key={b} title="checkout" disabled={busy} onClick={() => onCheckout(b)}
      style={branchButtonStyle(color.text2, busy)}>
      {b}
    </button>
  );

  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10 }}>
        <Input aria-label="Filter branches" placeholder="filter branches…" value={query}
          onChange={(e) => setQuery(e.target.value)} style={{ flex: 1, minWidth: 0 }} />
        <span style={{ fontSize: fs.sm, color: color.text3, whiteSpace: "nowrap" }}>
          {q === "" ? `${data.all.length} branches` : `${otherShown} of ${otherTotal} match`}
        </span>
      </div>

      {/* Current branch — pinned at the top, always visible. Kept a (disabled) button whose accessible
          name is exactly the branch name; the "current" tag is a SIBLING so it doesn't leak into that
          name (repository.spec keys `getByRole("button", { name: /^(main|master)$/ })` on it). */}
      {current && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: named.length || workers.length ? 12 : 0 }}>
          <button title="current branch" disabled style={{ ...branchButtonStyle(color.accentFg, true), cursor: "default" }}>
            <Dot tone="accent" />{current}
          </button>
          <span style={{ fontSize: fs.sm, color: color.text3 }}>
            current
          </span>
        </div>
      )}

      {/* Human-named branches — the default, scannable view. */}
      {named.length > 0 && (
        namedShown.length > 0
          ? <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>{namedShown.map(checkoutBtn)}</div>
          : <Hint>no named branches match “{query.trim()}”</Hint>
      )}

      {/* Worker branches — folded away by default so hashes don't drown the named branches, with the
          count always shown. */}
      {workers.length > 0 && (
        <div style={{ marginTop: named.length > 0 ? 12 : 0, paddingTop: named.length > 0 ? 10 : 0, borderTop: named.length > 0 ? `1px solid ${color.line}` : "none" }}>
          <button onClick={() => setWorkersOpen((o) => !o)}
            aria-expanded={showWorkers}
            style={{ display: "flex", alignItems: "center", gap: 6, background: "transparent", border: "none", padding: 0, cursor: "pointer", fontSize: fs.sm, color: color.text2 }}>
            <span style={{ color: color.text2 }}>{showWorkers ? "▾" : "▸"}</span>
            worker branches ({q === "" ? workers.length : `${workersShown.length} of ${workers.length}`})
          </button>
          {showWorkers && (
            <div style={{ marginTop: 8, maxHeight: "40vh", overflow: "auto" }}>
              {workersShown.length > 0
                ? <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>{workersShown.map(checkoutBtn)}</div>
                : <Hint>no worker branches match “{query.trim()}”</Hint>}
            </div>
          )}
        </div>
      )}

      {otherTotal === 0 && !current && <Hint>no branches</Hint>}
    </div>
  );
}

// Shared commit-table rendering, reused by both the primary repo's log and each reference repo's log below.
// A commitless repo (e.g. straight out of `git init`) is a valid, expected state — the daemon returns an
// empty list rather than an error, so an empty (but defined, i.e. loaded) list renders an honest empty
// state instead of a blank table that reads as broken.
function CommitTable({ commits }: { commits: { hash: string; date: string; message: string; author: string }[] | undefined }) {
  if (commits && commits.length === 0) {
    return <Hint>no commits yet</Hint>;
  }
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: fs.body }}>
      <tbody>
        {commits?.map((c) => (
          <tr key={c.hash} style={{ borderTop: `1px solid ${color.line}` }}>
            <td style={{ color: color.text2, padding: "3px 8px 3px 0", whiteSpace: "nowrap", fontFamily: font.mono, fontSize: fs.mono }}>{c.hash.slice(0, 7)}</td>
            <td style={{ color: color.text, padding: "3px 8px 3px 0" }}>{c.message}</td>
            <td style={{ color: color.text3, padding: "3px 0", whiteSpace: "nowrap" }}>{c.author}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// One collapsible read-only git log for a single bound reference repo. `index` is the repo's position in
// project.referenceRepos — the daemon resolves the actual path SERVER-side from that index, so this client
// never sends a host path over the wire (see the endpoint's security note in gateway/server.ts).
function ReferenceRepoLog({ projectId, index, path }: { projectId: string; index: number; path: string }) {
  const [open, setOpen] = useState(false);
  const log = useQuery({
    queryKey: ["reference-repo-git-log", projectId, index],
    queryFn: ({ signal }) => api.referenceRepoGitLog(projectId, index, signal),
    enabled: open,
    retry: false, // a git read failure is deterministic — see the primary branches/log queries above
  });
  return (
    <div style={{ borderTop: `1px solid ${color.line}`, paddingTop: 8 }}>
      <button onClick={() => setOpen((o) => !o)}
        style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left", cursor: "pointer",
          background: "transparent", border: "none", padding: 0,
          fontFamily: font.mono, fontSize: fs.mono, color: color.text2 }}>
        <span style={{ color: color.text2 }}>{open ? "▾" : "▸"}</span>{path}
      </button>
      {open && (
        <div style={{ marginTop: 8, maxHeight: "40vh", overflow: "auto" }} data-git-pane={`reference-repo-${index}`}>
          {log.isLoading && <Hint>loading log…</Hint>}
          {log.isError ? <ErrorLine error={log.error} /> : <CommitTable commits={log.data} />}
        </div>
      )}
    </div>
  );
}

// One collapsible read-only git log for a single REGISTERED repo. Mirrors ReferenceRepoLog exactly —
// `index` is the entry's position in project.repos and the daemon resolves the path SERVER-side from it,
// so this client never sends a host path over the wire. Beyond that it shows the two facts the reference
// list has no equivalent of: the repo's KEY (what a card's repoKey names) and whether it has a gate — a
// gateless registered repo merges as unverified, and it does NOT inherit the project's gate command.
function RegisteredRepoLog({ projectId, index, entry }: { projectId: string; index: number; entry: RepoRegistryEntry }) {
  const [open, setOpen] = useState(false);
  const log = useQuery({
    queryKey: ["registered-repo-git-log", projectId, index],
    queryFn: ({ signal }) => api.registeredRepoGitLog(projectId, index, signal),
    enabled: open,
    retry: false, // a git read failure is deterministic — see the primary branches/log queries above
  });
  return (
    <div style={{ borderTop: `1px solid ${color.line}`, paddingTop: 8 }}>
      <button onClick={() => setOpen((o) => !o)}
        style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left", cursor: "pointer",
          background: "transparent", border: "none", padding: 0,
          fontFamily: font.mono, fontSize: fs.mono, color: color.text2 }}>
        <span style={{ color: color.text2 }}>{open ? "▾" : "▸"}</span>
        <span style={{ color: color.text }}>{entry.key}</span>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.path}</span>
        <span style={{ marginLeft: "auto", flexShrink: 0, fontSize: fs.sm, color: entry.gateCommand ? color.text3 : color.attnText }}
          title={entry.gateCommand
            ? `This repo's own gate command — the merge gate and a worker's run_gate both run this here`
            : "No gate command configured — work merged here is reported unverified. It does not fall back to this project's gate command."}>
          {entry.gateCommand ? `gate: ${entry.gateCommand}` : "no gate"}
        </span>
      </button>
      {open && (
        <div style={{ marginTop: 8, maxHeight: "40vh", overflow: "auto" }} data-git-pane={`registered-repo-${index}`}>
          {log.isLoading && <Hint>loading log…</Hint>}
          {log.isError ? <ErrorLine error={log.error} /> : <CommitTable commits={log.data} />}
        </div>
      )}
    </div>
  );
}

// Shared cause-naming error line for a failed git read — one look across the primary Branches/Commits
// panels and both secondary (reference/registered repo) panels, so the four surfaces render consistently
// instead of three different not-quite-matching shapes (card 60b53c8d).
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "—");
const Mono = ({ children }: { children: ReactNode }) => <code style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text }}>{children}</code>;

// Card ab5b7f05 — the standing "main moved outside Loom" banner: the trusted sha, the live tip, the commits
// between them, and the human-only re-adopt. The reset route adopts whatever is CURRENTLY checked out, so
// when the checkout isn't the trusted branch the banner says so before the button rather than letting a
// click silently trust a different branch's head.
function MainlineTrustBanner({ repo, multiRepo, pending, onReadopt }: {
  repo: MainlineTrustRepo; multiRepo: boolean; pending: boolean; onReadopt: () => void;
}) {
  const moved = !!repo.trustedSha && !!repo.liveTip && repo.trustedSha !== repo.liveTip;
  const offBranch = repo.checkedOutBranch !== null && repo.checkedOutBranch !== repo.branch;
  const n = repo.commits?.length ?? 0;
  return (
    <Panel data-mainline-trust-banner={repo.repoKey} style={{ marginTop: 12, background: color.attnSoft }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
        <span style={{ fontSize: fs.body, fontWeight: 600, color: color.attnText }}>
          ⚠ {repo.branch} moved outside Loom{multiRepo ? ` · repo ${repo.repoKey}` : ""}
        </span>
        {moved && (
          <span style={{ fontSize: fs.sm, color: color.text2 }}>
            trusted <Mono>{short(repo.trustedSha)}</Mono> → current <Mono>{short(repo.liveTip)}</Mono>
          </span>
        )}
      </div>

      {moved && n > 0 && (
        <div style={{ marginTop: 10 }}>
          <span style={{ fontSize: fs.sm, color: color.text3 }}>
            {repo.commitsTruncated ? `${n}+ commits` : n === 1 ? "1 commit" : `${n} commits`} Loom didn't land:
          </span>
          <CommitTable commits={repo.commits!.map((c) => ({ hash: c.hash, date: c.date, author: c.author, message: c.subject }))} />
          {repo.commitsTruncated && <Hint>showing the newest {n}; the rest are in the Commits list below</Hint>}
        </div>
      )}
      {moved && repo.commits === null && (
        <div style={{ marginTop: 8 }}><Hint>The commits in between can't be listed: the trusted commit is no longer in this repo's history (it was rewritten).</Hint></div>
      )}
      {!moved && repo.alert && (
        <div style={{ marginTop: 8, fontSize: fs.sm, color: color.text2 }}>
          Loom raised an alert nobody has cleared yet: <Mono>{repo.alert.branch}</Mono> went from <Mono>{short(repo.alert.from)}</Mono> to <Mono>{short(repo.alert.to)}</Mono>.
        </div>
      )}

      <p style={{ margin: "10px 0 0", fontSize: fs.sm, color: color.text2, maxWidth: "72ch" }}>
        Re-adopting confirms these commits are legitimate, and Loom will trust this head for future merges.
        If you don't recognise them, review them first: this check is how Loom notices main being changed behind its back.
      </p>
      {offBranch && (
        <p style={{ margin: "6px 0 0", fontSize: fs.sm, color: color.attnText, maxWidth: "72ch" }}>
          The repo is checked out on <Mono>{repo.checkedOutBranch}</Mono>, not <Mono>{repo.branch}</Mono>. Re-adopting trusts whatever is checked out, so check out <Mono>{repo.branch}</Mono> first unless you mean to move Loom's mainline.
        </p>
      )}
      <div style={{ marginTop: 10 }}>
        <Button disabled={pending} onClick={onReadopt}>{pending ? "Re-adopting…" : "Re-adopt current head"}</Button>
      </div>
    </Panel>
  );
}

function ErrorLine({ error }: { error: unknown }) {
  return <span style={{ color: color.danger, fontSize: fs.sm }}>{errorText(error)}</span>;
}

function Hint({ children }: { children: ReactNode }) {
  return <span style={{ fontSize: fs.sm, color: color.text3 }}>{children}</span>;
}
