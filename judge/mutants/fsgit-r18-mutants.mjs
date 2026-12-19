// Mutants for the fs-git B1 mapping round 18 (scenarios/b1-fsgit-r18-*.mjs): each is killed by the scenario(s) of its filter.
const PAST = "boot-resume-doc-snapshot-goes-on-past-a-doc-it-cannot-copy";

const PARKED = "graceful-stop-leaves-the-archive-of-a-parked-worker-that-already-exited";

export default [
  { id: "m4062-the-graceful-stop-snapshots-a-session-that-has-already-exited", file: "sessions/service.js", filter: PARKED, find: "if (s.processState !== \"live\" || !s.engineSessionId)", replace: "if (!s.engineSessionId)", what: "the stop-time snapshot no longer skips a session that is not live, so it refreshes the archive of a parked worker whose process already exited" },
  { id: "m4065-the-boot-snapshot-stops-at-the-first-doc-it-cannot-copy", file: "orchestration/resume-doc-snapshot.js", filter: PAST, find: "outcomes.push(snapshotResumeDoc(docPath, now));", replace: "{ const o = snapshotResumeDoc(docPath, now); outcomes.push(o); if (o.outcome === \"error\") break; }", what: "the boot sweep leaves its project loop at the first resume doc that fails to copy, so the Lead docs of that project and every later project are not snapshotted" },
  { id: "m4066-the-boot-snapshot-skips-every-project-after-a-failed-one", file: "orchestration/resume-doc-snapshot.js", filter: PAST, find: "for (const project of db.listAllProjects()) {", replace: "for (const project of db.listAllProjects()) {\n        if (outcomes.some((o) => o.outcome === \"error\")) break;", what: "once a project's resume doc has failed to copy, the sweep snapshots no project after it, though that project's own Lead docs are still copied" },
  { id: "m4067-a-doc-that-cannot-be-copied-hides-the-lead-docs-after-it", file: "orchestration/resume-doc-snapshot.js", filter: PAST, find: "for (const leadDoc of findPlatformLeadResumeDocs(project.vaultPath)) {", replace: "for (const leadDoc of outcomes.some((o) => o.outcome === \"error\") ? [] : findPlatformLeadResumeDocs(project.vaultPath)) {", what: "once any resume doc has failed to copy, the sweep finds no Lead resume doc, though the projects after it are still snapshotted" },
  { id: "m4068-control-identity-fsgit-r18-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [PAST, PARKED], what: "an unchanged daemon, to prove the round 18 scenarios are green on it" },
];
