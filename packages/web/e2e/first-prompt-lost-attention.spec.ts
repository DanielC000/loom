// A LOST FIRST PROMPT in the Attention queue (card 96c8bd32): the owner is told of a session nobody manages
// through the dropped-kickoff alert, which here stays for a session that is DOWN (nothing else would show it)
// until the daemon files the resolve event or the owner dismisses it. The older dropped-kickoff event keeps its
// text and stays hidden for a down session: that is the control for the new visibility rule.
//
// The seeded sessions are archived in afterEach and their alerts resolved, so no later spec on the shared
// worker-scoped daemon counts them.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/daemon";

const mintId = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const rowFor = (page: Page, sessionId: string) =>
  page.locator(`main [data-testid="attention-row"][data-session-id="${sessionId}"][data-kind^="KICKOFF"]`);

const seeded: string[] = [];

test.afterEach(async ({ loomDaemon }) => {
  for (const id of seeded.splice(0)) {
    await loomDaemon.seedOrchestrationEvent({ managerSessionId: id, workerSessionId: id, kind: "manager_kickoff_dropped_resolved", detail: {} });
  }
});

test("sessions a boot could not check show as ONE alert, and it clears", async ({ page, loomDaemon }) => {
  // Filed under a key that is no session, as the daemon files it.
  const key = "first-prompt-not-checked";
  seeded.push(key);
  const first = mintId("aa1");
  const ids = [first, mintId("bb2"), mintId("cc3")];
  await loomDaemon.seedOrchestrationEvent({
    managerSessionId: key, workerSessionId: key, kind: "manager_kickoff_dropped",
    detail: { parentNudged: false, firstPrompt: true, notChecked: true, cause: "restart", state: "unchecked", sessionIds: ids },
  });
  await page.goto(`${loomDaemon.baseURL}/home`);
  const grouped = rowFor(page, first);
  await expect(grouped).toHaveCount(1);
  await expect(grouped).toHaveAttribute("data-kind", "KICKOFF UNCHECKED");
  await expect(grouped).toContainText("3 session(s) whose first prompt could not be checked after a daemon restart");
  for (const id of ids) await expect(grouped).toContainText(id.slice(0, 8));
  await expect(page.getByRole("button", { name: /Needs you 1/ })).toBeVisible();
  if (process.env.FIRST_PROMPT_SCREENSHOTS) await page.screenshot({ path: `${process.env.FIRST_PROMPT_SCREENSHOTS}/first-prompt-grouped.png` });

  await loomDaemon.seedOrchestrationEvent({ managerSessionId: key, workerSessionId: key, kind: "manager_kickoff_dropped_resolved", detail: {} });
  await page.reload();
  await expect(page.getByText("Needs you", { exact: false }).first()).toBeVisible();
  await expect(grouped).toHaveCount(0);
});

test("lost first prompts show for down sessions, say what is true, and clear", async ({ page, loomDaemon }) => {
  const session = async () => {
    const id = mintId("fp");
    await loomDaemon.seedLiveSession({ id, role: "auditor", processState: "exited" });
    seeded.push(id);
    return id;
  };
  const drop = (id: string, detail: Record<string, unknown>) =>
    loomDaemon.seedOrchestrationEvent({ managerSessionId: id, workerSessionId: id, kind: "manager_kickoff_dropped", detail: { role: "auditor", parentNudged: false, ...detail } });

  const old = await session();
  await drop(old, {});
  const lost = await session();
  await drop(lost, { firstPrompt: true, cause: "restart", state: "lost", hasConversation: true });
  const unchecked = await session();
  await drop(unchecked, { firstPrompt: true, cause: "restart", state: "unchecked", hasConversation: true });
  const stopped = await session();
  await drop(stopped, { firstPrompt: true, cause: "stop", state: "lost", hasConversation: false });

  await page.goto(`${loomDaemon.baseURL}/home`);
  const shot = async (name: string) => {
    if (process.env.FIRST_PROMPT_SCREENSHOTS) await page.screenshot({ path: `${process.env.FIRST_PROMPT_SCREENSHOTS}/first-prompt-${name}.png` });
  };

  // Home shows only the rows that fit (here two), so the third is asserted once the first is resolved.
  await expect(rowFor(page, lost)).toContainText("a daemon restart lost its first prompt");
  await expect(rowFor(page, lost)).toContainText("resume it from the Archive first");
  await expect(rowFor(page, lost)).not.toContainText("gave up retrying");
  await expect(rowFor(page, lost)).toHaveAttribute("data-kind", "KICKOFF DROPPED");
  await expect(rowFor(page, unchecked)).toHaveAttribute("data-kind", "KICKOFF UNCHECKED");
  await expect(rowFor(page, unchecked)).toContainText("could not be checked");
  // Three alerts for the four events: the older kind stays hidden for a down session.
  await expect(page.getByRole("button", { name: /Needs you 3/ })).toBeVisible();
  await expect(rowFor(page, old)).toHaveCount(0);
  await shot("lost-and-unchecked");

  await loomDaemon.seedOrchestrationEvent({ managerSessionId: lost, workerSessionId: lost, kind: "manager_kickoff_dropped_resolved", detail: {} });
  await page.reload();
  await expect(rowFor(page, unchecked)).toBeVisible();
  await expect(rowFor(page, lost)).toHaveCount(0);
  await expect(rowFor(page, stopped)).toContainText("its first prompt did not arrive");
  await expect(rowFor(page, stopped)).not.toContainText("restart");
  await expect(rowFor(page, stopped)).toContainText("only if it did none, start the agent again");
  await shot("unchecked-and-stopped");

  await rowFor(page, stopped).getByRole("button", { name: /dismiss|hide/i }).click();
  await expect(rowFor(page, stopped)).toHaveCount(0);
  await expect(rowFor(page, unchecked)).toBeVisible();
});

// Card c4734171: with no conversation, the session may still have done work (it may also never have been asked
// to, or nobody can tell), so the owner is never told to start it again without a look, or to delete it.
test("a session with no conversation: look first, keep the record, in every state", async ({ page, loomDaemon }) => {
  const text = "There is no conversation to resume. First look whether it did any work (its commits and files); "
    + "only if it did none, start the agent again. Keep this session until then.";
  // The web cannot tell "never taken" from "taken, and gone now": both arrive as `lost` with no conversation.
  for (const [state, cause] of [["lost", "stop"], ["lost", "restart"], ["unchecked", "restart"]]) {
    const id = mintId("nc");
    await loomDaemon.seedLiveSession({ id, role: "auditor", processState: "exited" });
    seeded.push(id);
    await loomDaemon.seedOrchestrationEvent({
      managerSessionId: id, workerSessionId: id, kind: "manager_kickoff_dropped",
      detail: { role: "auditor", parentNudged: false, firstPrompt: true, cause, state, hasConversation: false },
    });
    await page.goto(`${loomDaemon.baseURL}/home`);
    await expect(rowFor(page, id)).toContainText(text);
    await expect(rowFor(page, id)).not.toContainText(/delete/i);
    await loomDaemon.seedOrchestrationEvent({ managerSessionId: id, workerSessionId: id, kind: "manager_kickoff_dropped_resolved", detail: {} });
  }
});
