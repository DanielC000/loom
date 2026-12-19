// B1 DB round 1: the projects table and the config history opened in place after older releases (TS tests no-gate-by-design-migration, deny-globs-migration, vault-only-migration,
// repos-registry-migration, reference-repos-migration, session-env-history-purge-migration, alertwebhook-history-purge-migration). Pre-migration shape = the daemon's own schema minus
// the migrated columns, or history rows written the way an older release wrote them; the judge writes them into its own DB (lib/legacy-db.mjs).
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { dropColumns, downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const P = async (c, id) => (await c.api.get("/api/projects")).json.find((x) => x.id === id);
const dirOf = (c) => c.makeRepo();

export default [
  S("db-legacy-projects-columns-migrate-in-place", "a projects table without no_gate_by_design, deny_globs, repos, reference_repos and vault_only opens in place: defaults backfill, vault_only is derived once from equal repo and vault paths and then left alone, everything else survives", ["GET /api/projects"], async (c) => {
    const equal = await c.project(c.uniq("eq"));
    const split = await c.project(c.uniq("sp"));
    const bare = await c.project(c.uniq("bare"));
    const shared = dirOf(c);
    const notes = dirOf(c);
    const cfg = JSON.stringify({ orchestration: { maxConcurrentGates: 3 } });
    await downgradeAndBoot(c, (db) => {
      const set = db.prepare("UPDATE projects SET repo_path = ?, vault_path = ?, config_json = ?, no_gate_by_design = 1, deny_globs = '[\"x/**\"]', reference_repos = '[\"/ref/one\"]', repos = '[{\"key\":\"k\",\"path\":\"/p\"}]', vault_only = 1 WHERE id = ?");
      set.run(shared, shared, cfg, equal.id);
      set.run(dirOf(c), notes, "{}", split.id);
      set.run(dirOf(c), "", "{}", bare.id);
      dropColumns(db, "projects", ["no_gate_by_design", "deny_globs", "repos", "reference_repos", "vault_only"]);
    });
    const e = await P(c, equal.id);
    const s = await P(c, split.id);
    const b = await P(c, bare.id);
    c.check("the migrated rows are all listed", !!e && !!s && !!b, JSON.stringify([!!e, !!s, !!b]));
    c.eq("a row whose repo and vault paths are the same folder is vaultOnly", e.vaultOnly, true);
    c.eq("a row with different paths is not vaultOnly", s.vaultOnly, false);
    c.eq("a row with an empty vault path is not vaultOnly and keeps the empty path", [b.vaultOnly, b.vaultPath], [false, ""]);
    c.eq("the dropped flag and lists read their defaults, not the values they held", [e.noGateByDesign, e.denyGlobs, e.repos, e.referenceRepos], [false, ["mockups/**"], [], []]);
    c.eq("repo and vault paths and the config survive untouched", [e.repoPath, e.vaultPath, e.config, s.vaultPath], [shared, shared, { orchestration: { maxConcurrentGates: 3 } }, notes]);
    c.eq("the reserved flag is untouched", [e.reserved, s.reserved], [false, false]);

    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE projects SET vault_only = 1 WHERE id = ?").run(split.id); });
    const again = await P(c, split.id);
    c.eq("a hand-set vault_only survives the next boot: the backfill ran once and does not re-derive", [again.vaultOnly, (await P(c, equal.id)).vaultOnly], [true, true]);
    const made = await c.project(c.uniq("after"));
    c.eq("a project created after the migration defaults every migrated field", [made.noGateByDesign, made.denyGlobs, made.repos, made.referenceRepos, made.vaultOnly], [false, ["mockups/**"], [], [], false]);
  }),

  S("db-legacy-config-history-masks-cleartext-secrets", "config history rows written before masking existed have their sessionEnv values and alert-webhook url masked in place at boot, in the route and in the stored bytes, siblings and row counts untouched, and a second boot changes nothing", ["GET /api/projects/:id/config/history"], async (c) => {
    const p = await c.project(c.uniq("hist"));
    const KEY = "sk-old-secret-value";
    const KEY2 = "sk-brand-new-rotated-secret";
    const LAST = "sk-final-value-before-delete";
    const HOOK = "https://hooks.example.test/T00000000/B00000000/cleartext-token-1";
    const HOOK2 = "https://hooks.example.test/T00000000/B00000000/cleartext-token-2";
    const dots = (n) => "•".repeat(n);
    const row = (keys, prior, next, at) => ({ id: randomUUID(), keys, prior, next, at });
    const rows = {
      first: row(["sessionEnv"], {}, { sessionEnv: { API_KEY: KEY } }, "2026-02-01T00:00:01.000Z"),
      rotate: row(["sessionEnv", "orchestration"], { sessionEnv: { API_KEY: KEY }, orchestration: { maxConcurrentGates: 1 } }, { sessionEnv: { API_KEY: KEY2 }, orchestration: { maxConcurrentGates: 2 } }, "2026-02-01T00:00:02.000Z"),
      masked: row(["sessionEnv"], {}, { sessionEnv: { TOKEN: dots(20) } }, "2026-02-01T00:00:03.000Z"),
      unrelated: row(["denyGlobs"], { denyGlobs: [] }, { denyGlobs: ["**/*.env"] }, "2026-02-01T00:00:04.000Z"),
      emptied: row(["sessionEnv"], { sessionEnv: { LAST_KEY: LAST } }, { sessionEnv: {} }, "2026-02-01T00:00:05.000Z"),
      hook: row(["orchestration"], {}, { orchestration: { alertWebhook: { url: HOOK, events: ["merge_done"] } } }, "2026-02-01T00:00:06.000Z"),
      hookRotate: row(["orchestration", "sessionEnv"], { orchestration: { gateCommand: "npm test", alertWebhook: { url: HOOK, events: ["merge_done"] } }, sessionEnv: { A: "ab" } }, { orchestration: { gateCommand: "pnpm test", alertWebhook: { url: HOOK2, events: ["merge_rejected"] } }, sessionEnv: { A: "abc" } }, "2026-02-01T00:00:07.000Z"),
      plainOrch: row(["orchestration"], { orchestration: { maxConcurrentGates: 1 } }, { orchestration: { maxConcurrentGates: 2 } }, "2026-02-01T00:00:08.000Z"),
    };
    await downgradeAndBoot(c, (db) => {
      const ins = db.prepare("INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at) VALUES (?,?,?,?,?,?,?)");
      for (const r of Object.values(rows)) ins.run(r.id, p.id, JSON.stringify(r.keys), JSON.stringify(r.prior), JSON.stringify(r.next), "human", r.at);
    });
    const hist = async () => {
      const r = await c.api.get(`/api/projects/${p.id}/config/history`);
      return { status: r.status, raw: r.text, list: r.json?.entries ?? [] };
    };
    const find = (h, r) => h.list.find((x) => x.id === r.id) ?? {};
    const check = async (label, h) => {
      c.eq(`${label}: all eight rows are still there`, h.list.length, 8);
      c.eq(`${label}: a legacy first write has its value masked at the same length and no prior`, [find(h, rows.first).next?.sessionEnv?.API_KEY, find(h, rows.first).prior?.sessionEnv], [dots(KEY.length), undefined]);
      const rot = find(h, rows.rotate);
      c.eq(`${label}: a rotation masks both sides to their own lengths and keeps the neighbouring orchestration`, [rot.prior?.sessionEnv?.API_KEY, rot.next?.sessionEnv?.API_KEY, rot.prior?.orchestration?.maxConcurrentGates, rot.next?.orchestration?.maxConcurrentGates], [dots(KEY.length), dots(KEY2.length), 1, 2]);
      c.eq(`${label}: an already masked value and an unrelated row are unchanged`, [find(h, rows.masked).next?.sessionEnv?.TOKEN, find(h, rows.unrelated).prior?.denyGlobs, find(h, rows.unrelated).next?.denyGlobs], [dots(20), [], ["**/*.env"]]);
      c.eq(`${label}: the value of a deleted last key is masked and the emptied sessionEnv stays an object`, [find(h, rows.emptied).prior?.sessionEnv?.LAST_KEY, find(h, rows.emptied).next?.sessionEnv], [dots(LAST.length), {}]);
      const hk = find(h, rows.hook).next?.orchestration?.alertWebhook;
      c.check(`${label}: the webhook url is masked and its events stay`, typeof hk?.url === "string" && hk.url !== HOOK && !hk.url.includes("cleartext-token") && JSON.stringify(hk.events) === JSON.stringify(["merge_done"]), JSON.stringify(hk));
      const hr = find(h, rows.hookRotate);
      c.check(`${label}: both rotation urls are masked and keep their events and gateCommand`, typeof hr.prior?.orchestration?.alertWebhook?.url === "string" && typeof hr.next?.orchestration?.alertWebhook?.url === "string" && !h.raw.includes("cleartext-token") && hr.prior.orchestration.alertWebhook.events[0] === "merge_done" && hr.next.orchestration.alertWebhook.events[0] === "merge_rejected" && hr.prior.orchestration.gateCommand === "npm test" && hr.next.orchestration.gateCommand === "pnpm test", JSON.stringify(hr).slice(0, 400));
      c.eq(`${label}: the sibling sessionEnv in a webhook row is masked by its own migration`, [hr.prior?.sessionEnv?.A, hr.next?.sessionEnv?.A], [dots(2), dots(3)]);
      c.eq(`${label}: an orchestration row without a webhook is untouched`, [find(h, rows.plainOrch).prior?.orchestration, find(h, rows.plainOrch).next?.orchestration], [{ maxConcurrentGates: 1 }, { maxConcurrentGates: 2 }]);
      c.check(`${label}: no cleartext secret value appears anywhere in the answer`, [KEY, KEY2, LAST, "cleartext-token"].every((s) => !h.raw.includes(s)), "a cleartext value is still served");
    };
    const h1 = await hist();
    c.eq("the history route answers", h1.status, 200);
    await check("first boot", h1);
    // the route also masks at read time, so only the stored bytes can tell a migrated row from an unmigrated one
    const stored = () => {
      const db = openRead(c.daemon.loomHome);
      try {
        const list = db.prepare("SELECT id, prior_json, next_json FROM project_config_history WHERE project_id = ?").all(p.id).map((r) => ({ id: r.id, prior: JSON.parse(r.prior_json), next: JSON.parse(r.next_json), text: r.prior_json + r.next_json }));
        return { list, raw: list.map((r) => r.text).join("\n") };
      } finally { db.close(); }
    };
    const s1 = stored();
    await check("stored after first boot", s1);
    await downgradeAndBoot(c, () => {});
    await check("second boot", await hist());
    const s2 = stored();
    await check("stored after second boot", s2);
    c.eq("a second boot rewrites nothing in the stored bytes", s2.raw, s1.raw);
  }),
];
