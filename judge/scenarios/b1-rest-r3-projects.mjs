// B1 REST round 3, project create validation and the board's done window (TS tests project-create-config-validation, board-done-window).
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default [
  S("rest-project-create-validates-config-and-normalises-what-it-stores", "POST /api/projects and POST /api/setup/project-init validate a config field like a config PATCH: a dotted sessionEnv key, CLAUDE_CONFIG_DIR and an unknown top-level key are each a 400 with an invalid config: prefix naming the cause that creates nothing, a create without config stores an empty config, and a valid config is stored with obsidian.path tilde-expanded and an emptied codescape block pruned", ["POST /api/projects", "POST /api/setup/project-init"], async (c) => {
    const count = async () => (await c.api.get("/api/projects")).json.length;
    const vault = (tag) => { const d = tempDir(`ljv-${tag}-`); c._cleanup.push(d); return d; };
    const cases = [
      ["dotted sessionEnv key", { sessionEnv: { "a.b": "y" } }, (e) => /dot-path/i.test(e) && e.includes('"a.b"')],
      ["CLAUDE_CONFIG_DIR sessionEnv key", { sessionEnv: { CLAUDE_CONFIG_DIR: "/elsewhere" } }, (e) => e.includes("CLAUDE_CONFIG_DIR")],
      ["unknown config key", { bogusField: 1 }, (e) => e.includes("bogusField")],
    ];
    const sweeps = [["projects", (name, config) => c.api.post("/api/projects", { name, vaultPath: vault("p"), config })], ["init", (name, config) => c.api.post("/api/setup/project-init", { name, kind: "vault", config })]];
    for (const [route, create] of sweeps) {
      const seen = [];
      for (const [label, config, names] of cases) {
        const before = await count();
        const r = await create(c.uniq(`bad-${route}`), config);
        const err = typeof r.json?.error === "string" ? r.json.error : "";
        seen.push([label, r.status, err.startsWith("invalid config: "), names(err), (await count()) === before]);
      }
      c.eq(`(${route}) each invalid config is a 400 with the prefix, names its cause and creates nothing`, seen, cases.map(([l]) => [l, 400, true, true, true]));
      const none = await create(c.uniq(`noconfig-${route}`), undefined);
      c.eq(`(${route}) a create with no config answers 201`, none.status, 201);
      const configOf = async (id) => (await c.api.get("/api/projects")).json.find((x) => x.id === id)?.config;
      c.eq(`(${route}) and stores an empty config`, await configOf(none.json.id), {});
      const ok = await create(c.uniq(`norm-${route}`), { obsidian: { path: "~/my-config-dir" }, codescape: {} });
      c.eq(`(${route}) a valid config answers 201`, ok.status, 201);
      const stored = await configOf(ok.json.id);
      c.eq(`(${route}) obsidian.path is stored tilde-expanded against the daemon's home and the emptied codescape block is pruned`, [stored?.obsidian?.path, stored?.codescape], [path.join(c.daemon.sandboxHome, "my-config-dir"), undefined]);
    }
  }),

  S("rest-board-done-window-trims-only-the-terminal-lane-and-fails-open", "GET /api/projects/:id/board with ?doneLimit=N ships the N most recently done cards of the terminal-role lane (whatever its key) newest first with the lane's true doneTotal and the limit echoed, leaves every other lane whole, a limit past the lane returns it all and 0 is a real empty window, a fraction floors, a malformed limit answers the exact bytes of the no-parameter board, which carries no window keys, and a parent's child counts ignore the window", ["GET /api/projects/:id/board", "POST /api/projects/:id/tasks"], async (c) => {
    const p = await c.project();
    const mk = async (project, title, columnKey, extra = {}) => { await sleep(4); const r = await c.api.post(`/api/projects/${project.id}/tasks`, { title, columnKey, ...extra }); if (r.status !== 201) throw new Error(`task create ${r.status}: ${r.text}`); return r.json; };
    const parent = await mk(p, "parent", "todo");
    const done = [];
    for (let i = 0; i < 12; i++) done.push(await mk(p, `d${i}`, "done", i < 2 ? { parentId: parent.id } : {}));
    const live = [];
    for (let i = 0; i < 4; i++) live.push(await mk(p, `l${i}`, "in_progress", i === 0 ? { parentId: parent.id } : {}));
    const board = async (q = "") => (await c.api.get(`/api/projects/${p.id}/board${q}`));
    const titles = (b, col) => b.json.tasks.filter((t) => t.columnKey === col).map((t) => t.title);
    const dflt = await board();
    c.eq("the no-parameter board ships all twelve done cards and no window keys", [titles(dflt, "done").length, "doneTotal" in dflt.json, "doneLimit" in dflt.json], [12, false, false]);
    const win = await board("?doneLimit=5");
    c.eq("a window of 5 ships the five most recently done cards, newest first", titles(win, "done"), ["d11", "d10", "d9", "d8", "d7"]);
    c.eq("every other lane is whole", [titles(win, "in_progress").length, titles(win, "todo").length], [4, 1]);
    c.eq("doneTotal is the lane's true length and doneLimit echoes the window", [win.json.doneTotal, win.json.doneLimit], [12, 5]);
    c.eq("a done row in the window has its body dropped to the hasBody flag", win.json.tasks.filter((t) => t.columnKey === "done").every((t) => !("body" in t) && typeof t.hasBody === "boolean"), true);
    const over = await board("?doneLimit=9999");
    c.eq("a window past the lane's end returns the whole lane with the true total and the limit as sent", [titles(over, "done").length, over.json.doneTotal, over.json.doneLimit], [12, 12, 9999]);
    const zero = await board("?doneLimit=0");
    c.eq("doneLimit=0 is a real empty window", [titles(zero, "done").length, zero.json.doneTotal, zero.json.doneLimit], [0, 12, 0]);
    const bytes = [];
    for (const raw of ["abc", "-1", "", "NaN", "null"]) bytes.push([raw, (await board(`?doneLimit=${raw}`)).text === dflt.text]);
    c.eq("a malformed limit answers the exact bytes of the no-parameter board", bytes, ["abc", "-1", "", "NaN", "null"].map((r) => [r, true]));
    const frac = await board("?doneLimit=3.7");
    c.eq("a fractional limit floors to a window of 3", [titles(frac, "done").length, frac.json.doneLimit], [3, 3]);
    const childRow = (b) => b.json.tasks.find((t) => t.id === parent.id);
    c.eq("the parent's child counts are the same with and without the window although two of its done children fall outside it", [childRow(dflt)?.childCount, childRow(dflt)?.childDone, childRow(win)?.childCount, childRow(win)?.childDone], [3, 2, 3, 2]);

    const r = await c.project(undefined, { config: { kanbanColumns: [{ key: "inbox", label: "Inbox", role: "defaultLanding" }, { key: "done", label: "Done (a decoy, no role)" }, { key: "shipped", label: "Shipped", role: "terminal" }] } });
    const shipped = [];
    for (let i = 0; i < 7; i++) shipped.push(await mk(r, `s${i}`, "shipped"));
    for (let i = 0; i < 3; i++) await mk(r, `k${i}`, "done");
    const ren = (await c.api.get(`/api/projects/${r.id}/board?doneLimit=2`));
    c.eq("the terminal-role lane is windowed whatever its key, newest first, and its total is reported", [ren.json.tasks.filter((t) => t.columnKey === "shipped").map((t) => t.title), ren.json.doneTotal], [["s6", "s5"], 7]);
    c.eq("the decoy lane literally keyed done is not windowed", ren.json.tasks.filter((t) => t.columnKey === "done").length, 3);
  }),
];
