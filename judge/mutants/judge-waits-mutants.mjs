// Mutants for card 622f3886: the waits behind an exactly-once read and an absence read.
// PREDICTIONS (written before any run):
//   m7161 the recycled manager's continuation is queued to the successor a second time: the exactly-once count reads 2.
//   m7162 an install that holds a project launches the Platform Lead 4 s after boot instead of never: the absence read behind "a boot with a project present launches nothing" must look longer than 4 s.
//   m7163 is the control (unchanged daemon) for both scenarios.
const KICKOFF = "session-kickoff-once-never-on-resume-and-handoff-on-recycle";
const FIRSTRUN = "db-first-run-launch-needs-an-install-with-no-ordinary-project";
const SPAWN_END = `sessionName: composeRoleSessionName("manager", project.name), // card f9b47cd1: unchanged across recycle\n            });\n        }`;
const HAS_PROJECTS = `if (db.listProjects().length > 0)\n        return { launched: false, reason: "has-projects" };`;

export default [
  { id: "m7161-recycled-manager-continuation-is-queued-twice", file: "sessions/service.js", filter: KICKOFF, find: SPAWN_END, replace: `sessionName: composeRoleSessionName("manager", project.name), // card f9b47cd1: unchanged across recycle\n            });\n            this.pty.enqueueStdin(fresh.id, \`Predecessor's handoff:\\n\\n\${continuationPrompt}\`, "system");\n        }`, what: "the successor of a recycled manager is handed the continuation a second time" },
  { id: "m7162-first-run-launch-on-an-install-with-a-project-comes-late", file: "setup/first-run.js", filter: FIRSTRUN, find: HAS_PROJECTS, replace: `if (db.listProjects().length > 0) {\n        setTimeout(() => { try { sessions.startPlatformLead(resolveHomeLeadAgent(db).id); } catch { /* the mutant's late launch is best-effort */ } }, 4000);\n        return { launched: false, reason: "has-projects" };\n    }`, what: "an install that already holds a project launches the Lead four seconds after the boot step declined" },
  { id: "m7163-control-judge-waits", control: true, file: "index.js", find: "", replace: "", filter: `${KICKOFF},${FIRSTRUN}`, what: "an unchanged daemon, to prove both scenarios are green on it" },
];
