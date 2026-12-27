import { crossSessionLockdown } from "../pty/host.js";
import type { SessionRole } from "@loom/shared";

/**
 * Whether an unattended wake-mode driver (webhook endpoint / event trigger / poll job) may target this session row.
 * A role-less session a human started interactively (`humanInteractive === true`) is EXEMPT from the
 * cross-session lock-down ({@link crossSessionLockdown}) — it keeps ListAgents/SendMessage (unless
 * `restrictedTools`) and accepts inbound — so resuming it unattended and feeding it attacker-reachable payload text would reopen the very
 * hole the lock-down closes, via wake instead of spawn. The predicate is exactly "role-less AND not locked
 * down", reusing crossSessionLockdown's own notion rather than a second one.
 *
 * @decision 4b43a21c — refused at create/update AND at fire time (a config saved earlier, or a row whose
 * state changed since); never relax one layer on the strength of the other.
 */
export function wakeTargetRefusal(
  row: { role?: SessionRole | null; humanInteractive?: boolean | null } | null | undefined,
  kind: "webhook" | "trigger" | "poll job",
): string | null {
  if (!row || row.role) return null;
  if (crossSessionLockdown(row.role, row.humanInteractive)) return null;
  return `a ${kind} can't drive a session you started yourself: it keeps cross-session messaging; target an agent session instead`;
}
