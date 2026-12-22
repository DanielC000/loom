// The "Send mail" half of the Profiles mail-access capability (card 4e8d6e1c, grant from card 20eee6b2).
//
// Edits `Profile.mailAccess.send`. HUMAN-only: `mailAccess` is on the daemon's AGENT_FORBIDDEN_PROFILE_KEYS, so this
// control and the loopback REST behind it are the only way a send grant is set. The daemon's `checkSendGrant` is
// the one definition of a valid grant; this editor shapes the value and shows the validator's refusal verbatim
// (the Profiles save error), never a second client-side rule set.
//
// @decision 20eee6b2 — "any recipient" is only ever an explicit tick, never inferred from empty lists.
import { useEffect, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { MAIL_CONNECTION_MAX_PER_HOUR, MAIL_SEND_DEFAULTS, MAIL_SEND_LIMITS, type MailSendGrant } from "@loom/shared";
import { api } from "../lib/api";
import { workspaceTabHref } from "../nav";
import { color, font, fs, radius } from "../theme";
import { Input, Select } from "./ui";

/** Split a list field on whitespace, commas and semicolons; blanks dropped. Normalisation is the daemon's job. */
export const splitList = (text: string): string[] => text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);

/** A fresh grant: drafts only, no recipients, the shipped default limits. */
export function defaultSendGrant(connectionId: string): MailSendGrant {
  return { connectionId, mode: "draft", recipients: { addresses: [], domains: [] }, ...MAIL_SEND_DEFAULTS };
}

/** A whole number is stored as a number; anything else is kept as typed so the validator's own message names it. */
const numValue = (raw: string): number => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : (raw as unknown as number));

const label: CSSProperties = { fontFamily: font.ui, fontSize: fs.sm, fontWeight: 700, color: color.text2 };
const sub: CSSProperties = { fontWeight: 400, color: color.text3, fontSize: fs.sm, lineHeight: 1.5 };
const area: CSSProperties = {
  width: "100%", boxSizing: "border-box", resize: "vertical", fontFamily: font.mono, fontSize: fs.mono, lineHeight: 1.45,
  background: color.surface, color: color.text, border: `1px solid ${color.lineStrong}`, borderRadius: radius.sm, padding: 8,
};
const areaReadOnly: CSSProperties = { ...area, background: color.inset, color: color.text2, border: `1px solid ${color.line}`, resize: "none" };

export function MailSendGrantEditor({ value, onChange }: { value: MailSendGrant; onChange: (next: MailSendGrant) => void }) {
  const conns = useQuery({ queryKey: ["connections"], queryFn: ({ signal }) => api.connections(signal) });
  const mailConns = (conns.data ?? []).filter((c) => c.authScheme === "mail");
  const known = mailConns.some((c) => c.id === value.connectionId);

  // List and number fields keep the human's own text while typing; the grant holds the parsed value. The text is
  // re-seeded only when the grant moved for another reason (a server-side change, a save that normalised it).
  const [addrText, setAddrText] = useState(value.recipients.addresses.join("\n"));
  const [domText, setDomText] = useState(value.recipients.domains.join("\n"));
  const [perHour, setPerHour] = useState(String(value.maxPerHour));
  const [perProfile, setPerProfile] = useState(String(value.maxPerHourProfile));
  const [perMail, setPerMail] = useState(String(value.maxRecipientsPerMail));
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  useEffect(() => {
    if (!sameList(splitList(addrText), value.recipients.addresses)) setAddrText(value.recipients.addresses.join("\n"));
    if (!sameList(splitList(domText), value.recipients.domains)) setDomText(value.recipients.domains.join("\n"));
    if (String(numValue(perHour)) !== String(value.maxPerHour)) setPerHour(String(value.maxPerHour));
    if (String(numValue(perProfile)) !== String(value.maxPerHourProfile)) setPerProfile(String(value.maxPerHourProfile));
    if (String(numValue(perMail)) !== String(value.maxRecipientsPerMail)) setPerMail(String(value.maxRecipientsPerMail));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const patch = (p: Partial<MailSendGrant>) => onChange({ ...value, ...p });
  const sendMode = value.mode === "send";
  const anyRecipient = value.anyRecipient === true;
  const hasLists = value.recipients.addresses.length > 0 || value.recipients.domains.length > 0;
  const noRecipients = !hasLists && !anyRecipient;
  // In drafts mode the lists (and a stored any-recipient tick) stay on screen whenever they hold anything: the
  // validator still checks them on save, so a refusal about them must never point at a hidden field, and a
  // stored grant must never carry "any recipient" out of sight. They are read-only there; Send mail edits them.
  const showRecipients = sendMode || hasLists || anyRecipient;
  // Only claim the account is gone once the list has actually loaded without it.
  const missingLabel = !value.connectionId ? "Choose an account"
    : conns.isSuccess ? "Missing account (deleted?)"
      : conns.isError ? "Account list unavailable" : "Loading accounts…";

  return (
    <div data-testid="profile-mail-send" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={label}>Account</span>
        <Select aria-label="Mail account to send from" data-testid="profile-mail-send-connection" value={value.connectionId}
          onChange={(e) => patch({ connectionId: e.target.value })}>
          {!known && <option value={value.connectionId}>{missingLabel}</option>}
          {mailConns.map((c) => (
            <option key={c.id} value={c.id}>{c.name}{c.mail ? ` (${c.mail.fromAddress})` : ""}</option>
          ))}
        </Select>
        {conns.isSuccess && mailConns.length === 0 && (
          <span data-testid="profile-mail-send-no-account" style={sub}>
            No mail account yet. Add one under <Link to={`${workspaceTabHref("settings")}&section=connections`} className="loom-inlinelink">Settings, Connections</Link> (Email account), then pick it here.
          </span>
        )}
      </label>

      <div role="radiogroup" aria-label="What the agent may do" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={label}>What the agent may do</span>
        {([
          ["draft", "Save drafts only", "The agent writes a mail into your Drafts folder. Nothing leaves your account until you send it yourself."],
          ["send", "Send mail", "The agent sends the mail itself, only to the recipients you allow below."],
        ] as const).map(([mode, title, desc]) => (
          <label key={mode} style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
            <input type="radio" name="profile-mail-send-mode" data-testid={`profile-mail-send-mode-${mode}`} checked={value.mode === mode}
              // Leaving Send drops "any recipient": it means nothing for drafts and must never sit ticked out of sight.
              onChange={() => patch(mode === "draft" ? { mode, anyRecipient: undefined } : { mode })}
              style={{ accentColor: color.accent, marginTop: 3, flexShrink: 0 }} />
            <span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
              <span style={{ fontSize: fs.body, color: color.text }}>{title}</span>
              <span style={sub}>{desc}</span>
            </span>
          </label>
        ))}
      </div>

      {showRecipients && (
        <>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <label style={{ flex: "1 1 220px", minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={label}>Allowed addresses</span>
              <textarea aria-label="Allowed recipient addresses" data-testid="profile-mail-send-addresses" rows={3} value={addrText} spellCheck={false}
                readOnly={!sendMode} placeholder={sendMode ? "dana@example.com\none per line" : "none"} style={sendMode ? area : areaReadOnly}
                onChange={(e) => { setAddrText(e.target.value); patch({ recipients: { ...value.recipients, addresses: splitList(e.target.value) } }); }} />
            </label>
            <label style={{ flex: "1 1 180px", minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={label}>Allowed domains</span>
              <textarea aria-label="Allowed recipient domains" data-testid="profile-mail-send-domains" rows={3} value={domText} spellCheck={false}
                readOnly={!sendMode} placeholder={sendMode ? "example.com\none per line" : "none"} style={sendMode ? area : areaReadOnly}
                onChange={(e) => { setDomText(e.target.value); patch({ recipients: { ...value.recipients, domains: splitList(e.target.value) } }); }} />
            </label>
          </div>
          {sendMode ? (
            <span style={sub}>
              Every recipient (To and Cc) must be on these lists, or nothing is sent. A domain covers exactly that domain, not its subdomains.
              The part before the @ is case-sensitive.
            </span>
          ) : (
            <span data-testid="profile-mail-send-lists-kept" style={sub}>
              Kept for Send mail and still checked when you save, though drafts are not limited by them. Switch to Send mail to change them.
            </span>
          )}

          {sendMode ? (
            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "8px 10px", background: color.surface, border: `1px solid ${anyRecipient ? color.attn : color.line}`, borderRadius: radius.sm, cursor: "pointer" }}>
              <input type="checkbox" data-testid="profile-mail-send-any" checked={anyRecipient}
                onChange={(e) => patch({ anyRecipient: e.target.checked ? true : undefined })}
                style={{ accentColor: color.accent, width: 15, height: 15, marginTop: 2, flexShrink: 0 }} />
              <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <span style={{ fontSize: fs.body, color: color.text }}>Allow any recipient</span>
                <span data-testid="profile-mail-send-any-warning" style={{ ...sub, color: color.attnText }}>
                  A mail the agent reads can tell it to send. With this on, one hostile message in a folder it can read is enough
                  to make it mail anyone, from your address. Prefer the address and domain lists above.
                </span>
              </span>
            </label>
          ) : anyRecipient && (
            // Only a stored grant can reach this (the radio drops the tick when leaving Send): show it, never rewrite it.
            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "8px 10px", background: color.inset, border: `1px solid ${color.attn}`, borderRadius: radius.sm }}>
              <input type="checkbox" data-testid="profile-mail-send-any" checked disabled readOnly
                style={{ accentColor: color.accent, width: 15, height: 15, marginTop: 2, flexShrink: 0 }} />
              <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <span style={{ fontSize: fs.body, color: color.text2 }}>Allow any recipient</span>
                <span data-testid="profile-mail-send-any-kept" style={{ ...sub, color: color.attnText }}>
                  On in the stored grant (set outside this page). It does nothing for drafts, but it applies the moment this profile is
                  switched to Send mail. Switch to Send mail to change it.
                </span>
              </span>
            </label>
          )}

          {sendMode && noRecipients && (
            <span data-testid="profile-mail-send-needs-recipient" style={{ ...sub, color: color.text2 }}>
              Add at least one address or domain (or allow any recipient) before saving: an empty list never means anyone.
            </span>
          )}
        </>
      )}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {([
          ["Sends per hour, per session", perHour, setPerHour, "maxPerHour", MAIL_SEND_LIMITS.maxPerHour],
          ["Sends per hour, whole profile", perProfile, setPerProfile, "maxPerHourProfile", MAIL_SEND_LIMITS.maxPerHourProfile],
          ["Recipients per mail", perMail, setPerMail, "maxRecipientsPerMail", MAIL_SEND_LIMITS.maxRecipientsPerMail],
        ] as const).map(([title, text, setText, key, max]) => (
          <label key={key} style={{ flex: "1 1 150px", minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={label}>{title}</span>
            <Input aria-label={title} data-testid={`profile-mail-send-${key}`} value={text} inputMode="numeric"
              onChange={(e) => { setText(e.target.value); patch({ [key]: numValue(e.target.value) } as Partial<MailSendGrant>); }} />
            <span style={sub}>1 to {max}</span>
          </label>
        ))}
      </div>
      <span style={sub}>
        Each account also stops at {MAIL_CONNECTION_MAX_PER_HOUR} sends an hour across every profile that uses it. Drafts and refusals
        do not count; a mail whose delivery is unknown does. Every send, draft and refusal is listed in the agent mail log under
        Settings, Connections.
      </span>
    </div>
  );
}
