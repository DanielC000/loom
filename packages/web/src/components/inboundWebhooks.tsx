// Settings → Inbound webhooks (card ce4b3b31): create, list, enable/disable and delete the endpoints the
// daemon serves at `POST /hooks/<path>` (webhooks/ingress.ts). Human-only: every control here calls the
// loopback REST routes, and there is no agent tool for any of it.
//
// The signing secret is the one sensitive value on this surface. It leaves the browser once, in the
// create call, and is shown once afterwards when Loom generated it. It never goes through react-query
// (a mutation keeps its variables in the cache), is never logged, and is dropped from state when the
// reveal is dismissed. The daemon never returns a stored secret, so nothing can bring it back.
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { WEBHOOK_SOURCE_TYPES, type SessionListItem, type WebhookEndpointMetadata, type WebhookSourceType } from "@loom/shared";
import { api } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { useAllAgentLabels } from "../lib/useAllAgents";
import {
  defaultSecretSource, emptyWebhookDraft, generateWebhookSecret, validateWebhookDraft, webhookCreateBody, webhookUrl,
  type SecretSource, type WebhookDraft,
} from "../lib/inboundWebhooks";
import { Badge, Button, Chip, Input, Panel, SectionLabel, Segmented, Select, StatusPill } from "./ui";
import { color, font, fs, radius } from "../theme";

// Defined by vite.config.ts for the dev server only; see the comment there.
declare const __LOOM_DAEMON_ORIGIN__: string | undefined;

/** The origin that serves the daemon's own routes: the page origin in production (the daemon serves
 *  the app), the proxied daemon in dev (the page origin is Vite's). */
function daemonOrigin(): string {
  return typeof __LOOM_DAEMON_ORIGIN__ === "string" ? __LOOM_DAEMON_ORIGIN__ : window.location.origin;
}

const SOURCE_LABEL: Record<WebhookSourceType, string> = {
  generic: "Generic (Loom signature)",
  github: "GitHub",
  stripe: "Stripe",
  standard: "Standard Webhooks",
};

const fieldLabel = { fontFamily: font.ui as string, fontSize: fs.sm, fontWeight: 700, color: color.text2 };
const hint = { fontSize: fs.sm, color: color.text3, lineHeight: 1.5 } as const;
const fieldError = { fontSize: fs.sm, color: color.attnText } as const;

function fmtWhen(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : "never";
}

function sessionLabel(s: SessionListItem): string {
  return `${s.projectName} / ${s.agentName}${s.title ? ` · ${s.title}` : ""}`;
}

/** What one create produced, held only until the reveal is dismissed. `secret` is set only when Loom
 *  generated it: a pasted secret is already in the owner's hands. */
type Created = { endpoint: WebhookEndpointMetadata; url: string; secret: string | null };

export function InboundWebhooksPanel() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);

  // Polled so "last fired" moves while the owner watches a sender being set up; the read is metadata only.
  const endpoints = useQuery({ queryKey: ["webhookEndpoints"], queryFn: ({ signal }) => api.webhookEndpoints(signal), refetchInterval: 15_000 });
  const sessions = useQuery({ queryKey: ["allSessions"], queryFn: ({ signal }) => api.allSessions(signal) });
  const agents = useAllAgentLabels();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["webhookEndpoints"] });

  const toggle = useMutation({
    meta: { inlineError: true },
    mutationFn: (v: { id: string; enabled: boolean }) => api.setWebhookEndpointEnabled(v.id, v.enabled),
    onSuccess: invalidate,
  });
  const remove = useMutation({
    meta: { inlineError: true },
    mutationFn: (id: string) => api.deleteWebhookEndpoint(id),
    onSuccess: invalidate,
  });

  const rows = endpoints.data ?? [];
  const liveSessions = (sessions.data ?? []).filter((s) => !s.archivedAt);
  const targetLabel = (e: WebhookEndpointMetadata): string => {
    if (e.mode === "wake") {
      const s = (sessions.data ?? []).find((x) => x.id === e.targetSessionId);
      if (s) return sessionLabel(s);
      // Archived or deleted: say so rather than print a bare id the owner can't place.
      return e.targetSessionId ? `a session that is no longer listed (${e.targetSessionId.slice(0, 8)})` : "no session";
    }
    const a = agents.data?.find((x) => x.id === e.agentId);
    if (a) return a.label;
    return e.agentId ? `an agent that is no longer listed (${e.agentId.slice(0, 8)})` : "no agent";
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ ...hint, margin: 0, maxWidth: "75ch" }}>
          Let an outside service, such as a game server or GitHub, wake a session or start an agent. Each
          endpoint gets its own unguessable URL and signing secret, and Loom checks the signature before it
          acts. Repeated deliveries are dropped, and an endpoint acts on at most 10 events a minute. Only you
          can manage these; no agent tool can read or change them.
        </p>
      </Panel>

      <Panel>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <SectionLabel style={{ margin: 0 }}>Endpoints ({rows.length})</SectionLabel>
          <span style={{ flex: 1 }} />
          {!adding && (
            <Button variant="primary" onClick={() => { setAdding(true); setCreated(null); }}>New endpoint</Button>
          )}
        </div>

        {created && <CreatedReveal created={created} onDone={() => setCreated(null)} />}

        {endpoints.isLoading && <span style={hint}>Loading endpoints…</span>}
        {endpoints.isError && <span style={{ color: color.danger, fontSize: fs.sm }}>{errorText(endpoints.error)}</span>}

        {adding && (
          <div style={{ marginBottom: 10, padding: 12, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm }}>
            <WebhookForm
              sessions={liveSessions} sessionsLoading={sessions.isLoading}
              agents={agents.data ?? []} agentsLoading={agents.isLoading}
              onCreated={(c) => { setCreated(c); setAdding(false); invalidate(); }}
              onCancel={() => setAdding(false)} />
          </div>
        )}

        {(toggle.isError || remove.isError) && (
          <span style={{ color: color.danger, fontSize: fs.sm }}>{errorText(toggle.error ?? remove.error)}</span>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {rows.length === 0 && !adding && !endpoints.isLoading && !endpoints.isError && (
            <span style={{ color: color.text3, fontSize: fs.body }}>
              No inbound webhooks yet. Create one to let an outside service reach a session.
            </span>
          )}
          {rows.map((e) => (
            <EndpointRow key={e.id} endpoint={e} target={targetLabel(e)}
              toggling={toggle.isPending && toggle.variables?.id === e.id}
              deleting={remove.isPending && remove.variables === e.id}
              onToggle={() => toggle.mutate({ id: e.id, enabled: !e.enabled })}
              onDelete={() => remove.mutate(e.id)} />
          ))}
        </div>
      </Panel>
    </div>
  );
}

function CopyField({ label, value, testId, mono = true }: { label: string; value: string; testId: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { navigator.clipboard?.writeText(value).then(() => setCopied(true)).catch(() => {}); };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={fieldLabel}>{label}</span>
      <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
        <code data-testid={testId} style={{
          flex: 1, minWidth: 0, fontFamily: mono ? font.mono : font.ui, fontSize: fs.mono, color: color.text,
          background: color.inset, border: `1px solid ${color.lineStrong}`, borderRadius: radius.base,
          padding: "8px 10px", wordBreak: "break-all", userSelect: "all",
        }}>{value}</code>
        <Button onClick={copy} aria-label={`Copy ${label.toLowerCase()}`} style={{ whiteSpace: "nowrap" }}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

// Shown once, right after a create. Dismissing it drops the secret from state, so it leaves the DOM.
function CreatedReveal({ created, onDone }: { created: Created; onDone: () => void }) {
  return (
    <section aria-label="New webhook endpoint" data-testid="webhook-created"
      style={{ marginBottom: 12, padding: 14, borderRadius: radius.base, background: color.attnSoft, boxShadow: `inset 0 0 0 1px ${color.attn}`, display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <StatusPill tone="attn" label={created.secret ? "Copy the URL and secret now" : "Copy the URL now"} />
        <span style={{ flex: 1 }} />
        <Button variant="primary" onClick={onDone}>Done</Button>
      </div>
      <p style={{ margin: 0, fontSize: fs.sm, color: color.attnText, maxWidth: "75ch" }}>
        <strong>{created.endpoint.name}</strong> is ready. This is the only time Loom shows its URL
        {created.secret ? " and signing secret" : ""}. Put {created.secret ? "them" : "it"} into the sending
        service before you close this. If you lose {created.secret ? "either" : "it"}, delete the endpoint and create a new one.
      </p>
      <CopyField label="URL" value={created.url} testId="webhook-created-url" />
      {created.secret && <CopyField label="Signing secret" value={created.secret} testId="webhook-created-secret" />}
    </section>
  );
}

function EndpointRow({ endpoint: e, target, toggling, deleting, onToggle, onDelete }: {
  endpoint: WebhookEndpointMetadata; target: string; toggling: boolean; deleting: boolean;
  onToggle: () => void; onDelete: () => void;
}) {
  const [confirmDel, setConfirmDel] = useState(false);
  return (
    <div data-testid={`webhook-row-${e.id}`}
      style={{ padding: "10px 12px", background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: fs.body, color: color.text, fontWeight: 600 }}>{e.name}</span>
        <Chip value={SOURCE_LABEL[e.sourceType]} tone="muted" />
        <span style={{ flex: 1 }} />
        <Badge tone={e.enabled ? "live" : "muted"}>{e.enabled ? "enabled" : "disabled"}</Badge>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", fontSize: fs.sm, color: color.text3 }}>
        <span>{e.mode === "wake" ? "wakes" : "spawns"} <span style={{ color: color.text2 }}>{target}</span></span>
        <span>last fired <span data-testid="webhook-last-fired" style={{ color: color.text2 }}>{fmtWhen(e.lastFiredAt)}</span></span>
        {e.pauseRefusedCount > 0 && (
          <span data-testid="webhook-pause-refused">
            {e.pauseRefusedCount} {e.pauseRefusedCount === 1 ? "request" : "requests"} refused while paused or held, last <span style={{ color: color.text2 }}>{fmtWhen(e.pauseRefusedAt)}</span>
          </span>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Button onClick={onToggle} disabled={toggling}
          title={e.enabled ? "Stop acting on deliveries; the URL answers 404 until you enable it again" : "Act on deliveries again"}>
          {e.enabled ? "Disable" : "Enable"}
        </Button>
        <span style={{ flex: 1 }} />
        {confirmDel ? (
          <>
            <span style={{ color: color.danger, fontSize: fs.sm }}>Delete this endpoint? Its URL stops working for good.</span>
            <Button variant="danger" disabled={deleting} onClick={onDelete}>Delete endpoint</Button>
            <Button onClick={() => setConfirmDel(false)}>Keep</Button>
          </>
        ) : <Button variant="danger" onClick={() => setConfirmDel(true)}>Delete</Button>}
      </div>
    </div>
  );
}

function Labeled({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={fieldLabel}>{label}</span>
      {children}
      {note}
    </label>
  );
}

function GenericSchemeHelp() {
  const code = { fontFamily: font.mono, fontSize: fs.mono, color: color.text2 } as const;
  return (
    <div data-testid="webhook-generic-help"
      style={{ padding: "8px 10px", border: `1px solid ${color.line}`, borderRadius: radius.sm, display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ ...hint, color: color.text2 }}>How a sender signs a generic delivery</span>
      <span style={hint}><code style={code}>X-Loom-Signature: sha256=HMAC(secret, "v1.&lt;deliveryId&gt;.&lt;ts&gt;.&lt;body&gt;")</code> as hex</span>
      <span style={hint}><code style={code}>X-Loom-Timestamp</code> unix seconds, within ±300 s of now</span>
      <span style={hint}><code style={code}>X-Loom-Delivery-Id</code> matching <code style={code}>[A-Za-z0-9_-]{"{1,128}"}</code></span>
      <span style={hint}>Send the body as <code style={code}>application/json</code>, 1 MB at most.</span>
    </div>
  );
}

function WebhookForm({ sessions, sessionsLoading, agents, agentsLoading, onCreated, onCancel }: {
  sessions: SessionListItem[]; sessionsLoading: boolean;
  agents: { id: string; label: string }[]; agentsLoading: boolean;
  onCreated: (c: Created) => void; onCancel: () => void;
}) {
  const [d, setD] = useState<WebhookDraft>(emptyWebhookDraft);
  const [touched, setTouched] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof WebhookDraft>(k: K, v: WebhookDraft[K]) => setD((p) => ({ ...p, [k]: v }));

  const errors = validateWebhookDraft(d);
  const valid = Object.keys(errors).length === 0;
  const managers = sessions.filter((s) => s.role === "manager");
  const others = sessions.filter((s) => s.role !== "manager");

  const submit = async () => {
    setTouched(true);
    if (!valid || pending) return;
    const secret = d.secretSource === "generate" ? generateWebhookSecret(d.sourceType) : d.pastedSecret;
    setPending(true);
    setError(null);
    try {
      const endpoint = await api.createWebhookEndpoint(webhookCreateBody(d, secret));
      onCreated({ endpoint, url: webhookUrl(daemonOrigin(), endpoint.path), secret: d.secretSource === "generate" ? secret : null });
    } catch (e) {
      setError(errorText(e));
      setPending(false);
    }
  };

  const show = (k: keyof typeof errors) => (touched && errors[k] ? <span style={fieldError}>{errors[k]}</span> : null);

  return (
    // A <div>, not a <form>: the kit's Segmented renders type-less buttons, which a form would treat as submits.
    <div role="group" aria-label="New inbound webhook" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
        <Labeled label="Name" note={show("name")}>
          <Input value={d.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. Game server events" />
        </Labeled>
        <Labeled label="Sender">
          <Select value={d.sourceType} onChange={(e) => {
            const st = e.target.value as WebhookSourceType;
            setD((p) => ({ ...p, sourceType: st, secretSource: defaultSecretSource(st) }));
          }}>
            {WEBHOOK_SOURCE_TYPES.map((t) => <option key={t} value={t}>{SOURCE_LABEL[t]}</option>)}
          </Select>
        </Labeled>
      </div>

      {d.sourceType === "generic" && <GenericSchemeHelp />}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={fieldLabel}>When a delivery arrives</span>
        <Segmented ariaLabel="When a delivery arrives" value={d.mode} onChange={(m) => set("mode", m)}
          items={[{ key: "wake", label: "Wake a session" }, { key: "spawn", label: "Spawn an agent" }]} />
      </div>

      {d.mode === "wake" ? (
        <Labeled label="Session to wake" note={
          <>
            {show("target")}
            <span style={hint}>
              Pick a manager. When a manager recycles, Loom moves the endpoint to its successor. A worker's
              session id changes every time it is spawned, so an endpoint aimed at a worker goes stale.
            </span>
          </>
        }>
          <Select value={d.targetSessionId} onChange={(e) => set("targetSessionId", e.target.value)} disabled={sessionsLoading || sessions.length === 0}>
            <option value="">{sessionsLoading ? "Loading sessions…" : sessions.length === 0 ? "No sessions yet" : "Select a session"}</option>
            {managers.length > 0 && (
              <optgroup label="Managers (recommended)">
                {managers.map((s) => <option key={s.id} value={s.id}>{sessionLabel(s)}</option>)}
              </optgroup>
            )}
            {others.length > 0 && (
              <optgroup label="Other sessions">
                {others.map((s) => <option key={s.id} value={s.id}>{sessionLabel(s)}{s.role ? ` (${s.role})` : ""}</option>)}
              </optgroup>
            )}
          </Select>
        </Labeled>
      ) : (
        <Labeled label="Agent to spawn" note={
          <>
            {show("target")}
            <span style={hint}>Each verified delivery starts a fresh session in this agent, with the event as its kickoff.</span>
          </>
        }>
          <Select value={d.agentId} onChange={(e) => set("agentId", e.target.value)} disabled={agentsLoading || agents.length === 0}>
            <option value="">{agentsLoading ? "Loading agents…" : agents.length === 0 ? "No agents yet" : "Select an agent"}</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </Select>
        </Labeled>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={fieldLabel}>Signing secret</span>
        {d.sourceType === "stripe" ? (
          <span style={hint}>Stripe issues the secret. Copy it from the endpoint's page in the Stripe dashboard.</span>
        ) : (
          <Segmented<SecretSource> ariaLabel="Signing secret" value={d.secretSource}
            onChange={(v) => setD((p) => ({ ...p, secretSource: v, pastedSecret: v === "generate" ? "" : p.pastedSecret }))}
            items={[{ key: "generate", label: "Generate" }, { key: "paste", label: "Paste my own" }]} />
        )}
        {d.secretSource === "generate" ? (
          <span style={hint}>Loom creates a 256-bit secret in this browser and shows it once, after you create the endpoint.</span>
        ) : (
          <>
            <Input type="password" aria-label="Signing secret" autoComplete="new-password" spellCheck={false} mono
              value={d.pastedSecret} onChange={(e) => set("pastedSecret", e.target.value)}
              placeholder={d.sourceType === "stripe" ? "whsec_…" : "Paste the secret the sender signs with"} />
            {show("secret")}
          </>
        )}
      </div>

      {error && <span role="alert" style={{ color: color.danger, fontSize: fs.sm }}>{error}</span>}

      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Button variant="primary" onClick={() => void submit()} disabled={pending || (touched && !valid)}>
          {pending ? "Creating…" : "Create endpoint"}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
