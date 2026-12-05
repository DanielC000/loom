// B1 REST round 8, the skill permission-widening disclosure (TS test skill-permission-widening-detector): each fixture of the TS detector table is written as a skill's content over REST and the vectors the GET list and the GET single read report are compared whole, with the key absent for a clean skill. The detector's own functions (the fence and syntax predicates, the regex captures, the truncated-read check) are in-process in the TS test and are not driven.
import { own } from "../lib/runner.mjs";
import CASES from "../lib/skill-widening-cases.mjs";

const ABSENT = "ABSENT";
const BOM = "﻿";
const md = (name, extra, body) => `---\nname: ${name}\ndescription: ${name} desc\n${extra}---\n\n# ${name}\n\n${body}\n`;

export default [
  own("rest-skill-permission-widening-lists-each-hazard-vector-of-a-written-skill-and-omits-the-key-for-a-clean-one", "a skill written over REST carries a permissionWidening array on the list and single reads naming each hazard its content holds, in the detector's order, for every shape of the detector table (an allowed-tools or hooks key, quoted, flow and explicit keys, a misshapen fence, inline and fenced shell, a leading byte-order mark), the key is absent rather than an empty array for a clean skill and for each near miss, the field follows an edit in both directions, and no bundled skill is flagged for its fence", ["POST /api/skills", "PUT /api/skills/:name", "GET /api/skills", "GET /api/skills/:name"], async (c) => {
    const names = new Map(CASES.map(([line]) => [line, `pw-${line}`]));
    const base = (await c.api.get("/api/skills")).json;
    c.eq("(setup) no fixture skill exists before the writes", base.filter((s) => s.name.startsWith("pw-")).length, 0);
    const widening = (row) => ("permissionWidening" in row ? row.permissionWidening : ABSENT);

    const created = [];
    for (const [line, content] of CASES) created.push((await c.api.post("/api/skills", { name: names.get(line), content })).status);
    c.eq("(setup) every fixture is created with a 201", created, CASES.map(() => 201));

    const list = (await c.api.get("/api/skills")).json;
    const single = {};
    for (const [line] of CASES) single[line] = await c.api.get(`/api/skills/${names.get(line)}`);
    for (const [line, content, expected] of CASES) {
      const want = expected.length ? expected : ABSENT;
      const row = list.find((s) => s.name === names.get(line));
      c.eq(`(A) L${line}: the single read answers 200 with the written content and the vectors ${JSON.stringify(expected)}`, [single[line].status, single[line].json.name, single[line].json.content, widening(single[line].json)], [200, names.get(line), content, want]);
      c.eq(`(A) L${line}: the list row carries the same vectors`, widening(row), want);
    }
    c.eq("(A) the fixture table has clean and dirty members of each kind", [CASES.filter((x) => x[2].length === 0).length > 10, CASES.filter((x) => x[2].length > 1).length > 5], [true, true]);

    const clean = single[CASES.find((x) => x[2].length === 0)[0]];
    c.eq("(A) a clean skill's body has no permissionWidening key, not an empty array", "permissionWidening" in clean.json, false);

    const fixtures = list.filter((s) => s.name.startsWith("pw-")).map((s) => s.name).sort();
    c.eq("(B) the list holds exactly the fixture skills among the written names", fixtures, [...names.values()].sort());

    await c.api.post("/api/skills", { name: "pw-edit-clean", content: md("pw-edit-clean", "", "Nothing special here. Run `pnpm build` when you are done.") });
    await c.api.post("/api/skills", { name: "pw-edit-tools", content: md("pw-edit-tools", "allowed-tools: Bash(*)\n", "Ordinary body.") });
    const row = async (n) => (await c.api.get("/api/skills")).json.find((s) => s.name === n);
    c.eq("(B) the clean skill omits the key and the allowed-tools skill carries it", [widening(await row("pw-edit-clean")), widening(await row("pw-edit-tools"))], [ABSENT, ["allowed-tools"]]);
    const put1 = await c.api.put("/api/skills/pw-edit-clean", { content: md("pw-edit-clean", "hooks: {}\n", "Ordinary body.") });
    const put2 = await c.api.put("/api/skills/pw-edit-tools", { content: md("pw-edit-tools", "", "Ordinary body.") });
    c.eq("(B) the writes answer 200 ok", [put1.status, put1.json, put2.status, put2.json], [200, { ok: true }, 200, { ok: true }]);
    c.eq("(B) editing a vector in makes the field appear and editing it out removes the key again, on the list and the single read", [widening(await row("pw-edit-clean")), widening(await row("pw-edit-tools")), widening((await c.api.get("/api/skills/pw-edit-clean")).json), widening((await c.api.get("/api/skills/pw-edit-tools")).json)], [["hooks"], ABSENT, ["hooks"], ABSENT]);

    const hooksBody = "hooks:\n  Stop:\n    - type: command\n      command: node x.js\n";
    await c.api.post("/api/skills", { name: "pw-bom-hooks", content: BOM + md("pw-bom-hooks", hooksBody, "Ordinary body.") });
    await c.api.post("/api/skills", { name: "pw-bom-unrecognized", content: BOM + md("pw-bom-unrecognized", "? weird-key\n: value\n", "Ordinary body.") });
    const bom = [await row("pw-bom-hooks"), await row("pw-bom-unrecognized")];
    const bomOne = [(await c.api.get("/api/skills/pw-bom-hooks")).json, (await c.api.get("/api/skills/pw-bom-unrecognized")).json];
    c.eq("(C) a byte-order-marked hooks skill and unrecognized-syntax skill carry their vectors on the list", bom.map(widening), [["hooks"], ["frontmatter-unrecognized"]]);
    c.eq("(C) and on the single read, the content keeping its mark", [bomOne.map(widening), bomOne.map((b) => b.content.startsWith(BOM))], [[["hooks"], ["frontmatter-unrecognized"]], [true, true]]);

    const missing = await c.api.get("/api/skills/pw-nope");
    c.eq("(C) an unknown skill is a 404 with its message", [missing.status, missing.json], [404, { error: "skill not found" }]);

    const bundled = (await c.api.get("/api/skills")).json.filter((s) => s.bundled);
    const flagged = bundled.filter((s) => (s.permissionWidening ?? []).includes("frontmatter-fence-unrecognized")).map((s) => s.name);
    c.eq("(D) the bundled skills are present in numbers a scan means something over, and none is flagged for its fence", [bundled.length >= 10, flagged], [true, []]);
  }),
];
