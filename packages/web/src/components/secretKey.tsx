import { useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SecretKeyRowStatus, SecretKeyStatus } from "@loom/shared";
import { api } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { workspaceTabHref } from "../nav";
import { Badge, Button, Input, Panel, StatusPill } from "./ui";
import { color, font, fs, radius } from "../theme";

// Settings → Secret key (card 6ad95cfe; mockups `Mockups/2026-12-09 Secret key missing/` in the vault).
// Reads the human-only `GET /api/secret-key`; the only write is the type-to-confirm "Start a fresh key"
// (`POST /api/secret-key/fresh`, loopback REST, no MCP twin). Starting fresh DELETES NOTHING: every sealed
// row stays and reads "re-enter" (derived by the daemon, never stored) until it is saved again.
//
// @decision 6ad95cfe — restoring the original key is always offered first; the fresh-key action sits
// behind a closed disclosure, needs the exact phrase, and is only offered while the key is missing AND
// sealed rows exist.

const QUERY_KEY = ["secretKey"] as const;
const PHRASE = "start a fresh key";

/** Where the shell banner sends the owner: the Workspace Settings tab, scrolled to this section.
 *
 *  @decision 832463ae — keep this a function, never a module-level constant: nav.tsx imports this module (via
 *  Settings), so calling into nav at import time throws a TDZ ReferenceError and blanks the whole app. */
export const secretKeySettingsHref = () => `${workspaceTabHref("settings")}&section=secret-key`;

/**
 * The secret-key status, shared by the shell banner, the panel and the per-row "re-enter" badges (one
 * fetch, one cache). Mounted in the shell, so it polls everywhere: every 30s while the key is not present
 * (a restored file is noticed within a minute, "clears by itself"), every 5 min while it is (plus on window
 * focus), so a key that disappears mid-session still raises the banner (card 832463ae).
 */
export function useSecretKeyStatus() {
  return useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) => api.secretKeyStatus(signal),
    refetchInterval: (q) => (q.state.data && q.state.data.state !== "present" ? 30_000 : 5 * 60_000),
    refetchOnWindowFocus: true,
  });
}

/** Ids of rows that must be saved again (key present, row won't open under it). Empty while loading. */
export function useReenterIds(): ReadonlySet<string> {
  const { data } = useSecretKeyStatus();
  return new Set((data?.rows ?? []).filter((r) => r.reenter).map((r) => r.id));
}

/** The small flag a row carries where it lives (Connections, Companion) until its secret is saved again. */
export function ReenterBadge({ id, ids }: { id: string; ids: ReadonlySet<string> }) {
  if (!ids.has(id)) return null;
  return (
    <Badge tone="attn" data-testid={`reenter-${id}`}
      title="Sealed with a different secret key than the one this host has now. Save the secret again to make it readable.">
      re-enter
    </Badge>
  );
}

type KindKey = SecretKeyRowStatus["kind"];
const KINDS: { kind: KindKey; label: string; sub: string }[] = [
  { kind: "connection", label: "Connections", sub: "API keys, OAuth tokens, ssh keys" },
  { kind: "webhook", label: "Webhooks", sub: "signing secrets" },
  { kind: "companion", label: "Companion tokens", sub: "chat bot token" },
  { kind: "delivered", label: "Delivered credentials", sub: "env vars" },
];

const p: CSSProperties = { margin: 0, fontSize: fs.body, color: color.text2, lineHeight: 1.55 };
const mono: CSSProperties = { fontFamily: font.mono, fontSize: fs.mono };
const FileChip = ({ children }: { children: ReactNode }) => (
  <code style={{ ...mono, color: color.text, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, padding: "1px 6px" }}>{children}</code>
);
const Rule = () => <div style={{ height: 1, background: color.line, margin: "4px 0" }} />;

export function agoLabel(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function byKind(rows: SecretKeyRowStatus[]): Record<KindKey, SecretKeyRowStatus[]> {
  const out: Record<KindKey, SecretKeyRowStatus[]> = { connection: [], webhook: [], companion: [], delivered: [] };
  for (const r of rows) out[r.kind].push(r);
  return out;
}

/** "Harbor ×6 · Quarry ×5" — delivered credentials are counted per project, not listed one by one. */
function perProject(rows: SecretKeyRowStatus[]): string {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const k = r.projectName ?? "a removed project";
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => `${k} ×${n}`).join(" · ");
}

function Tile({ count, label, sub, tone, testId, children }: { count: number; label: string; sub?: ReactNode; tone?: "attn"; testId: string; children?: ReactNode }) {
  return (
    <div data-testid={testId} style={{ background: color.inset, borderRadius: radius.sm, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <span style={{ fontSize: fs.lg, fontWeight: 600, fontVariantNumeric: "tabular-nums", color: tone === "attn" ? color.attnText : color.text }}>{count}</span>
      <span style={{ fontSize: fs.body, color: color.text }}>{label}</span>
      {sub && <span style={{ fontSize: fs.sm, color: color.text3 }}>{sub}</span>}
      {children}
    </div>
  );
}

const tileGrid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 };

export function SecretKeyPanel() {
  const qc = useQueryClient();
  const status = useSecretKeyStatus();
  const [now, setNow] = useState(() => Date.now());
  const check = () => { setNow(Date.now()); void status.refetch().then(() => setNow(Date.now())); };

  if (status.isLoading) return <Panel><span style={{ color: color.text3, fontSize: fs.sm }}>checking the secret key…</span></Panel>;
  if (status.isError || !status.data) {
    return <Panel><span style={{ color: color.danger, fontSize: fs.sm }}>{errorText(status.error) ?? "failed to load /api/secret-key"}</span></Panel>;
  }
  const s = status.data;
  const header = (pill: ReactNode, right: ReactNode) => (
    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      {pill}
      <FileChip>{s.file}</FileChip>
      <span style={{ flex: 1 }} />
      {right}
    </div>
  );
  const checkNow = (
    <>
      <span style={{ fontSize: fs.sm, color: color.text3 }} data-testid="secret-key-checked">checked {agoLabel(s.checkedAt, now)}</span>
      <Button disabled={status.isFetching} onClick={check} data-testid="secret-key-check-now">
        {status.isFetching ? "Checking…" : "Check now"}
      </Button>
    </>
  );

  return (
    <Panel data-testid="secret-key-panel" data-state={s.state}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {s.state === "present" && <PresentBody s={s} header={header} />}
        {s.state === "missing" && <MissingBody s={s} header={header} checkNow={checkNow} onStarted={(next) => {
          qc.setQueryData(QUERY_KEY, next);
          void qc.invalidateQueries({ queryKey: ["connections"] });
          void qc.invalidateQueries({ queryKey: ["companionConfigs"] });
        }} />}
        {s.state === "unreadable" && (
          <>
            {header(<StatusPill tone="danger" label="Unreadable" />, checkNow)}
            <p style={p} data-testid="secret-key-reason">{s.reason}</p>
            <RestoreSteps />
          </>
        )}
      </div>
    </Panel>
  );
}

function PresentBody({ s, header }: { s: SecretKeyStatus; header: (pill: ReactNode, right: ReactNode) => ReactNode }) {
  const reenter = s.rows.filter((r) => r.reenter);
  const k = byKind(reenter);
  const started = s.freshKeyStartedAt ? new Date(s.freshKeyStartedAt) : null;
  const startedLabel = started ? `fresh key started ${started.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : null;
  if (reenter.length === 0) {
    return (
      <>
        {header(<StatusPill tone="live" label="Present" />, startedLabel && <span style={{ fontSize: fs.sm, color: color.text3 }}>{startedLabel}</span>)}
        <p style={p}>
          This key seals every stored secret on this daemon. Database backups don't include it, so keep a copy of
          {" "}<FileChip>secret.key</FileChip> somewhere safe; a host restored without it can't read any of them.
        </p>
      </>
    );
  }
  return (
    <>
      {header(<StatusPill tone="live" label="Present" />, startedLabel && <span style={{ fontSize: fs.sm, color: color.text3 }}>{startedLabel}</span>)}
      <p style={{ ...p, color: color.text }} data-testid="secret-key-reenter-summary">
        {reenter.length} {reenter.length === 1 ? "secret doesn't" : "secrets don't"} open with this host's current key and {reenter.length === 1 ? "needs" : "need"} re-entering:
      </p>
      <div style={tileGrid}>
        <Tile testId="reenter-tile-connection" count={k.connection.length} label="Connections" tone={k.connection.length ? "attn" : undefined}
          sub={<button type="button" style={linkBtn} onClick={() => document.getElementById("settings-connections")?.scrollIntoView({ block: "start" })}>Open Connections</button>} />
        <Tile testId="reenter-tile-webhook" count={k.webhook.length} label="Webhooks" tone={k.webhook.length ? "attn" : undefined}
          sub={k.webhook.length ? <span style={{ ...mono, fontSize: fs.xs }}>{k.webhook.map((r) => r.name).join(" · ")}</span> : "none"} />
        <Tile testId="reenter-tile-companion" count={k.companion.length} label="Companion tokens" tone={k.companion.length ? "attn" : undefined}
          sub={<Link to={workspaceTabHref("companion")} style={linkBtn}>Open Companion</Link>} />
        <Tile testId="reenter-tile-delivered" count={k.delivered.length} label="Delivered credentials" tone={k.delivered.length ? "attn" : undefined}
          sub="agents ask again through a credential request" />
      </div>
      <p style={p}>
        Each one is marked <Badge tone="attn">re-enter</Badge> where it lives until you save it again; nothing was deleted.
        Webhook secrets can't be edited in place: delete the endpoint and create it again with its secret.
        Keep a copy of the current <FileChip>secret.key</FileChip> with your backups: Loom's database backups don't include it.
      </p>
    </>
  );
}

const linkBtn: CSSProperties = { background: "none", border: 0, padding: 0, color: color.accentFg, fontSize: fs.sm, textDecoration: "underline", cursor: "pointer", textAlign: "left", font: "inherit" };

function RestoreSteps() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span style={{ fontSize: fs.body, fontWeight: 600, color: color.text }}>Put the original key back</span>
      <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 4, fontSize: fs.body, color: color.text2, lineHeight: 1.5 }}>
        <li>Find the old <strong style={{ color: color.text }}>secret.key</strong>: the previous machine's Loom folder, a full-disk backup, or wherever you stored a copy.</li>
        <li>Copy it to <FileChip>{"<LOOM_HOME>/secret.key"}</FileChip> on this host. Same file, unchanged.</li>
        <li>Loom notices within a minute (or press <strong style={{ color: color.text }}>Check now</strong>). Everything sealed reads again and nothing needs re-entering.</li>
      </ol>
    </div>
  );
}

function MissingBody({ s, header, checkNow, onStarted }: {
  s: SecretKeyStatus; header: (pill: ReactNode, right: ReactNode) => ReactNode; checkNow: ReactNode; onStarted: (next: SecretKeyStatus) => void;
}) {
  // Counted from the daemon's own `reenterable` set — the SAME rows `reenter` can later flag — so the
  // numbers shown before a fresh key always match the re-enter counts after it. The rest (revoked or
  // superseded credentials, a credential request's own copy) is history nothing reads again.
  const live = s.rows.filter((r) => r.reenterable);
  const history = s.rows.length - live.length;
  const k = byKind(live);
  const projects = new Set(k.delivered.map((r) => r.projectId ?? "")).size;
  return (
    <>
      {header(<StatusPill tone="danger" label="Missing" />, checkNow)}
      {s.rows.length === 0 ? (
        <p style={p}>No secrets are stored yet, so nothing is stranded: the next secret you save creates a new key.</p>
      ) : (
        <>
          <p style={p}>
            This key seals every stored secret on this daemon. Database backups leave it out on purpose, so a host
            restored from a backup has the sealed data but not the key. Until it's back:
          </p>
          <div style={tileGrid}>
            {KINDS.map((d) => (
              <Tile key={d.kind} testId={`secret-key-tile-${d.kind}`} count={k[d.kind].length} label={d.label}
                sub={d.kind === "delivered" && projects > 0 ? `env vars across ${projects} ${projects === 1 ? "project" : "projects"}` : d.sub} />
            ))}
          </div>
          <ul style={{ margin: 0, paddingLeft: 20, fontSize: fs.body, color: color.text2, lineHeight: 1.6 }}>
            <li>Agents start without their delivered credentials. Calls through these connections, webhook checks and companion replies fail.</li>
            <li>Loom won't save new secrets. A new key now would strand {live.length > 0 ? `these ${live.length}` : "them"}.</li>
          </ul>
        </>
      )}
      {history > 0 && <HistoryNote n={history} />}
      <Rule />
      <RestoreSteps />
      {s.canStartFresh && (
        <>
          <Rule />
          <FreshKeyDisclosure live={live} history={history} onStarted={onStarted} />
        </>
      )}
    </>
  );
}

function HistoryNote({ n }: { n: number }) {
  return (
    <span style={{ fontSize: fs.sm, color: color.text3 }} data-testid="secret-key-history">
      Also stored: {n} older or revoked credential {n === 1 ? "value" : "values"}, kept as history. Nothing reads
      {n === 1 ? " it" : " them"} again, so {n === 1 ? "it never needs" : "they never need"} re-entering.
    </span>
  );
}

function FreshKeyDisclosure({ live, history, onStarted }: { live: SecretKeyRowStatus[]; history: number; onStarted: (next: SecretKeyStatus) => void }) {
  const total = live.length;
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const k = byKind(live);
  const start = useMutation({
    meta: { inlineError: true },
    mutationFn: () => api.startFreshSecretKey(typed),
    onSuccess: (next) => { setTyped(""); setOpen(false); onStarted(next); },
  });
  const matches = typed === PHRASE;
  const close = () => { setOpen(false); setTyped(""); start.reset(); };
  const listRow = (label: string, n: number, body: ReactNode) => (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(150px, 180px) 1fr", gap: 10, alignItems: "baseline" }}>
      <span style={{ fontSize: fs.body, color: color.text }}>{label} ({n})</span>
      <span style={{ ...mono, color: color.text2, overflowWrap: "anywhere" }}>{n === 0 ? "none" : body}</span>
    </div>
  );
  return (
    <div>
      <button type="button" aria-expanded={open} data-testid="fresh-key-disclosure" onClick={() => (open ? close() : setOpen(true))}
        style={{ background: "none", border: 0, padding: 0, cursor: "pointer", display: "flex", alignItems: "center", gap: 8, color: color.text, fontSize: fs.body, font: "inherit" }}>
        <span aria-hidden style={{ display: "inline-block", width: 10, fontSize: fs.xs, color: color.text2 }}>{open ? "▼" : "▶"}</span>
        The original key is lost for good
      </button>
      {open && (
        <div data-testid="fresh-key-confirm" role="group" aria-label="Start a fresh key"
          style={{ marginTop: 10, padding: 14, border: `1px solid ${color.danger}`, borderRadius: radius.base, background: color.inset, display: "flex", flexDirection: "column", gap: 10 }}>
          <span style={{ fontSize: fs.body, fontWeight: 600, color: color.dangerText, lineHeight: 1.5 }}>
            {total > 0
              ? `Starting a fresh key makes these ${total} ${total === 1 ? "secret" : "secrets"} permanently unreadable. You will re-enter each one.`
              : "Starting a fresh key makes the stored history below permanently unreadable. Nothing in use needs re-entering."}
          </span>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {listRow("Connections", k.connection.length, k.connection.map((r) => r.name).join(" · "))}
            {listRow("Webhooks", k.webhook.length, k.webhook.map((r) => r.name).join(" · "))}
            {listRow("Companion tokens", k.companion.length, k.companion.map((r) => r.name).join(" · "))}
            {listRow("Delivered credentials", k.delivered.length, perProject(k.delivered))}
          </div>
          {history > 0 && <HistoryNote n={history} />}
          <span style={{ ...p, fontSize: fs.sm }}>
            Loom creates a new <FileChip>secret.key</FileChip> and saves new secrets with it. Nothing is deleted: each
            row stays, marked <Badge tone="attn">re-enter</Badge>, until you save it again. If the original turns up later,
            don't copy it over the new one: that would strand everything saved after today.
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <label htmlFor="fresh-key-phrase" style={{ fontSize: fs.sm, color: color.text2 }}>
              Type <strong style={{ ...mono, color: color.text }}>{PHRASE}</strong> to confirm
            </label>
            <Input id="fresh-key-phrase" data-testid="fresh-key-phrase" value={typed} autoComplete="off" spellCheck={false}
              onChange={(e) => { setTyped(e.target.value); start.reset(); }} style={{ width: 170 }} />
            <Button variant="danger" data-testid="fresh-key-start" disabled={!matches || start.isPending} onClick={() => start.mutate()}>
              {start.isPending ? "Starting…" : "Start a fresh key"}
            </Button>
            <Button variant="ghost" onClick={close}>Keep looking for the original</Button>
          </div>
          {start.isError && <span style={{ color: color.dangerText, fontSize: fs.sm }} data-testid="fresh-key-error">{errorText(start.error) ?? "could not start a fresh key"}</span>}
        </div>
      )}
    </div>
  );
}
