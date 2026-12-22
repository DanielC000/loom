// The owner's audit of agent mail sends and drafts (card 4e8d6e1c, ledger from card 20eee6b2).
//
// Reads the human-only loopback `GET /api/mail/send-events`: time, session, account, recipients, subject and
// outcome. The daemon never stores a body, so there is nothing here that could show one. The outcome code is
// shown as stored (beside a plain-words label) so a row can be matched to the ledger and to what the agent was told.
import type { CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, type MailSendEventRow } from "../lib/api";
import { color, font, fs, type Tone } from "../theme";
import { Badge, Panel, SectionLabel } from "./ui";

/** Plain words + tone for an outcome code. "Possibly delivered" outcomes are attn: they count as sent. */
export function mailOutcomeView(e: Pick<MailSendEventRow, "outcome" | "accepted" | "recipients">): { label: string; tone: Tone } {
  const o = e.outcome;
  switch (o) {
    case "sent": return { label: "Sent", tone: "live" };
    case "drafted": return { label: "Draft saved", tone: "live" };
    case "attempting": return { label: "Sending", tone: "work" };
    case "smtp-partial": return { label: `Delivered to ${e.accepted ?? "some"} of ${e.recipients.length}`, tone: "attn" };
    case "smtp-timeout":
    case "smtp-error":
    case "delivery-unknown": return { label: "Delivery unknown, counted as sent", tone: "attn" };
    case "smtp-rejected": return { label: "Rejected by the server", tone: "danger" };
    case "smtp-auth": return { label: "Sign-in refused", tone: "danger" };
    case "smtp-tls": return { label: "TLS failed", tone: "danger" };
    case "smtp-connect": return { label: "Could not connect", tone: "danger" };
    case "invalid-message": return { label: "Invalid message", tone: "danger" };
    case "draft-failed": return { label: "Draft not saved", tone: "danger" };
    case "refused-recipient": return { label: "Refused: recipient not allowed", tone: "muted" };
    case "refused-rate": return { label: "Refused: hourly limit", tone: "muted" };
    case "refused-duplicate": return { label: "Refused: duplicate", tone: "muted" };
    case "refused-mode": return { label: "Refused: drafts only", tone: "muted" };
    case "refused-suppressed": return { label: "Further refusals not logged this hour", tone: "muted" };
    default: return o.startsWith("refused-") ? { label: "Refused", tone: "muted" } : { label: o, tone: "muted" };
  }
}

/** "saved" / "failed:<code>" → a short note; "none" or null → nothing. */
function copyNote(copy: string | null, mode: "send" | "draft"): string | null {
  const where = mode === "draft" ? "Drafts" : "Sent";
  if (copy === "saved") return `copy in ${where} saved`;
  if (copy?.startsWith("failed:")) return `copy in ${where} failed (${copy.slice(7)})`;
  return null;
}

const th: CSSProperties = {
  textAlign: "left", color: color.text2, fontFamily: font.ui, fontSize: fs.xs, fontWeight: 700,
  padding: "0 10px 8px", borderBottom: `1px solid ${color.line}`, whiteSpace: "nowrap",
};
const td: CSSProperties = { padding: "8px 10px", verticalAlign: "top", color: color.text2 };
const mono: CSSProperties = { fontFamily: font.mono, fontSize: fs.mono };

/** The ledger read, shared by the log and by Settings' decision to show it (one cached query, one fetch). */
export const useMailSendEvents = () =>
  useQuery({ queryKey: ["mail-send-events"], queryFn: ({ signal }) => api.mailSendEvents(signal), refetchInterval: 30_000 });

export function MailSendLog({ connectionName }: { connectionName: (id: string) => string | null }) {
  const q = useMailSendEvents();
  const rows = q.data?.events ?? [];
  return (
    <Panel data-testid="mail-send-log">
      <SectionLabel style={{ margin: "0 0 4px" }}>Agent mail log{q.data ? ` (${rows.length})` : ""}</SectionLabel>
      <p style={{ color: color.text3, fontSize: fs.sm, margin: "0 0 10px", lineHeight: 1.5 }}>
        Every mail an agent sent or saved as a draft through a mail account, newest first, including the ones Loom refused.
        Message text is never stored, so it is not shown here.
      </p>
      {q.isLoading && <span style={{ color: color.text3, fontSize: fs.sm }}>loading the mail log…</span>}
      {q.isError && <span role="alert" style={{ color: color.danger, fontSize: fs.sm }}>Could not load the mail log: {(q.error as Error).message}</span>}
      {q.data && rows.length === 0 && (
        <span data-testid="mail-send-log-empty" style={{ color: color.text3, fontSize: fs.body }}>No agent has sent or drafted a mail yet.</span>
      )}
      {rows.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: fs.sm }}>
            <thead>
              <tr>{["Time", "Session", "Recipients", "Subject", "Outcome"].map((h) => <th key={h} style={th}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const view = mailOutcomeView(e);
                const note = copyNote(e.copy, e.mode);
                const at = new Date(e.ts);
                const account = connectionName(e.connectionId);
                return (
                  <tr key={e.id} data-testid={`mail-send-row-${e.id}`} data-outcome={e.outcome} style={{ borderBottom: `1px solid ${color.line}` }}>
                    <td style={{ ...td, ...mono, whiteSpace: "nowrap" }} title={at.toISOString()}>
                      <span style={{ display: "block" }}>{at.toLocaleDateString()}</span>
                      <span style={{ display: "block", color: color.text3 }}>{at.toLocaleTimeString()}</span>
                    </td>
                    <td style={{ ...td, whiteSpace: "nowrap" }}>
                      <Link to={`/session/${e.sessionId}`} title={e.sessionId} className="loom-inlinelink" style={mono}>{e.sessionId.slice(0, 8)}</Link>
                      <span style={{ display: "block", color: color.text3, maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis" }} title={account ?? e.connectionId}>
                        {account ?? "deleted account"}
                      </span>
                    </td>
                    <td data-testid="mail-send-recipients" style={{ ...td, ...mono, minWidth: 180 }}>
                      {e.recipients.length === 0
                        ? <span style={{ color: color.text3, fontFamily: font.ui }}>none</span>
                        : e.recipients.map((r) => <span key={r} style={{ display: "block", overflowWrap: "anywhere" }}>{r}</span>)}
                    </td>
                    <td style={{ ...td, color: color.text, minWidth: 160 }}>
                      {e.mode === "draft" && <span style={{ marginRight: 6 }}><Badge tone="muted">Draft</Badge></span>}
                      <span data-testid="mail-send-subject">{e.subject || <span style={{ color: color.text3 }}>no subject</span>}</span>
                    </td>
                    <td style={{ ...td, minWidth: 170 }}>
                      <span style={{ display: "flex", flexDirection: "column", gap: 3, alignItems: "flex-start" }}>
                        <Badge tone={view.tone} data-testid="mail-send-outcome">{view.label}</Badge>
                        <span style={{ ...mono, color: color.text3 }}>{e.outcome}</span>
                        {note && <span style={{ color: color.text3 }}>{note}</span>}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
