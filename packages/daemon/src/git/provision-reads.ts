/**
 * The one gate every read of the provisioning planner goes through. A read of a stalled folder cannot be
 * cancelled and keeps its libuv thread until it returns, so the gate bounds how many can be outstanding.
 */

/** Daemon-wide. Two, so that one hung read leaves the other worktrees a slot. */
const MAX_READS_IN_FLIGHT = 2;

/** A walk must end here: its own bound passed, or a folder it needs has stalled. `message` is the reason. */
export class PlanStopped extends Error {}

/** `op` reads `folder` itself or a file directly in it. */
export type Read = <T>(folder: string, op: () => Promise<T>) => Promise<T>;

/** Text from outside the worktree headed for a log: no control characters, no URL or token credentials. */
export function scrub(text: string): string {
  return text
    // line separators and bidirectional overrides too: either can disguise what a line says
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\/\/[^/\s"']*@/g, "//***@")
    .replace(/(_authToken|_auth|_password)(\s*=\s*)\S+/gi, "$1$2***");
}

interface Flight { folder: string; hung: boolean }

const flights = new Set<Flight>();
let waiting: Array<() => void> = [];

function changed(): void {
  const woken = waiting;
  waiting = [];
  for (const wake of woken) wake();
}

const stalled = (folder: string): PlanStopped =>
  new PlanStopped(`a read in ${scrub(folder)} has stalled, so the folders above the worktree cannot be checked`);

/** Why no read can start now: every slot holds a hung one. `null` otherwise. */
function saturatedBy(): PlanStopped | null {
  const hung = [...flights].filter((flight) => flight.hung);
  return hung.length >= MAX_READS_IN_FLIGHT ? stalled(hung[0]!.folder) : null;
}

/**
 * A reader for one walk. A read is hung once it alone has taken `hangMs`. No second read starts in a folder
 * that has one in flight, so retries on one bad worktree hold one slot. An abandoned walk starts no read.
 * `note` hears which folder the walk is reading or waiting for.
 */
export function gatedReader(hangMs: number, abandoned: () => boolean, note: (folder: string) => void): Read {
  return async <T>(folder: string, op: () => Promise<T>): Promise<T> => {
    for (;;) {
      if (abandoned()) throw new PlanStopped("abandoned");
      const same = [...flights].find((flight) => flight.folder === folder);
      if (same?.hung) throw stalled(folder);
      const full = saturatedBy();
      if (full) throw full;
      if (!same && flights.size < MAX_READS_IN_FLIGHT) break;
      // the folder in the way: this one, else the longest-running read
      note((same ?? [...flights].find((flight) => !flight.hung) ?? [...flights][0]!).folder);
      await new Promise<void>((resolve) => { waiting.push(resolve); });
    }
    note(folder);
    const flight: Flight = { folder, hung: false };
    flights.add(flight);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        flight.hung = true;
        changed();
        reject(stalled(folder));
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
