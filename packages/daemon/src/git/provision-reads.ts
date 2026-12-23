/**
 * The one gate every read of the provisioning planner goes through. A read of a stalled folder cannot be
 * cancelled and keeps its libuv thread until it returns, so the gate bounds how many can be outstanding.
 */

/** Daemon-wide. Two, so that one hung read leaves the other worktrees a slot. */
const MAX_READS_IN_FLIGHT = 2;

import { scrub } from "./provision-mask.js";

/** A walk must end here: its own bound passed, or a folder it needs has stalled. `message` is the reason. */
export class PlanStopped extends Error {}

/** `op` reads `folder` itself or a file directly in it. */
export type Read = <T>(folder: string, op: () => Promise<T>) => Promise<T>;

/** `folder` is what reads are told apart by; `said` is all that a reason may say of it. */
interface Flight { folder: string; said: string; hung: boolean }

const flights = new Set<Flight>();
let waiting: Array<() => void> = [];

function changed(): void {
  const woken = waiting;
  waiting = [];
  for (const wake of woken) wake();
}

const stalled = (said: string): PlanStopped =>
  new PlanStopped(`a read in ${said} has stalled, so the folders above the worktree cannot be checked`);

/** Why no read can start now: every slot holds a hung one. `null` otherwise. */
function saturatedBy(): PlanStopped | null {
  const hung = [...flights].filter((flight) => flight.hung);
  return hung.length >= MAX_READS_IN_FLIGHT ? stalled(hung[0]!.said) : null;
}

/**
 * A reader for one walk. A read is hung once it alone has taken `hangMs`. No second read starts in a folder
 * that has one in flight, so retries on one bad worktree hold one slot. An abandoned walk starts no read.
 * `note` hears what to say of the folder the walk is reading or waiting for. `label`, for a walk whose folders may
 * not be named, is all that is ever said of its reads, to this walk and to any other.
 *
 * @decision 4b4d0194 — reads are shared by every worktree: say a flight's `said`, never its `folder`.
 */
export function gatedReader(
  hangMs: number, abandoned: () => boolean, note: (said: string) => void, label?: string,
): Read {
  return async <T>(folder: string, op: () => Promise<T>): Promise<T> => {
    const said = label ?? scrub(folder);
    for (;;) {
      if (abandoned()) throw new PlanStopped("abandoned");
      const same = [...flights].find((flight) => flight.folder === folder);
      if (same?.hung) throw stalled(same.said);
      const full = saturatedBy();
      if (full) throw full;
      if (!same && flights.size < MAX_READS_IN_FLIGHT) break;
      // the folder in the way: this one, else the longest-running read
      note((same ?? [...flights].find((flight) => !flight.hung) ?? [...flights][0]!).said);
      await new Promise<void>((resolve) => { waiting.push(resolve); });
    }
    note(said);
    const flight: Flight = { folder, said, hung: false };
    flights.add(flight);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        flight.hung = true;
        changed();
        reject(stalled(said));
      }, hangMs);
      // frees the slot whether the read was hung or not, and however late it returns
      const settled = (): void => {
        clearTimeout(timer);
        flights.delete(flight);
        changed();
      };
      Promise.resolve().then(op).then(
        (value) => { settled(); resolve(value); },
        (err: unknown) => { settled(); reject(err); },
      );
    });
  };
}
