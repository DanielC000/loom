// The answer to `POST /api/usage/clear-hold` and what the Clear usage hold button says about it (card
// c42b98b6). JSX-free, so the copy and its branch are unit-testable without a DOM renderer
// (test/clear-usage-hold.mjs).

/**
 * The clear-hold answer. `cleared` is all the TS daemon sends today. A daemon that can still hold the
 * usage gate after the hold RECORD is gone (the Rust port, while its skill-store home is refused) also
 * sends `gateHeld` (a reason slug) and `restartRequired`.
 */
export interface ClearUsageHoldAnswer {
  cleared: boolean;
  gateHeld?: string;
  restartRequired?: boolean;
}

/** What the button shows in its confirmation window after a successful clear. */
export interface ClearHoldOutcome {
  /** The record is cleared but the gate is still held until the daemon restarts. */
  held: boolean;
  label: string;
  title?: string;
}

/**
 * Keys on `gateHeld` alone: present (any non-null value) means the gate is still held, whatever
 * `restartRequired` says. A null is treated as absent so a serializer that writes `None` as `null`
 * reads as today's plain clear.
 */
export function clearHoldOutcome(answer: ClearUsageHoldAnswer | null | undefined): ClearHoldOutcome {
  if (answer?.gateHeld == null) return { held: false, label: "✓ hold cleared" };
  return {
    held: true,
    label: "✓ record cleared · held until restart",
    title: "The usage-hold record is cleared, but the daemon keeps new worker spawns blocked until it restarts.",
  };
}
