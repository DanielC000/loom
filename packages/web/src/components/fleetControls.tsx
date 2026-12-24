// The four daemon-global fleet controls — clear usage hold / pause / resume / kill all — card
// 7b893d54 (Atlas build plan P2-3). ONE renderer, TWO mounts: the Workspace root's bar and the Atlas
// crumb-bar chip.
//
// @decision 7b893d54 — neither mount may hold paused-state of its own, Mission Control's own
// pause/resume/kill cluster must not be lifted into this module (a source-text test pins its literals),
// and the kill confirm counts live WORKERS because that is all the server actually stops.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { UsageLimitsStatus } from "@loom/shared";
import { Badge, Button, Dot, Panel, SectionLabel } from "./ui";
import { BandFoot, PlanUsageDetail } from "./atlasHome";
import { api, orchStatusQuery } from "../lib/api";
import { plural } from "../lib/atlasHome";
import { isBailed, isRateLimited } from "../lib/fleet";
import { useDismissable } from "../lib/useDismissable";
import { clearHoldOutcome, type ClearHoldOutcome } from "../lib/usageHold";
import { isUnanswered, killNotice, type KillResult } from "../lib/killNotice";
import { color, font, fs, radius } from "../theme";

const KILL_TITLE = "Hard-stop every live worker across every project, drop queued workers, and pause orchestration";

/** Whether orchestration is paused DAEMON-WIDE — the same derivation the classic rail pill and Mission
 *  Control's own badge make, off the same shared `["orchStatus"]` entry. Exported because the Atlas
 *  frame needs it for the topbar's peripheral marker and the chip needs it for its own colour: one
 *  derivation, so the two can never render different answers on one screen. */
export function useOrchestrationPaused(): boolean {
  const status = useQuery({ ...orchStatusQuery() });
  return (status.data?.pausedScopes ?? []).includes("global");
}

/** The words the pill and the chip's tooltip add to that answer, off the same entry: how old the daemon-wide
 *  pause is (it outlives restarts) or that its stored state was unreadable, how many managers are paused on
 *  their own, and that the daemon could not save the pause state. */
function useOrchestrationPauseWords(): { since: string; unreadable: string; managers: string; unsaved: string } {
  const { data } = useQuery({ ...orchStatusQuery() });
  const global = data?.pauses?.find((p) => p.scope === "global");
  const managers = data?.pauses?.filter((p) => p.scope !== "global").length ?? 0;
  return {
    since: global?.since ? ` since ${new Date(global.since).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : "",
    unreadable: global?.unreadable ? " · saved state was unreadable" : "",
    managers: managers > 0 ? ` · ${managers} ${managers === 1 ? "manager" : "managers"} paused` : "",
    unsaved: data?.unsaved ? " · not saved" : "",
  };
}

/**
 * How many sessions `Kill all` would actually stop.
 *
 * 🔴 Derived to MATCH the server, not the button's name: `SessionService.killAllWorkers` stops the live
 * sessions whose role is `worker` and nothing else — a manager, the Platform Lead and a Companion all
 * survive it — and then pauses orchestration globally. So the confirm counts live WORKERS. Naming a
 * larger set would be a confirm that lies about what the next click does.
 */
/** `null` when the session list is not loaded or its last read failed: an unknown count, never zero.
 *  @decision aae153f4 — Kill all stays enabled on an unknown count; the daemon finds the processes itself. */
function useLiveWorkerCount(): number | null {
  const sessions = useQuery({ queryKey: ["allSessions"], queryFn: ({ signal }) => api.allSessions(signal) });
  if (!sessions.data || sessions.isError) return null;
  return sessions.data.filter((s) => s.role === "worker" && s.processState === "live").length;
}

/** The last Kill all's outcome, held outside both mounts so each shows it until it is dismissed, also after
 *  the pop-over that fired it has closed. */
let lastKill: KillResult | null = null;
/** Counts presses, so only the newest press's answer is shown however late an older one arrives. */
let killPresses = 0;
/** The shown clean note has been seen beside a standing pause. */
let killSawPause = false;
const killListeners = new Set<() => void>();
function setKillResult(next: KillResult | null) {
  lastKill = next;
  killSawPause = false;
  killListeners.forEach((notify) => notify());
}
function subscribeKill(notify: () => void) {
  killListeners.add(notify);
  return () => { killListeners.delete(notify); };
}

/** What the last Kill all did, or could not do. Every number in it is the daemon's answer. */
function KillOutcome({ result, onDismiss }: { result: KillResult; onDismiss: () => void }) {
  const notice = killNotice(result);
  return (
    <div role={notice.unfinished ? "alert" : "status"} data-testid="fleet-kill-result"
      style={{
        flexBasis: "100%", minWidth: 0, padding: "10px 12px", borderRadius: radius.base, fontSize: fs.sm, lineHeight: 1.5,
        textAlign: "left", whiteSpace: "normal", overflowWrap: "anywhere",
        ...(notice.unfinished ? { background: color.dangerSoft, color: color.dangerText } : { color: color.text2 }),
      }}>
      {notice.text}
      {notice.details.length > 0 && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: "pointer" }}>Details</summary>
          {notice.details.map((line, i) => <div key={i}>{line}</div>)}
        </details>
      )}
      <div style={{ marginTop: 6 }}>
        <Button variant="ghost" data-testid="fleet-kill-dismiss" onClick={onDismiss}>Dismiss</Button>
      </div>
    </div>
  );
}

/** What holds the usage limit, as far as the web can see. `unknown` = the latch read has not landed (or failed). */
type UsageHold = "sessions" | "latch" | "unknown" | "none";

/**
 * What is holding the usage limit: a session parked (`rateLimitedUntil` still ahead) or bailed, and/or
 * the daemon's GLOBAL awareness latch (`usageHoldArmed` on `GET /api/usage/limits`, card 3221d0d9 — the
 * same predicate `worker_spawn` refuses on). Drives the Clear usage hold button in the fleet cluster
 * (cards 73b41b5d, 3221d0d9; Atlas audit A-13): full weight when either holds, absent when neither does.
 *
 * @decision 3221d0d9 — hide only on a positive "none"; never on an unloaded/failed read or an omitted field.
 *
 * ⛔ HIDE ONLY ON A POSITIVE "NONE". The button is the only UI route to drop the latch, so an unloaded or
 * failed latch read is `unknown` and keeps the quiet button visible; and a daemon that omits the field
 * (`!== false`) reads as armed. Hiding on "I could not tell" would strand a latch-only hold (worker_spawn
 * blocked, nothing parked) with no way to clear it. Same `["usageLimits"]` entry (and 30 s cadence) the
 * Workspace page and the classic strip already read, so this adds no new request shape.
 */
function useUsageHold(): UsageHold {
  const sessions = useQuery({ queryKey: ["allSessions"], queryFn: ({ signal }) => api.allSessions(signal) });
  const usage = useQuery({ queryKey: ["usageLimits"], queryFn: ({ signal }) => api.usageLimits(signal), refetchInterval: 30_000 });
  if ((sessions.data ?? []).some((s) => isRateLimited(s) || isBailed(s))) return "sessions";
  if (!usage.data) return "unknown";
  return usage.data.usageHoldArmed !== false ? "latch" : "none";
}

/**
 * Global usage-hold override: drop the awareness latch (~/.loom/tmp/claude-usage.json) so new
 * worker_spawn is unblocked WITHOUT touching any session — for a transient overload with real headroom
 * (the plan-usage gauges beside it show the real account figures). HUMAN-only; mirrors the per-session
 * "clear rate limit" but global. Shows a transient "✓ hold cleared" on success, or, when the answer
 * carries `gateHeld`, that the record is cleared but the gate stays held until a restart (lib/usageHold.ts).
 *
 * Lives here rather than in Mission Control so the classic page and both Atlas mounts render ONE
 * implementation of it — the four-second confirmation window included. Failures surface through the
 * app-wide MutationCache handler (main.tsx); a call-site `onError` here would show a second modal.
 */
export function ClearUsageHoldButton({ onCleared, hold }: {
  onCleared: () => void;
  /** Absent (Mission Control) = full weight. `unknown` demotes to a ghost button (see `useUsageHold`). */
  hold?: UsageHold;
}) {
  // The confirmation window's content; null outside it. A daemon that still holds the gate after the
  // record is cleared says so (`gateHeld`), and the window says so instead of "✓ hold cleared".
  const [outcome, setOutcome] = useState<ClearHoldOutcome | null>(null);
  const done = outcome !== null;
  const quiet = hold === "unknown";
  const clear = useMutation({
    mutationFn: () => api.clearUsageHold(),
    onSuccess: (answer) => { setOutcome(clearHoldOutcome(answer)); onCleared(); window.setTimeout(() => setOutcome(null), 4000); },
  });
  // `none` hides the button — except through the 4 s "✓ hold cleared" window, since a successful clear is
  // exactly what flips the hold to `none` and the confirmation must not vanish with it.
  if (hold === "none" && !done && !clear.isPending) return null;
  return (
    <Button variant={quiet && !done ? "ghost" : "default"} disabled={clear.isPending} data-testid="fleet-clear-hold"
      data-hold={hold ?? "sessions"}
      data-gate-held={outcome?.held ? "true" : undefined}
      style={outcome?.held ? { color: color.attnFg } : undefined}
      title={outcome?.title ?? (quiet
        ? "Could not tell whether a usage hold is armed. This still clears the GLOBAL usage hold (the worker_spawn block) if one is."
        : hold === "latch"
          ? "The GLOBAL usage hold is armed (new worker_spawn is blocked). Clear it for a transient overload"
          : "Clear the GLOBAL usage hold (the worker_spawn block) and resume the parked sessions, for a transient overload")}
      onClick={() => clear.mutate()}>
      {outcome ? outcome.label : clear.isPending ? "Clearing…" : "Clear usage hold"}
    </Button>
  );
}

/**
 * THE ONE RENDERER. A state pill, the usage-hold override, a pause/resume control, and a two-step
 * `Kill all`.
 *
 * Pause and Resume are ONE control that swaps on the live state rather than two permanently-lit
 * buttons (the approved round-4 design): both actions stay reachable, each exactly when it means
 * something, and the cluster stays four items wide so it fits the crumb-bar pop-over as well as the
 * full-width bar.
 *
 * ⛔ `Kill all` arms in place — never a modal. A daemon-global hard stop deserves a brake, and Loom
 * confirms destructively-in-place everywhere else it matters (pages/Board.tsx's card delete is the
 * shape this mirrors, down to the "Confirm"/"Cancel" pair).
 */
export function FleetControls({ variant }: { variant: "bar" | "pop" }) {
  const qc = useQueryClient();
  const paused = useOrchestrationPaused();
  const words = useOrchestrationPauseWords();
  const liveWorkers = useLiveWorkerCount();
  const usageHold = useUsageHold();
  const [arming, setArming] = useState(false);

  const refreshStatus = () => qc.invalidateQueries({ queryKey: orchStatusQuery().queryKey });
  const refreshHold = () => {
    qc.invalidateQueries({ queryKey: ["allSessions"] });
    qc.invalidateQueries({ queryKey: ["usageLimits"] });
  };
  const refreshSessions = () => qc.invalidateQueries({ queryKey: ["allSessions"] });
  const pause = useMutation({ mutationFn: () => api.pauseOrchestration(), onSuccess: refreshStatus });
  const killResult = useSyncExternalStore(subscribeKill, () => lastKill);
  const clean = !!killResult && !killNotice(killResult).unfinished;
  // This mount's own latest press. It alone disarms this mount; the global number only picks the note.
  const ownPress = useRef(0);
  // A clean note says orchestration is paused: it shows only while it is, and is gone once the pause is
  // lifted, here or elsewhere. A problem stays until it is dismissed.
  useEffect(() => {
    if (!clean) return;
    if (paused) killSawPause = true;
    else if (killSawPause) setKillResult(null);
  }, [clean, paused, killResult]);
  const resume = useMutation({ mutationFn: () => api.resumeOrchestration(), onSuccess: refreshStatus });
  // killAllWorkers pauses globally as well as stopping the workers, so BOTH caches are invalidated —
  // the pill flips to "paused" off the same call that empties the fleet.
  const kill = useMutation({
    mutationFn: () => api.killOrchestration(),
    meta: { inlineError: true },
    onMutate: () => { setKillResult(null); ownPress.current = ++killPresses; return ownPress.current; },
    onSuccess: (answer, _v, press) => { if (press === killPresses) setKillResult({ answer }); },
    onError: (e, _v, press) => {
      if (press === killPresses) setKillResult({ error: e instanceof Error ? e.message : String(e), unanswered: isUnanswered(e) });
    },
    onSettled: (_a, _e, _v, press) => { if (press === ownPress.current) setArming(false); refreshStatus(); refreshSessions(); },
  });

  return (
    <div className={`loom-fleetctl${variant === "pop" ? " is-pop" : ""}`} data-testid={`fleet-controls-${variant}`}>
      <Badge tone={paused ? "danger" : "live"} data-testid="fleet-orch-pill">
        {paused ? `orchestration: paused${words.since}${words.unreadable}` : `orchestration: running${words.managers}`}{words.unsaved}
      </Badge>

      <ClearUsageHoldButton onCleared={refreshHold} hold={usageHold} />

      {paused ? (
        <Button variant="default" disabled={resume.isPending} data-testid="fleet-resume"
          title="Resume orchestration daemon-wide. Queued workers start." onClick={() => resume.mutate()}>
          {resume.isPending ? "Resuming…" : "Resume"}
        </Button>
      ) : (
        <Button variant="default" disabled={pause.isPending} data-testid="fleet-pause"
          title="Pause orchestration daemon-wide — no new worker is dispatched" onClick={() => pause.mutate()}>
          {pause.isPending ? "Pausing…" : "Pause"}
        </Button>
      )}

      {arming ? (
        <>
          <span className="loom-fleetctl-ask" data-testid="fleet-kill-ask">
            {liveWorkers === null ? "Kill all live workers?" : liveWorkers === 0 ? "No live worker shown. Run Kill all anyway?" : `Kill all ${plural(liveWorkers, "live worker")}?`}
          </span>
          {/* Never disabled while a kill runs: one that hangs must not stop the owner pressing again. */}
          <Button variant="danger" className="loom-btn-dangerfill" data-testid="fleet-kill-confirm"
            title={KILL_TITLE}
            onClick={() => kill.mutate()}>
            {kill.isPending ? "Killing…" : "Confirm"}
          </Button>
          <Button data-testid="fleet-kill-cancel" onClick={() => setArming(false)}>Cancel</Button>
        </>
      ) : (
        // @decision aae153f4 — never disabled on the page's count: a bar can still be owed with no live worker.
        <Button variant="danger" data-testid="fleet-kill" title={KILL_TITLE}
          onClick={() => setArming(true)}>Kill all</Button>
      )}

      {(arming || paused) && (
        <span data-testid="fleet-queue-note" style={{ flexBasis: "100%", fontSize: fs.sm, color: color.text3 }}>
          {arming ? "Kill all also pauses orchestration, drops queued workers and cancels the timed resume of parked workers." : "Resume starts any queued workers."}
        </span>
      )}

      {killResult && <KillOutcome result={killResult} onDismiss={() => setKillResult(null)} />}
    </div>
  );
}

/** MOUNT 1 — the Workspace root's own bar, directly under the KPI deck. Full width because these are
 *  the only controls on the page that act on everything at once; a band column would read as one
 *  project's worth of scope. */
export function FleetControlsBar() {
  return (
    <Panel className="loom-bandpanel loom-fleetbar" data-testid="atlas-fleet-controls-bar">
      <div className="loom-fleetbar-row">
        <SectionLabel style={{ margin: 0, whiteSpace: "nowrap" }}>Fleet controls</SectionLabel>
        <span className="loom-fleetbar-note">daemon-global · every project</span>
        <span style={{ flex: 1 }} />
        <FleetControls variant="bar" />
      </div>
    </Panel>
  );
}

const ORCH_POP_ID = "atlas-orch-pop";

/** MOUNT 2 — the always-present chip in the Atlas crumb bar. Its JOB is the peripheral read: paused is
 *  a state you must not be able to miss from any node, so the chip turns red (and the frame takes a
 *  red inset, see AtlasShell) wherever you are. Clicking it opens the same cluster over the plan-usage
 *  gauges, which are the context that makes "clear usage hold" a judgement rather than a guess. */
export function OrchestrationChip() {
  const [open, setOpen] = useState(false);
  const ref = useDismissable<HTMLDivElement>(open, () => setOpen(false));
  const paused = useOrchestrationPaused();
  const words = useOrchestrationPauseWords();
  // Gated on `open`: the chip itself costs nothing (the two entries it reads, `["orchStatus"]` and
  // `["allSessions"]`, are already read shell-wide), but a shell-wide usage subscription would be a poll
  // the shell does not make today. Same `["usageLimits"]` entry the Workspace node fills, so an open
  // pop-over reuses whatever is already cached rather than issuing its own read.
  const usageQ = useQuery<UsageLimitsStatus>({
    queryKey: ["usageLimits"], queryFn: ({ signal }) => api.usageLimits(signal), enabled: open,
  });
  const usage = usageQ.data?.available ? usageQ.data : null;

  return (
    <div className="loom-orch-slot" ref={ref}>
      <button type="button" className={`loom-orchchip${paused ? " is-paused" : ""}`}
        data-testid="atlas-orch-chip" aria-expanded={open} aria-controls={open ? ORCH_POP_ID : undefined}
        title={paused
          ? `Orchestration is PAUSED daemon-wide${words.since}${words.unreadable}${words.unsaved} — no new worker is dispatched. Open the fleet controls.`
          : `Orchestration is running${words.managers}${words.unsaved}. Open the fleet controls (usage hold, pause, kill all).`}
        onClick={() => setOpen((o) => !o)}>
        <Dot tone={paused ? "danger" : "live"} />
        {paused ? "paused" : "running"}
      </button>

      {open && (
        // ⛔ The right-edge anchoring is CSS, not an inline style: the narrow-viewport rule has to be
        // able to override it (an inline `right` wins over a media query and strands the panel against
        // the viewport edge). See `.loom-orch-pop` in styles/global.css.
        <div id={ORCH_POP_ID} className="loom-kpi-pop loom-orch-pop" data-testid="atlas-orch-pop">
          <div className="loom-kpi-pophead">
            <SectionLabel style={{ margin: 0 }}>Fleet controls</SectionLabel>
            <span className="loom-bandcount">daemon-global</span>
            <span style={{ flex: 1 }} />
            <Link to="/home" className="loom-btn loom-btn-default loom-bandlink"
              title="Open the Workspace root" onClick={() => setOpen(false)}>
              Workspace <span aria-hidden>↗</span>
            </Link>
            <Button variant="ghost" data-testid="atlas-orch-close" aria-label="Close the fleet controls"
              title="Close" onClick={() => setOpen(false)} style={{ padding: "0 6px", lineHeight: 1.2 }}>×</Button>
          </div>
          <div className="loom-kpi-popbody">
            <SectionLabel style={{ margin: "0 0 6px", color: color.text3 }}>Plan usage</SectionLabel>
            <PlanUsageDetail usage={usage} />
            <FleetControls variant="pop" />
            {/* The scope question the round-4 mockup explicitly left open, answered from the daemon:
                sessions/service.ts › killAllWorkers filters role==="worker" && live, then pauses
                "global". Stated here because a destructive control that overstates its reach is
                exactly as misleading as one that understates it. */}
            <BandFoot>
              Clearing the usage hold drops the global <code style={{ color: color.text2, fontFamily: font.mono }}>worker_spawn</code> latch,
              resumes the parked sessions and lets their queued workers start. <b style={{ color: color.text2 }}>Kill all</b> hard-stops
              every live WORKER across every project, drops queued workers and pauses orchestration — a manager,
              the Platform Lead and a Companion are left running.
            </BandFoot>
          </div>
        </div>
      )}
    </div>
  );
}
