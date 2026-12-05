// fs-git B1 round 9: the latch of a registered repository Y that also names another registered repository F's key, an unregistered ghost Z that claims F's key too, and F's own latch, read at boot in every order.
// Planted state, not a product route: LEGACY-shaped records (a recorded key and a list of keys, no provenance marker) the judge writes into the stopped daemon's home. The daemon's answer is read over GET /internal/merge-quarantine/list, POST /internal/merge-quarantine/clear-by-path and the latch directory.
import fs from "node:fs";
import path from "node:path";
import { clearId, dbg, hashOf, itemOf, keyOf, latchFiles, list, plantAndBoot, qdir, unknownProvenanceRefusal as refusalText } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const ORDERS = ["YZF", "ZYF", "ZFY", "FZY", "YFZ", "FYZ"];
const AGES = ["Y", "F", "Z"];
const UNION = ORDERS.slice(0, 4);
const SEPARATE = ORDERS.slice(4);
const sortedNames = (files) => Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const orderOf = (names, t) => [[t.yName, "Y"], [t.fName, "F"], [t.zName, "Z"]].sort(([a], [b]) => names.indexOf(a) - names.indexOf(b)).map(([, w]) => w).join("");

/** F and Y registered repositories whose latch files sort as `order` says, a ghost file named so it sorts where the order puts Z, and the three records; the `older` one entered 100 s before the others. */
async function triple(c, order, older, files) {
  let f = c.makeRepo();
  let y = c.makeRepo();
  if ((hashOf(keyOf(y)) < hashOf(keyOf(f))) !== (order.indexOf("Y") < order.indexOf("F"))) [f, y] = [y, f];
  for (const r of [f, y]) await c.project(undefined, { repoPath: r });
  const tag = `${order.toLowerCase()}-${older.toLowerCase()}`;
  const [kf, ky] = [keyOf(f), keyOf(y)];
  const ghostDir = fs.mkdtempSync(path.join(path.dirname(f), "judge-r9-ghost-"));
  c._cleanup.push(ghostDir);
  const z = path.join(ghostDir, tag);
  const now = Date.now();
  const at = (who) => now - (older === who ? 100000 : 0);
  const t = { tag, order, older, f, y, z, kf, ky, hf: hashOf(kf), hy: hashOf(ky), leader: { F: f, Y: y, Z: z }[older] };
  t.fName = `${t.hf}.json`;
  t.yName = `${t.hy}.json`;
  t.zName = order[0] === "Z" ? `000000-ghost-${tag}.json` : order[2] === "Z" ? `zzzzzz-ghost-${tag}.json` : `${order[0] === "Y" ? t.hy : t.hf}g-ghost-${tag}.json`;
  files[t.fName] = { repoPath: f, branch: "fb", reason: `F's own genuine quarantine (${tag})`, enteredAt: at("F"), tokens: [`${tag}-f`], resolvedKey: kf, resolvedKeys: [kf] };
  files[t.yName] = { repoPath: y, branch: "yb", reason: `Y's own contamination (${tag})`, enteredAt: at("Y"), tokens: [`${tag}-y`], resolvedKey: ky, resolvedKeys: [ky, kf] };
  files[t.zName] = { repoPath: z, branch: "zb", reason: `Z's manufactured claim on F's key (${tag})`, enteredAt: at("Z"), tokens: [`${tag}-z`], resolvedKey: kf };
  return t;
}

function ghost(id, orders, title, body) {
  return own(id, title, ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const files = {};
    const ts = [];
    for (const order of orders) for (const older of AGES) ts.push(await triple(c, order, older, files));
    let names;
    await plantAndBoot(c, sortedNames(files), { between: () => { names = fs.readdirSync(qdir(c)); } });
    for (const t of ts) c.eq(`(${t.tag}) the three files are in the directory in the intended read order`, orderOf(names, t), t.order);
    const l = await list(c);
    dbg("list", l);
    await body(c, ts, l);
  });
}

/** The refusal text of a bare-id clear when the ghost is named as a contributor of the union (the text the daemon answers for the tags in GHOST_NAMED; the TS test reads none of it). */
const ghostRefusal = (id, leader, ghost, other) => `latch id '${id}' is ambiguous: it is currently armed by '${leader}', but 1 other identity ('${ghost}') also canonically collide with this exact key right now, or had their own raise folded into this union's token set at runtime; and this union's own provenance is incomplete — it may fold together more than one repo's raise from before provenance tracking existed, and this daemon cannot rule that out — a bare id cannot tell which identity you mean to clear, and a refusal naming this id reads IDENTICALLY whichever one you're actually trying to resolve. Nothing was cleared. clear-by-path cannot release this entry — including the listed path's own outstanding unconfirmed-kill quarantine — without also destroying a separately-raised contributor's own quarantine, and cannot address a contributor's own path either — clear each contributor's own quarantine directly FIRST, via the project-resolved POST /internal/merge-quarantine/clear for a project registered AT that contributor's own path, IF one is registered there (this may release everything at once, or only reduce this union's own membership without lifting anything by itself — if the listed path is still reported quarantined afterward, do the next step); if NO project is registered at a contributor's own path, no REST route can reach it that way — this entry's own provenance is also UNKNOWN (it may fold together more than one repo's raise from before provenance tracking existed, so Loom cannot enumerate an exact victim set to confirm anything by) — the only remaining escape is then a manual edit, never a REST call: find ${JSON.stringify([leader])}'s own latch file by its latch id (GET /internal/merge-quarantine/list (every /internal route needs the header \`Authorization: Bearer <contents of <LOOM_HOME>/gateway-loopback.key>\`); it may be named '<id>.json' or 'pending-<id>.json'), confirm the file's own repoPath matches, independently confirm no process is still running under every contributor's own path too, then delete it and restart the daemon; once every contributor is cleared (whichever of these ways actually applied to it), clear-by-path with one of ${JSON.stringify([leader])} releases whatever still remains. Clearing a contributor this way may ALSO release ${JSON.stringify([leader])}'s own, separately-outstanding unconfirmed-kill quarantine in the same step — Loom cannot tell whether it genuinely owns any of its own currently-armed keys — confirm no process is still running under ${JSON.stringify([leader])} too, before clearing any contributor.. 1 other identity ('${ghost}') had their own raise folded into this union's token set at runtime. This entry may also fold together raises from more than one repo from before provenance tracking existed, and clearing lifts all of them — confirm no git/hook process is still running under [] AND under '${other}' (the repo(s) this entry's own recorded key(s) name) before clearing.`;
/** The read order and the entry that entered first (tag order-older) where the daemon names the ghost as a contributor; every other tag of the union orders gets the plain text. Derived: the union keeps the prior entry on an equal enteredAt (`a.enteredAt <= b.enteredAt`), the entries that tie share one `now` per triple, and the loser is named only when it is unresolvable and the winner resolvable (armQuarantineKey). */
const GHOST_NAMED = new Set(["fzy-f", "fzy-y", "zfy-f"]);
const ids = (i) => [...(i?.ids ?? [])].sort();
const itemsOf = (l, t) => [t.f, t.y, t.z].map((p) => itemOf(l, p)).filter(Boolean);

export default [
  ghost("merge-quarantine-boot-unions-two-registered-repositories-and-marks-the-union-unknown-whichever-order-an-unregistered-ghost-claim-is-read-in", UNION, "a registered repository Y whose latch also names the key of a registered repository F, F's own latch and an unregistered ghost Z that claims F's key are read in every order that lets the ghost reach the collision, whichever of the three entered first: F and Y end as one held entry led by the oldest, its provenance is unknown so a bare-id clear of either is refused with the whole text and nothing is lifted", async (c, ts, l) => {
    const before = JSON.stringify(l);
    const filesBefore = latchFiles(c);
    for (const t of ts) {
      const mine = itemsOf(l, t);
      c.eq(`(${t.tag}) F and Y are held by ONE entry led by the oldest repository, carrying both latch ids`, [mine.map((i) => i.repoPath), ids(mine[0])], [[t.leader], [t.hf, t.hy].sort()]);
      const byF = await clearId(c, t.hf);
      const byY = await clearId(c, t.hy);
      for (const [who, r, id, other] of [["F", byF, t.hf, t.ky], ["Y", byY, t.hy, t.kf]]) {
        const want = GHOST_NAMED.has(t.tag) ? ghostRefusal(id, t.leader, t.z, other) : refusalText(id, t.leader, [other]);
        c.eq(`(${t.tag}) a bare-id clear of ${who} is refused with the incomplete-provenance text, ${GHOST_NAMED.has(t.tag) ? "naming the ghost as a contributor" : "without the ghost"}, in full`, [r.status, r.json?.error], [400, want]);
      }
    }
    c.eq("(after the refusals) the list and the latch directory are exactly as they were: nothing was lifted", [JSON.stringify(await list(c)), latchFiles(c)], [before, filesBefore]);
  }),

  ghost("merge-quarantine-boot-keeps-two-registered-repositories-held-apart-when-the-ghost-claim-never-reaches-the-collision", SEPARATE, "when F's own latch is read before the ghost claim, or the ghost is read after both, whichever of the three entered first, Y stays held alone at its own latch id and the key of F stays held at F's own latch id, with no entry carrying both", async (c, ts, l) => {
    for (const t of ts) {
      const mineY = itemsOf(l, t).filter((i) => i.ids.includes(t.hy));
      const mineF = itemsOf(l, t).filter((i) => i.ids.includes(t.hf));
      c.eq(`(${t.tag}) Y is held alone: one entry at its own path with its own latch id only`, [mineY.map((i) => i.repoPath), mineY.map(ids)], [[t.y], [[t.hy]]]);
      c.eq(`(${t.tag}) the key of F is held by one entry carrying F's latch id only`, [mineF.length, mineF.map(ids)], [1, [[t.hf]]]);
    }
  }),
];
