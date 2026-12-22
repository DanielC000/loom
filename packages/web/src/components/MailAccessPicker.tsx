// Thunderbird mail access picker (card dd0f334b) — the Profiles editor's control for `Profile.mailAccess`.
//
// A human ticks the accounts' folders an agent session under this rig may READ; nothing else is reachable. The
// optional send grant (`mailAccess.send`, card 4e8d6e1c) is the second half of the same capability, edited by
// MailSendGrantEditor below the folders.
// HUMAN-only grant: `mailAccess` is on the daemon's AGENT_FORBIDDEN_PROFILE_KEYS, so this control and the loopback
// REST behind it are the only way it can be set. The folder list comes from `GET /api/mail/thunderbird` (names only —
// never a path, message or credential), read by the DAEMON from the owner's own profile at the owner's request.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { MailAccess } from "@loom/shared";
import { api } from "../lib/api";
import { color, font, fs, radius } from "../theme";
import { MailSendGrantEditor, defaultSendGrant } from "./MailSendGrantEditor";

import { mailAccessKeys } from "../lib/mailAccessEqual";

export { mailAccessKeys };
const key = (account: string, path: string) => `${account}\u0000${path}`;

export function MailAccessPicker({ value, onChange, disabled }: {
  value: MailAccess | null;
  onChange: (next: MailAccess | null) => void;
  /** True on the codex harness: v1 mounts the mail MCP for claude only, and the daemon refuses the combination. */
  disabled?: boolean;
}) {
  const selected = new Set((value?.folders ?? []).map((f) => key(f.account, f.path)));
  // The read and send halves are independent: a folder edit carries the send grant through untouched, and a value
  // with only a send grant shows the read toggle OFF.
  const [readOn, setReadOn] = useState(value !== null && (value.folders.length > 0 || value.send === undefined));
  const enabled = value !== null && (readOn || value.folders.length > 0);
  const profile = useQuery({
    queryKey: ["mail-thunderbird"],
    queryFn: ({ signal }) => api.mailThunderbird(signal),
    enabled: enabled && !disabled,
    staleTime: 15_000,
  });

  // The account a newly enabled send grant starts on: the first mail connection, or none (the editor then asks for one).
  const conns = useQuery({ queryKey: ["connections"], queryFn: ({ signal }) => api.connections(signal), enabled: !disabled });
  const firstMailConnectionId = conns.data?.find((c) => c.authScheme === "mail")?.id ?? "";

  const toggleFolder = (account: string, path: string, on: boolean) => {
    const rest = (value?.folders ?? []).filter((f) => !(f.account === account && f.path === path));
    onChange({ folders: on ? [...rest, { account, path }] : rest, ...(value?.send ? { send: value.send } : {}) });
  };

  const sub = { fontWeight: 400, color: color.text3, fontSize: fs.sm, lineHeight: 1.5 } as const;
  return (
    <div data-testid="profile-mail-access" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: disabled ? "default" : "pointer" }}>
        <input type="checkbox" data-testid="profile-mail-access-toggle" checked={enabled} disabled={disabled}
          onChange={(e) => {
            setReadOn(e.target.checked);
            const send = value?.send ? { send: value.send } : {};
            if (e.target.checked) onChange({ folders: value?.folders ?? [], ...send });
            else onChange(value?.send ? { folders: [], ...send } : null);
          }} style={{ marginTop: 2 }} />
        <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontFamily: font.ui as string, fontSize: fs.sm, fontWeight: 700, color: color.text2 }}>Thunderbird mail (read-only)</span>
          <span style={sub}>
            Let a session under this rig search, list and read the Thunderbird mail folders you tick below. Reading never sends,
            moves, deletes or changes mail, and no other folder is reachable. Off by default.
          </span>
          <span data-testid="profile-mail-access-warning" style={{ ...sub, color: color.text2 }}>
            ⚠ Mail text is sent to the model provider and is kept in the session transcript. Bind this only to a private
            project's profile, and consider also limiting the rig's own shell and file tools — a hostile email could try to
            talk the agent into using its other tools. {disabled ? "Not available on the codex harness (v1) — switching a rig to codex clears both the read access and any send grant." : ""}
          </span>
        </span>
      </label>

      {enabled && !disabled && (
        <div style={{ marginLeft: 24, border: `1px solid ${color.line}`, borderRadius: radius.sm, padding: 8, background: color.inset, display: "flex", flexDirection: "column", gap: 6 }}>
          {profile.isLoading && <span style={sub}>Reading your Thunderbird profile…</span>}
          {profile.isError && <span style={{ ...sub, color: color.text2 }}>Could not read the Thunderbird profile.</span>}
          {profile.data && !profile.data.profileFound && (
            <span data-testid="profile-mail-access-noprofile" style={sub}>
              No Thunderbird profile was found on this computer. Install Thunderbird and add an account, or set LOOM_THUNDERBIRD_PROFILE
              (in the daemon's environment) to the profile folder.
            </span>
          )}
          {profile.data?.accounts.map((a) => (
            <div key={a.id} data-testid={`profile-mail-account-${a.id}`} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontFamily: font.ui as string, fontSize: fs.sm, fontWeight: 700, color: color.text2 }}>
                {a.name} <span style={{ fontWeight: 400, color: color.text3 }} data-testid={`profile-mail-store-${a.id}`}>· {a.type} · {a.storeType} store</span>
              </span>
              {a.folders.length === 0 && <span style={sub}>No folders found on disk.</span>}
              {a.folders.map((f) => (
                <label key={f} style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 8 + 12 * (f.split("/").length - 1), cursor: "pointer", fontSize: fs.sm, color: color.text }}>
                  <input type="checkbox" data-testid={`profile-mail-folder-${a.id}::${f}`} checked={selected.has(key(a.id, f))}
                    onChange={(e) => toggleFolder(a.id, f, e.target.checked)} />
                  {f.split("/").pop()}
                </label>
              ))}
            </div>
          ))}
          {value && value.folders.length > 0 && (
            <span data-testid="profile-mail-access-count" style={sub}>{value.folders.length} folder{value.folders.length === 1 ? "" : "s"} selected.</span>
          )}
          {value && value.folders.length === 0 && profile.data?.profileFound && (
            <span style={sub}>No folder ticked yet — nothing is readable until you pick at least one.</span>
          )}
        </div>
      )}

      {/* Send mail (card 4e8d6e1c): the human-only `mailAccess.send` grant. Off by default; the editor shapes the
          value and the daemon's validator decides, its refusal shown verbatim by the Profiles save error. */}
      <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: disabled ? "default" : "pointer" }}>
        <input type="checkbox" data-testid="profile-mail-send-toggle" checked={!!value?.send} disabled={disabled}
          onChange={(e) => {
            const folders = value?.folders ?? [];
            if (e.target.checked) onChange({ folders, send: defaultSendGrant(firstMailConnectionId) });
            else onChange(folders.length > 0 || enabled ? { folders } : null);
          }} style={{ marginTop: 2 }} />
        <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontFamily: font.ui as string, fontSize: fs.sm, fontWeight: 700, color: color.text2 }}>Send mail</span>
          <span style={sub}>
            Let a session under this rig save drafts, or send mail, from one mail account you added under Connections. It starts
            as drafts only; sending needs a recipient list. Off by default.
          </span>
        </span>
      </label>
      {value?.send && !disabled && (
        <div style={{ marginLeft: 24, border: `1px solid ${color.line}`, borderRadius: radius.sm, padding: 10, background: color.inset }}>
          <MailSendGrantEditor value={value.send} onChange={(send) => onChange({ folders: value.folders, send })} />
        </div>
      )}
    </div>
  );
}
