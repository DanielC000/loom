// The fake engine's event log, read per engine boot: an OS pid is reused within one daemon's life, so an event belongs to the engine whose boot record is the latest one with that pid before it, never to every boot of that pid.
export const isBootOf = (e, id) => e.ev === "boot" && Object.values(e.mcpServers ?? {}).some((u) => u.includes(id));

/** The boot records of session `id`, oldest first. */
export const bootsOfSession = (events, id) => events.filter((e) => isBootOf(e, id));

/** Every event (its boot records included) that engines booted for session `id` produced, in log order. */
export function eventsOfSession(events, id) {
  const owned = new Map();
  const out = [];
  for (const e of events) {
    if (e.ev === "boot") owned.set(e.pid, isBootOf(e, id));
    if (owned.get(e.pid)) out.push(e);
  }
  return out;
}

/** The events of one engine boot (its own record first), up to the next boot that reused its pid; empty for a boot the log does not hold. */
export function eventsOfBoot(events, boot) {
  const start = boot ? events.findIndex((e) => e.ev === "boot" && e.pid === boot.pid && e.t === boot.t) : -1;
  if (start < 0) return [];
  const out = [];
  for (let i = start; i < events.length; i++) {
    const e = events[i];
    if (i > start && e.ev === "boot" && e.pid === boot.pid) break;
    if (e.pid === boot.pid) out.push(e);
  }
  return out;
}

/** Every byte the engine of `events` (one boot, from `eventsOfBoot`) received on its stdin, joined in arrival order: the fake engine logs it as it arrives, not when its serialized turn chain reaches the line, so a line written into a busy engine shows here during its turn. */
export const rawInputOf = (events) => events.filter((e) => e.ev === "stdin-raw").map((e) => e.chunk).join("");

/** The Enter-terminated lines the engine of `events` was typed, from the joined stdin bytes: how the OS read splits or merges the daemon's writes (text and Enter apart on one host, together on a loaded one) never changes them, and neither does the bracketed-paste wrapper the daemon writes around every line (a Linux pty hands its markers to the engine, a Windows ConPTY may swallow them). */
export const typedLinesOf = (events) => rawInputOf(events).replaceAll(/\x1b\[20[01]~/g, "").split("\r");

/** The index in `events` (one boot, from `eventsOfBoot`) of the stdin chunk holding the first byte of the first whole occurrence of `needle`, which may complete in a later chunk, or -1 when the stdin bytes never hold all of it. */
export function rawArrivalIndex(events, needle) {
  const starts = [];
  let seen = "";
  events.forEach((e, i) => {
    if (e.ev !== "stdin-raw") return;
    starts.push({ i, from: seen.length });
    seen += e.chunk;
  });
  const at = needle ? seen.indexOf(needle) : -1;
  return at < 0 ? -1 : starts.findLast((s) => s.from <= at).i;
}

/** The prompt texts that engines booted for session `id` received, oldest first. */
export const promptsOfSession = (events, id) => eventsOfSession(events, id).filter((e) => e.ev === "prompt").map((e) => e.prompt);

/** True when the first bytes of `needle` reached the engine's stdin before its first `ev` event (`events`: one boot, from `eventsOfBoot`). */
export function arrivedBefore(events, needle, ev) {
  const at = rawArrivalIndex(events, needle);
  const to = events.findIndex((e) => e.ev === ev);
  return at >= 0 && to >= 0 && at < to;
}

/** How many bare ESC bytes the engine received (`events`: one boot). An ESC is bare unless a "[" follows it: in its own chunk, or, for a chunk-final ESC that shares its chunk with other bytes, at the start of the next chunk (a split key sequence). An ESC alone in its chunk is the daemon's own write and stays bare even when the next chunk is a text opening with "[". The next text opens with "[loom:" on Windows (ConPTY drops the paste marker); on Linux the next chunk opens with ESC (the separate paste-start write). */
export function bareEscapes(events) {
  const chunks = events.filter((e) => e.ev === "stdin-raw").map((e) => e.chunk);
  let n = 0;
  chunks.forEach((chunk, i) => {
    for (let p = chunk.indexOf("\x1b"); p >= 0; p = chunk.indexOf("\x1b", p + 1)) {
      const next = p + 1 < chunk.length ? chunk[p + 1] : chunk.length === 1 ? undefined : chunks[i + 1]?.[0];
      if (next !== "[") n++;
    }
  });
  return n;
}

/** True while the engine is inside a FAKE:SLEEP turn: its last `sleep-start` has no `sleep-end` after it (`events`: one boot, from `eventsOfBoot`). The engine's own log anchors this, so a held-message check can name a precondition lost to a slow host instead of reading a daemon flag. */
export function sleeping(events) {
  const at = events.findLastIndex((e) => e.ev === "sleep-start");
  return at >= 0 && !events.slice(at).some((e) => e.ev === "sleep-end");
}
