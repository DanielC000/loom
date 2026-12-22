// Mail connections in the Connections UI (card 4e8d6e1c, backend record 20eee6b2).
//
// Three invariants this file holds, each the reason for a shape below:
//   1. The password is WRITE-ONLY. It lives in the create form's draft until the single POST (or in the edit
//      form until the single PUT), and nothing here renders it from a server read: ConnectionMetadata carries
//      only the non-secret `mail` config. A blank password on edit means "keep the stored one".
//   2. The daemon owns every rule. This form only shapes the body; a refusal (a bad address, a port out of
//      range, plaintext security) comes back from the validator and is shown verbatim.
//   3. A provider preset only fills the server fields while they still hold the previous preset's value (or are
//      blank), so picking a provider never overwrites what the human typed (decision 2790ce05's posture).
import { useState, type CSSProperties, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ConnectionMetadata } from "@loom/shared";
import { api, type MailConnectionBody } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { color, font, fs } from "../theme";
import { Badge, Button, Input, Select } from "./ui";

export type MailProvider = "generic" | "gmail" | "outlook";
type Security = "tls" | "starttls";

/** The server fields a provider preset fills. `imapHost` "" means "same as the SMTP host". */
interface ProviderServer { host: string; smtpPort: string; smtpSecurity: Security; imapHost: string; imapPort: string; saveSentCopy: boolean }

const PROVIDERS: Record<MailProvider, { label: string; server: ProviderServer; note: string }> = {
  generic: {
    label: "Other provider",
    server: { host: "", smtpPort: "587", smtpSecurity: "starttls", imapHost: "", imapPort: "993", saveSentCopy: true },
    note: "Use the SMTP and IMAP settings your provider publishes for mail apps. Port 587 is usually STARTTLS and 465 is TLS; plaintext is not supported.",
  },
  gmail: {
    label: "Gmail (app password)",
    server: { host: "smtp.gmail.com", smtpPort: "465", smtpSecurity: "tls", imapHost: "imap.gmail.com", imapPort: "993", saveSentCopy: false },
    note: "Gmail refuses your normal password here. Turn on 2-Step Verification, then create an app password (Google Account, Security, App passwords) and paste it below. Gmail files its own copy in Sent, so Loom does not save one.",
  },
  outlook: {
    label: "Outlook / Microsoft",
    server: { host: "smtp-mail.outlook.com", smtpPort: "587", smtpSecurity: "starttls", imapHost: "outlook.office365.com", imapPort: "993", saveSentCopy: false },
    note: "Microsoft is retiring password sign-in for mail apps, so your account may refuse it. This works only where Microsoft still accepts an app password; OAuth sign-in is not supported yet. Outlook files its own copy in Sent, so Loom does not save one.",
  },
};

/** The create form's mail-specific draft. Owned by the parent ConnectionForm (not this component) so a
 *  connector-preset switch away and back never discards a typed password (decision 2790ce05's posture).
 *  The SMTP host is the parent's shared `host`. */
export interface MailDraft {
  provider: MailProvider;
  smtpPort: string;
  smtpSecurity: Security;
  imapHost: string;
  imapPort: string;
  user: string;
  fromAddress: string;
  fromName: string;
  password: string;
  saveSentCopy: boolean;
  sentFolder: string;
  draftsFolder: string;
}

export function emptyMailDraft(): MailDraft {
  const s = PROVIDERS.generic.server;
  return {
    provider: "generic", smtpPort: s.smtpPort, smtpSecurity: s.smtpSecurity, imapHost: s.imapHost, imapPort: s.imapPort,
    user: "", fromAddress: "", fromName: "", password: "", saveSentCopy: s.saveSentCopy, sentFolder: "", draftsFolder: "",
  };
}

/** A whole number is sent as a number; anything else is sent as typed so the daemon's own message names it. */
const portValue = (raw: string): number => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : (raw as unknown as number));

/** The POST body for a new mail connection, or a local "required field" message. */
export function buildMailCreateBody(name: string, host: string, d: MailDraft, projectId: string | null):
  { ok: true; body: Parameters<typeof api.createMailConnection>[0] } | { ok: false; error: string } {
  if (!name.trim()) return { ok: false, error: "A name is required." };
  if (!host.trim()) return { ok: false, error: "An SMTP host is required." };
  if (!d.user.trim()) return { ok: false, error: "A login user is required." };
  if (!d.fromAddress.trim()) return { ok: false, error: "A From address is required." };
  if (d.password === "") return { ok: false, error: "A password or app password is required." };
  return {
    ok: true,
    body: {
      name: name.trim(), host: host.trim(), password: d.password, projectId,
      smtpPort: portValue(d.smtpPort), smtpSecurity: d.smtpSecurity, imapPort: portValue(d.imapPort),
      ...(d.imapHost.trim() !== "" ? { imapHost: d.imapHost.trim() } : {}),
      user: d.user.trim(), fromAddress: d.fromAddress.trim(),
      ...(d.fromName.trim() !== "" ? { fromName: d.fromName.trim() } : {}),
      saveSentCopy: d.saveSentCopy,
      ...(d.sentFolder.trim() !== "" ? { sentFolder: d.sentFolder.trim() } : {}),
      ...(d.draftsFolder.trim() !== "" ? { draftsFolder: d.draftsFolder.trim() } : {}),
    },
  };
}

const fieldLabel: CSSProperties = { fontFamily: font.ui, fontSize: fs.sm, fontWeight: 700, color: color.text2 };
const hintStyle: CSSProperties = { color: color.text3, fontSize: fs.sm, lineHeight: 1.5 };
const Hint = ({ children }: { children: ReactNode }) => <span style={hintStyle}>{children}</span>;
const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
    <span style={fieldLabel}>{label}</span>
    {children}
  </label>
);
const optional = <span style={{ fontWeight: 400, color: color.text3 }}> (optional)</span>;

const PASSWORD_LIMIT_HINT = "A password with non-ASCII characters works for sending, but saving the copy in Sent or Drafts then fails (a sent mail is still sent; a draft is not saved).";
const FOLDER_LIMIT_HINT = "Leave blank to use the folders the server marks as Sent and Drafts. Only plain ASCII folder names work in this version: a name such as \"Entwürfe\" is refused, never translated.";

/** The server + identity fields shared by the create and edit forms. Pure view over a value/patch pair. */
function MailServerFields({ v, set, host, setHost, idPrefix }: {
  v: Omit<MailDraft, "provider" | "password">;
  set: (p: Partial<MailDraft>) => void;
  host: string; setHost: (h: string) => void;
  idPrefix: string;
}) {
  return (
    <>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 220px", minWidth: 0 }}>
          <Field label="SMTP host"><Input aria-label="SMTP host" data-testid={`${idPrefix}-smtp-host`} value={host} onChange={(e) => setHost(e.target.value)} placeholder="smtp.example.com" spellCheck={false} /></Field>
        </div>
        <div style={{ flex: "0 0 96px" }}>
          <Field label="Port"><Input aria-label="SMTP port" data-testid={`${idPrefix}-smtp-port`} value={v.smtpPort} onChange={(e) => set({ smtpPort: e.target.value })} inputMode="numeric" spellCheck={false} style={{ width: "100%", boxSizing: "border-box" }} /></Field>
        </div>
        <div style={{ flex: "0 0 150px" }}>
          <Field label="Security">
            <Select aria-label="SMTP security" data-testid={`${idPrefix}-smtp-security`} value={v.smtpSecurity} onChange={(e) => set({ smtpSecurity: e.target.value as Security })} style={{ width: "100%" }}>
              <option value="starttls">STARTTLS</option>
              <option value="tls">TLS</option>
            </Select>
          </Field>
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 220px", minWidth: 0 }}>
          <Field label="IMAP host">
            <Input aria-label="IMAP host" data-testid={`${idPrefix}-imap-host`} value={v.imapHost} onChange={(e) => set({ imapHost: e.target.value })} placeholder={host.trim() ? `same as SMTP host (${host.trim()})` : "same as SMTP host"} spellCheck={false} />
          </Field>
        </div>
        <div style={{ flex: "0 0 96px" }}>
          <Field label="Port"><Input aria-label="IMAP port" data-testid={`${idPrefix}-imap-port`} value={v.imapPort} onChange={(e) => set({ imapPort: e.target.value })} inputMode="numeric" spellCheck={false} style={{ width: "100%", boxSizing: "border-box" }} /></Field>
        </div>
      </div>
      <Hint>IMAP is used only to file a copy in Sent or Drafts, always over TLS. Loom never reads mail through this connection.</Hint>
      <Field label="Login user"><Input aria-label="Login user" data-testid={`${idPrefix}-user`} value={v.user} onChange={(e) => set({ user: e.target.value })} placeholder="usually your full email address" spellCheck={false} autoComplete="off" /></Field>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 220px", minWidth: 0 }}>
          <Field label="From address"><Input aria-label="From address" data-testid={`${idPrefix}-from-address`} value={v.fromAddress} onChange={(e) => set({ fromAddress: e.target.value })} placeholder="you@example.com" spellCheck={false} autoComplete="off" /></Field>
        </div>
        <div style={{ flex: "1 1 180px", minWidth: 0 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>From name{optional}</span>
            <Input aria-label="From name" data-testid={`${idPrefix}-from-name`} value={v.fromName} onChange={(e) => set({ fromName: e.target.value })} placeholder="e.g. Dana's assistant" autoComplete="off" />
          </label>
        </div>
      </div>
      <Hint>Every mail an agent sends through this account carries exactly this From. An agent cannot change it.</Hint>
      <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
        <input type="checkbox" data-testid={`${idPrefix}-save-sent-copy`} checked={v.saveSentCopy} onChange={(e) => set({ saveSentCopy: e.target.checked })}
          style={{ accentColor: color.accent, width: 15, height: 15, marginTop: 2, flexShrink: 0 }} />
        <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontSize: fs.body, color: color.text }}>Save a copy of each sent mail in the Sent folder</span>
          <span style={hintStyle}>Turn off for a provider that files its own copy (Gmail, Outlook), or every sent mail appears there twice.</span>
        </span>
      </label>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 180px", minWidth: 0 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Sent folder{optional}</span>
            <Input aria-label="Sent folder" value={v.sentFolder} onChange={(e) => set({ sentFolder: e.target.value })} placeholder="found automatically" spellCheck={false} />
          </label>
        </div>
        <div style={{ flex: "1 1 180px", minWidth: 0 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Drafts folder{optional}</span>
            <Input aria-label="Drafts folder" value={v.draftsFolder} onChange={(e) => set({ draftsFolder: e.target.value })} placeholder="found automatically" spellCheck={false} />
          </label>
        </div>
      </div>
      <Hint>{FOLDER_LIMIT_HINT}</Hint>
    </>
  );
}

/** The mail branch of the New-connection form. Name, SMTP host and scope stay with the parent (shared with the
 *  other connector presets); everything mail-specific is the `draft`. */
export function MailConnectionFields({ host, setHost, draft, setDraft }: {
  host: string; setHost: (v: string) => void;
  draft: MailDraft; setDraft: (fn: (d: MailDraft) => MailDraft) => void;
}) {
  const set = (p: Partial<MailDraft>) => setDraft((d) => ({ ...d, ...p }));
  // A field follows the preset only while it still holds the previous preset's value (or is blank).
  const pickProvider = (next: MailProvider) => {
    const from = PROVIDERS[draft.provider].server, to = PROVIDERS[next].server;
    const follows = <K extends keyof ProviderServer>(k: K, cur: ProviderServer[K]) => cur === from[k] || cur === "";
    if (follows("host", host.trim())) setHost(to.host);
    setDraft((d) => ({
      ...d,
      provider: next,
      smtpPort: follows("smtpPort", d.smtpPort.trim()) ? to.smtpPort : d.smtpPort,
      smtpSecurity: d.smtpSecurity === from.smtpSecurity ? to.smtpSecurity : d.smtpSecurity,
      imapHost: follows("imapHost", d.imapHost.trim()) ? to.imapHost : d.imapHost,
      imapPort: follows("imapPort", d.imapPort.trim()) ? to.imapPort : d.imapPort,
      saveSentCopy: d.saveSentCopy === from.saveSentCopy ? to.saveSentCopy : d.saveSentCopy,
    }));
  };
  return (
    <div data-testid="mail-connection-fields" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <Hint>
        An account agents may send mail or save drafts from, once you allow it on a profile (Profiles, Thunderbird mail,
        Send mail). Creating it here allows nothing by itself.
      </Hint>
      <Field label="Provider">
        <Select aria-label="Mail provider" data-testid="mail-provider" value={draft.provider} onChange={(e) => pickProvider(e.target.value as MailProvider)}>
          {(Object.keys(PROVIDERS) as MailProvider[]).map((p) => <option key={p} value={p}>{PROVIDERS[p].label}</option>)}
        </Select>
      </Field>
      <span data-testid="mail-provider-note" style={{ ...hintStyle, color: color.text2 }}>{PROVIDERS[draft.provider].note}</span>
      <MailServerFields v={draft} set={set} host={host} setHost={setHost} idPrefix="mail-create" />
      <Field label="Password or app password">
        <Input type="password" aria-label="Mail password" data-testid="mail-create-password" value={draft.password} onChange={(e) => set({ password: e.target.value })} spellCheck={false} autoComplete="new-password" />
      </Field>
      <Hint>encrypted at rest immediately · never shown again after this form is submitted. {PASSWORD_LIMIT_HINT}</Hint>
    </div>
  );
}

/** The edit mutation's key, one per row, so a success removes exactly that row's mutations from the cache. */
export const mailEditMutationKey = (connectionId: string) => ["connections", "mail-edit", connectionId] as const;

/** "TLS" / "STARTTLS" for a stored security value. */
const securityLabel = (s: Security) => (s === "tls" ? "TLS" : "STARTTLS");

/** The mail-specific part of a saved connection's row: account, servers, From, the copy policy, and an inline
 *  editor. Never a password field with a value: there is nothing to pre-fill it from. */
export function MailConnectionRowDetail({ c }: { c: ConnectionMetadata }) {
  const qc = useQueryClient();
  const m = c.mail;
  const [editing, setEditing] = useState(false);
  const fromStored = (): Omit<MailDraft, "provider" | "password"> => ({
    smtpPort: String(m?.smtpPort ?? ""), smtpSecurity: m?.smtpSecurity ?? "starttls", imapHost: m?.imapHost ?? "", imapPort: String(m?.imapPort ?? 993),
    user: m?.user ?? "", fromAddress: m?.fromAddress ?? "", fromName: m?.fromName ?? "", saveSentCopy: m?.saveSentCopy ?? true,
    sentFolder: m?.sentFolder ?? "", draftsFolder: m?.draftsFolder ?? "",
  });
  const [v, setV] = useState(fromStored);
  const [name, setName] = useState(c.name);
  const [host, setHost] = useState(c.host);
  const [password, setPassword] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);
  // The variables carry a typed replacement password, and the Mutation lives in the client's MutationCache, not in
  // this hook. This row stays mounted after a save, so the observer never detaches on its own and `gcTime: 0` alone
  // would keep the password there for as long as the page is open. So, as for the ssh and mail create forms: on
  // success (and on cancel) the observer is reset and every mutation under this row's key is removed synchronously.
  // After a failed save it stays while the form is open, like the form's own draft.
  const mutationKey = mailEditMutationKey(c.id);
  const purge = () => {
    save.reset();
    const cache = qc.getMutationCache();
    for (const mu of cache.findAll({ mutationKey, exact: true })) cache.remove(mu);
  };
  const save = useMutation({
    meta: { inlineError: true },
    mutationKey,
    gcTime: 0,
    mutationFn: (b: MailConnectionBody) => api.updateMailConnection(c.id, b),
    onSuccess: () => { setEditing(false); setPassword(""); purge(); void qc.invalidateQueries({ queryKey: ["connections"] }); },
  });
  const open = () => { setV(fromStored()); setName(c.name); setHost(c.host); setPassword(""); setLocalErr(null); purge(); setEditing(true); };
  const cancel = () => { setEditing(false); setPassword(""); purge(); };
  const submit = () => {
    setLocalErr(null);
    if (!name.trim()) { setLocalErr("A name is required."); return; }
    if (!host.trim()) { setLocalErr("An SMTP host is required."); return; }
    // Every config field is sent: the daemon merges over the stored config and re-validates the whole result,
    // and a cleared optional field (null) is how the IMAP host goes back to following the SMTP host.
    save.mutate({
      name: name.trim(), host: host.trim(),
      smtpPort: portValue(v.smtpPort), smtpSecurity: v.smtpSecurity, imapHost: v.imapHost.trim() || null, imapPort: portValue(v.imapPort),
      user: v.user.trim(), fromAddress: v.fromAddress.trim(), fromName: v.fromName.trim() || null, saveSentCopy: v.saveSentCopy,
      sentFolder: v.sentFolder.trim() || null, draftsFolder: v.draftsFolder.trim() || null,
      ...(password !== "" ? { password } : {}),
    });
  };

  return (
    <>
      <div data-testid={`mail-detail-${c.id}`} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", width: "100%" }}>
        {m ? (
          <>
            <span data-testid={`mail-from-${c.id}`} style={{ fontSize: fs.sm, color: color.text2 }}>
              From {m.fromName ? `${m.fromName} ` : ""}<span style={{ fontFamily: font.mono, fontSize: fs.mono }}>{m.fromName ? `<${m.fromAddress}>` : m.fromAddress}</span>
            </span>
            <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text3 }}>
              SMTP {c.host}:{m.smtpPort} {securityLabel(m.smtpSecurity)} · IMAP {m.imapHost ?? c.host}:{m.imapPort}
            </span>
            <Badge tone="muted" title={m.saveSentCopy ? "Loom files a copy of each sent mail in Sent" : "The provider files its own copy in Sent"}>
              {m.saveSentCopy ? "Loom saves the Sent copy" : "Provider saves the Sent copy"}
            </Badge>
          </>
        ) : (
          <Badge tone="attn" title="The stored configuration does not validate; edit and re-save it">Needs re-saving</Badge>
        )}
        {!editing && <Button variant="ghost" onClick={open} data-testid={`mail-edit-open-${c.id}`}>Edit</Button>}
      </div>
      {editing && (
        <div data-testid={`mail-edit-${c.id}`} style={{ display: "flex", flexDirection: "column", gap: 10, width: "100%", paddingTop: 8, borderTop: `1px solid ${color.line}` }}>
          <Hint>A saved change applies the next time an agent sends or saves a draft through this account, not to one already made. The password is never shown; leave it blank to keep the stored one.</Hint>
          <Field label="Name"><Input aria-label="Connection name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <MailServerFields v={v} set={(p) => setV((cur) => ({ ...cur, ...p }))} host={host} setHost={setHost} idPrefix={`mail-edit-${c.id}`} />
          <Field label="Replace password">
            <Input type="password" aria-label="Replacement mail password" data-testid={`mail-edit-password-${c.id}`} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="leave blank to keep the stored password" spellCheck={false} autoComplete="new-password" />
          </Field>
          <Hint>{PASSWORD_LIMIT_HINT}</Hint>
          {(localErr || save.error) && <span role="alert" data-testid={`mail-edit-error-${c.id}`} style={{ ...hintStyle, color: color.danger }}>{localErr ?? errorText(save.error)}</span>}
          <div style={{ display: "flex", gap: 8 }}>
            <Button variant="primary" onClick={submit} disabled={save.isPending}>{save.isPending ? "Saving…" : "Save changes"}</Button>
            <Button variant="ghost" onClick={cancel} disabled={save.isPending}>Cancel</Button>
          </div>
        </div>
      )}
    </>
  );
}
