import { waitFor } from "./client.mjs";

// Counts the notes a session was given by tag OCCURRENCE. Warning-kind notes queued together reach the engine as ONE turn, so a count of turns that carry a tag
// would pass on a duplicated note; each returned string runs from one tag to the next tag of the same kind (or the end of the turn).
export const notesOf = (prompts, tag) => prompts.flatMap((t) => t.split(tag).slice(1).map((s) => tag + s));

/** The never-started notices a manager was given for worker `id`, each as the age in seconds its own text reports since the pty last started; NaN when a notice carries no such age, so a comparison on it fails instead of passing by omission. */
export const neverStartedAges = (prompts, id) => notesOf(prompts, "[loom:worker-spawn-broken]")
  .filter((n) => n.includes(id) && n.includes("went idle WITHOUT ever starting a turn"))
  .map((n) => Number(/\(~(\d+)s since this pty last/.exec(n)?.[1] ?? NaN));

/** How many broken-spawn notices naming worker `id` the manager was given, counted by tag occurrence (a coalesced turn carrying two counts two); any wording of the notice counts. */
export const brokenSpawnNoticeCount = (prompts, id) => notesOf(prompts, "[loom:worker-spawn-broken]").filter((n) => n.includes(id)).length;

/** How many times `text` occurs across the turns: two same-sender messages queued behind a busy session reach it as ONE turn, so counting turns that carry the text would pass on a duplicate. */
export const occurrencesOf = (prompts, text) => prompts.reduce((n, t) => n + t.split(text).length - 1, 0);

/** Types a marker into the session and waits until the engine has it: a note queued before the call has been delivered by then, so a later count cannot miss a second copy still in flight. */
export async function afterQueued(c, id) {
  const mark = c.uniq("BARRIER").toUpperCase();
  c.status("(setup) a marker is typed into the session behind whatever is queued", await c.api.post(`/api/sessions/${id}/input`, { text: mark }), 200);
  await waitFor(() => c.promptsOf(id).some((t) => t.includes(mark)), { what: `the marker reaching ${id}`, timeoutMs: 40000 });
}
