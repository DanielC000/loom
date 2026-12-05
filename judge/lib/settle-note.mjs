// The value of a merge op whose MCP call went pending, rebuilt from what the daemon records about THAT op: the settled gate status and the manager's settle note for its op id.
// Nothing here calls the daemon. A field the note does not carry is not guessed: reading it throws, naming the helper that returns the full result.
const SOLO_MERGED_TAGS = ["merge-done", "already-merged"];
const SOLO_TAGS = [...SOLO_MERGED_TAGS, "merge-failed", "merge-rejected", "merge-unknown", "merge-cancelled", "merge-superseded"];
const BATCH_TAGS = ["merge-batch-done", "merge-batch-failed", "merge-batch-unknown", "merge-batch-cancelled", "merge-batch-watermark-unreadable", "merge-batch-head-moved", "merge-batch-diverted", "merge-batch-unverified", "merge-batch-trust-refusal"];

const BATCH_FLAGS = { watermarkUnreadable: "merge-batch-watermark-unreadable", batchHeadMoved: "merge-batch-head-moved", branchDiverted: "merge-batch-diverted", unverified: "merge-batch-unverified", canonicalTrustRefusal: "merge-batch-trust-refusal", cancelled: "merge-batch-cancelled" };

const tagOf = (text) => /^\[loom:([a-z-]+)\]/.exec(text)?.[1];

// Warning-kind notes queued together reach the engine as ONE turn, joined by the daemon's DRAIN_SEPARATOR (pty/host.ts), so a turn is cut into its notes before any tag or op id is read.
const NOTE_RULE = /\n*─{8}\n*/;
export const noteSegments = (prompts) => prompts.flatMap((p) => p.split(NOTE_RULE));

/** The manager's settle note for `opId` whose tag is one of `tags` (the first such note), or undefined: tag and op id are both read inside ONE note. */
export function noteForOp(prompts, opId, tags) {
  return noteSegments(prompts).find((s) => tags.includes(tagOf(s)) && s.includes(`[op ${opId}]`));
}
export const soloNoteForOp = (prompts, opId) => noteForOp(prompts, opId, SOLO_TAGS);
export const batchNoteForOp = (prompts, opId) => noteForOp(prompts, opId, BATCH_TAGS);

/** The rebuilt value plus what the pending MCP answer itself carried (supersededBy, the identity and main-tip fields, ...), its own `note` under `mcpNote`. */
export function withPendingFields(value, answer) {
  const { status, opId, note, ...rest } = answer;
  // No collision is possible: the rebuilt keys are opId/merged/noteTag/settleNote (solo) and opId/ok/landedCount/landed/fallback/routed/notStarted/noteTag/settleNote/BATCH_FLAGS/reason (batch); a pending answer carries only workerSessionId, the supersededBy/identity/main-tip fields and `note` (kept as mcpNote); status and opId are dropped above.
  for (const [k, v] of Object.entries({ ...rest, ...(note === undefined ? {} : { mcpNote: note }) })) value[k] = v;
  return value;
}

/** A plain value that throws, naming the helper, when a field it does not carry is read. */
export function strictValue(carried, describe, helper, site) {
  return new Proxy(carried, {
    get(target, key) {
      if (typeof key === "symbol" || key in target || ["then", "toJSON", "constructor", "inspect", "asymmetricMatch"].includes(key)) return Reflect.get(target, key);
      if (process.env.JUDGE_PROBE_UNCARRIED) { console.log(`        ! UNCARRIED ${site} ${String(carried.noteTag)} ${key}`); return undefined; }
      throw new Error(`${describe}: this site reads "${key}", which the settle note does not carry; it needs ${helper}`);
    },
    has: (target, key) => key in target,
  });
}

/** worker_merge_confirm: merged is the note's tag; `settleNote` is the whole text (`note` stays free for the pending MCP answer's own note, which `mcpNote` carries). */
export function soloValueOfNote(note, opId, site) {
  const tag = tagOf(note);
  return strictValue({ opId, merged: SOLO_MERGED_TAGS.includes(tag), noteTag: tag, settleNote: note }, `worker_merge_confirm went pending (op ${opId}), settled as ${tag}`, "soloVerdictOfOp (REST, one call that waits by op id)", site);
}

const reasonsOf = (note) => {
  const m = /Per-candidate reasons: (.*)$/s.exec(note);
  if (!m) return [];
  return m[1].split(/; (?=worker [0-9a-f]{8}: )/).filter((s) => /^worker [0-9a-f]{8}: /.test(s)).map((s) => ({ worker8: s.slice(7, 15), reason: s.slice(17) }));
};

/** merge_batch: the landed rows from the done note, the fallback reasons and the routed/NOT-started counts; `ok` is whether anything landed through the batch path. */
export function batchValueOfNote(note, opId, site, workerSessionIds = []) {
  const tag = tagOf(note);
  const row = (carried) => strictValue(carried, `merge_batch op ${opId} row (settled as ${tag})`, "batchResultOfLanded", site);
  const landed = [...note.matchAll(/task (\S+) \(branch ([^,()]+), commit ([0-9a-f]{8})\)/g)].map((m) => row({ taskId: m[1] === "none" ? null : m[1], branch: m[2], sha8: m[3] }));
  const routed = Number(/(\d+) candidate\(s\) routed/.exec(note)?.[1] ?? 0);
  const notStarted = Number(/(\d+) candidate\(s\) NOT started/.exec(note)?.[1] ?? 0);
  const landedCount = tag === "merge-batch-done" ? Number(/landed (\d+) branch/.exec(note)?.[1] ?? landed.length) : 0;
  return strictValue(
    {
      opId, ok: tag === "merge-batch-done", landedCount, landed: tag === "merge-batch-done" ? landed : [],
      fallback: reasonsOf(note).map((r) => row({ workerSessionId: workerSessionIds.find((id) => id.startsWith(r.worker8)) ?? r.worker8, reason: r.reason, ...(notStarted === 0 ? { started: true } : routed === 0 ? { started: false } : {}) })),
      routed, notStarted, noteTag: tag, settleNote: note,
      ...Object.fromEntries(Object.entries(BATCH_FLAGS).map(([flag, flagTag]) => [flag, tag === flagTag])),
      ...(tag === "merge-batch-failed" ? { reason: /landed nothing via the batch path \((.*?)\) — /s.exec(note)?.[1] } : {}),
    },
    `merge_batch went pending (op ${opId}), settled as ${tag}`, "batchResultOfLanded (a second same-op call) or batchVerdictOfOp", site,
  );
}
