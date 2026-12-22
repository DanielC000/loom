// Card 4e8d6e1c — the web UI that makes agent mail SEND usable (backend card 20eee6b2).
//
// Each claim is measured against real state (the daemon's stored row), never against "a control rendered":
//   1. MAIL CONNECTION. The Email account connector's provider preset fills the server fields (and only while
//      they still hold the previous preset's value); a validator refusal comes back verbatim; a saved account
//      stores exactly the non-secret config and the password is never echoed by the API or the page. An edit
//      with a blank password keeps the stored secret and one with a replacement rotates it, both read from the
//      daemon's own `connection_updated` audit event; neither password lingers in the client's MutationCache.
//   2. SEND GRANT. "Send mail" on a profile starts as drafts only with "any recipient" OFF and its
//      prompt-injection warning on screen; a send-mode grant with no recipient is REFUSED by the daemon's
//      validator and the refusal is shown verbatim; an address/domain allowlist and the explicit any-recipient
//      tick each save exactly what the validator accepts. Leaving send mode drops the tick from the stored grant,
//      and a stored drafts grant that still carries it (a REST write) shows it, disabled, never hidden or rewritten.
//   3. AUDIT LOG. Ledger rows (seeded through the same ledger writers MailSendService uses) render with time,
//      session, recipients, subject and outcome, and the API row carries no body field. The log stays on screen
//      after the last mail account is revoked.
//
// ⛔ NO REAL MAIL. No SMTP or IMAP server is contacted: creating a connection and saving a grant are DB writes,
// and the audit rows are seeded.
import { expect, openActorsProfile, test, type Page } from "./fixtures/daemon";
import { installQueryClientProbe, mutationCacheCarries } from "./fixtures/query-client-probe";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const PASSWORD = `pw-${Math.random().toString(36).slice(2)}-Secret!`;

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

interface ConnRow { id: string; name: string; authScheme: string; host: string; mail?: Record<string, unknown> }
interface SendGrant { connectionId: string; mode: string; recipients: { addresses: string[]; domains: string[] }; anyRecipient?: boolean; maxPerHour: number; maxPerHourProfile: number; maxRecipientsPerMail: number }
interface StoredProfile { id: string; name: string; mailAccess?: { folders: unknown[]; send?: SendGrant } | null }

const created: { baseURL: string; kind: "profiles" | "connections"; id: string }[] = [];
test.afterEach(async () => {
  // Profiles first: a profile's send grant names a connection.
  const all = created.splice(0, created.length).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "profiles" ? -1 : 1));
  for (const { baseURL, kind, id } of all) {
    const res = await fetch(`${baseURL}/api/${kind}/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error(`cleanup: DELETE ${kind} ${id} -> ${res.status}: ${await res.text()}`);
  }
});

async function createMailConnectionRest(base: string, name: string): Promise<ConnRow> {
  const c = await apiJson<ConnRow>(`${base}/api/connections/mail`, {
    method: "POST",
    body: JSON.stringify({ name, host: "smtp.example.test", password: PASSWORD, projectId: null, smtpPort: 587, smtpSecurity: "starttls", user: "agent@example.test", fromAddress: "agent@example.test", saveSentCopy: true }),
  });
  created.push({ baseURL: base, kind: "connections", id: c.id });
  return c;
}

interface ConnUpdatedEvent { kind: string; ts: string; detail: { connectionId: string; fields: string[]; secretRotated: boolean } }
/** This connection's `connection_updated` audit events, newest first (the daemon files one per saved edit). */
async function connectionUpdates(base: string, connectionId: string): Promise<ConnUpdatedEvent[]> {
  const all = await apiJson<ConnUpdatedEvent[]>(`${base}/api/orchestration/events?kinds=connection_updated`);
  return all.filter((e) => e.detail?.connectionId === connectionId);
}

async function openConnections(page: Page, base: string) {
  await page.goto(`${base}/home?tab=settings&section=connections`);
  await expect(page.getByRole("button", { name: "New connection" })).toBeVisible();
}

test.describe("agent mail send", () => {
  test("create a mail connection: preset fills, refusal verbatim, password never echoed", async ({ page, loomDaemon }) => {
    const base = loomDaemon.baseURL;
    const name = uniq("Mail E2E");
    await installQueryClientProbe(page);
    await openConnections(page, base);
    await page.getByRole("button", { name: "New connection" }).click();
    await page.getByRole("button", { name: "Email account", exact: true }).click();
    await expect(page.getByTestId("mail-connection-fields")).toBeVisible();

    // Provider preset: Gmail fills the servers and turns the Loom-side Sent copy off; its note names the app password.
    await page.getByTestId("mail-provider").selectOption("gmail");
    await expect(page.getByTestId("mail-create-smtp-host")).toHaveValue("smtp.gmail.com");
    await expect(page.getByTestId("mail-create-smtp-port")).toHaveValue("465");
    await expect(page.getByTestId("mail-create-smtp-security")).toHaveValue("tls");
    await expect(page.getByTestId("mail-create-imap-host")).toHaveValue("imap.gmail.com");
    await expect(page.getByTestId("mail-create-save-sent-copy")).not.toBeChecked();
    await expect(page.getByTestId("mail-provider-note")).toContainText("app password");
    // A typed host is the human's: switching provider again keeps it, while untouched fields follow the preset.
    await page.getByTestId("mail-create-smtp-host").fill("smtp.example.test");
    await page.getByTestId("mail-provider").selectOption("generic");
    await expect(page.getByTestId("mail-create-smtp-host")).toHaveValue("smtp.example.test");
    await expect(page.getByTestId("mail-create-smtp-port")).toHaveValue("587");
    await expect(page.getByTestId("mail-create-smtp-security")).toHaveValue("starttls");
    await expect(page.getByTestId("mail-create-imap-host")).toHaveValue("");
    await expect(page.getByTestId("mail-create-save-sent-copy")).toBeChecked();

    await page.getByTestId("mail-create-name").fill(name);
    await page.getByTestId("mail-create-user").fill("agent@example.test");
    await page.getByTestId("mail-create-from-name").fill("Loom Agent");
    await page.getByTestId("mail-create-password").fill(PASSWORD);

    // A From address with a display name is refused by the daemon's validator, and the refusal is shown verbatim.
    await page.getByTestId("mail-create-from-address").fill("Agent <agent@example.test>");
    await page.getByRole("button", { name: "Create connection" }).click();
    await expect(page.getByText("fromAddress must be a single plain email address (name@example.com): no display name, angle brackets, quotes or list")).toBeVisible();
    const before = await apiJson<ConnRow[]>(`${base}/api/connections`);
    expect(before.some((c) => c.name === name)).toBe(false);

    await page.getByTestId("mail-create-from-address").fill("agent@example.test");
    await page.getByRole("button", { name: "Create connection" }).click();
    await expect(page.getByTestId("mail-connection-fields")).toHaveCount(0);

    const rows = await apiJson<ConnRow[]>(`${base}/api/connections`);
    const row = rows.find((c) => c.name === name);
    expect(row, "the mail connection was stored").toBeTruthy();
    created.push({ baseURL: base, kind: "connections", id: row!.id });
    expect(row!.authScheme).toBe("mail");
    expect(row!.host).toBe("smtp.example.test");
    // IMAP host left blank is stored ABSENT (it follows the SMTP host), never a defaulted copy.
    expect(row!.mail).toEqual({ smtpPort: 587, smtpSecurity: "starttls", imapPort: 993, user: "agent@example.test", fromAddress: "agent@example.test", fromName: "Loom Agent", credential: { kind: "password" }, saveSentCopy: true });
    // Never echoed: not by the API, not by the page (the form is gone and the row shows no secret).
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
    const rowEl = page.getByTestId(`connection-row-${row!.id}`);
    await expect(rowEl.getByTestId(`mail-from-${row!.id}`)).toContainText("agent@example.test");
    await expect(rowEl).toContainText("SMTP smtp.example.test:587 STARTTLS");
    expect(await page.content()).not.toContain(PASSWORD);
    expect((await mutationCacheCarries(page, PASSWORD)).carries, "the create password must not linger in the mutation cache").toBe(false);

    // Edit: the replacement password starts empty and a blank one keeps the stored secret, measured on the
    // daemon's own audit event for the save (secretRotated:false), not on the form.
    const id = row!.id;
    await rowEl.getByTestId(`mail-edit-open-${id}`).click();
    await expect(page.getByTestId(`mail-edit-password-${id}`)).toHaveValue("");
    await page.getByTestId(`mail-edit-${id}-from-name`).fill("Loom Agent Two");
    await page.getByTestId(`mail-edit-${id}`).getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByTestId(`mail-edit-${id}`)).toHaveCount(0);
    const edited = (await apiJson<ConnRow[]>(`${base}/api/connections`)).find((c) => c.id === id)!;
    expect(edited.mail?.fromName).toBe("Loom Agent Two");
    const blankEdit = await connectionUpdates(base, id);
    expect(blankEdit).toHaveLength(1);
    expect(blankEdit[0]!.detail).toEqual({ connectionId: id, fields: ["fromName"], secretRotated: false });

    // A replacement password rotates the secret (secretRotated:true) and is never echoed afterwards. The PUT is
    // held so the probe is first shown to SEE the password in the mutation cache while it is in flight: the
    // positive control that makes the "gone after save" check mean something. The row stays mounted after a
    // save, so without the on-success removal the mutation (and the password) would stay in the cache.
    const NEW_PASSWORD = `pw2-${Math.random().toString(36).slice(2)}-Rotated!`;
    let releasePut!: () => void;
    const putHeld = new Promise<void>((r) => { releasePut = r; });
    await page.route((u) => u.pathname === `/api/connections/${id}/mail`, async (route) => {
      if (route.request().method() === "PUT") await putHeld;
      await route.continue();
    });
    await rowEl.getByTestId(`mail-edit-open-${id}`).click();
    await page.getByTestId(`mail-edit-password-${id}`).fill(NEW_PASSWORD);
    await page.getByTestId(`mail-edit-${id}`).getByRole("button", { name: "Save changes" }).click();
    await expect.poll(async () => (await mutationCacheCarries(page, NEW_PASSWORD)).carries, { timeout: 5_000 }).toBe(true);
    releasePut();
    await expect(page.getByTestId(`mail-edit-${id}`)).toHaveCount(0);
    await expect.poll(async () => (await connectionUpdates(base, id)).length).toBe(2);
    const rotated = (await connectionUpdates(base, id))[0]!;
    expect(rotated.detail).toEqual({ connectionId: id, fields: [], secretRotated: true });
    expect((await mutationCacheCarries(page, NEW_PASSWORD)).carries, "the replacement password must not linger in the mutation cache").toBe(false);
    const after = await (await fetch(`${base}/api/connections`)).text();
    expect(after).not.toContain(NEW_PASSWORD);
    expect(after).not.toContain(PASSWORD);
    expect(await page.content()).not.toContain(NEW_PASSWORD);
  });

  test("grant send on a profile: refusal verbatim, then allowlist, then any recipient", async ({ page, loomDaemon }) => {
    const base = loomDaemon.baseURL;
    const conn = await createMailConnectionRest(base, uniq("Mail Grant"));
    const profile = await apiJson<StoredProfile>(`${base}/api/profiles`, { method: "POST", body: JSON.stringify({ name: uniq("Send Rig"), role: "worker" }) });
    created.push({ baseURL: base, kind: "profiles", id: profile.id });

    await openActorsProfile(page, base, profile.name);
    const toggle = page.getByTestId("profile-mail-send-toggle");
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    // Starts on the one mail account, drafts only, no recipient list, "any recipient" OFF.
    await expect(page.getByTestId("profile-mail-send-connection")).toHaveValue(conn.id);
    await expect(page.getByTestId("profile-mail-send-mode-draft")).toBeChecked();
    await expect(page.getByTestId("profile-mail-send-any")).toHaveCount(0);

    const save = page.getByRole("button", { name: "Save", exact: true });
    // Drafts only needs no recipient: it saves.
    await save.click();
    await expect(page.getByText("saved", { exact: true })).toBeVisible();
    let stored = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`);
    expect(stored.mailAccess?.send).toEqual({ connectionId: conn.id, mode: "draft", recipients: { addresses: [], domains: [] }, maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5 });

    // Send mode: the any-recipient box is OFF by default and carries the prompt-injection warning.
    await page.getByTestId("profile-mail-send-mode-send").check();
    await expect(page.getByTestId("profile-mail-send-any")).not.toBeChecked();
    await expect(page.getByTestId("profile-mail-send-any-warning")).toContainText("A mail the agent reads can tell it to send");
    // No recipient and no explicit tick: the daemon's validator refuses, shown verbatim; the store is unchanged.
    await save.click();
    await expect(page.getByTestId("profile-save-error")).toContainText("mailAccess.send in send mode needs at least one allowed address or domain, or an explicit anyRecipient:true");
    stored = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`);
    expect(stored.mailAccess?.send?.mode).toBe("draft");

    // Allowlist: an address and a domain (mixed case, normalised by the daemon) save as the validator returns them.
    await page.getByTestId("profile-mail-send-addresses").fill("Dana@Example.COM");
    await page.getByTestId("profile-mail-send-domains").fill("Partner.Example.org");
    await page.getByTestId("profile-mail-send-maxPerHour").fill("4");
    await save.click();
    await expect(page.getByTestId("profile-save-error")).toHaveCount(0);
    await expect.poll(async () => (await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`)).mailAccess?.send?.mode).toBe("send");
    stored = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`);
    expect(stored.mailAccess?.send).toEqual({ connectionId: conn.id, mode: "send", recipients: { addresses: ["Dana@example.com"], domains: ["partner.example.org"] }, maxPerHour: 4, maxPerHourProfile: 30, maxRecipientsPerMail: 5 });
    expect(stored.mailAccess?.send?.anyRecipient).toBeUndefined();

    // Drafts mode keeps the stored lists on screen (read-only, still validated on save), so a refusal about them
    // never points at a hidden field. Back to send mode, they are editable again. (The text is what the human
    // typed; the stored, normalised value was asserted above.)
    await page.getByTestId("profile-mail-send-mode-draft").check();
    await expect(page.getByTestId("profile-mail-send-addresses")).toHaveValue("Dana@Example.COM");
    await expect(page.getByTestId("profile-mail-send-addresses")).not.toBeEditable();
    await expect(page.getByTestId("profile-mail-send-domains")).toHaveValue("Partner.Example.org");
    await expect(page.getByTestId("profile-mail-send-domains")).not.toBeEditable();
    await expect(page.getByTestId("profile-mail-send-lists-kept")).toContainText("still checked when you save");
    await page.getByTestId("profile-mail-send-mode-send").check();
    await expect(page.getByTestId("profile-mail-send-addresses")).toBeEditable();
    await expect(page.getByTestId("profile-mail-send-lists-kept")).toHaveCount(0);

    // Any recipient: an explicit tick, lists cleared. Saved as anyRecipient:true.
    await page.getByTestId("profile-mail-send-addresses").fill("");
    await page.getByTestId("profile-mail-send-domains").fill("");
    await page.getByTestId("profile-mail-send-any").check();
    await save.click();
    await expect(page.getByTestId("profile-save-error")).toHaveCount(0);
    await expect.poll(async () => (await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`)).mailAccess?.send?.anyRecipient).toBe(true);
    stored = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`);
    expect(stored.mailAccess?.send?.recipients).toEqual({ addresses: [], domains: [] });

    // Reload: the editor re-seeds from the store. Turning send off clears the grant entirely (no read folders).
    await openActorsProfile(page, base, profile.name);
    await expect(page.getByTestId("profile-mail-send-mode-send")).toBeChecked();
    await expect(page.getByTestId("profile-mail-send-any")).toBeChecked();

    // Send -> drafts drops the tick: the stored grant has NO anyRecipient key at all (not false, not true).
    await page.getByTestId("profile-mail-send-mode-draft").check();
    await expect(page.getByTestId("profile-mail-send-any")).toHaveCount(0);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`)).mailAccess?.send?.mode).toBe("draft");
    stored = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`);
    expect(Object.keys(stored.mailAccess!.send!)).not.toContain("anyRecipient");

    // A drafts grant that still carries anyRecipient:true (only a REST write can store one) is shown, disabled,
    // with a note, and the page does not rewrite it on load.
    const restGrant: SendGrant = { ...stored.mailAccess!.send!, recipients: { addresses: ["dana@example.com"], domains: [] }, anyRecipient: true };
    await apiJson(`${base}/api/profiles/${encodeURIComponent(profile.id)}`, { method: "PUT", body: JSON.stringify({ mailAccess: { folders: [], send: restGrant } }) });
    await openActorsProfile(page, base, profile.name);
    await expect(page.getByTestId("profile-mail-send-mode-draft")).toBeChecked();
    await expect(page.getByTestId("profile-mail-send-any")).toBeChecked();
    await expect(page.getByTestId("profile-mail-send-any")).toBeDisabled();
    await expect(page.getByTestId("profile-mail-send-any-kept")).toContainText("Switch to Send mail to change it");
    await expect(page.getByTestId("profile-mail-send-addresses")).toHaveValue("dana@example.com");
    stored = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`);
    expect(stored.mailAccess?.send).toEqual(restGrant);

    await page.getByTestId("profile-mail-send-toggle").uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(profile.id)}`)).mailAccess ?? null).toBeNull();
  });

  test("the agent mail log lists seeded ledger rows, never a body", async ({ page, loomDaemon }) => {
    const base = loomDaemon.baseURL;
    const conn = await createMailConnectionRest(base, uniq("Mail Log"));
    const tag = uniq("subj");
    const sessionId = "4e8d6e1c-0000-4000-8000-000000000001";
    const ids = await loomDaemon.seedMailSendEvents([
      { sessionId, connectionId: conn.id, recipients: ["dana@example.com"], subject: `${tag} sent`, outcome: "sent", copy: "saved", tsAgoMs: 5_000 },
      { sessionId, connectionId: conn.id, recipients: ["dana@example.com", "lee@example.com"], subject: `${tag} partial`, outcome: "smtp-partial", accepted: 1, tsAgoMs: 4_000 },
      { sessionId, connectionId: conn.id, recipients: ["dana@example.com"], subject: `${tag} timeout`, outcome: "smtp-timeout", tsAgoMs: 3_000 },
      { sessionId, connectionId: conn.id, recipients: ["mallory@evil.example"], subject: `${tag} refused`, outcome: "refused-recipient", tsAgoMs: 2_000 },
      { sessionId, connectionId: conn.id, mode: "draft", recipients: ["dana@example.com"], subject: `${tag} draft`, outcome: "draft-failed", copy: "failed:imap-no-folder", tsAgoMs: 1_000 },
    ]);

    // The REST row shape: time, session, recipients, subject, outcome; no body/text field exists to leak.
    const api = await apiJson<{ events: Record<string, unknown>[] }>(`${base}/api/mail/send-events?limit=50`);
    const mine = api.events.filter((e) => ids.includes(e.id as string));
    expect(mine).toHaveLength(5);
    for (const e of mine) for (const k of ["body", "text", "html"]) expect(e).not.toHaveProperty(k);

    await openConnections(page, base);
    const log = page.getByTestId("mail-send-log");
    await expect(log).toBeVisible();
    const row = (id: string) => log.getByTestId(`mail-send-row-${id}`);
    const [sentId, partialId, timeoutId, refusedId, draftId] = ids as [string, string, string, string, string];
    await expect(row(sentId).getByTestId("mail-send-subject")).toHaveText(`${tag} sent`);
    await expect(row(sentId).getByTestId("mail-send-recipients")).toHaveText("dana@example.com");
    await expect(row(sentId).getByTestId("mail-send-outcome")).toHaveText("Sent");
    await expect(row(sentId)).toContainText("copy in Sent saved");
    await expect(row(sentId).getByRole("link", { name: sessionId.slice(0, 8) })).toHaveAttribute("href", `/session/${sessionId}`);
    await expect(row(partialId).getByTestId("mail-send-outcome")).toHaveText("Delivered to 1 of 2");
    await expect(row(partialId).getByTestId("mail-send-recipients")).toContainText("dana@example.com");
    await expect(row(partialId).getByTestId("mail-send-recipients")).toContainText("lee@example.com");
    await expect(row(timeoutId).getByTestId("mail-send-outcome")).toHaveText("Delivery unknown, counted as sent");
    await expect(row(timeoutId)).toContainText("smtp-timeout");
    await expect(row(refusedId).getByTestId("mail-send-outcome")).toHaveText("Refused: recipient not allowed");
    await expect(row(draftId)).toContainText("Draft");
    await expect(row(draftId)).toContainText("copy in Drafts failed (imap-no-folder)");
    // Newest first.
    const order = await log.locator("tbody tr").evaluateAll((trs) => trs.map((t) => t.getAttribute("data-testid")));
    expect(order.indexOf(`mail-send-row-${draftId}`)).toBeLessThan(order.indexOf(`mail-send-row-${sentId}`));

    // Revoking the account (the last mail account this daemon has, once the other specs' rows are gone) keeps
    // the log on screen: that is when the owner most needs to see what was sent through it. Its rows now name a
    // deleted account. The page is reloaded so the decision is made from fresh reads, not a stale cache.
    for (const c of (await apiJson<ConnRow[]>(`${base}/api/connections`)).filter((r) => r.authScheme === "mail")) {
      const res = await fetch(`${base}/api/connections/${encodeURIComponent(c.id)}`, { method: "DELETE" });
      expect(res.ok).toBe(true);
    }
    expect((await apiJson<ConnRow[]>(`${base}/api/connections`)).some((r) => r.authScheme === "mail")).toBe(false);
    await openConnections(page, base);
    await expect(log).toBeVisible();
    await expect(row(sentId).getByTestId("mail-send-subject")).toHaveText(`${tag} sent`);
    await expect(row(sentId)).toContainText("deleted account");
  });
});
