// Card eae46e99 (TS 70b6470b): `orchestration.kickoffPlanFile` across the three config writers. The human REST PATCH and the elevated Lead's
// project_configure set, validate and clear it; an agent surface (the setup operator's project_configure) refuses it as an unrecognised key and leaves the
// stored config alone. The block that key makes a daemon read into a prompt is not observable here: no route or tool shows a kickoff text.
import { S } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const patchConfig = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const configOf = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;
const planOf = async (c, p) => (await configOf(c, p))?.orchestration?.kickoffPlanFile;
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  S("config-current-plan-file-is-set-validated-and-cleared-by-the-human", "orchestration.kickoffPlanFile: the human PATCH sets a repo-relative path, refuses a bad one naming the key and clears it with an empty string", ["PATCH /api/projects/:id/config", "orchestration.kickoffPlanFile"], async (c) => {
    const p = await c.project();
    const set = await patchConfig(c, p, { config: { orchestration: { kickoffPlanFile: "docs/PLAN.md" } } });
    c.status("the human PATCH sets a repo-relative path", set, 200);
    c.eq("and it is stored as given", await planOf(c, p), "docs/PLAN.md");

    for (const [path, words] of [["../outside.md", "`..` segment"], ["/etc/passwd", "repo-relative"], [".git/config", ".git directory"], ["a]b", "`]`"]]) {
      const bad = await patchConfig(c, p, { config: { orchestration: { kickoffPlanFile: path } } });
      c.check(`the human PATCH refuses ${JSON.stringify(path)} naming the key and the rule`, bad.status >= 400 && JSON.stringify(bad.json).includes("kickoffPlanFile") && JSON.stringify(bad.json).includes(words), `${bad.status} ${JSON.stringify(bad.json).slice(0, 300)}`);
    }
    c.eq("a refused write left the stored path alone", await planOf(c, p), "docs/PLAN.md");

    const clear = await patchConfig(c, p, { config: { orchestration: { kickoffPlanFile: "" } } });
    c.status("the human clears it with an empty string", clear, 200);
    c.check("and nothing is stored but an empty path", ((await planOf(c, p)) ?? "") === "", JSON.stringify(await planOf(c, p)));
  }),

  S("config-current-plan-file-is-set-validated-and-cleared-by-the-lead-and-refused-to-an-agent", "orchestration.kickoffPlanFile: the elevated Lead's project_configure sets, refuses a bad path and clears it; the setup operator's project_configure refuses it as an unrecognised key", ["project_configure (platform)", "project_configure (setup)", "orchestration.kickoffPlanFile"], async (c) => {
    const L = await lead(c);
    const q = await c.project();
    const leadSet = await L.call("project_configure", { projectId: q.id, config: { orchestration: { kickoffPlanFile: "notes/today.md" } } });
    c.check("the elevated Lead sets it", !errOf(leadSet) && leadSet.ok === true, JSON.stringify(leadSet).slice(0, 300));
    c.eq("and it is stored", await planOf(c, q), "notes/today.md");
    const leadBad = await L.call("project_configure", { projectId: q.id, config: { orchestration: { kickoffPlanFile: "../up.md" } } });
    c.check("the Lead's write of a bad path is refused naming the key", errOf(leadBad).includes("kickoffPlanFile"), JSON.stringify(leadBad).slice(0, 300));
    c.eq("and the stored path is unchanged", await planOf(c, q), "notes/today.md");
    const leadClear = await L.call("project_configure", { projectId: q.id, config: { orchestration: { kickoffPlanFile: "" } } });
    c.check("the Lead clears it with an empty string", !errOf(leadClear) && ((await planOf(c, q)) ?? "") === "", JSON.stringify(leadClear).slice(0, 300));

    const A = await setup(c);
    const r = await c.project();
    await patchConfig(c, r, { config: { orchestration: { kickoffPlanFile: "docs/PLAN.md" } } });
    const before = JSON.stringify(await configOf(c, r));
    for (const value of ["docs/OTHER.md", ""]) {
      const agent = await A.call("project_configure", { projectId: r.id, config: { orchestration: { kickoffPlanFile: value } } });
      c.check(`the setup operator's write of ${JSON.stringify(value)} is refused as an unrecognised key`, /Unrecognized key/.test(errOf(agent)) && errOf(agent).includes("kickoffPlanFile"), JSON.stringify(agent).slice(0, 300));
    }
    c.eq("and the stored config is unchanged", JSON.stringify(await configOf(c, r)), before);
  }),
];
