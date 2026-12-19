// Seeded state-machine sequences over the task board: create, lane moves, priority, title/body writes with version checks,
// holds (agent and owner), deferrals, and blockedBy edges (cycles refused). A pure model predicts every accepted write and
// every refusal; after each command the daemon's records, the board listing and the stored dependency graph are checked.
// The driver runs 40 commands and keeps going (up to 80) until every command kind below has run; seeds 101-104 are simply the first four.
import { waitFor } from "../lib/client.mjs";
import { bootsOfSession } from "../lib/engine-events.mjs";
import { Run, rng, seedsFor } from "../lib/sequence.mjs";
import { S } from "../lib/runner.mjs";

const SEEDS = [101, 102, 103, 104];
const STEPS = 40;
const LANES = ["inbox", "backlog", "todo", "in_progress", "waiting", "review", "done"];
const MAX_TASKS = 7;
const KINDS = ["create", "move", "priority", "title", "title-conflict", "append", "hold-agent", "hold-owner", "unhold-agent", "unhold-denied", "unhold-owner", "defer", "defer-until", "defer-refused", "release", "blockers", "blockers-cycle", "unknown-lane"];

const refused = (r) => r.isError || !!r.data?.error || !!r.data?.conflict;
const reaches = (edges, from, to) => {
  const seen = new Set();
  const stack = [...(edges.get(from) ?? [])];
  while (stack.length) {
    const n = stack.pop();
    if (n === to) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(edges.get(n) ?? []));
  }
  return false;
};

async function board(seed, c) {
  const run = new Run(c, "seq-board-state-machine", "board", seed);
  const g = rng(seed);
  const p = await c.project();
  const sess = await c.session((await c.agent(p.id)).id);
  const m = c.mcp(sess);
  await m.init();
  const model = new Map();
  const order = [];
  let n = 0;
  const prev = new Map();
  const read = async (id) => (await c.api.get(`/api/tasks/${id}`)).json;
  const rest = (id, body) => c.api.post(`/api/tasks/${id}`, body);
  const all = () => order.map((id) => model.get(id));
  const edges = () => new Map(all().map((t) => [t.id, [...t.blockedBy, ...(t.deferredUntil ? [t.deferredUntil] : [])]]));
  const name = (id) => model.get(id).name;
  const untouched = async (t, before, label = "a refused write leaves the record untouched") => run.inv(label, JSON.stringify(await read(t.id)) === JSON.stringify(before), "record changed");
  const heldBy = (who) => all().filter((t) => t.held && t.heldBy === who);
  /** Pairs (t, u), t != u, where adding the edge t -> u would close a cycle. */
  const cyclePairs = () => {
    const e = edges();
    return all().flatMap((t) => all().filter((u) => u.id !== t.id && reaches(e, u.id, t.id)).map((u) => [t, u]));
  };
  /** A blocker set for t that closes no cycle. */
  const safeBlockers = (t) => {
    const e = edges();
    const ok = all().filter((u) => u.id !== t.id && !reaches(e, u.id, t.id));
    return g.chance(0.2) ? [] : [...new Set(Array.from({ length: 1 + g.int(2) }, () => g.pick(ok.length ? ok : [t])).filter((u) => u.id !== t.id))].map((u) => u.id);
  };

  const create = async () => {
    const blockers = g.chance(0.4) && order.length ? [g.pick(order)] : [];
    const title = `feat(judge): t${++n}`;
    const viaMcp = g.chance(0.5);
    run.step(`${title} blockedBy[${blockers.map(name)}] via ${viaMcp ? "mcp" : "rest"}`);
    const r = viaMcp ? (await m.call("tasks_create", { title, blockedBy: blockers })).data : (await c.api.post(`/api/projects/${p.id}/tasks`, { title, blockedBy: blockers })).json;
    run.inv("a create answers with an id", typeof r?.id === "string", r);
    if (typeof r?.id !== "string") return;
    const row = await read(r.id);
    model.set(r.id, { id: r.id, name: `t${n}`, title, version: 1, columnKey: "backlog", priority: "p2", held: false, heldBy: null, deferred: false, deferredUntil: null, blockedBy: blockers, bodyAppends: 0 });
    run.inv("a new card starts in the backlog lane", row.columnKey === "backlog", row.columnKey);
    order.push(r.id);
  };

  const cmds = {
    create: { w: 3, when: () => order.length < MAX_TASKS, run: create },
    move: {
      w: 5, when: () => order.length > 0,
      run: async () => {
        const t = model.get(g.pick(order));
        const col = g.pick(LANES);
        const viaMcp = g.chance(0.5);
        run.step(`${t.name} -> ${col} via ${viaMcp ? "mcp" : "rest"}`);
        const r = viaMcp ? await m.call("tasks_update", { id: t.id, columnKey: col }) : await rest(t.id, { columnKey: col });
        run.inv("a lane move to a real lane is accepted", viaMcp ? !refused(r) : r.status === 200, r.data ?? r.text);
        t.columnKey = col;
      },
    },
    priority: {
      w: 2, when: () => order.length > 0,
      run: async () => {
        const t = model.get(g.pick(order));
        const pr = g.pick(["p0", "p1", "p2", "p3"]);
        run.step(`${t.name} = ${pr}`);
        const r = await m.call("tasks_update", { id: t.id, priority: pr });
        run.inv("a priority patch is accepted without a baseVersion", !refused(r), r.data);
        t.priority = pr;
      },
    },
    title: {
      w: 2, when: () => order.length > 0,
      run: async () => {
        const t = model.get(g.pick(order));
        const title = `feat(judge): ${t.name}-v${t.version + 1}`;
        run.step(`${t.name} with the current baseVersion ${t.version}`);
        const r = await m.call("tasks_update", { id: t.id, title, baseVersion: t.version });
        run.inv("a title write with the current baseVersion lands and bumps the version by one", !refused(r) && r.data.version === t.version + 1, r.data);
        t.title = title;
        t.version += 1;
      },
    },
    "title-conflict": {
      w: 2, when: () => order.length > 0,
      run: async () => {
        const t = model.get(g.pick(order));
        const variant = g.pick(["stale", "omitted"]);
        run.step(`${t.name} with a ${variant} baseVersion`);
        const before = await read(t.id);
        const args = { id: t.id, title: `feat(judge): ${t.name}-bad` };
        if (variant === "stale") args.baseVersion = Math.max(0, t.version - 1);
        const r = await m.call("tasks_update", args);
        run.inv("a title write with a stale or missing baseVersion is a conflict", r.data?.conflict === true, r.data);
        await untouched(t, before);
      },
    },
    append: {
      w: 2, when: () => order.length > 0,
      run: async () => {
        const t = model.get(g.pick(order));
        run.step(t.name);
        const r = await m.call("tasks_update", { id: t.id, appendBody: `note ${++t.bodyAppends}` });
        run.inv("appendBody is accepted without a baseVersion and bumps the version by one", !refused(r) && r.data.version === t.version + 1, r.data);
        t.version += 1;
      },
    },
    "hold-agent": {
      w: 1, when: () => all().some((t) => !t.held),
      run: async () => {
        const t = g.pick(all().filter((x) => !x.held));
        run.step(t.name);
        const r = await m.call("tasks_update", { id: t.id, held: true });
        run.inv("an agent may hold a free card", !refused(r), r.data);
        t.held = true; t.heldBy = "agent";
      },
    },
    "hold-owner": {
      w: 1, when: () => all().some((t) => !t.held),
      run: async () => {
        const t = g.pick(all().filter((x) => !x.held));
        run.step(t.name);
        run.inv("the owner may hold a free card over REST", (await rest(t.id, { held: true })).status === 200, "status");
        t.held = true; t.heldBy = "human";
      },
    },
    "unhold-agent": {
      w: 2, when: () => heldBy("agent").length > 0,
      run: async () => {
        const t = g.pick(heldBy("agent"));
        run.step(`${t.name} (held by the agent)`);
        const r = await m.call("tasks_update", { id: t.id, held: false });
        run.inv("an agent may release its own hold", !refused(r), r.data);
        t.held = false; t.heldBy = null;
      },
    },
    "unhold-denied": {
      w: 2, when: () => heldBy("human").length > 0,
      run: async () => {
        const t = g.pick(heldBy("human"));
        run.step(`${t.name} (held by the owner)`);
        const before = await read(t.id);
        const r = await m.call("tasks_update", { id: t.id, held: false });
        run.inv("an agent cannot clear an owner-set hold", refused(r) && /owner/i.test(r.data?.error ?? ""), r.data);
        await untouched(t, before);
      },
    },
    "unhold-owner": {
      w: 1, when: () => all().some((t) => t.held),
      run: async () => {
        const t = g.pick(all().filter((x) => x.held));
        run.step(t.name);
        run.inv("the owner may release any hold over REST", (await rest(t.id, { held: false })).status === 200, "status");
        t.held = false; t.heldBy = null;
      },
    },
    defer: {
      w: 2, when: () => all().some((t) => !t.deferred),
      run: async () => {
        const t = g.pick(all().filter((x) => !x.deferred));
        run.step(`${t.name} with a reason`);
        const r = await m.call("tasks_update", { id: t.id, deferred: true, deferredReason: `wait-${t.name}` });
        run.inv("a deferral with a reason is accepted", !refused(r), r.data);
        t.deferred = true;
      },
    },
    "defer-until": {
      w: 2, when: () => all().some((t) => !t.deferred) && order.length > 1,
      run: async () => {
        const t = g.pick(all().filter((x) => !x.deferred));
        const e = edges();
        const ok = all().filter((u) => u.id !== t.id && !reaches(e, u.id, t.id));
        if (!ok.length) return defer();
        const u = g.pick(ok);
        run.step(`${t.name} until ${u.name}`);
        const r = await m.call("tasks_update", { id: t.id, deferred: true, deferredReason: "until", deferredUntilTaskId: u.id });
        run.inv("a deferral until another card is accepted", !refused(r), r.data);
        t.deferred = true; t.deferredUntil = u.id;
      },
    },
    "defer-refused": {
      w: 2, when: () => all().some((t) => !t.deferred),
      run: async () => {
        const free = all().filter((t) => !t.deferred);
        const pairs = cyclePairs().filter(([t]) => !t.deferred);
        const [t, u] = pairs.length && g.chance(0.6) ? g.pick(pairs) : (() => { const x = g.pick(free); return [x, x]; })();
        run.step(`${t.name} until ${u.name} (${t.id === u.id ? "itself" : "a cycle"})`);
        const before = await read(t.id);
        const r = await m.call("tasks_update", { id: t.id, deferred: true, deferredReason: "until", deferredUntilTaskId: u.id });
        run.inv("a deferral onto itself or into a dependency cycle is refused", refused(r), r.data);
        await untouched(t, before);
      },
    },
    release: {
      w: 2, when: () => all().some((t) => t.deferred),
      run: async () => {
        const t = g.pick(all().filter((x) => x.deferred));
        run.step(t.name);
        const before = await read(t.id);
        const r = await m.call("tasks_update", { id: t.id, deferred: false });
        run.inv("releasing a deferral is accepted", !refused(r), r.data);
        t.deferred = false; t.deferredUntil = null;
        const after = await read(t.id);
        t.version = after.version;
        run.inv("releasing leaves the reason behind as a Previously deferred paragraph", after.deferredReason === null && /Previously deferred/.test(after.body) && after.body.includes(before.deferredReason ?? "\0"), after.body);
      },
    },
    blockers: {
      w: 4, when: () => order.length > 1,
      run: async () => {
        const t = model.get(g.pick(order));
        const list = safeBlockers(t);
        run.step(`${t.name} = [${list.map(name)}]`);
        const r = await rest(t.id, { blockedBy: list });
        run.inv("an acyclic blockedBy write is accepted", r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
        t.blockedBy = list;
      },
    },
    "blockers-cycle": {
      w: 2, when: () => cyclePairs().length > 0,
      run: async () => {
        const [t, u] = g.pick(cyclePairs());
        run.step(`${t.name} = [${u.name}] (closes a cycle)`);
        const before = await read(t.id);
        const r = await rest(t.id, { blockedBy: [u.id] });
        run.inv("a blockedBy edge closing a cycle is refused with 400", r.status === 400, `${r.status} ${r.text.slice(0, 200)}`);
        await untouched(t, before);
      },
    },
    "unknown-lane": {
      w: 1, when: () => order.length > 0,
      run: async () => {
        const t = model.get(g.pick(order));
        run.step(t.name);
        const before = await read(t.id);
        const r = await m.call("tasks_update", { id: t.id, columnKey: "nope" });
        run.inv("an unknown lane is refused and names the real lanes", refused(r) && /unknown column "nope"/.test(r.data?.error ?? "") && (r.data?.error ?? "").includes(`valid: ${LANES.join(", ")}`), r.data);
        await untouched(t, before);
      },
    },
  };
  async function defer() { return cmds.defer.run(); }

  const check = async () => {
    const boardRes = (await c.api.get(`/api/projects/${p.id}/board`)).json;
    run.inv("the board lists every card exactly once", boardRes.tasks.length === model.size && new Set(boardRes.tasks.map((t) => t.id)).size === model.size, boardRes.tasks.map((t) => t.id));
    const stored = new Map();
    for (const t of all()) {
      const r = await read(t.id);
      const live = r.relations.blockedBy.filter((b) => !b.released);
      stored.set(t.id, live.map((b) => b.id));
      run.inv("the card's lane, priority, hold, deferral and title match the model", r.columnKey === t.columnKey && r.priority === t.priority && r.held === t.held && (!t.held || r.heldBy === t.heldBy) && r.deferred === t.deferred && r.deferredUntilTaskId === t.deferredUntil && r.title === t.title, { got: [r.columnKey, r.priority, r.held, r.heldBy, r.deferred, r.deferredUntilTaskId, r.title], want: [t.columnKey, t.priority, t.held, t.heldBy, t.deferred, t.deferredUntil, t.title] });
      const want = [...new Set([...t.blockedBy, ...(t.deferredUntil ? [t.deferredUntil] : [])])];
      run.inv("the live blockedBy set is the declared blockers plus the card a deferral waits on", JSON.stringify([...stored.get(t.id)].sort()) === JSON.stringify(want.sort()), { got: stored.get(t.id), want });
      run.inv("a live blocker reads resolved exactly when it sits in the done lane, and a released deferral edge reads resolved", r.relations.blockedBy.every((b) => (b.released ? b.resolved === true : b.resolved === (model.get(b.id).columnKey === "done"))), r.relations.blockedBy);
      run.inv("the card sits in the lane the board listing puts it in", boardRes.tasks.find((x) => x.id === t.id)?.columnKey === r.columnKey, null);
      const old = prev.get(t.id);
      if (old) {
        const changed = old.title !== r.title || old.body !== r.body;
        run.inv("the version never decreases and moves by exactly one when the title or body changed", r.version === old.version + (changed ? 1 : 0), { old: old.version, now: r.version, changed });
      }
      t.version = r.version;
      prev.set(t.id, { version: r.version, title: r.title, body: r.body });
    }
    run.inv("the stored dependency graph has no cycle", [...stored.keys()].every((id) => !reaches(stored, id, id)), [...stored.entries()]);
  };

  run.kind = "create";
  await create();
  await create();
  await check();
  await run.drive(g, cmds, STEPS, check, { cap: 2 * STEPS, boost: 30 });
  run.finish(KINDS, STEPS);
  await c.api.post(`/api/sessions/${sess.id}/stop`, {});
  const pids = () => bootsOfSession(c.fakeEvents(), sess.id).map((e) => e.pid);
  await waitFor(async () => (await c.sessionRow(sess.id))?.processState !== "live" && (await Promise.all(pids().map((pid) => c.engineGone(pid)))).every(Boolean), { what: "every engine of the board session stopped", timeoutMs: 40000 });
}

export default [
  S("seq-board-state-machine", `seeded random board sequences (seeds ${SEEDS.join(",")}, ${STEPS} commands each, every command kind per seed): every accepted and refused write matches the model, versions only move on title/body writes, and the dependency graph stays acyclic`, ["tasks_create", "tasks_update", "POST /api/tasks/:id", "task dependency resolution", "board column layout"], async (c) => {
    for (const seed of seedsFor(SEEDS)) await board(seed, c);
  }),
];
