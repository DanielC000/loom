import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { Button, Dot } from "./ui";
import { color, font, fs, radius, wash } from "../theme";
import { agoLabel, secretKeySettingsHref, useSecretKeyStatus } from "./secretKey";
import { returnedKeyLine } from "../lib/secretKeyReturn";

// The "secret key missing" shell banner (card 832463ae, owner decision fb754ba5: direction A; mockups
// `Mockups/2026-12-09 Secret key missing/` in the vault, "A · Shell banner" + "A · cleared once the key is
// back"). Level-triggered off the daemon's `missingSince` on `GET /api/secret-key`, the same read Settings →
// Secret key uses. Same family as CredentialBanner: a broken state with one right fix, so there is NO dismiss
// while the key is missing. Once the file is back, this tab shows one dismissable line, client-side only (it
// leaves on the next page load), DERIVED from the present status: "read again" only when no row is `reenter`;
// a warning when the file that came back doesn't open them (another machine's key); nothing at all when the
// owner just started a fresh key (they acted, and Settings lists what to re-enter).

const code: CSSProperties = {
  fontFamily: font.mono, fontSize: fs.mono, color: color.text2, background: color.inset,
  border: `1px solid ${color.line}`, borderRadius: radius.sm, padding: "1px 5px",
};
const linkBtn: CSSProperties = {
  borderRadius: radius.base, padding: "4px 12px", fontFamily: font.ui, fontSize: fs.body, fontWeight: 500,
  textDecoration: "none", whiteSpace: "nowrap", flex: "none",
};

/** "09:42" today, "Dec 8, 09:42" on an earlier day. */
function onsetLabel(iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

const secrets = (n: number) => `${n} ${n === 1 ? "secret" : "secrets"}`;

export function SecretKeyBanner() {
  const q = useSecretKeyStatus();
  const s = q.data;
  // `unusable` (card ffd3b52e) widens "missing" to wrong-length / read-error; an older daemon without the field
  // falls back to the missing-only signal.
  const unusable = s?.unusable ?? (s?.state === "missing" && s.missingSince !== null ? { reason: "missing" as const, since: s.missingSince } : null);
  const missing = s && unusable ? { ...s, unusable } : null;
  const reenterable = (s?.rows ?? []).filter((r) => r.reenterable);
  const count = reenterable.length;

  // The returned line: only when THIS tab saw the missing state turn into a present key, and never when that
  // key is a fresh one the owner started during the episode (freshKeyStartedAt at or after its onset).
  const lastMissingSince = useRef<string | null>(null);
  const [returned, setReturned] = useState(false);
  useEffect(() => {
    if (!s) return;
    if (unusable) {
      lastMissingSince.current = unusable.since;
      setReturned(false);
    } else if (s.state === "present" && lastMissingSince.current !== null) {
      const startedFresh = s.freshKeyStartedAt !== null && s.freshKeyStartedAt >= lastMissingSince.current;
      setReturned(!startedFresh);
      lastMissingSince.current = null;
    }
  }, [s, unusable?.since]);

  // Keep "checked Ns ago" honest while the banner is up.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!missing) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(t);
  }, [missing]);

  if (missing) {
    const reason = missing.unusable.reason;
    const isMissing = reason === "missing";
    return (
      <div role="status" data-testid="secret-key-banner" data-state={isMissing ? "missing" : "unreadable"} data-reason={reason} style={{ display: "flex", alignItems: "flex-start", gap: 12,
        padding: "10px 20px", background: wash(color.danger, 7), borderBottom: `1px solid ${color.danger}`, fontSize: fs.sm, lineHeight: 1.5 }}>
        <Dot tone="danger" glow style={{ marginTop: 5, flex: "0 0 auto" }} />
        <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
          <span style={{ color: color.text }}>
            <strong style={{ color: color.dangerText, fontWeight: 600 }}>
              Stored credentials can't be read: the secret key file is {isMissing ? "missing" : reason === "wrong-length" ? "the wrong length" : "unreadable"}.
            </strong>{" "}
            {count > 0 ? `${secrets(count)} on this daemon ${count === 1 ? "is" : "are"}` : "Stored secrets on this daemon are"} sealed with a key that
            {isMissing ? " isn't on this host" : " this host can't use"}. Agents start without their delivered credentials, and Loom won't save new ones until this is fixed.
          </span>
          <span style={{ color: color.text2 }}>
            {isMissing ? (
              <>
                Put the original <code style={code}>secret.key</code> back at <code style={code}>{missing.file}</code>. Database backups
                don't include it, so look where you keep the old machine's Loom folder. This notice clears by itself once the file is back.
              </>
            ) : reason === "wrong-length" ? (
              <>
                The file at <code style={code}>{missing.file}</code> was cut short or isn't Loom's key. Put the original <code style={code}>secret.key</code> back
                in its place. Loom never overwrites it. This notice clears by itself once a valid file is there.
              </>
            ) : (
              <>
                Loom hit an error reading <code style={code}>{missing.file}</code>. Check that it is a file (not a folder), that Loom can read it, and that
                no other program has it locked. This notice clears by itself once it reads.
              </>
            )}
          </span>
          <span style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Link to={secretKeySettingsHref()} className="loom-btn loom-btn-primary" style={linkBtn} data-testid="secret-key-banner-open">
              Open Secret key settings
            </Link>
            <Button disabled={q.isFetching} onClick={() => { void q.refetch(); }} data-testid="secret-key-banner-check">
              {q.isFetching ? "Checking…" : "Check now"}
            </Button>
            <span style={{ color: color.text3 }} data-testid="secret-key-banner-meta">
              {isMissing ? "Missing" : "Unreadable"} since {onsetLabel(missing.unusable.since)} · checked {agoLabel(missing.checkedAt, now)}
            </span>
          </span>
        </div>
      </div>
    );
  }

  if (!returned || s?.state !== "present") return null;
  const line = returnedKeyLine(s.rows);
  const dismiss = <Button variant="ghost" onClick={() => setReturned(false)} data-testid="secret-key-banner-dismiss">Dismiss</Button>;

  // The file is back but doesn't open what's stored: another machine's key, or a damaged copy.
  if (line.kind === "wrong-key") {
    return (
      <div role="status" data-testid="secret-key-banner" data-state="wrong-key" style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap",
        padding: "8px 20px", background: wash(color.attn, 7), borderBottom: `1px solid ${color.attn}`, fontSize: fs.sm, lineHeight: 1.5 }}>
        <Dot tone="attn" style={{ flex: "0 0 auto" }} />
        <span style={{ color: color.text, minWidth: 0, flex: "1 1 320px" }}>
          <strong style={{ color: color.attnText, fontWeight: 600 }}>Secret key file found, but {line.unread} of {secrets(line.count)} can't be read with it.</strong>{" "}
          Re-enter them in Secret key settings.
        </span>
        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Link to={secretKeySettingsHref()} className="loom-btn loom-btn-primary" style={linkBtn} data-testid="secret-key-banner-open">
            Open Secret key settings
          </Link>
          {/* Put the right file in place, then re-check: the line re-derives from the fresh status. */}
          <Button disabled={q.isFetching} onClick={() => { void q.refetch(); }} data-testid="secret-key-banner-check">
            {q.isFetching ? "Checking…" : "Check now"}
          </Button>
          {dismiss}
        </span>
      </div>
    );
  }

  return (
    <div role="status" data-testid="secret-key-banner" data-state={line.kind} style={{ display: "flex", alignItems: "center", gap: 12,
      padding: "8px 20px", background: wash(color.live, 7), borderBottom: `1px solid ${color.live}`, fontSize: fs.sm, lineHeight: 1.5 }}>
      <Dot tone="live" style={{ flex: "0 0 auto" }} />
      <span style={{ color: color.text, minWidth: 0 }}>
        {line.kind === "restored" ? (
          <>
            <strong style={{ color: color.liveText, fontWeight: 600 }}>Secret key found.</strong>{" "}
            {line.count > 1 ? `All ${secrets(line.count)} read again.` : "The stored secret reads again."} Sessions started without it
            get their credentials on their next resume.
          </>
        ) : (
          // Nothing reenterable is stored, so nothing was checked: say the file is back and claim no more.
          <strong style={{ color: color.liveText, fontWeight: 600 }}>Secret key file found.</strong>
        )}
      </span>
      <span style={{ flex: 1 }} />
      {dismiss}
    </div>
  );
}
