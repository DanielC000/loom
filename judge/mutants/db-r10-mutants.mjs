// Mutants for the DB-protocol B1 mapping round 10 (scenarios/b1-db-r10-*.mjs): each is killed by the scenario(s) of its filter.
const H = "db-platform-home-";
const R = "db-resume-";
const SA = "db-resume-a-wake-aimed-at-a-retired-recycle-successor";
const SB = "db-resume-refuses-a-retired-recycle-successor-to-an-event-trigger-wake-by-the-marker-alone-after";
const SC = "db-resume-lets-a-human-force";
const SD = "db-resume-a-wake-aimed-at-a-recycled-manager";
const SE = "db-resume-a-wake-aimed-at-the-oldest";
const MARKERS = "projects/reserved-home-markers.js";
const SERVICE = "sessions/service.js";
const RETIRED = 'this.db.hasWorkerEventKind(session.id, "recycle_successor_retired")';

const homeMutants = [
  { id: "m2572-the-platform-home-never-reads-its-own-marker", file: "platform/seed.js", filter: H, find: "resolveReservedHomeByMarker(db, PLATFORM_HOME_PROJECT_ID_KEY, SETUP_HOME_PROJECT_ID_KEY, [PLATFORM_PROJECT_NAME],", replace: 'resolveReservedHomeByMarker(db, "platform.unused", SETUP_HOME_PROJECT_ID_KEY, [PLATFORM_PROJECT_NAME],', what: "the platform seeder looks its home up under a marker key nothing writes, so only the name finds it" },
  { id: "m2573-the-platform-home-has-no-name-to-fall-back-on", file: "platform/seed.js", filter: H, find: "SETUP_HOME_PROJECT_ID_KEY, [PLATFORM_PROJECT_NAME], [SETUP_PROJECT_NAME", replace: "SETUP_HOME_PROJECT_ID_KEY, [], [SETUP_PROJECT_NAME", what: "a platform home with a lost, missing or ordinary marker cannot be found by its name" },
  { id: "m2574-a-platform-marker-naming-an-ordinary-project-is-trusted", file: MARKERS, filter: H, find: "if (marked && marked.reserved && !collidesById && !distinctLiveCandidateExists)", replace: "if (marked && !collidesById && !distinctLiveCandidateExists)", what: "a platform marker that names a non-reserved project is accepted as the platform home" },
  { id: "m2597-a-home-marker-is-never-looked-up-so-a-renamed-platform-home-is-seeded-again", file: MARKERS, filter: H, find: "    if (markedId) {\n        const marked = db.getProject(markedId);", replace: "    if (false) {\n        const marked = db.getProject(markedId);", what: "a reserved home is found by its name alone, so a renamed Loom Platform home is seeded again" },
  { id: "m2575-an-archived-platform-home-is-not-found-by-name", file: MARKERS, filter: H, find: "const byName = db.getReservedProjectByNameIncludingArchived(name);", replace: "const byName = db.getReservedProjectByName(name);", what: "a home stored archived and without its marker is invisible to the name fallback, so a live twin is seeded beside it" },
  { id: "m2576-a-home-found-by-name-is-not-stamped-with-the-marker", file: MARKERS, filter: H, find: "db.setMeta(markerKey, byName.id); // backfill/repair", replace: "// backfill/repair", what: "a home found by its name keeps a lost, stale or wrong marker" },
  { id: "m2598-a-marker-naming-the-other-home-is-trusted-though-a-distinct-live-home-exists", file: MARKERS, filter: H, find: "if (marked && marked.reserved && !collidesById && !distinctLiveCandidateExists)", replace: "if (marked && marked.reserved && !collidesById)", what: "a platform marker naming the home called Platform is trusted while the setup marker is unset, although a distinct live Loom Platform home exists" },
  { id: "m2599-a-marker-equal-to-the-other-homes-marker-is-trusted", file: MARKERS, filter: H, find: "if (marked && marked.reserved && !collidesById && !distinctLiveCandidateExists)", replace: "if (marked && marked.reserved && !distinctLiveCandidateExists)", what: "a platform marker holding the id the setup marker also holds is trusted, so the platform route serves the setup home" },
];

const retiredMutants = [
  { id: "m2577-a-resume-ignores-the-retirement-marker", file: SERVICE, filter: `${SB},${SC}`, find: `if (!opts.allowSuperseded && ${RETIRED}) {`, replace: "if (false) {", what: "an automatic resume of a retired recycle successor is not refused" },
  { id: "m2578-the-retirement-refusal-also-needs-the-archive-stamp", file: SERVICE, filter: SB, find: `${RETIRED}) {`, replace: `${RETIRED} && session.archivedAt) {`, what: "the refusal needs an archived row, which a view-only restore clears" },
  { id: "m2579-the-retirement-refusal-also-needs-the-dead-stamp", file: SERVICE, filter: SC, find: `${RETIRED}) {`, replace: `${RETIRED} && session.resumability === "dead") {`, what: "the refusal needs resumability dead, which a human revival heals" },
  { id: "m2580-a-wake-is-never-redirected-to-the-live-holder-of-the-agent", file: SERVICE, filter: SD, find: "if (holder && !isSanctionedHaltedPartner(this.db, target, holder)) {", replace: "if (false) {", what: "a wake aimed at a retired successor is not redirected to the manager that holds its agent" },
  { id: "m2581-a-redirected-wake-leaves-its-trigger-pointed-at-the-old-target", file: SERVICE, filter: SD, find: "this.retargetWakeRows(targetSessionId, holder.id);", replace: "", what: "the event trigger of a redirected wake keeps targeting the retired successor" },
  { id: "m2582-a-human-resume-is-an-automatic-one", file: "gateway/server.js", filter: SC, find: "return await deps.sessions.resume(resumeId, { allowSuperseded: true,", replace: "return await deps.sessions.resume(resumeId, { allowSuperseded: false,", what: "the REST resume of a retired successor does not override the retirement" },
  { id: "m2583-a-human-revival-leaves-the-successor-dead", file: SERVICE, filter: SC, find: 'if (session.resumability === "dead")\n            this.db.setResumability(session.id, "resumable");', replace: "", what: "a revived retired successor keeps resumability dead" },
  { id: "m2584-the-retirement-is-filed-under-another-event-kind", file: SERVICE, filter: SA, find: 'kind: "recycle_successor_retired", detail: { predecessorId: oldId },', replace: 'kind: "recycle_successor_retired_x", detail: { predecessorId: oldId },', what: "the boot retirement of a never-started successor leaves no recycle_successor_retired record" },
  { id: "m2585-an-archived-session-is-refused-by-a-bare-archive-stamp", file: SERVICE, filter: SA, find: `if (!opts.allowSuperseded && ${RETIRED}) {`, replace: `if (!opts.allowSuperseded && (${RETIRED} || session.archivedAt)) {`, what: "an ordinary archived manager is refused by an automatic resume too" },
  { id: "m2586-a-human-override-also-skips-the-second-live-manager-refusal", file: SERVICE, filter: SC, find: 'if (session.role === "manager")\n            this.refuseSecondLiveManagerUnlessHaltedPartner(session);', replace: 'if (session.role === "manager" && !opts.allowSuperseded)\n            this.refuseSecondLiveManagerUnlessHaltedPartner(session);', what: "a human resume of a retired successor is allowed while its predecessor is live" },
  { id: "m2587-a-view-only-restore-keeps-the-archive-stamp", file: SERVICE, filter: SB, find: 'if (s.resumability === "dead") {\n            this.db.restoreSession(sessionId);', replace: 'if (s.resumability === "dead") {', what: "restoring a dead archived session answers restored but leaves it archived" },
  { id: "m2588-a-view-only-restore-heals-the-dead-stamp", file: SERVICE, filter: SB, find: 'if (s.resumability === "dead") {\n            this.db.restoreSession(sessionId);', replace: 'if (s.resumability === "dead") {\n            this.db.restoreSession(sessionId);\n            this.db.setResumability(sessionId, "resumable");', what: "a view-only restore of a retired successor also marks it resumable" },
  { id: "m2589-a-resume-leaves-the-session-archived", file: SERVICE, filter: SC, find: "this.db.restoreSession(session.id);", replace: "", what: "a resumed archived session keeps its archive stamp" },
  { id: "m2590-a-refused-spawn-is-not-redirected-to-the-live-manager", file: "orchestration/event-triggers.js", filter: "db-spawn-", find: "if (!(e instanceof SecondLiveManagerError))\n                throw e;", replace: "throw e;", what: "a spawn-mode trigger refused for a second manager drops its events instead of sending them to the live one" },
  { id: "m2591-a-redirected-spawn-records-no-redirect", file: "orchestration/event-triggers.js", filter: "db-spawn-", find: 'kind: "spawn_target_redirected",', replace: 'kind: "spawn_target_redirected_x",', what: "the redirect of a refused spawn leaves no spawn_target_redirected record" },
  { id: "m2592-a-redirected-spawn-is-not-delivered-to-the-live-manager", file: "orchestration/event-triggers.js", filter: "db-spawn-", find: 'this.deps.enqueueDurableNudge(holderSessionId, role, block, null, { kind: "agent" });', replace: "", what: "the events of a redirected spawn are filed as fired but never reach the live manager" },
  { id: "m2594-a-wake-aimed-at-the-oldest-manager-is-not-redirected", file: SERVICE, filter: SE, find: "if (holder && !isSanctionedHaltedPartner(this.db, target, holder)) {", replace: "if (false) {", what: "a wake aimed at the oldest of two recycled managers is not redirected to the newest" },
  { id: "m2595-a-wake-aimed-at-the-oldest-manager-leaves-its-trigger-there", file: SERVICE, filter: SE, find: "this.retargetWakeRows(targetSessionId, holder.id);", replace: "", what: "the trigger aimed at the oldest manager keeps its stale target after the redirect" },
  { id: "m2596-a-wake-aimed-at-a-retired-successor-is-not-redirected", file: SERVICE, filter: SA, find: "if (holder && !isSanctionedHaltedPartner(this.db, target, holder)) {", replace: "if (false) {", what: "a wake aimed at a retired recycle successor is not redirected to its live predecessor" },
  { id: "m2593-a-spawn-of-an-agent-with-a-live-manager-starts-a-second-manager", file: SERVICE, filter: "db-spawn-", find: 'if (role === "manager")\n            this.refuseSecondLiveManager(agentId);', replace: "", what: "a fresh start of a manager-profile agent is not refused while the agent holds a live manager" },
];

export default [
  { id: "m2570-control-identity-db-r10-scenarios", control: true, file: "index.js", find: "", replace: "", filter: `${H},${R},db-spawn-`, what: "no change; the round 10 scenarios must stay green" },
  ...homeMutants,
  ...retiredMutants,
];
