/**
 * Glue between compute-host runs and the gate machinery (card 0e742b2a): which hosts a project enabled for a role,
 * and how a host run maps onto a `GateSequentialResult` without ever becoming a local pass.
 */
import type { Db } from "../db.js";
import type { GateSequentialResult } from "../orchestration/gate-runner.js";
import type { HostRunResult } from "./remote-run.js";
import type { ComputeHostRow, HostRole } from "./types.js";

export interface EnabledHost { host: ComputeHostRow; required: boolean }

/** Hosts the project enabled for `role`, in host-creation order (a host deleted mid-flight is skipped). */
export function enabledHosts(db: Db, projectId: string, role: HostRole): EnabledHost[] {
  const out: EnabledHost[] = [];
  for (const s of db.listProjectHostSettings(projectId)) {
    if (s.role !== role) continue;
    const host = db.getComputeHost(s.hostId);
    if (host) out.push({ host, required: s.required });
  }
  return out;
}

/** A remote run as a gate result. `where` rides the result so no consumer can mistake it for a local pass. */
export function hostRunToGateResult(r: HostRunResult, command: string): GateSequentialResult {
  const steps = [{ step: command.slice(0, 200), durationMs: r.durationMs, status: r.failedStatus ?? null }];
  const base = { where: r.where, hostOutcome: r.outcome, steps, ...(r.outputTail ? { outputTail: r.outputTail } : {}), ...(r.outputFile ? { outputFile: r.outputFile } : {}) };
  if (r.outcome === "cancelled") return { passed: false, cancelled: true, ...base };
  if (r.outcome === "pass") return { passed: true, ...base };
  return {
    passed: false, failedStep: `remote:${r.outcome}${r.reason ? ` (${r.reason})` : ""}`, failedStatus: r.failedStatus ?? null,
    ...(r.timedOut ? { failedTimedOut: true } : {}), ...base,
  };
}
