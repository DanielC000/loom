// B1 DB round 5, the dev flag at first boot (TS test platform-dev-flag): which profiles and which dev home a daemon seeds with LOOM_DEV unset and set, and that a second boot adds nothing.
import { own } from "../lib/runner.mjs";

const CORE = ["Orchestrator", "Planning & Triage", "Dev", "Bugfix", "QA Tester", "Web Designer", "Content Strategy", "Setup Assistant"];
const profiles = async (c) => (await c.api.get("/api/profiles")).json;
const home = async (c) => (await c.api.get("/api/platform/home")).json;
const has = (list, wanted) => wanted.map((x) => list.includes(x));

export default [
  own("db-first-boot-without-the-dev-flag-seeds-the-platform-lead-profile-but-no-platform-home-or-auditor", "a daemon booted with LOOM_DEV unset seeds every core profile and the platform-lead profile with role platform, does not seed the Platform-audit profile and has no dev Loom Platform home, and a second boot changes none of that", ["GET /api/profiles", "GET /api/platform/home"], async (c) => {
    const check = async (label) => {
      const ps = await profiles(c);
      const n = ps.map((p) => p.name);
      c.eq(`${label}: every core profile and the platform-lead profile are seeded`, has(n, [...CORE, "Platform-lead"]), [...CORE, "Platform-lead"].map(() => true));
      c.eq(`${label}: the platform-lead profile has role platform`, ps.find((p) => p.name === "Platform-lead")?.role, "platform");
      c.eq(`${label}: the Platform-audit profile is not seeded`, n.includes("Platform-audit"), false);
      const h = await home(c);
      c.eq(`${label}: there is no dev home and no dev agent`, [h.project, h.agents], [null, []]);
    };
    await check("first boot");
    const before = (await profiles(c)).length;
    await c.daemon.restart();
    await check("second boot");
    c.eq("a second boot adds no profile", (await profiles(c)).length, before);
  }, { own: true }),

  own("db-first-boot-with-the-dev-flag-seeds-the-platform-home-and-auditor-once", "a daemon booted with LOOM_DEV=1 seeds the core profiles, the platform-lead and Platform-audit profiles and a reserved Loom Platform home holding exactly the Platform Lead and Platform Auditor agents, and a second boot adds no profile and keeps the same home and agents", ["GET /api/profiles", "GET /api/platform/home"], async (c) => {
    const check = async (label) => {
      const n = (await profiles(c)).map((p) => p.name);
      c.eq(`${label}: the core profiles, platform-lead and Platform-audit are seeded`, has(n, [...CORE, "Platform-lead", "Platform-audit"]), [...CORE, "Platform-lead", "Platform-audit"].map(() => true));
      const h = await home(c);
      c.eq(`${label}: the dev home is the reserved Loom Platform project and holds exactly the two platform agents`, [h.project?.name, h.project?.reserved, h.agents.map((a) => a.name).sort()], ["Loom Platform", true, ["Platform Auditor", "Platform Lead"]]);
      return { projectId: h.project?.id, agents: h.agents.map((a) => a.id).sort() };
    };
    const first = await check("first boot");
    const before = (await profiles(c)).length;
    await c.daemon.restart();
    const second = await check("second boot");
    c.eq("a second boot adds no profile and keeps the same home and agents", [(await profiles(c)).length, second], [before, first]);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
