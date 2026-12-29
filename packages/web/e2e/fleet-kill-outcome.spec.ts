// What the owner reads after Kill all (card aae153f4), against the fixture daemon. Three outcomes come from the
// real route: all stopped, not finished (a database trigger refuses one worker's bar) and list unread (the
// agents.name column is renamed, so the daemon's session list query fails). Only "the request failed" is mocked.
// Seeded rows have no real process, so the list-unread kill finds no worker process to stop.
// LOOM_E2E_SHOTS_DIR, when set, also writes each state at a wide and a narrow viewport.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type LoomDaemon, type Page } from "./fixtures/daemon";

const daemonDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "daemon");
const Database = createRequire(path.join(daemonDir, "package.json"))("better-sqlite3");
const SHOTS = process.env.LOOM_E2E_SHOTS_DIR;

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

function sql(loomDaemon: LoomDaemon, statement: string) {
  const db = new Database(path.join(loomDaemon.loomHome, "loom.db"));
  try { db.exec(statement); } finally { db.close(); }
}

async function seedFleet(loomDaemon: LoomDaemon) {
  const project = await loomDaemon.createProject(uniq("killout"));
  const manager = await loomDaemon.seedLiveSession({ project, role: "manager", agentName: uniq("KillOut Manager"), id: uniq("ko-mgr") });
  const worker = await loomDaemon.seedLiveSession({
    project, role: "worker", parentSessionId: manager.sessionId, agentName: uniq("KillOut Worker"), id: uniq("ko-wkr"),
    ptyGeometry: { cols: 80, rows: 24 }, // a canned pty: the daemon counts a stop only when a process stands behind it
  });
  return { manager, worker };
}

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const bar = page.getByTestId("atlas-fleet-controls-bar");
  for (const [width, label] of [[1440, "wide"], [420, "narrow"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await bar.scrollIntoViewIfNeeded();
    await bar.screenshot({ path: path.join(SHOTS, `${name}-${label}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

/** Arm, confirm, and hand back the daemon's own answer. */
async function killAll(page: Page) {
  const bar = page.getByTestId("atlas-fleet-controls-bar");
  await bar.getByTestId("fleet-kill").click();
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/orchestration/kill");
  await bar.getByTestId("fleet-kill-confirm").click();
  const response = await answered;
  return { status: response.status(), body: (await response.json()) as { stopped: number; incomplete?: string[]; listUnread?: boolean } };
}

/** Arm and confirm, for an answer with no JSON body. */
async function killAll2(page: Page) {
  const bar = page.getByTestId("atlas-fleet-controls-bar");
  await bar.getByTestId("fleet-kill").click();
  await bar.getByTestId("fleet-kill-confirm").click();
}

const workers = (n: number) => (n === 1 ? "1 worker" : `${n} workers`);

test.describe("Kill all says what it did (card aae153f4)", () => {
  test.afterEach(async ({ loomDaemon }) => {
    await fetch(`${loomDaemon.baseURL}/api/orchestration/resume`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    }).catch(() => {});
  });

  test("all stopped: the daemon's count, in both mounts, gone with Resume", async ({ page, loomDaemon }) => {
    await seedFleet(loomDaemon);
    await page.goto(loomDaemon.baseURL + "/home");
    const bar = page.getByTestId("atlas-fleet-controls-bar");

    await bar.getByTestId("fleet-kill").click();
    await expect(bar.getByTestId("fleet-queue-note")).toContainText("drops queued workers");
    await shoot(page, "armed-line-under-buttons");
    await bar.getByTestId("fleet-kill-cancel").click();

    const { body } = await killAll(page);
    expect(body.incomplete).toBeUndefined();
    const note = bar.getByTestId("fleet-kill-result");
    await expect(note).toHaveAttribute("role", "status");
    await expect(note).toContainText(`Kill all: stop sent to ${workers(body.stopped)}. Orchestration is paused`);
    await expect(bar.getByTestId("fleet-queue-note")).toHaveText("Resume starts any queued workers.");
    await shoot(page, "all-stopped");

    await page.getByTestId("atlas-orch-chip").click();
    await expect(page.getByTestId("atlas-orch-pop").getByTestId("fleet-kill-result")).toContainText("Kill all: stop sent to");
    await page.getByTestId("atlas-orch-close").click();

    await bar.getByTestId("fleet-resume").click();
    await expect(bar.getByTestId("fleet-orch-pill")).toContainText("running");
    await expect(note).toHaveCount(0);
  });

  test("not finished: an alert that stays, and a second press that repairs it", async ({ page, loomDaemon }) => {
    const { worker } = await seedFleet(loomDaemon);
    sql(loomDaemon, `CREATE TRIGGER aae_no_bar BEFORE INSERT ON orchestration_events
      WHEN NEW.worker_session_id = '${worker.sessionId}' AND NEW.kind = 'worker_retired'
      BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
    try {
      await page.goto(loomDaemon.baseURL + "/home");
      const bar = page.getByTestId("atlas-fleet-controls-bar");
      const { body } = await killAll(page);
      expect(body.incomplete?.join(" ")).toContain(worker.sessionId);
      const alert = bar.getByRole("alert");
      await expect(alert).toContainText("Kill all did not finish. Do this now: leave orchestration paused");
      await expect(alert).toContainText(`Stop sent to ${workers(body.stopped)}. A worker may still be running`);
      await shoot(page, "not-finished-details-closed");
      await alert.getByText("Details").click();
      await expect(alert).toContainText(`retire of worker ${worker.sessionId} failed: database is locked`);
      await shoot(page, "not-finished-details-open");

      // Resume does not take a problem away.
      await bar.getByTestId("fleet-resume").click();
      await expect(bar.getByTestId("fleet-orch-pill")).toContainText("running");
      await expect(alert).toBeVisible();

      sql(loomDaemon, "DROP TRIGGER aae_no_bar");
      const second = await killAll(page);
      expect(second.body.incomplete).toBeUndefined();
      await expect(bar.getByRole("alert")).toHaveCount(0);
      await expect(bar.getByTestId("fleet-kill-result")).toHaveAttribute("role", "status");
      await bar.getByTestId("fleet-kill-dismiss").click();
      await expect(bar.getByTestId("fleet-kill-result")).toHaveCount(0);
    } finally {
      sql(loomDaemon, "DROP TRIGGER IF EXISTS aae_no_bar");
    }
  });

  test("list unread: Kill all stays enabled, the pill turns paused, and the alert says what was not checked", async ({ page, loomDaemon }) => {
    await seedFleet(loomDaemon);
    sql(loomDaemon, "ALTER TABLE agents RENAME COLUMN name TO name_aae");
    try {
      await page.goto(loomDaemon.baseURL + "/home");
      const bar = page.getByTestId("atlas-fleet-controls-bar");
      expect((await page.request.get(`${loomDaemon.baseURL}/api/sessions`)).status()).toBe(500);
      await expect(bar.getByTestId("fleet-orch-pill")).toContainText("running");
      await expect(bar.getByTestId("fleet-kill")).toBeEnabled();
      await bar.getByTestId("fleet-kill").click();
      await expect(bar.getByTestId("fleet-kill-ask")).toHaveText("Kill all live workers?");
      await bar.getByTestId("fleet-kill-cancel").click();

      const { status, body } = await killAll(page);
      expect(status).toBe(200);
      expect(body.listUnread).toBe(true);
      await expect(bar.getByTestId("fleet-orch-pill")).toContainText("paused");
      const alert = bar.getByRole("alert");
      await expect(alert).toContainText("Kill all could not read the session list. Do this now: leave orchestration paused");
      await expect(alert).toContainText("No stop is confirmed as sent. A worker may still be running, or may start again after you press Resume.");
      await shoot(page, "list-unread");
    } finally {
      sql(loomDaemon, "ALTER TABLE agents RENAME COLUMN name_aae TO name");
    }
  });

  test("a bar still owed can be placed with no live worker shown: after Dismiss, a reload and in a second tab", async ({ page, context, loomDaemon }) => {
    const { worker } = await seedFleet(loomDaemon);
    const bars = () => {
      const db = new Database(path.join(loomDaemon.loomHome, "loom.db"));
      try {
        return (db.prepare("SELECT COUNT(*) AS n FROM orchestration_events WHERE kind = 'worker_retired' AND worker_session_id = ?").get(worker.sessionId) as { n: number }).n;
      } finally { db.close(); }
    };
    sql(loomDaemon, `CREATE TRIGGER aae_no_bar BEFORE INSERT ON orchestration_events
      WHEN NEW.worker_session_id = '${worker.sessionId}' AND NEW.kind = 'worker_retired'
      BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
    const offersAnyway = async (tab: Page) => {
      const bar = tab.getByTestId("atlas-fleet-controls-bar");
      await expect(bar.getByTestId("fleet-kill")).toBeEnabled();
      await bar.getByTestId("fleet-kill").click();
      await expect(bar.getByTestId("fleet-kill-ask")).toHaveText("No live worker shown. Run Kill all anyway?");
      await expect(bar.getByTestId("fleet-queue-note")).toHaveText(
        "Kill all also pauses orchestration, drops queued workers and cancels the timed resume of parked workers.");
      await bar.getByTestId("fleet-kill-cancel").click();
    };
    try {
      await page.goto(loomDaemon.baseURL + "/home");
      const bar = page.getByTestId("atlas-fleet-controls-bar");
      await killAll(page);
      await loomDaemon.exitSeededSession(worker.sessionId);
      await bar.getByTestId("fleet-kill-dismiss").click();
      expect(bars()).toBe(0);
      await offersAnyway(page);
      await page.reload();
      await offersAnyway(page);
      const second = await context.newPage();
      await second.goto(loomDaemon.baseURL + "/home");
      await offersAnyway(second);
      sql(loomDaemon, "DROP TRIGGER aae_no_bar");
      const { body } = await killAll(second);
      expect(body.incomplete).toBeUndefined();
      expect(bars()).toBe(1);
      await second.close();
    } finally {
      sql(loomDaemon, "DROP TRIGGER IF EXISTS aae_no_bar");
    }
  });

  test("a slow first answer never replaces the newer press's alert, and a press is never blocked", async ({ page, loomDaemon }) => {
    await seedFleet(loomDaemon);
    let presses = 0;
    let releaseFirst = () => {};
    const held = new Promise<void>((resolve) => { releaseFirst = resolve; });
    await page.route((u) => u.pathname === "/api/orchestration/kill", async (route) => {
      if (++presses === 1) { await held; await route.fulfill({ json: { stopped: 9 } }); }
      else await route.fulfill({ json: { stopped: 1, incomplete: ["retire of worker x failed"] } });
    });
    await page.goto(loomDaemon.baseURL + "/home");
    const bar = page.getByTestId("atlas-fleet-controls-bar");
    await bar.getByTestId("fleet-kill").click();
    await bar.getByTestId("fleet-kill-confirm").click();
    await expect.poll(() => presses).toBe(1);
    await expect(bar.getByTestId("fleet-kill-confirm")).toBeEnabled();
    await bar.getByTestId("fleet-kill-confirm").click();
    const alert = bar.getByRole("alert");
    await expect(alert).toContainText("Kill all did not finish.");
    const late = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/orchestration/kill");
    releaseFirst();
    await (await late).finished();
    await expect(bar.getByTestId("fleet-kill")).toBeVisible();
    await expect(alert).toContainText("Kill all did not finish.");
    await expect(bar.getByTestId("fleet-kill-result")).not.toContainText("9 workers");
  });

  for (const [first, second, answered] of [
    ["bar", "pop", "older first"], ["bar", "pop", "newer first"], ["pop", "bar", "older first"],
  ] as const) {
    test(`after presses from the ${first} then the ${second} (${answered}), neither mount stays armed`, async ({ page, loomDaemon }) => {
      await seedFleet(loomDaemon);
      const release: (() => void)[] = [];
      await page.route((u) => u.pathname === "/api/orchestration/kill", async (route) => {
        await new Promise<void>((resolve) => { release.push(resolve); });
        await route.fulfill({ json: { stopped: 1 } });
      });
      await page.goto(loomDaemon.baseURL + "/home");
      const mounts = { bar: page.getByTestId("atlas-fleet-controls-bar"), pop: page.getByTestId("atlas-orch-pop") };
      const press = async (from: "bar" | "pop", nth: number) => {
        if (from === "pop") await page.getByTestId("atlas-orch-chip").click();
        await mounts[from].getByTestId("fleet-kill").click();
        await mounts[from].getByTestId("fleet-kill-confirm").click();
        await expect.poll(() => release.length).toBe(nth);
      };
      await press(first, 1);
      await press(second, 2);
      for (const i of answered === "older first" ? [0, 1] : [1, 0]) {
        const done = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/orchestration/kill");
        release[i]!();
        await (await done).finished();
      }
      await expect(mounts.bar.getByTestId("fleet-kill")).toBeVisible();
      await expect(mounts.bar.getByTestId("fleet-kill-confirm")).toHaveCount(0);
      if (!(await mounts.pop.isVisible())) await page.getByTestId("atlas-orch-chip").click();
      await expect(mounts.pop.getByTestId("fleet-kill")).toBeVisible();
      await expect(mounts.pop.getByTestId("fleet-kill-confirm")).toHaveCount(0);
    });
  }

  test("no HTTP answer at all: the alert says Loom may have stopped and how to get out", async ({ page, loomDaemon }) => {
    await seedFleet(loomDaemon);
    await page.route((u) => u.pathname === "/api/orchestration/kill", (r) => r.abort("connectionrefused"));
    await page.goto(loomDaemon.baseURL + "/home");
    const bar = page.getByTestId("atlas-fleet-controls-bar");
    await bar.getByTestId("fleet-kill").click();
    await bar.getByTestId("fleet-kill-confirm").click();
    const alert = bar.getByRole("alert");
    await expect(alert).toContainText("Loom did not answer and may have stopped.");
    await expect(alert).toContainText("If it has stopped, start it and press Kill all first, before anything else.");
    await shoot(page, "no-answer");
  });

  // A 502/503/504 comes from a proxy in front of a stopped or blocked Loom; the kill route never sends one.
  for (const [status, answered] of [[502, false], [503, false], [504, false], [500, true]] as const) {
    test(`an HTTP ${status} is worded as ${answered ? "a failed request" : "no answer"}`, async ({ page, loomDaemon }) => {
      await seedFleet(loomDaemon);
      await page.route((u) => u.pathname === "/api/orchestration/kill", (r) => r.fulfill({ status, body: "proxy error" }));
      await page.goto(loomDaemon.baseURL + "/home");
      const bar = page.getByTestId("atlas-fleet-controls-bar");
      await killAll2(page);
      const alert = bar.getByRole("alert");
      await expect(alert).toContainText(answered ? "Kill all may not have run. Check Sessions" : "Loom did not answer and may have stopped.");
      await expect(alert).toContainText(answered
        ? "Press Resume or restart Loom only after a Kill all reports no problem."
        : "press Kill all again, and press Resume only after it reports no problem. If it has stopped, start it");
    });
  }

  test("a clean note goes when orchestration is resumed elsewhere, and does not come back with a new pause", async ({ page, loomDaemon }) => {
    await seedFleet(loomDaemon);
    await page.goto(loomDaemon.baseURL + "/home");
    const bar = page.getByTestId("atlas-fleet-controls-bar");
    await killAll(page);
    const note = bar.getByTestId("fleet-kill-result");
    await expect(note).toContainText("Orchestration is paused");
    const post = (route: string) => page.request.post(`${loomDaemon.baseURL}/api/orchestration/${route}`, {
      data: {}, headers: { authorization: `Bearer ${loomDaemon.loopbackSecret}` },
    });
    expect((await post("resume")).status()).toBe(200);
    await expect(bar.getByTestId("fleet-orch-pill")).toContainText("running");
    await expect(note).toHaveCount(0);
    expect((await post("pause")).status()).toBe(200);
    await expect(bar.getByTestId("fleet-orch-pill")).toContainText("paused");
    await expect(note).toHaveCount(0);
  });

  test("the whole alert and its Dismiss button fit at phone width and at 200% zoom, Details open", async ({ page, loomDaemon }) => {
    await seedFleet(loomDaemon);
    const long = Array.from({ length: 6 }, (_, i) => `retire of worker ko-wkr-${i} failed: database is locked`);
    await page.route((u) => u.pathname === "/api/orchestration/kill", (r) => r.fulfill({ json: { stopped: 1, incomplete: long } }));
    await page.goto(loomDaemon.baseURL + "/home");
    const bar = page.getByTestId("atlas-fleet-controls-bar");
    await killAll(page);
    // 420 px is a phone; 720x450 is what a 1440x900 window leaves at 200% zoom.
    for (const [width, height] of [[420, 900], [720, 450]] as const) {
      await page.setViewportSize({ width, height });
      for (const open of [false, true]) {
        await bar.getByText("Details").evaluate((el, o) => { (el.parentElement as HTMLDetailsElement).open = o; }, open);
        const clipped = await bar.evaluate((el) => el.scrollHeight - el.clientHeight);
        expect(clipped, `${width}px, details ${open ? "open" : "closed"}`).toBeLessThanOrEqual(1);
      }
    }
    // The pop-over at 200% zoom: Dismiss must be reachable there too.
    await page.getByTestId("atlas-orch-chip").click();
    await page.getByTestId("atlas-orch-pop").getByTestId("fleet-kill-dismiss").click({ timeout: 5_000 });
    await expect(bar.getByTestId("fleet-kill-result")).toHaveCount(0);
  });

  test("request failed (mocked 500): no dialog, an alert that does not claim a kill", async ({ page, loomDaemon }) => {
    await seedFleet(loomDaemon);
    const dialogs: string[] = [];
    page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
    await page.route((u) => u.pathname === "/api/orchestration/kill", (r) =>
      r.fulfill({ status: 500, json: { statusCode: 500, error: "Internal Server Error", message: "database is locked" } }));
    await page.goto(loomDaemon.baseURL + "/home");
    const bar = page.getByTestId("atlas-fleet-controls-bar");
    await killAll(page);
    const alert = bar.getByRole("alert");
    await expect(alert).toContainText("Kill all may not have run.");
    await expect(bar.getByTestId("fleet-kill")).toBeEnabled();
    await shoot(page, "request-failed");
    expect(dialogs).toEqual([]);
  });

  test("a diff that cannot be read shows the daemon's reason", async ({ page, loomDaemon }) => {
    const { worker } = await seedFleet(loomDaemon);
    await page.route((u) => u.pathname === `/api/sessions/${worker.sessionId}/diff`, (r) =>
      r.fulfill({ status: 409, json: { error: "this worktree points git at another folder" } }));
    await page.goto(`${loomDaemon.baseURL}/review/${worker.sessionId}`);
    await expect(page.getByText("No diff: this worktree points git at another folder")).toBeVisible({ timeout: 20_000 });
  });

  test("the archive delete question names a standing manager pause", async ({ page, loomDaemon }) => {
    const { manager, worker } = await seedFleet(loomDaemon);
    await loomDaemon.archiveSeededSessions();
    const asked: string[] = [];
    page.on("dialog", (d) => { asked.push(d.message()); void d.dismiss(); });
    await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), worker.project.id);
    const post = (route: string) => page.request.post(`${loomDaemon.baseURL}/api/orchestration/${route}`, {
      data: { scope: manager.sessionId }, headers: { authorization: `Bearer ${loomDaemon.loopbackSecret}` },
    });
    expect((await post("pause")).status()).toBe(200);
    try {
      await page.goto(`${loomDaemon.baseURL}/archive`);
      await page.getByRole("button", { name: "Delete", exact: true }).first().click();
      expect(asked[0]).toContain("A manager is paused: deleting the last session of that manager also lifts its pause.");
    } finally {
      await post("resume");
    }
  });
});
