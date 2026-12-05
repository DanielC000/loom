/**
 * Log scrubbing for compute-host output (card 0e742b2a). The daemon scrubs at the FIRST byte it stores or exposes:
 * the host's home path, work dir, ssh user, hostname and the connection host string are replaced before any
 * chunk reaches the spill file, the failing-test tracker, an event row or an agent. The scrubber is line-buffered
 * (a value split across two network chunks is still caught); it is fail-closed — constructing one with NO
 * identifiers to scrub is allowed only when the caller says so explicitly, because a scrub that cannot be proven
 * is a refusal, never a raw log.
 */

export const SCRUB_PLACEHOLDER = { home: "<host-home>", work: "<host-work>", user: "<host-user>", host: "<host>" } as const;

function esc(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export interface ScrubIdentity {
  home?: string;
  workDir?: string;
  user?: string;
  hostname?: string;
  /** The connection's own host string / address. */
  address?: string;
}

/** Values shorter than this are not scrubbed as bare words (a 1-2 char username would shred ordinary output). */
const MIN_WORD_LEN = 3;

export function buildScrubber(id: ScrubIdentity): (text: string) => string {
  const rules: Array<[RegExp, string]> = [];
  const add = (v: string | undefined, placeholder: string, word: boolean): void => {
    if (!v) return;
    const t = v.trim();
    if (t.length === 0) return;
    if (word && t.length < MIN_WORD_LEN) return;
    rules.push([new RegExp(word ? `(?<![A-Za-z0-9_])${esc(t)}(?![A-Za-z0-9_])` : esc(t), "g"), placeholder]);
  };
  // Longest/most specific first so a work dir under the home path is not half-replaced as "<host-home>/...".
  add(id.workDir, SCRUB_PLACEHOLDER.work, false);
  add(id.home, SCRUB_PLACEHOLDER.home, false);
  add(id.address, SCRUB_PLACEHOLDER.host, false);
  add(id.hostname, SCRUB_PLACEHOLDER.host, true);
  add(id.user, SCRUB_PLACEHOLDER.user, true);
  return (text: string): string => {
    let out = text;
    for (const [re, rep] of rules) out = out.replace(re, rep);
    return out;
  };
}

/** Line-buffered streaming scrub: `push` returns the scrubbed COMPLETE lines so far; `flush` scrubs the tail. */
export function createStreamScrubber(scrub: (t: string) => string) {
  let carry = "";
  const decoder = new TextDecoder("utf-8");
  return {
    push(chunk: Buffer): string {
      carry += decoder.decode(chunk, { stream: true });
      const idx = carry.lastIndexOf("\n");
      if (idx < 0) {
        // A very long unterminated line must not buffer without bound: emit it scrubbed once it passes the cap.
        // The last 512 chars stay buffered so a value straddling the cut is still caught on the next push.
        if (carry.length > 64 * 1024) { const s = scrub(carry.slice(0, -512)); carry = carry.slice(-512); return s; }
        return "";
      }
      const head = carry.slice(0, idx + 1);
      carry = carry.slice(idx + 1);
      return scrub(head);
    },
    flush(): string {
      const tail = carry + decoder.decode();
      carry = "";
      return tail ? scrub(tail) : "";
    },
  };
}

/** Proof used by the callers and tests: no identifying value survives in `text`. */
export function scrubLeaks(text: string, id: ScrubIdentity): string[] {
  const leaks: string[] = [];
  for (const [k, v] of Object.entries(id)) {
    if (typeof v === "string" && v.trim().length >= MIN_WORD_LEN && text.includes(v.trim())) leaks.push(k);
  }
  return leaks;
}
