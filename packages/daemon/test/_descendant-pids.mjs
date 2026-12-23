// Test helper (card 75336269): the descendants of a captured root pid from a process table, safe to hard-kill on a host
// that runs a live fleet. A bare ParentProcessId walk counts a REUSED-pid orphan (an unrelated process whose recorded
// parent id happens to equal our pid) as a descendant; the creation-time rule below drops it: a real child is always
// created AT OR AFTER its parent. Same precedent as the product's own root-creation checks (orchestration/restart.ts,
// pty/win32-root-creation.ts). Fail-closed: a row with no creation time is never a descendant.
//
// rows: [{ pid, ppid, created }] where `created` is a finite number (ms since epoch) or null/NaN when unknown.
// Returns the root first, then descendants breadth-first (top-down), so every ancestor is killed before its children.
export function descendantPids(rows, rootPid) {
  const byParent = new Map();
  for (const r of rows) {
    if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
    byParent.get(r.ppid).push(r);
  }
  const created = new Map(rows.map((r) => [r.pid, r.created]));
  const order = [rootPid];
  const seen = new Set([rootPid]);
  for (let i = 0; i < order.length; i++) {
    const parent = order[i];
    const parentCreated = created.get(parent);
    for (const child of byParent.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      if (!Number.isFinite(child.created)) continue; // unknown creation: never prove descent, never kill
      if (Number.isFinite(parentCreated) && child.created < parentCreated) continue; // older than its "parent": a recycled-pid orphan
      seen.add(child.pid);
      order.push(child.pid);
    }
  }
  return order;
}
