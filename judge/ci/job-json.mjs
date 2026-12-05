// The job entry a runner received, as one canonical line: provenance.mjs records it and collect.mjs compares it with the entry the request plans.
/** JSON with every object's keys sorted, so two equal entries print the same. */
export const canonicalJson = (value) => JSON.stringify(value, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));

/** The canonical form of the JOB env a run-job.mjs process was given, or "unparseable" / undefined. */
export const receivedJob = (raw) => {
  if (raw === undefined) return undefined;
  try { return canonicalJson(JSON.parse(raw)); } catch { return "unparseable"; }
};
