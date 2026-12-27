import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import {
  resolveConfig,
  resolveHarnessConfig,
  type Project,
  type ProjectConfigOverride,
  type OrchestrationConfig,
  type OrchestrationEventKind,
  type MemoryConfig,
  type RemoteControlSetting,
  type RotationMarker,
  type PlatformConfig,
  type PlatformConfigOverride,
  type PlatformConfigPatch,
  type RemoteAccessConfig,
  type ConnectionAuthScheme,
  type ConnectionMetadata,
  type OAuthProviderSlug,
  type PollJob,
  type CapabilityProvisionKind,
  type CapabilitySummary,
  type MsBounds,
  GOOGLE_ANALYTICS_SCOPE_PRESETS,
  ORCHESTRATION_TIMEOUT_MS_BOUNDS,
  PLATFORM_MS_BOUNDS,
  MEMORY_CONFIG_MAX,
  BROWSER_NOTIFICATION_KINDS,
  type BrowserNotificationKind,
} from "@loom/shared";
// Card 51a80b4d — the display copy for the Browser-notifications toggles below. A TOTAL record over
// BROWSER_NOTIFICATION_KINDS, co-located with the attention-item builders it describes, so this list and
// the alerts that actually fire are the same single source.
import { BROWSER_NOTIFICATION_LABELS } from "../lib/attention";
import {
  api,
  type ProjectPatchError,
  type NodeModulesReclaimOutcome,
  type NodeModulesReclaimRunResult,
} from "../lib/api";
import { useActiveProject } from "../lib/activeProject";
import { useThemePref, type ThemePref } from "../lib/themePref";
import { useAllAgentLabels, useAllAgents } from "../lib/useAllAgents";
import { Panel, Button, Input, Select, SectionLabel, Segmented, Badge, Chip, StatusPill, StaleStartupPromptWarning } from "../components/ui";
import { ColumnManager } from "../components/ColumnManager";
import { CardPoliciesEditor } from "../components/cardPolicies";
import { TasklessGuardedPathsEditor } from "../components/tasklessGuardedPaths";
import {
  CodexDefaultConfirm, HarnessDrainBanner, fleetScopeAvailable, FLEET_SCOPE_DISABLED_REASON,
  rolesAffected, switchesToCodex, type DefaultValue, type ScopeValue,
} from "../components/DefaultHarness";
import { ProjectRemoteControl } from "../components/remoteControl";
import { HARNESS_TITLE, type Harness } from "../lib/harnessFields";
import {
  UNIT_MS, msFromUnit, msInUnit, msRangeError, msRangeErrors, msRangeHint, msStr, type Unit,
} from "../lib/msUnits";
import { HostsPanel, ProjectHostsPanel } from "../components/hosts";
import { InboundWebhooksPanel } from "../components/inboundWebhooks";
import { ReenterBadge, SecretKeyPanel, useReenterIds, useSecretKeyStatus } from "../components/secretKey";
import { MergeGateCadencePanel, MergeGateStrip, CommitMessagePanel, DistImporterAdvisoryPanel, cadenceDraftFrom, type CadenceDraft } from "../components/mergeGate";
import { ReleasedSkillsPanel } from "../components/releasedSkills";
// The project lifecycle controls (rename / vaultPath / reference repos / registered repos / archive /
// permanent delete), the archived-projects tier (restore / permanent delete) and their four writes.
import { ArchivedProjects, ProjectManage, useProjectLifecycleWrites } from "../components/projectLifecycle";
import { cadenceConfigWrite, commitMessageConfigWrite, commitMessageDraftFrom, distAdvisoryConfigWrite, distAdvisoryFrom, intervalError, type CommitMessageDraft, type DistImporterAdvisory } from "../lib/mergeGate";
import { type FieldComparers } from "../lib/formSync";
import { useFormSync } from "../lib/useFormSync";
import { color, font, tone, type Tone, fs, radius } from "../theme";
import { errorText } from "../lib/loopbackCredential";
import { SshConnectionFields, SshConnectionRowDetail, buildSshCreateBody, emptySshDraft, type SshDraft } from "../components/sshConnection";
import { MailConnectionFields, MailConnectionRowDetail, buildMailCreateBody, emptyMailDraft, type MailDraft } from "../components/mailConnection";
import { MailSendLog, useMailSendEvents } from "../components/MailSendLog";
import { PASS_ENV_MAX_KEYS, duplicatePassEnvIndexes, passEnvEntryError, validatePassEnv } from "../lib/passEnv";

// ── The section list ───────────────────────────────────────────────────────────────────────────
//
// @decision 595e2a47 — a section's `scope` is the API call its own component MAKES, never what its
// title suggests; and both Settings nodes render from THIS array alone. Never add a second section list
// beside this one.
//
// The full section → write-call → read-call → placement table, and the three rows whose placement
// needed an argument rather than a lookup, are in the record. Declaration order IS each node's order
// (Disk Reclaim deliberately last); `e2e/atlas-settings-scope.spec.ts` parses this block out of
// the real source to prove every row lands on exactly one Atlas node.
export type SettingsScope = "project" | "workspace";

export type SettingsSection = {
  /** Stable identity — the section wrapper's test id, and the spec's join key. Never a label. */
  key: string;
  label: string;
  scope: SettingsScope;
  /** `project` is the ACTIVE project (null when the workspace holds none); a workspace row ignores it. */
  render: (project: Project | null) => ReactNode;
};

export const SETTINGS_SECTIONS: SettingsSection[] = [
  // How this browser draws the app (the theme). WORKSPACE, and first there: it is a per-browser
  // localStorage preference with no REST write at all (lib/themePref.ts) — so it is the one row placed by
  // an argument rather than by a call, and the argument is that it changes the WHOLE app's chrome, which
  // is the workspace's business and not any one project's.
  { key: "interface", label: "Interface", scope: "workspace", render: () => <InterfacePanel /> },

  // Project-scoped settings — edit the per-project config OVERRIDE (deep-partial of ResolvedConfig).
  // Scoped to the header's active project; switching it re-scopes (the editor is keyed by project id).
  // Every field edits the OVERRIDE while showing the EFFECTIVE resolved value as a hint; a blank/inherit
  // field is omitted from the override AND its dot-path is sent as `unset` (card 546034fa: Save MERGES
  // onto the stored override by default via PATCH /api/projects/:id/config — the human/REST path —
  // gateCommand is editable here by design; only the agent MCP path rejects it), so it actually falls back
  // to the platform default rather than surviving the merge. A strict-zod 400 surfaces verbatim.
  {
    key: "project-settings", label: "Project Settings", scope: "project",
    render: (project) => (project ? (
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {/* Repository binding — its OWN structural-PATCH save (the repoPath rebind guard),
            independent of the project-config Save inside ConfigEditor below. */}
        <RepoPathEditor key={`repo-${project.id}`} project={project} />
        <ConfigEditor key={project.id} project={project} />
      </div>
    ) : (
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.body, margin: 0 }}>
          No active project. Pick one in the header to edit its config.
        </p>
      </Panel>
    )),
  },

  // The project's own LIFECYCLE — rename, re-bind or unbind its vault, edit its reference-repo mirrors
  // and its writable repo registry, archive it (reversible), or destroy it (not). PROJECT-scoped by the
  // same rule as row 2: every one of these is an `updateProject`/`archiveProject`/`deleteProjectPermanent`
  // call against the ACTIVE project's id.
  //
  // Their only home since card acbb6df6 deleted `/projects` (card c9b78d80 moved them here from it).
  // Never mount them a second time anywhere: a second, parallel PERMANENT-DELETE site in front of a
  // reader who already has one is the opposite of what a strong confirm is for.
  {
    key: "project-lifecycle", label: "Project Lifecycle", scope: "project",
    render: (project) => <ProjectLifecyclePanel project={project} />,
  },

  // Skills Loom stopped managing at THIS project's shared doctrine dir (`<repoPath>/.claude/skills`),
  // with a diff and a confirm-to-re-adopt (cards 8b38b920 / 75ea3f73). PROJECT-scoped by row 2's rule
  // and not a judgement call: all three routes are `/api/projects/:id/skills/...` and the records are
  // keyed to the active project's own `repoPath`. The Skills page reads the daemon-GLOBAL store and has
  // no project dimension at all, which is why this cannot live there; see the decision record. Declared
  // here — after the project rows, before the daemon-global ones — because it is project housekeeping,
  // not workspace tuning.
  {
    key: "released-skills", label: "Released skills", scope: "project",
    render: (project) => <ReleasedSkillsPanel project={project} />,
  },

  // Daemon-global tuning — NOT keyed to the active project (one shared daemon).
  { key: "global-daemon", label: "Global / Daemon", scope: "workspace", render: () => <GlobalConfigEditor /> },

  // Owner-controlled encrypted credential store (agent-tooling epic, P1) — daemon-global, like the
  // tuning above. HUMAN-only; there is no agent-facing surface in this phase.
  { key: "connections", label: "Connections", scope: "workspace", render: () => <ConnectionsPanel /> },

  // The key that seals every stored secret above (card 6ad95cfe): status, restore-first steps, and the
  // human-only type-to-confirm "Start a fresh key". WORKSPACE: `GET /api/secret-key` is daemon-global.
  // Directly below Connections, whose rows it explains.
  { key: "secret-key", label: "Secret key", scope: "workspace", render: () => <SecretKeyPanel /> },

  // Compute hosts (card 0e742b2a): ssh machines that run a project's gate. HUMAN-only REST; per-project enablement is under Merge gate.
  { key: "hosts", label: "Hosts", scope: "workspace", render: () => <HostsPanel /> },

  // Pending bindings (credential auto-provisioning v1 binding UX, card 12dc7fc9 — "Direction B"):
  // the queue of agent-requested profile→connection grants awaiting the owner's deliberate approval.
  // A grant is committed only by an explicit Save on the profile's allowlist ("Review & grant" opens
  // it pre-selected), never a side effect of answering — binding stays an owner-only trust decision.
  { key: "pending-bindings", label: "Pending bindings", scope: "workspace", render: () => <PendingBindingsPanel /> },

  // Poll-job triggers (agent-tooling epic P3) — daemon-global scheduled polls that wake or spawn a
  // session on a new item. HUMAN-only, like Connections above (which each job binds).
  { key: "poll-jobs", label: "Poll Jobs", scope: "workspace", render: () => <PollJobsPanel /> },

  // Inbound webhooks (card ce4b3b31): the endpoints an outside service POSTs to (`/hooks/<path>`) to wake
  // a session or spawn an agent. WORKSPACE by row 2's rule: `/api/webhook-endpoints` is daemon-global and
  // takes no project id, and a target may be any project's session or agent. HUMAN-only, like Poll Jobs.
  { key: "inbound-webhooks", label: "Inbound webhooks", scope: "workspace", render: () => <InboundWebhooksPanel /> },

  // Capability registry catalog (agent-tooling epic P4 + follow-on): the two BUILTIN capabilities
  // PLUS owner-added rows, in ONE unified list. HUMAN-only, like Connections/Poll Jobs above — a
  // capability grant can launch a host process, the same trust posture as gateCommand.
  { key: "capabilities", label: "Capabilities", scope: "workspace", render: () => <CapabilitiesPanel /> },

  // Owner-declared project links (board card 2349d90c) — the sole gate for the manager↔manager
  // peer_message cross-project channel. Daemon-global, cross-project (not scoped to the active
  // project above), HUMAN-only — like Connections/Capabilities, there is no agent MCP path.
  { key: "project-links", label: "Project Links", scope: "workspace", render: () => <ProjectLinksPanel /> },

  // The soft-archive tier — every archived project on this daemon, with Restore back into the tree and
  // the same permanent delete. WORKSPACE by row 2's rule and not a judgement call: the list is
  // `GET /api/projects/archived`, a daemon-global read taking no project id, and both writes name a row
  // OF that list, never the active project.
  //
  // @decision baca1835 — never mount this list a second time, and never give the archived list its own
  // confirm: both would stand up a second permanent-delete site in front of a reader who already has one.
  {
    key: "archived-projects", label: "Archived projects", scope: "workspace",
    render: () => <ArchivedProjectsPanel />,
  },

  // node_modules reclaim (card 08ac5925) — daemon-global disk housekeeping over card 1008e305's two
  // human-only loopback routes. Deliberately LAST: it is the only panel on this page whose primary
  // control permanently DELETES data on this host, and Settings is a page the owner scrolls through
  // for configuration — an irreversible action sitting above the routine editors invites a misclick.
  // Discoverability comes from the panel's own live candidate count, not from its position.
  { key: "disk-reclaim", label: "Disk Reclaim", scope: "workspace", render: () => <NodeModulesReclaimPanel /> },
];

// The page body, identical for all three mounts — only WHICH rows it is handed differs. The wrapper
// per row carries a `data-testid` so a spec can assert a section's label INSIDE its own container:
// several of these labels (Memory, Settings) are also tree-node labels, and a page-wide exact-text
// locator resolves to the chrome as readily as to the content.
function SettingsColumn({ sections, project }: { sections: SettingsSection[]; project: Project | null }) {
  return (
    <div style={{ maxWidth: 820, display: "flex", flexDirection: "column", gap: 28 }}>
      {sections.map((section) => (
        <div key={section.key} id={sectionAnchor(section.key)} data-testid={`settings-section-${section.key}`}
          className="loom-settings-section">
          <SectionLabel>{section.label}</SectionLabel>
          {section.render(project)}
        </div>
      ))}
    </div>
  );
}

function useActiveProjectRow(): Project | null {
  const { projectId, projects } = useActiveProject();
  return projects.find((p) => p.id === projectId) ?? null;
}

// `/settings` — the PROJECT tier's Settings node (nav.tsx marks /settings `scoped`), so it carries the
// project-scoped rows only; the daemon-global ones live on the Workspace tier's own node below.
//
// ⛔ Placement is the array's `scope` field and nothing else, so a section cannot grow a second idea of
// where it belongs.
export default function Settings() {
  const project = useActiveProjectRow();
  const sections = SETTINGS_SECTIONS.filter((s) => s.scope === "project");
  return <SettingsColumn sections={sections} project={project} />;
}

// `/workspace-settings` — the Workspace tier's Settings node (ATLAS_HOMES, card 595e2a47), mounted as the
// Workspace node's Settings tab.
export function WorkspaceSettings() {
  const project = useActiveProjectRow();
  const sections = SETTINGS_SECTIONS.filter((s) => s.scope === "workspace");
  // The column is capped at 820px, which leaves the right third of a wide screen empty while the
  // sections run past 3,000px of scroll (audit A-33). A sticky index sits in that empty third and jumps
  // to a section; below 1280px it is hidden and the page is the single column it always was.
  return (
    <div className="loom-settings-indexed">
      <SettingsColumn sections={sections} project={project} />
      <SettingsIndex sections={sections} />
    </div>
  );
}

const sectionAnchor = (key: string) => `settings-${key}`;


// The in-page index for the Workspace Settings node. Buttons, not hash links: the app's router owns the
// URL, and a `#fragment` would add a history entry per jump. The CURRENT section is the last one whose
// top has scrolled above a line a little below the top of the scroll area, read from the sections
// themselves on scroll, so the marker follows a reader who scrolls by hand as well as one who clicks.
// A click pins its own section for a moment: the last sections are too short to scroll to the top,
// so the scroll that the jump itself causes would otherwise move the marker back to an earlier one.
// The line is measured from the TOP OF THE SCROLL CONTAINER, not the viewport: a shell banner above the
// content column pushes that container down, and a viewport line would then mark the previous section.
function SettingsIndex({ sections }: { sections: SettingsSection[] }) {
  const [current, setCurrent] = useState(sections[0]?.key ?? "");
  const pinnedUntil = useRef(0);
  const keys = sections.map((s) => s.key).join(",");
  const jump = (key: string) => {
    pinnedUntil.current = performance.now() + 400;
    document.getElementById(sectionAnchor(key))?.scrollIntoView({ block: "start" });
    setCurrent(key);
  };
  // `?section=<key>` deep link (card 832463ae: the secret-key shell banner's "Open Secret key settings"),
  // handled as a click on that index entry. Keyed on the navigation, so following the same link again
  // scrolls again.
  const location = useLocation();
  useEffect(() => {
    const key = new URLSearchParams(location.search).get("section");
    if (key && keys.split(",").includes(key)) jump(key);
  }, [location.key, location.search, keys]);
  useEffect(() => {
    const els = keys.split(",").map((k) => document.getElementById(sectionAnchor(k))).filter((e): e is HTMLElement => !!e);
    const first = els[0];
    if (!first) return;
    const container = scrollParent(first);
    const onScroll = () => {
      if (performance.now() < pinnedUntil.current) return;
      const base = container ? container.getBoundingClientRect().top : 0;
      let at = first.id;
      for (const el of els) if (el.getBoundingClientRect().top - base <= 120) at = el.id;
      setCurrent(at.slice("settings-".length));
    };
    onScroll();
    // Capture phase on the document, so the scroll of whichever ancestor is the scroll container
    // (the Atlas content column, or the window) reaches this one listener.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, [keys]);
  return (
    <nav className="loom-settings-index" aria-label="Settings sections" data-testid="settings-index">
      <span className="loom-settings-index-lbl">On this page</span>
      <ul>
        {sections.map((s) => (
          <li key={s.key}>
            <button type="button" data-testid={`settings-index-${s.key}`}
              aria-current={current === s.key ? "location" : undefined}
              className={current === s.key ? "is-current" : undefined}
              onClick={() => jump(s.key)}>
              {s.label}
              {s.key === "secret-key" && <SecretKeyIndexDot />}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The nearest ancestor that scrolls vertically, or null when the window does. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll") return p;
  }
  return null;
}

// The in-page index's flag on "Secret key" while the key is missing or unreadable (card 6ad95cfe).
function SecretKeyIndexDot() {
  const { data } = useSecretKeyStatus();
  if (!data || data.state === "present") return null;
  return <span aria-label="needs attention" data-testid="settings-index-secret-key-dot"
    style={{ display: "inline-block", width: 6, height: 6, borderRadius: radius.pill, background: color.danger, marginLeft: 6, verticalAlign: "middle" }} />;
}

// The theme (lib/themePref.ts).
//
// The ONLY client-local preference on this page, and it looks different for a reason: it is a
// per-browser display choice backed by localStorage, not project or daemon config. So it has no Save
// button, no override/inherit field and no REST write — it takes effect the instant you pick a side,
// affects nobody else on this daemon, and no agent can reach it.
function InterfacePanel() {
  const [theme, setTheme] = useThemePref();
  const version = useQuery({ queryKey: ["version"], queryFn: ({ signal }) => api.version(signal), staleTime: 60_000 });
  return (
    <Panel>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={fieldLabel}>Theme</span>
        <Segmented
          data-testid="theme-switch"
          ariaLabel="Theme"
          value={theme}
          onChange={setTheme}
          items={[
            { key: "system" as ThemePref, label: "System" },
            { key: "light" as ThemePref, label: "Light" },
            { key: "dark" as ThemePref, label: "Dark" },
          ]}
        />
        <Hint style={{ display: "block", maxWidth: "68ch", lineHeight: 1.6 }}>
          System follows your operating system's setting. Applies at once and is stored in this browser
          alone. Terminals stay dark in every theme.
        </Hint>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 14 }}>
        <span style={fieldLabel}>Version</span>
        <span data-testid="loom-version" style={{ fontFamily: font.mono, fontSize: fs.body, color: color.text }}>
          {version.data ? `v${version.data.version}` : "…"}
        </span>
      </div>
    </Panel>
  );
}

const fieldLabel = {
  fontFamily: font.ui as string, fontSize: fs.sm, fontWeight: 700 as const,
  color: color.text2,
};
const ta = {
  width: "100%", boxSizing: "border-box" as const, resize: "vertical" as const,
  fontFamily: font.mono, fontSize: fs.body, lineHeight: 1.5,
  background: color.inset, color: color.text, border: `1px solid ${color.line}`, borderRadius: radius.sm, padding: 8,
};

function parseLines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

// Repository binding — the one place a project's `repoPath` changes after creation. Distinct from the
// machine config (ConfigEditor below): it PATCHes the human STRUCTURAL path (api.updateProject), fronted
// by the daemon's shared rebind guard — isGitRepo validation (a non-repo 400s) + a refusal while any live
// worktree session exists, OR (4b2e0146) a rebind target that would bar a manager session while one is
// live in this project (that session has no worktree at all) — both return the named liveSessions[].
// Rebinding repoints ALL of the project's git operations, so the field carries a loud warning and both
// rejection paths surface INLINE (no alert): a non-repo shows the reason, a live-session refusal shows
// the reason + lists the sessions to stop — neither ever looks saved. Keyed by project id so a project
// switch re-seeds the field.
function RepoPathEditor({ project }: { project: Project }) {
  const qc = useQueryClient();
  const [repoPath, setRepoPath] = useState(project.repoPath);
  const trimmed = repoPath.trim();
  // Dirty only when the (non-empty) entry differs from the bound path — an empty field can't save.
  const dirty = trimmed !== "" && trimmed !== project.repoPath;

  const save = useMutation({
    mutationFn: () => api.updateProject(project.id, { repoPath: trimmed }),
    // Surface the git-repo rejection + live-worktree refusal INLINE (below) — skip the global alert.
    meta: { inlineError: true },
    onSuccess: (updated) => {
      // Patch the cached projects list so the header + this field re-read the persisted repoPath; the
      // re-read makes `dirty` false (entry === bound path) → the row flips to "saved".
      qc.setQueryData<Project[]>(["projects"], (prev) =>
        prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev,
      );
      qc.invalidateQueries({ queryKey: ["projects"] });
    },
  });

  // The live-worktree refusal carries the named sessions to stop (attached by api.patchProject).
  const liveSessions = (save.error as ProjectPatchError | null)?.liveSessions;

  return (
    <Panel>
      <SectionLabel>Repository Binding</SectionLabel>
      <p style={{ color: color.attnText, fontSize: fs.sm, margin: "0 0 12px", lineHeight: 1.5 }}>
        ⚠ Rebinding repoints <strong>ALL</strong> of this project's git operations — worktrees, diffs,
        merges, branches, log — to the new repository. Change it only when you mean to move the project to
        a different checkout.
      </p>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Repository path</span>
        <Input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} spellCheck={false}
          placeholder="/path/to/the/git/checkout" />
        <Hint>must be an existing git repository · currently bound to <span style={{ color: color.text2 }}>{project.repoPath}</span></Hint>
      </label>

      <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 12 }}>
        <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : "Rebind"}
        </Button>
        {/* "saved" only after a rebind in this session succeeded (card dd83149f, audit A-12), never on an
            untouched field. `isSuccess` resets on the next attempt, so a refused rebind can't read saved. */}
        {dirty
          ? <span style={{ color: color.attnText, fontSize: fs.sm }}>unsaved changes</span>
          : save.isSuccess && <span data-testid="repo-rebind-saved" style={{ color: color.liveFg, fontSize: fs.sm }}>saved</span>}
        <span style={{ flex: 1 }} />
        {save.isError && (
          <span style={{ color: color.danger, fontSize: fs.sm, textAlign: "right" }}>
            {errorText(save.error)}
          </span>
        )}
      </div>

      {/* Live-session refusal: list the sessions the user must stop first (the write did NOT land).
          Round 2 (Code Review 70d926b8): this also renders 4b2e0146's gate-2 refusal, which names LIVE
          MANAGER sessions (no worktree at all, worktreePath:null) — kept role-neutral rather than
          "worktree session(s)" so it reads correctly for either refusal. */}
      {liveSessions && liveSessions.length > 0 && (
        <div style={{ marginTop: 10, padding: 10, background: color.inset, border: `1px solid ${color.danger}`, borderRadius: radius.sm }}>
          <Hint>stop these live session(s) first, then retry:</Hint>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18, color: color.text, fontFamily: font.mono, fontSize: fs.mono, lineHeight: 1.6 }}>
            {liveSessions.map((s) => (
              <li key={s.sessionId}>
                <span style={{ color: color.text }}>{s.sessionId}</span>
                {s.branch && <span style={{ color: color.text3 }}> · {s.branch}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Stale-prompt lint (card 0597e092): the rebind SUCCEEDED, but an agent's startupPrompt still
          names the OLD repoPath. WARN-only — nothing was auto-edited; the human fixes it in the Agent
          editor if it matters. */}
      <StaleStartupPromptWarning warnings={save.isSuccess ? save.data?.staleStartupPrompts : undefined} />
    </Panel>
  );
}

// The project's lifecycle section (card c9b78d80) — the project node's home for the five controls that
// used to live on the Projects page (deleted by card acbb6df6). The CONTROLS are `ProjectManage`, mounted
// un-collapsed; this component is just the frame plus the two things a frame owes them: the live-session
// count their archive/delete guards read, and somewhere for the active selection to go when the project
// it pointed at stops existing.
//
// The live count comes off the SAME `["allSessions"]` key every other surface polls (the project node's
// own body, the tree's project tier), so this section adds no request of its own —
// and the figure it disables Archive on is the same one those surfaces show.
function ProjectLifecyclePanel({ project }: { project: Project | null }) {
  const { setProjectId } = useActiveProject();
  const sessions = useQuery({ queryKey: ["allSessions"], queryFn: ({ signal }) => api.allSessions(signal) });
  // A project that just got archived or deleted cannot stay the active one. Dropping the stored id is
  // enough: ActiveProjectProvider's own resolver then falls back to the most-recently-active project
  // rather than leaving the app scoped to a row that no longer resolves.
  const { update, archive, remove } = useProjectLifecycleWrites({
    onArchived: () => setProjectId(""),
    onDeleted: () => setProjectId(""),
  });
  if (!project) {
    return (
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.body, margin: 0 }}>
          No active project. Pick one in the header to manage it.
        </p>
      </Panel>
    );
  }
  return (
    <Panel>
      <SectionLabel>Name &amp; vault</SectionLabel>
      <p style={{ color: color.text3, fontSize: fs.sm, margin: "0 0 4px", lineHeight: 1.5 }}>
        Rename this project, re-point or unbind its vault, edit its repo lists — or retire it.
      </p>
      <ProjectManage key={project.id} project={project} collapsible={false}
        liveCount={(sessions.data ?? []).filter((s) => s.projectId === project.id && s.processState === "live").length}
        onSave={(patch) => update.mutate({ id: project.id, patch })}
        onArchive={() => archive.mutate(project.id)}
        onDelete={() => remove.mutate(project.id)}
        saving={update.isPending} archiving={archive.isPending} deleting={remove.isPending}
        // Scoped to the CURRENTLY shown project, never just "a save succeeded" — the mutation is owned
        // by this component, which re-renders on a project switch without remounting, so without this
        // check a warning from saving project A would keep rendering under project B.
        staleStartupPrompts={update.isSuccess && update.data?.id === project.id ? update.data.staleStartupPrompts : undefined} />
    </Panel>
  );
}

// The Workspace tier's archived-projects section (card baca1835) — the one surface whose loss would be
// worst: without it a soft-archived project would be invisible AND unrestorable, which silently turns a
// reversible archive into a delete.
//
// The CONTROLS are `ArchivedProjects`, mounted un-collapsed (the section already has its own heading
// inside this Panel). This component is the frame: the archived-list read, and the two writes off the
// shared hook. No `onArchived`/`onDeleted` hook is passed, unlike the project-lifecycle section above —
// nothing here can act on the ACTIVE project, because an archived project is by construction not it,
// and `ActiveProjectProvider` has already resolved elsewhere by the time a row reaches this list.
//
// ⛔ No inner `SectionLabel`: `SettingsColumn` already draws this section's heading, and a second copy
// of that text would be a header under a header — and would break `atlas-settings-scope.spec.ts`, which
// asserts a section's own label appears exactly ONCE inside its wrapper.
function ArchivedProjectsPanel() {
  const archived = useQuery({ queryKey: ["archivedProjects"], queryFn: ({ signal }) => api.archivedProjects(signal) });
  const { restore, purge } = useProjectLifecycleWrites();
  return (
    <Panel>
      <p style={{ color: color.text3, fontSize: fs.sm, margin: "0 0 2px", lineHeight: 1.5 }}>
        An archived project has only left the tree — its agents, sessions, board and runs are all still
        there. Restore puts it back. Delete destroys all of it, permanently.
      </p>
      <ArchivedProjects collapsible={false} projects={archived.data ?? []}
        onRestore={(id) => restore.mutate(id)}
        onDelete={(id, name) => purge.mutate({ id, name })} />
      {purge.isError && (
        <span role="alert" style={{ fontSize: fs.sm, color: color.danger, lineHeight: 1.5 }}>{errorText(purge.error)}</span>
      )}
    </Panel>
  );
}

// ── The modelled field set (card 65aa951c) ──────────────────────────────────────────────────────────
//
// ONE record of every per-project config field this form edits. It is the form's seed, its dirty diff and
// its save-payload filter all at once, so the three can never disagree about what "this form models" means
// — which is what the previous shape got wrong: it seeded from `ov` field by field at mount, then rebuilt
// a WHOLE override object from a clone of `ov` on every Save. That both re-asserted every modelled field
// at its MOUNT-TIME value (reverting any agent write since) and dragged the unmodelled remainder along for
// the ride (so a `kanbanColumns` save from the column editor beside it read as unsaved changes here).
//
// ⚠️ A field added to this form must be added HERE too, or it is seeded from nothing, never diffed, and
// therefore never sent — the control would simply not save. Every state hook below reads its initial value
// out of this record for exactly that reason: the seed cannot drift from the state it seeds.
interface ProjectConfigFields {
  allowText: string;
  gateCommand: string;
  ungatedLandingCheckCommand: string;
  ungatedLandingCheckTimeout: string;
  /** `orchestration.reviewWorktreeExclude`, edited as space-separated patterns. */
  reviewWorktreeExclude: string;
  kickoffPlanFile: string;
  cadence: CadenceDraft;
  commitMessage: CommitMessageDraft;
  /** Card d0d9326f: `orchestration.distImporterAdvisory` — "auto" is stored as the ABSENCE of the key. */
  distAdvisory: DistImporterAdvisory;
  maxWorkers: string;
  maxManagers: string;
  recycle: string;
  emergencyRecycle: string;
  workerCtxWarn: string;
  workerCtxInterrupt: string;
  idleNudge: string;
  stuckWorker: string;
  blindTurn: string;
  maxUnanswered: string;
  idleSnooze: string;
  docLint: TriState;
  pythonInterpreter: string;
  gateTimeout: string;
  webhookTimeout: string;
  deployCommand: string;
  deployTimeout: string;
  alertWebhookUrl: string;
  alertWebhookEventsText: string;
  memoryBudgetTokens: string;
  memoryTopK: string;
  memoryMaxNotes: string;
  memoryDuplicateReportIntervalHours: string;
  rotationMarkers: RotationMarker[];
  rotationHeading: string;
  rotationFloor: string;
  harnessDefault: DefaultValue;
  harnessScope: ScopeValue;
  remoteControl: RemoteControlSetting;
}

/** Client-side mirror of the daemon's `kickoffPlanFilePathProblem` (sessions/current-plan.ts) so the error shows
 *  inline before Save; the daemon's validator stays authoritative (a server 400 still surfaces). */
function kickoffPlanFileProblem(raw: string): string | null {
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\]]/.test(raw) || raw.includes(" \u00b7 ")) return "must not contain control, invisible/bidi format or ` · ` characters, or a `]`";
  if (raw.trim() !== raw || raw.trim() === "") return "must be a non-blank path without leading/trailing whitespace";
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) return "must be repo-relative (an absolute or drive-qualified path is not allowed)";
  const segs = raw.split(/[\\/]+/);
  if (segs.some((s) => s === "..")) return "must not contain a `..` segment";
  if (segs.some((s) => s.toLowerCase() === ".git")) return "must not point into the .git directory";
  if (raw.length > 512) return "is too long (max 512 chars)";
  return null;
}

/** The stored override projected into this form's field shape — the ONE place the seed is derived. */
function projectConfigFieldsOf(ov: ProjectConfigOverride): ProjectConfigFields {
  const orch = ov.orchestration;
  return {
    allowText: ov.permission?.allow ? ov.permission.allow.join("\n") : "",
    gateCommand: orch?.gateCommand ?? "",
    ungatedLandingCheckCommand: orch?.ungatedLandingCheckCommand ?? "",
    ungatedLandingCheckTimeout: msStr(orch?.ungatedLandingCheckTimeoutMs, "s"),
    reviewWorktreeExclude: (orch?.reviewWorktreeExclude ?? []).join(" "),
    kickoffPlanFile: orch?.kickoffPlanFile ?? "",
    cadence: cadenceDraftFrom(orch),
    commitMessage: commitMessageDraftFrom(orch),
    distAdvisory: distAdvisoryFrom(orch),
    maxWorkers: numStr(orch?.maxConcurrentWorkers),
    maxManagers: numStr(orch?.maxConcurrentManagers),
    recycle: numStr(orch?.recycleAtContextRatio),
    emergencyRecycle: numStr(orch?.emergencyRecycleAtContextRatio),
    workerCtxWarn: numStr(orch?.workerContextWarnRatio),
    workerCtxInterrupt: numStr(orch?.workerContextInterruptRatio),
    idleNudge: numStr(orch?.idleNudgeMinutes),
    stuckWorker: numStr(orch?.stuckWorkerMinutes),
    blindTurn: numStr(orch?.managerBlindTurnMinutes),
    maxUnanswered: numStr(orch?.maxUnansweredNudges),
    idleSnooze: numStr(orch?.idleDefaultSnoozeMinutes),
    docLint: triStr(ov.docLint),
    pythonInterpreter: ov.python?.interpreterPath ?? "",
    gateTimeout: msStr(orch?.gateCommandTimeoutMs, "s"),
    webhookTimeout: msStr(orch?.alertWebhookTimeoutMs, "s"),
    deployCommand: orch?.deployCommand ?? "",
    deployTimeout: msStr(orch?.deployCommandTimeoutMs, "s"),
    alertWebhookUrl: orch?.alertWebhook?.url ?? "",
    alertWebhookEventsText: orch?.alertWebhook?.events?.join("\n") ?? "",
    memoryBudgetTokens: numStr(ov.memory?.budgetTokens),
    memoryTopK: numStr(ov.memory?.topK),
    memoryMaxNotes: numStr(ov.memory?.maxNotes),
    memoryDuplicateReportIntervalHours: numStr(ov.memory?.duplicateReportIntervalHours),
    rotationMarkers: structuredClone(orch?.rotationMarkers ?? []),
    rotationHeading: orch?.rotationLiveCommitmentsHeading ?? "",
    rotationFloor: numStr(orch?.rotationLiveCommitmentsFloor),
    harnessDefault: ov.harness?.default ?? "",
    harnessScope: ov.harness?.scope ?? "",
    remoteControl: ov.remoteControl ?? "inherit",
  };
}

// rotationMarkers as buildOverride actually WRITES them — trimmed, `caseSensitive` only when true, and a
// row blank in BOTH token and note dropped. Shared by the build and by the dirty comparer so re-rendering
// a stored list can never read as an edit, and an edit that normalizes to the stored list never ships.
function normalizedMarkers(rows: readonly RotationMarker[]): RotationMarker[] {
  return rows
    .map((m) => {
      const out: RotationMarker = { token: m.token.trim() };
      if (m.caseSensitive) out.caseSensitive = true;
      const note = m.note?.trim();
      if (note) out.note = note;
      return out;
    })
    .filter((m) => m.token !== "" || m.note !== undefined);
}

// Each comparer mirrors the NORMALIZATION the build applies to that field, so a difference the wire cannot
// express (surrounding whitespace, a trailing newline, a cadence draft that writes the same two keys) is
// neither reported as an edit nor sent. A plain trimmed compare is deliberate for the numeric fields:
// "" means INHERIT and "0" means zero, so they must never compare equal.
const trimmedEq = (a: string, b: string) => a.trim() === b.trim();
const linesEq = (a: string, b: string) => JSON.stringify(parseLines(a)) === JSON.stringify(parseLines(b));
const PROJECT_CONFIG_COMPARERS: FieldComparers<ProjectConfigFields> = {
  allowText: linesEq,
  alertWebhookEventsText: linesEq,
  alertWebhookUrl: trimmedEq,
  gateCommand: trimmedEq,
  ungatedLandingCheckCommand: trimmedEq,
  ungatedLandingCheckTimeout: trimmedEq,
  reviewWorktreeExclude: trimmedEq,
  kickoffPlanFile: trimmedEq,
  deployCommand: trimmedEq,
  pythonInterpreter: trimmedEq,
  rotationHeading: trimmedEq,
  maxWorkers: trimmedEq, maxManagers: trimmedEq, recycle: trimmedEq, emergencyRecycle: trimmedEq,
  workerCtxWarn: trimmedEq, workerCtxInterrupt: trimmedEq,
  idleNudge: trimmedEq, stuckWorker: trimmedEq, blindTurn: trimmedEq, maxUnanswered: trimmedEq,
  idleSnooze: trimmedEq, rotationFloor: trimmedEq, gateTimeout: trimmedEq, webhookTimeout: trimmedEq,
  deployTimeout: trimmedEq, memoryBudgetTokens: trimmedEq, memoryTopK: trimmedEq, memoryMaxNotes: trimmedEq,
  memoryDuplicateReportIntervalHours: trimmedEq,
  rotationMarkers: (a, b) => JSON.stringify(normalizedMarkers(a)) === JSON.stringify(normalizedMarkers(b)),
  // A three-valued control over two stored keys: compare what it WRITES, not the draft, so e.g. a stale
  // interval left behind by switching to `never` is correctly not an edit.
  cadence: (a, b) =>
    JSON.stringify(cadenceConfigWrite(a.cadence, a.intervalRaw)) ===
    JSON.stringify(cadenceConfigWrite(b.cadence, b.intervalRaw)),
  // Same reasoning one level simpler (card bd828fb3): two switches over two stored keys, compared on what
  // they WRITE rather than on the draft, so toggling to "off" and back reads as no edit (both ways round
  // trip through the same `unset`) instead of as a pending save.
  commitMessage: (a, b) =>
    JSON.stringify(commitMessageConfigWrite(a)) === JSON.stringify(commitMessageConfigWrite(b)),
  distAdvisory: (a, b) => a === b,
};

// What each field is CALLED ON SCREEN — the conflict notice names fields the reader can go and look at,
// never the state key. A field with no label of its own (a bare textarea) takes its panel's heading.
const PROJECT_CONFIG_FIELD_LABELS: Record<keyof ProjectConfigFields, string> = {
  allowText: "Permission allowlist",
  gateCommand: "Gate command",
  ungatedLandingCheckCommand: "Ungated landing check command",
  ungatedLandingCheckTimeout: "Ungated landing check timeout (s)",
  reviewWorktreeExclude: "Left out of review worktrees",
  kickoffPlanFile: "Current-plan file",
  cadence: "Merge gate",
  commitMessage: "Commit message",
  distAdvisory: "Dist-importer advisory",
  maxWorkers: "Max workers / manager",
  maxManagers: "Max managers",
  recycle: "Recycle @ ctx ratio",
  emergencyRecycle: "Emergency recycle @ ctx ratio",
  workerCtxWarn: "Worker warn @ ctx ratio",
  workerCtxInterrupt: "Worker interrupt @ ctx ratio",
  idleNudge: "Idle nudge (min)",
  stuckWorker: "Worker stuck (min)",
  blindTurn: "Manager blind turn (min)",
  maxUnanswered: "Max unanswered nudges",
  idleSnooze: "Idle snooze (min)",
  docLint: "Vault-lint hook on .md writes",
  pythonInterpreter: "Python interpreter",
  gateTimeout: "Gate command timeout (s)",
  webhookTimeout: "Alert webhook timeout (s)",
  deployCommand: "Deploy command",
  deployTimeout: "Deploy command timeout (s)",
  alertWebhookUrl: "Alert webhook URL",
  alertWebhookEventsText: "Alert webhook events",
  memoryBudgetTokens: "Budget (tokens)",
  memoryTopK: "Related notes (top K)",
  memoryMaxNotes: "Max unpinned notes",
  memoryDuplicateReportIntervalHours: "Duplicate-report sweep interval (hours)",
  rotationMarkers: "Rotation markers",
  rotationHeading: "Live-commitments heading",
  rotationFloor: "Numbered-item floor",
  harnessDefault: "Default harness",
  harnessScope: "Default harness scope",
  remoteControl: "Remote Control",
};

function ConfigEditor({ project }: { project: Project }) {
  const qc = useQueryClient();
  const ov = project.config; // the stored override
  const resolved = resolveConfig(ov); // effective values, shown as hints
  // The true PLATFORM default (resolveConfig with NO override) — what blanking/inheriting a field
  // reverts to. Inherit/default hints must show THIS, not the current override-effective value, or
  // they'd misrepresent the revert target. (CLAUDE.md: defaults come only from resolveConfig.)
  const defaults = resolveConfig(undefined);

  // The stored override as it stood at MOUNT — the initializer source for every field below, and nothing
  // more. The SEED those values came from (the thing a save diffs against, and which advances as the row
  // moves) is owned by `useFormSync` further down; it cannot be called up here because it needs the very
  // state these lines create. Held in state so a re-render can never recompute it from a moved `ov`.
  const mounted = useState(() => projectConfigFieldsOf(ov))[0];

  // Override-backed form state. "" / "inherit" means NOT overridden (omitted on save → inherits default).
  // NOTE: kanbanColumns is NOT modeled here — it has its own atomic editor (ColumnManager → the columns
  // endpoint). This PATCH carries ONLY the modelled fields the human changed, so a column layout saved
  // there is untouched by this form (the two surfaces never fight over the same field) and, equally, never
  // counts toward this form's own dirty state.
  const [allowText, setAllowText] = useState(mounted.allowText);
  const [gateCommand, setGateCommand] = useState(mounted.gateCommand);
  // Card bd9a483b: the interval-skip safety-net check, same human-only/host-RCE trust class as
  // gateCommand (paired timeout below) — meaningful only on a skipReason:"gate-interval" landing.
  const [ungatedLandingCheckCommand, setUngatedLandingCheckCommand] = useState(mounted.ungatedLandingCheckCommand);
  const [ungatedLandingCheckTimeout, setUngatedLandingCheckTimeout] = useState(mounted.ungatedLandingCheckTimeout);
  // Opt-in current-plan file (repo-relative, read live from the primary checkout at session-start boundaries).
  const [kickoffPlanFile, setKickoffPlanFile] = useState(mounted.kickoffPlanFile);
  const [reviewWorktreeExclude, setReviewWorktreeExclude] = useState(mounted.reviewWorktreeExclude);
  // Human-only merge-gate CADENCE (card e8df2659's on/off, widened to three values by card 00664e74).
  // The STORED shape stays `mergeGate: "on" | "off"` + an optional `mergeGateInterval`; the CONTROL is
  // three-valued, because "off with an interval 5" runs the gate regularly and calling that "off" would be
  // false about the project's behaviour. cadenceDraftFrom/cadenceConfigWrite own both directions.
  const [cadence, setCadence] = useState<CadenceDraft>(mounted.cadence);
  // Human-only commit-message switches (card bd828fb3): what the NEXT landing writes into its commit
  // message. Same trust tier as the cadence above (the party a provenance switch governs must never be
  // able to loosen its own governor), so the agent config validator rejects both and this REST path is
  // the only route. "on" is stored as the ABSENCE of the key, exactly like the `every` cadence.
  const [commitMessage, setCommitMessage] = useState<CommitMessageDraft>(mounted.commitMessage);
  const [distAdvisory, setDistAdvisory] = useState<DistImporterAdvisory>(mounted.distAdvisory);
  const [maxWorkers, setMaxWorkers] = useState(mounted.maxWorkers);
  const [maxManagers, setMaxManagers] = useState(mounted.maxManagers);
  const [recycle, setRecycle] = useState(mounted.recycle);
  const [emergencyRecycle, setEmergencyRecycle] = useState(mounted.emergencyRecycle);
  // Card dacc6d9e's WORKER-scoped pair — the worker analogue of the two manager ratios above, same
  // [0,1] bounds and same resolve-time "interrupt never below warn" clamp. Agent-settable (unlike the
  // cadence/commit-message switches), so this REST path is one of several write routes, not the only one.
  const [workerCtxWarn, setWorkerCtxWarn] = useState(mounted.workerCtxWarn);
  const [workerCtxInterrupt, setWorkerCtxInterrupt] = useState(mounted.workerCtxInterrupt);
  const [idleNudge, setIdleNudge] = useState(mounted.idleNudge);
  const [stuckWorker, setStuckWorker] = useState(mounted.stuckWorker);
  const [blindTurn, setBlindTurn] = useState(mounted.blindTurn);
  const [maxUnanswered, setMaxUnanswered] = useState(mounted.maxUnanswered);
  const [idleSnooze, setIdleSnooze] = useState(mounted.idleSnooze);
  const [docLint, setDocLint] = useState(mounted.docLint);
  // Human-only base-Python override for the shared venv (document conversion). Like gateCommand it points
  // at a host executable, so the AGENT config validator rejects it — only this REST path accepts it. Blank
  // inherits PATH discovery (python3 → python → py -3).
  const [pythonInterpreter, setPythonInterpreter] = useState(mounted.pythonInterpreter);
  // Human-only timeouts (paired with gateCommand / alertWebhook). Stored canonical ms; the form shows
  // SECONDS (÷1000 display, ×1000 store) — blank inherits the platform default.
  const [gateTimeout, setGateTimeout] = useState(mounted.gateTimeout);
  const [webhookTimeout, setWebhookTimeout] = useState(mounted.webhookTimeout);
  // Scoped per-project deploy command (mirrors gateCommand exactly — same human-only, host-RCE-capable
  // exec surface, own paired timeout). Sweep §2: schema-complete (projectConfigOverrideSchema), no UI yet.
  const [deployCommand, setDeployCommand] = useState(mounted.deployCommand);
  const [deployTimeout, setDeployTimeout] = useState(mounted.deployTimeout);
  // Outbound alert webhook (exfil-adjacent, human-only like gateCommand/deployCommand). Only its timeout
  // had a field before this — the URL + event-kind list had none. `events` is a free-text one-per-line
  // list (mirrors the Permission Allowlist textarea): the server validates each as a non-empty string,
  // not a strict enum (an unrecognized kind just never matches the emitter's `.includes()` check).
  const [alertWebhookUrl, setAlertWebhookUrl] = useState(mounted.alertWebhookUrl);
  const [alertWebhookEventsText, setAlertWebhookEventsText] = useState(mounted.alertWebhookEventsText);
  // Project-scoped shared-memory tuning (card 2fd9abf9) — schema-complete, no Settings field yet.
  const [memoryBudgetTokens, setMemoryBudgetTokens] = useState(mounted.memoryBudgetTokens);
  const [memoryTopK, setMemoryTopK] = useState(mounted.memoryTopK);
  const [memoryMaxNotes, setMemoryMaxNotes] = useState(mounted.memoryMaxNotes);
  const [memoryDuplicateReportIntervalHours, setMemoryDuplicateReportIntervalHours] = useState(mounted.memoryDuplicateReportIntervalHours);
  // Resume-doc rotation integrity (card 1069c8e1) — the three fields `resume_doc_check` reads. Modeled
  // here because THIS surface is the human-symmetric one: on every AGENT-facing config-write path
  // (manager project_update, setup project_configure) mergeConfigOverride's additiveOnlyRotationGuard
  // makes rotationMarkers grow-only and the floor rise-only, so an agent can never undo its own marker
  // write. This PATCH validates with validateProjectConfigOverride and stores via setProjectConfigSafe —
  // neither goes near that guard — so SHRINKING and CLEARING are reachable only from here (and the
  // Lead's human-equivalent project_configure). This panel is the documented escape hatch's real route.
  const [rotationMarkers, setRotationMarkers] = useState<RotationMarker[]>(mounted.rotationMarkers);
  const [rotationHeading, setRotationHeading] = useState(mounted.rotationHeading);
  const [rotationFloor, setRotationFloor] = useState(mounted.rotationFloor);
  // sessionEnv — the WRITE-ONLY secret map (card 32b23f0f). Seeded from the stored KEY NAMES and value
  // LENGTHS only; every row's `value` starts "" because this panel never renders a stored value. See
  // SessionEnvRow / seedSessionEnvRows, and buildOverride's own sessionEnv block for the delta protocol.
  const [sessionEnvRows, setSessionEnvRows] = useState<SessionEnvRow[]>(() => seedSessionEnvRows(ov.sessionEnv));
  // Default harness (card 66b1b40d) — the project layer of a TWO-layer human-only key. Blank = inherit
  // the platform default, which is why this editor reads the platform override at all: `resolveConfig(ov)`
  // above is called with NO platform layer, so `resolved.harness` would claim "claude" while the platform
  // default actually said codex — an effective-value hint that is confidently wrong. This is the one field
  // on this page whose honest answer needs both layers, so it resolves them directly.
  const [harnessDefault, setHarnessDefault] = useState<DefaultValue>(mounted.harnessDefault);
  const [harnessScope, setHarnessScope] = useState<ScopeValue>(mounted.harnessScope);
  const [remoteControl, setRemoteControl] = useState<RemoteControlSetting>(mounted.remoteControl);
  const platformConfig = useQuery({ queryKey: ["platformConfig"], queryFn: ({ signal }) => api.getPlatformConfig(signal) });
  const platformOverride = platformConfig.data?.override;
  const harnessEffective = resolveHarnessConfig(ov, platformOverride);
  const harnessInherited = resolveHarnessConfig(undefined, platformOverride);

  // The live field values, as ONE record — what gets diffed, reconciled and narrowed into a payload below.
  const values: ProjectConfigFields = {
    allowText, gateCommand, ungatedLandingCheckCommand, ungatedLandingCheckTimeout, reviewWorktreeExclude, kickoffPlanFile, cadence, commitMessage, distAdvisory, maxWorkers, maxManagers, recycle, emergencyRecycle,
    workerCtxWarn, workerCtxInterrupt, idleNudge,
    stuckWorker, blindTurn, maxUnanswered, idleSnooze, docLint, pythonInterpreter, gateTimeout,
    webhookTimeout, deployCommand, deployTimeout, alertWebhookUrl, alertWebhookEventsText,
    memoryBudgetTokens, memoryTopK, memoryMaxNotes, memoryDuplicateReportIntervalHours,
    rotationMarkers, rotationHeading, rotationFloor,
    harnessDefault, harnessScope, remoteControl,
  };
  const applyFields = (v: ProjectConfigFields) => {
    setAllowText(v.allowText); setGateCommand(v.gateCommand);
    setUngatedLandingCheckCommand(v.ungatedLandingCheckCommand); setUngatedLandingCheckTimeout(v.ungatedLandingCheckTimeout);
    setKickoffPlanFile(v.kickoffPlanFile);
    setReviewWorktreeExclude(v.reviewWorktreeExclude);
    setCadence(v.cadence);
    setCommitMessage(v.commitMessage);
    setDistAdvisory(v.distAdvisory);
    setMaxWorkers(v.maxWorkers); setMaxManagers(v.maxManagers); setRecycle(v.recycle);
    setEmergencyRecycle(v.emergencyRecycle);
    setWorkerCtxWarn(v.workerCtxWarn); setWorkerCtxInterrupt(v.workerCtxInterrupt);
    setIdleNudge(v.idleNudge); setStuckWorker(v.stuckWorker);
    setBlindTurn(v.blindTurn); setMaxUnanswered(v.maxUnanswered); setIdleSnooze(v.idleSnooze);
    setDocLint(v.docLint); setPythonInterpreter(v.pythonInterpreter); setGateTimeout(v.gateTimeout);
    setWebhookTimeout(v.webhookTimeout); setDeployCommand(v.deployCommand); setDeployTimeout(v.deployTimeout);
    setAlertWebhookUrl(v.alertWebhookUrl); setAlertWebhookEventsText(v.alertWebhookEventsText);
    setMemoryBudgetTokens(v.memoryBudgetTokens); setMemoryTopK(v.memoryTopK); setMemoryMaxNotes(v.memoryMaxNotes);
    setMemoryDuplicateReportIntervalHours(v.memoryDuplicateReportIntervalHours);
    setRotationMarkers(v.rotationMarkers); setRotationHeading(v.rotationHeading); setRotationFloor(v.rotationFloor);
    setHarnessDefault(v.harnessDefault); setHarnessScope(v.harnessScope);
    setRemoteControl(v.remoteControl);
  };

  // Seed / delta / re-sync / conflict bookkeeping, shared with ProfileEditor and AgentEditor (card
  // 65aa951c). It owns the seed this form diffs against, adopts an agent's write into any field the human
  // has not touched, tracks which touched fields collided, and — via `onSaved` below — re-seeds from the
  // save's own response without trampling a keystroke typed while that PATCH was in flight.
  const sync = useFormSync(ov, projectConfigFieldsOf, values, applyFields, PROJECT_CONFIG_COMPARERS);

  // Build the OVERRIDE from the current form, PLUS the `unset` dot-paths a cleared field needs (card
  // 546034fa: the PATCH MERGES onto the stored override by default, so omitting a key from `override`
  // means "leave it alone", not "clear it" — the OLD whole-object-replace behavior this UI relied on to
  // express a delete). A modeled field set to blank/inherit is therefore omitted AND its dot-path recorded
  // on `unset`, so it actually falls back to the platform default server-side too. Numbers parse with
  // Number() so a non-numeric entry sends NaN→null and the strict-zod PATCH 400s with a readable
  // "Expected number" — the demonstrable error path.
  //
  // `include` is what makes this a DELTA rather than an echo (card 65aa951c): called with the changed-field
  // predicate it emits only what the human actually edited, and called with `() => true` it projects the
  // WHOLE form (for the read-outs below that must describe what the form shows, not what it would send).
  //
  // @decision 65aa951c — never start this from a clone of the stored override. The clone re-asserted every
  // unmodelled stored key on every save — including `permission.startupModeCycles`, which the REST
  // validator REJECTS — and made `dirty` flip on a key this form does not even edit.
  //
  function buildOverride(
    include: (field: keyof ProjectConfigFields) => boolean,
  ): { override: ProjectConfigOverride; unset: string[] } {
    const o: ProjectConfigOverride = {};
    const unset: string[] = [];

    // kanbanColumns is owned by the dedicated atomic columns endpoint, not this PATCH (see the state note
    // above): it is not modelled here, so it is never written and never read as this form's own change.

    if (include("allowText")) {
      const allow = parseLines(allowText);
      if (allow.length) o.permission = { allow };
      else unset.push("permission.allow");
    }

    const orch: Partial<OrchestrationConfig> = {};
    // schedulerEnabled moved to the daemon-global config (GlobalConfigForm below) — it's no longer
    // modeled per-project. Unset it unconditionally so a project whose STORED override still carries a
    // stale value (accepted before the move) actually gets it cleaned out of storage instead of surviving
    // a merge that never touches it. Not keyed to any field, so it rides along with whatever else is sent.
    unset.push("orchestration.schedulerEnabled");
    if (include("gateCommand")) {
      if (gateCommand.trim()) orch.gateCommand = gateCommand.trim();
      else unset.push("orchestration.gateCommand");
    }
    if (include("ungatedLandingCheckCommand")) {
      if (ungatedLandingCheckCommand.trim()) orch.ungatedLandingCheckCommand = ungatedLandingCheckCommand.trim();
      else unset.push("orchestration.ungatedLandingCheckCommand");
    }
    if (include("reviewWorktreeExclude")) {
      const patterns = reviewWorktreeExclude.split(/\s+/).filter(Boolean);
      if (patterns.length > 0) orch.reviewWorktreeExclude = patterns;
      else unset.push("orchestration.reviewWorktreeExclude");
    }
    if (include("kickoffPlanFile")) {
      if (kickoffPlanFile.trim()) orch.kickoffPlanFile = kickoffPlanFile.trim();
      else unset.push("orchestration.kickoffPlanFile");
    }
    if (include("ungatedLandingCheckTimeout")) applyMs(orch, "ungatedLandingCheckTimeoutMs", ungatedLandingCheckTimeout, "s", unset);
    // Cadence → the two stored keys. `every` CLEARS both (inheriting the default) rather than writing
    // mergeGate:"on", matching how the old checkbox behaved; `never` clears only the interval.
    if (include("cadence")) {
      const cadenceWrite = cadenceConfigWrite(cadence.cadence, cadence.intervalRaw);
      Object.assign(orch, cadenceWrite.set);
      unset.push(...cadenceWrite.unset);
    }
    // The two commit-message switches → their two stored keys (card bd828fb3). "on" CLEARS the key for
    // the same reason the `every` cadence does: the default must never be stored back as an override.
    if (include("commitMessage")) {
      const commitWrite = commitMessageConfigWrite(commitMessage);
      Object.assign(orch, commitWrite.set);
      unset.push(...commitWrite.unset);
    }
    // Card d0d9326f: "auto" CLEARS the key (the default is never stored back as an override), "off" stores it.
    if (include("distAdvisory")) {
      const w = distAdvisoryConfigWrite(distAdvisory);
      Object.assign(orch, w.set);
      unset.push(...w.unset);
    }
    if (include("gateTimeout")) applyMs(orch, "gateCommandTimeoutMs", gateTimeout, "s", unset);
    if (include("deployCommand")) {
      if (deployCommand.trim()) orch.deployCommand = deployCommand.trim();
      else unset.push("orchestration.deployCommand");
    }
    if (include("deployTimeout")) applyMs(orch, "deployCommandTimeoutMs", deployTimeout, "s", unset);
    if (include("webhookTimeout")) applyMs(orch, "alertWebhookTimeoutMs", webhookTimeout, "s", unset);
    // alertWebhook: ONE stored object built from two fields, so either field changing sends BOTH halves —
    // a leaf-level delta here would post a `url` with no `events` and 400 on the server's "both required".
    // Sent when either half is non-blank, so a partial entry (URL with no events, or vice versa) still
    // round-trips to that readable 400 rather than being silently dropped. Both blank ⇒ not configured.
    if (include("alertWebhookUrl") || include("alertWebhookEventsText")) {
      const webhookUrlTrim = alertWebhookUrl.trim();
      const webhookEvents = parseLines(alertWebhookEventsText);
      if (webhookUrlTrim || webhookEvents.length) {
        orch.alertWebhook = { url: webhookUrlTrim, events: webhookEvents as OrchestrationEventKind[] };
      } else {
        unset.push("orchestration.alertWebhook");
      }
    }
    if (include("maxWorkers")) applyNum(orch, "maxConcurrentWorkers", maxWorkers, unset);
    if (include("maxManagers")) applyNum(orch, "maxConcurrentManagers", maxManagers, unset);
    if (include("recycle")) applyNum(orch, "recycleAtContextRatio", recycle, unset);
    if (include("emergencyRecycle")) applyNum(orch, "emergencyRecycleAtContextRatio", emergencyRecycle, unset);
    if (include("workerCtxWarn")) applyNum(orch, "workerContextWarnRatio", workerCtxWarn, unset);
    if (include("workerCtxInterrupt")) applyNum(orch, "workerContextInterruptRatio", workerCtxInterrupt, unset);
    if (include("idleNudge")) applyNum(orch, "idleNudgeMinutes", idleNudge, unset);
    if (include("stuckWorker")) applyNum(orch, "stuckWorkerMinutes", stuckWorker, unset);
    if (include("blindTurn")) applyNum(orch, "managerBlindTurnMinutes", blindTurn, unset);
    if (include("maxUnanswered")) applyNum(orch, "maxUnansweredNudges", maxUnanswered, unset);
    if (include("idleSnooze")) applyNum(orch, "idleDefaultSnoozeMinutes", idleSnooze, unset);
    // rotationMarkers: normalized by `normalizedMarkers` (trimmed; a row blank in BOTH token and note is
    // dropped as an accidental empty add). A row carrying a note but no token is KEPT so it round-trips to
    // the server's readable "token: String must contain at least 1 character" 400 instead of vanishing —
    // same reasoning as the partial alertWebhook entry above. An EMPTY list UNSETS the key — the clear
    // half of the escape hatch.
    if (include("rotationMarkers")) {
      const markers = normalizedMarkers(rotationMarkers);
      if (markers.length) orch.rotationMarkers = markers;
      else unset.push("orchestration.rotationMarkers");
    }
    if (include("rotationHeading")) {
      if (rotationHeading.trim()) orch.rotationLiveCommitmentsHeading = rotationHeading.trim();
      else unset.push("orchestration.rotationLiveCommitmentsHeading");
    }
    if (include("rotationFloor")) applyNum(orch, "rotationLiveCommitmentsFloor", rotationFloor, unset);
    if (Object.keys(orch).length) o.orchestration = orch;

    // harness: each half independently overridable, so each gets its own write-or-`unset` (the PATCH
    // deep-merges, so omitting a key means "leave alone" — only the unset actually clears it).
    const harness: Partial<{ default: Harness; scope: "workers" | "fleet" }> = {};
    if (include("harnessDefault")) {
      if (harnessDefault) harness.default = harnessDefault;
      else unset.push("harness.default");
    }
    if (include("harnessScope")) {
      if (harnessScope) harness.scope = harnessScope;
      else unset.push("harness.scope");
    }
    if (Object.keys(harness).length) o.harness = harness;

    if (include("remoteControl")) {
      if (remoteControl !== "inherit") o.remoteControl = remoteControl;
      else unset.push("remoteControl");
    }

    if (include("docLint")) {
      if (docLint !== "inherit") o.docLint = docLint === "true";
      else unset.push("docLint");
    }

    // python.interpreterPath: set when non-blank, else unset it so a blank field inherits PATH discovery
    // rather than persisting an empty override.
    if (include("pythonInterpreter")) {
      const py = pythonInterpreter.trim();
      if (py) o.python = { interpreterPath: py };
      else unset.push("python.interpreterPath");
    }

    // memory: shared-notes tuning (budgetTokens/topK/maxNotes/duplicateReportIntervalHours) — each field
    // blank → unset (inherit the platform default, itself clamped to MEMORY_CONFIG_MAX by resolveConfig).
    const mem: Partial<MemoryConfig> = {};
    if (include("memoryBudgetTokens")) applyNumField(mem, "budgetTokens", memoryBudgetTokens, unset, "memory");
    if (include("memoryTopK")) applyNumField(mem, "topK", memoryTopK, unset, "memory");
    if (include("memoryMaxNotes")) applyNumField(mem, "maxNotes", memoryMaxNotes, unset, "memory");
    if (include("memoryDuplicateReportIntervalHours")) applyNumField(mem, "duplicateReportIntervalHours", memoryDuplicateReportIntervalHours, unset, "memory");
    if (Object.keys(mem).length) o.memory = mem;

    // sessionEnv — the WRITE-ONLY secret map (card 32b23f0f). It was ALREADY a delta before the rest of
    // this function became one, and it stays on its own protocol: only changed/new keys are written and
    // removals travel as explicit `unset` dot-paths. It has no `include` key, because its dirtiness is
    // owned by `sessionEnvDirty` and its payload by the two passes below. Three things depend on that:
    //   1. An UNTOUCHED entry is never in the payload AT ALL, so the server's deep-merge preserves it
    //      BYTE-FOR-BYTE (mergeConfigOverride → deepMergeRecord recurses on any plain object, and
    //      sessionEnv IS a plain Record<string,string>). No client bug can truncate, reorder or wipe a
    //      value the client never sent — that is DoD-3 structurally, not by care.
    //   2. It stops every UNRELATED save (a gateCommand tweak) from re-POSTing the stored secrets back
    //      over the wire — a real exposure reduction across request logs and the browser's Network panel.
    //   3. Blankness therefore means "leave as stored", NEVER "delete". Deletion is reachable only via
    //      an explicit staged per-row removal emitting `sessionEnv.<NAME>` on `unset`, so a
    //      render-then-save round-trip is a no-op BY CONSTRUCTION (DoD-4), not by care.
    // 🔴 TWO PASSES, and the order is the whole point — do not collapse them into one loop.
    //
    // @decision 32b23f0f — never emit an `unset` for a name this same payload also WRITES: the server
    // applies the PATCH as merge-THEN-unset unconditionally, so the unset wins and the just-typed
    // replacement value is destroyed along with the old one.
    //
    // A single loop cannot get this right, because the write that saves a key may come from a LATER row
    // than the removal/rename that would unset it (remove `API_KEY`, then add a fresh row re-using that
    // name — the natural way to rotate a secret in a panel that never shows you the old value). So:
    // collect every written name FIRST, then emit unsets only for what nothing writes back.
    // A Map (not a plain object) because a name is human-typed: `__proto__` as an object key silently
    // fails to become an own property, and `constructor`/`toString` answer `in` via the prototype — both
    // pass the env-name check, and both would turn into exactly the kind of silent no-op this panel
    // exists to refuse.
    const written = new Map<string, string>();
    for (const r of sessionEnvRows) {
      if (r.removed) continue;
      const name = r.name.trim();
      // A blank name or a blank value writes NOTHING — blank means KEEP, never delete.
      if (name === "" || r.value === "") continue;
      written.set(name, r.value);
    }
    for (const r of sessionEnvRows) {
      // A brand-new row is dropped from the list outright by the editor (nothing persisted ⇒ nothing to
      // unset), so only a row with a storedName can ever need one.
      if (r.storedName === null) continue;
      const needsUnset = r.removed || isSessionEnvRenamed(r);
      // `envNameIsManageable` is re-checked AT THE EMITTER, not just in sessionEnvErrors: the error list
      // only gates the Save BUTTON, so it is one UI affordance away from being the sole thing standing
      // between an unaddressable name and a destructive no-op unset. A second save path added later
      // would silently reopen that; this makes the invariant structural instead.
      if (needsUnset && !written.has(r.storedName) && envNameIsManageable(r.storedName)) {
        unset.push(`sessionEnv.${r.storedName}`);
      }
    }
    if (written.size) o.sessionEnv = Object.fromEntries(written);

    return { override: o, unset };
  }

  // Blocks Save for every shape that would SILENTLY lose, shadow or orphan a secret rather than letting
  // it reach the wire. Fail-closed is the right default on this surface: a refused save costs a re-type,
  // a silently wrong one costs the secret — and the human cannot see the stored value to notice.
  const sessionEnvErrors: string[] = (() => {
    const errs: string[] = [];
    const live = sessionEnvRows.filter((r) => !r.removed);
    for (const r of live) {
      const name = r.name.trim();
      // 🔴 An UNTOUCHED row is never accused of anything, and a brand-new blank row is just an unused
      // "Add" click. This skip is what stops a legacy stored name the panel would refuse to CREATE —
      // "", " API_KEY ", a dotted one — from permanently disabling the ENTIRE project Settings Save on
      // mount (`blockingErrors` gates the one Save button for every panel on the page) with no control
      // the user could touch to clear it. The unset-requiring operations on such a row are still
      // refused, by the second loop below, but only once the user actually stages one.
      if (isSessionEnvUntouched(r) || (r.storedName === null && name === "" && r.value === "")) continue;
      if (name === "") {
        // A STORED row whose name was CLEARED is inert on the wire (nothing written, nothing unset), so
        // the save would "succeed" and the field would snap back on re-seed — name the real action.
        // An entry stored under a blank/whitespace name is a third case: it can be neither written (a
        // blank name writes nothing) nor unset (`sessionEnv.` would target the whole map), so say so
        // rather than pointing at a Remove that is itself refused.
        errs.push(r.storedName === null
          ? "an env var with a value needs a name"
          : r.storedName.trim() === ""
            ? "an entry stored under a blank name cannot be managed from this panel"
            : `${r.storedName}: a name cannot be blanked — use Remove to delete this entry`);
        continue;
      }
      // Validate the name only where this save actually CREATES or RENAMES it. An unchanged stored name
      // is grandfathered: it is already persisted (nothing validated these before this panel existed),
      // and refusing it here would strand a legacy key with no way to even rotate its value — while the
      // second loop below still refuses the operations on it that genuinely cannot work.
      const refusal = r.storedName === null || isSessionEnvRenamed(r) ? envNameRefusal(name) : null;
      if (refusal) { errs.push(`${name} ${refusal}`); continue; }
      if (r.value !== "") continue;
      if (r.storedName === null) errs.push(`${name} needs a value`);
      else if (isSessionEnvRenamed(r)) {
        errs.push(`renaming ${r.storedName} to ${name} needs its value re-entered — this panel never reads stored values`);
      }
    }
    // A STORED name that is not a plain env-var name cannot be targeted by an `unset` dot-path at all —
    // `unsetConfigPath` splits on ".", so `sessionEnv.MY.VAR` looks for an object at `sessionEnv.MY`,
    // finds a string, and no-ops. Removing or renaming such a key would report SUCCESS while leaving the
    // old secret in place and still delivered to every spawn (an orphan, invisible from this panel).
    // Editing its VALUE in place is fine — that is a merge write needing no unset — so only the
    // unset-requiring operations are refused. Nothing validated these names before this panel existed.
    //
    // @decision 4ad33446 — this is a dead end for THIS PANEL only, not absolutely: name the
    // `replace:true` REST escape hatch in the refusal text below rather than just stopping the
    // user cold.
    for (const r of sessionEnvRows) {
      if (r.storedName === null || envNameIsManageable(r.storedName)) continue;
      if (r.removed || isSessionEnvRenamed(r)) {
        errs.push(`${r.storedName} cannot be removed or renamed here — its name is not addressable by the config API, so only its value can be changed. To delete it entirely, PATCH /api/projects/:id/config with {replace: true} and the full config minus this key — this panel can't compose that itself, since it never reads the other stored config fields.`);
      }
    }
    // Duplicates among LIVE rows only, deliberately: a staged-removed row's name being re-used by
    // another row is the legitimate rotate flow (remove, then re-add fresh), which the two-pass in
    // buildOverride now lands correctly — it is not a collision to block.
    const names = live.map((r) => r.name.trim()).filter(Boolean);
    const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
    if (dupes.length) errs.push(`duplicate env var name(s): ${dupes.join(", ")}`);
    return [...new Set(errs)];
  })();

  // Which modelled fields the human actually changed, against the SEED this form last synced from. This
  // one list drives BOTH the Save payload (the `include` predicate below) and `dirty`, so the button can
  // never offer a save that would send nothing, nor hide one that would send something.
  //
  // It also makes the old false-dirty impossible rather than merely fixed: the comparison now runs over
  // the modelled field record, which has no `kanbanColumns` in it at all, so a save from the column editor
  // beside this form cannot register here.
  const { changed, changedSet } = sync;
  const { override: built, unset } = buildOverride((f) => changedSet.has(f));
  // The WHOLE form projected as an override — never sent. The read-outs below describe what the form
  // SHOWS (the rotation guard it would leave in place, the harness it resolves to), which is not the same
  // object as the delta: diffing the delta would read every untouched marker as freshly dropped.
  const { override: shown } = buildOverride(() => true);
  // 🔴 A staged sessionEnv REMOVAL changes NOTHING in the field record — it emits an `unset` dot-path
  // instead — so the field diff above cannot see it. Without this the Save button stays DISABLED and the
  // panel's primary new action is unperformable. ⛔ `unset.length` cannot stand in for this:
  // "orchestration.schedulerEnabled" is pushed unconditionally on every build, so `unset` is never
  // empty and the guard would be vacuous. Cleared in onSuccess by re-seeding the rows from the server.
  const sessionEnvDirty = sessionEnvRows.some((r) =>
    r.removed
      ? r.storedName !== null
      : r.storedName === null
        ? r.name.trim() !== "" || r.value !== ""
        : r.value !== "" || isSessionEnvRenamed(r),
  );
  // `sessionEnv` is NOT in the field record, so its dirtiness is ORed on here rather than being something
  // the shared hook could know about (see its own delta protocol, card 32b23f0f).
  const dirty = sync.dirty || sessionEnvDirty;
  const liveConflicts = sync.conflicts;

  // What this save would take AWAY from the rotation guard, diffed STORED -> BUILT. Surfaced because these
  // three edits are the ones no agent can make: an agent's patch can only grow the marker set and raise
  // the floor, so a human shrinking either is doing the irreversible-for-agents thing and deserves to see
  // exactly what it costs before pressing Save. An EDITED token counts as a drop of the old one — the old
  // string genuinely stops being protected, so calling it anything else would understate the change.
  const storedMarkers = ov.orchestration?.rotationMarkers ?? [];
  const builtMarkerTokens = new Set((shown.orchestration?.rotationMarkers ?? []).map((m) => m.token));
  const droppedMarkers = storedMarkers.filter((m) => !builtMarkerTokens.has(m.token.trim()));
  // Floor/heading compare against the PLATFORM DEFAULT when a side is absent — an omitted key inherits
  // that default, so it is the honest stand-in (never a hardcoded 0 / "").
  const storedFloor = ov.orchestration?.rotationLiveCommitmentsFloor ?? defaults.orchestration.rotationLiveCommitmentsFloor;
  const builtFloor = shown.orchestration?.rotationLiveCommitmentsFloor ?? defaults.orchestration.rotationLiveCommitmentsFloor;
  const storedHeading = ov.orchestration?.rotationLiveCommitmentsHeading ?? defaults.orchestration.rotationLiveCommitmentsHeading;
  const builtHeading = shown.orchestration?.rotationLiveCommitmentsHeading ?? defaults.orchestration.rotationLiveCommitmentsHeading;
  const rotationWeakenings: string[] = [
    ...droppedMarkers.map((m) => `marker "${m.token}" removed`),
    Number.isFinite(builtFloor) && builtFloor < storedFloor ? `floor lowered ${storedFloor} to ${builtFloor}` : null,
    storedHeading && !builtHeading ? "live-commitments section check disabled" : null,
    storedHeading && builtHeading && storedHeading !== builtHeading ? `section heading repointed "${storedHeading}" to "${builtHeading}"` : null,
  ].filter((w): w is string => w !== null);

  // The three seconds-labelled timeout fields, validated against the SHARED canonical-ms bounds before
  // submit (card 48365fda) — an out-of-range entry blocks Save rather than round-tripping to a server
  // error that quotes the raw ms ceiling into a field measured in seconds. Each field also renders its
  // own inline message; this list is what names the offending field next to the Save button.
  const timeoutRangeErrors = msRangeErrors([
    ["Gate command timeout", gateTimeout, "s", ORCHESTRATION_TIMEOUT_MS_BOUNDS.gateCommandTimeoutMs],
    ["Ungated landing check timeout", ungatedLandingCheckTimeout, "s", ORCHESTRATION_TIMEOUT_MS_BOUNDS.ungatedLandingCheckTimeoutMs],
    ["Deploy command timeout", deployTimeout, "s", ORCHESTRATION_TIMEOUT_MS_BOUNDS.deployCommandTimeoutMs],
    ["Alert webhook timeout", webhookTimeout, "s", ORCHESTRATION_TIMEOUT_MS_BOUNDS.alertWebhookTimeoutMs],
  ]);

  // An out-of-range merge-gate interval blocks Save the same way an out-of-range timeout does (card
  // 00664e74 / mockup state S4). Only at the `every Nth` cadence — the field is inert at the other two, and
  // a BLANK field there is legal, not an error: it means the `never` cadence.
  const cadenceIntervalError = cadence.cadence === "interval" ? intervalError(cadence.intervalRaw) : null;

  // Everything that BLOCKS Save, in one list — it both disables the button and takes the error slot, so
  // a blocked Save can never be silent about which entry is blocking it.
  const kickoffPlanFileError = kickoffPlanFile.trim() ? kickoffPlanFileProblem(kickoffPlanFile.trim()) : null;
  const blockingErrors = [...timeoutRangeErrors, ...sessionEnvErrors, ...(cadenceIntervalError ? [cadenceIntervalError] : []), ...(kickoffPlanFileError ? [`Current-plan file ${kickoffPlanFileError}`] : [])];

  // The switch-to-codex gate. Compared on EFFECTIVE values so blanking a codex override back onto a codex
  // platform default is correctly not a "switch", and a save that leaves codex alone never re-asks.
  const harnessBuiltEffective = resolveHarnessConfig(shown, platformOverride);
  const codexSwitch = switchesToCodex(harnessEffective.default, harnessBuiltEffective.default);
  const [confirmCodex, setConfirmCodex] = useState(false);

  // ⚠️ The payload AND the field snapshot it was built from ride as mutation VARIABLES, never read off a
  // render closure in `onSuccess`. react-query re-reads this options object on every render, so by the
  // time the response lands `values` is whatever the human has typed SINCE — which is exactly the state
  // `onSaved` must RECONCILE AGAINST, and exactly what it must not be handed as "what was sent".
  const save = useMutation({
    mutationFn: (v: { override: ProjectConfigOverride; unset: string[]; sent: ProjectConfigFields }) =>
      api.updateProjectConfig(project.id, v.override, v.unset),
    // Surface this mutation's failures INLINE (see the Save row below); tell the global mutation-error
    // handler to skip its blocking window.alert for this one.
    meta: { inlineError: true },
    onSuccess: (updated, v) => {
      // Re-seed from the SERVER's just-persisted override — not from what this form believes it sent. That
      // clears dirty honestly: a value the server normalized (an entry typed "0.80" and stored as 0.8)
      // snaps to the stored form instead of sitting permanently dirty against it.
      //
      // 🔴 Per FIELD, though, never across the board. Only the Save BUTTON is disabled during a save; the
      // inputs stay live, so a field typed into while this PATCH was open holds a draft the response knows
      // nothing about. `onSaved` adopts the persisted value ONLY where local still equals what was sent.
      sync.onSaved(projectConfigFieldsOf(updated.config), v.sent);
      // The sessionEnv rows re-seed from that same map: this clears every pending value and staged
      // removal (dropping sessionEnvDirty) and re-reads each indicator length from the stored truth.
      setSessionEnvRows(seedSessionEnvRows(updated.config.sessionEnv));
      // Patch the cached projects list so the header + this editor re-read the persisted override
      // immediately (a re-read shows it). Remount via the key happens on the next project switch.
      qc.setQueryData<Project[]>(["projects"], (prev) =>
        prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev,
      );
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["board", project.id] });
      // The drain readout is derived from this very setting, so it is stale the instant the save lands.
      qc.invalidateQueries({ queryKey: ["harnessDrain"] });
      qc.invalidateQueries({ queryKey: ["remoteControl", project.id] });
    },
  });
  // The ONE place this form's save is fired, so the payload and the snapshot it was built from can never
  // be captured at different moments.
  const submitSave = () => save.mutate({ override: built, unset, sent: values });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: "0 0 4px", lineHeight: 1.5 }}>
          Editing <span style={{ color: color.text }}>{project.name}</span>. Each field overrides the
          platform default; leave it blank / <em>inherit</em> to fall back. The hint shows the current
          effective value.
        </p>
      </Panel>

      <Panel>
        <SectionLabel>Board Columns</SectionLabel>
        {/* Its OWN atomic save (the columns endpoint) — independent of the project-config Save below. */}
        <ColumnManager project={project} />
      </Panel>

      <Panel data-testid="card-policies-panel">
        <SectionLabel>Card policies</SectionLabel>
        {/* Its OWN save too (orchestration.cardPolicies through the config PATCH) — the form below never models it. */}
        <CardPoliciesEditor project={project} />
      </Panel>

      <Panel data-testid="taskless-guarded-paths-panel">
        <SectionLabel>Taskless guarded paths</SectionLabel>
        {/* Its OWN save (orchestration.tasklessGuardedPaths through the config PATCH), like card policies above. */}
        <TasklessGuardedPathsEditor project={project} />
      </Panel>

      <Panel>
        <SectionLabel>Permission Allowlist</SectionLabel>
        <Field hint={`effective: ${resolved.permission.allow.length} glob(s)`}>
          <textarea value={allowText} onChange={(e) => setAllowText(e.target.value)} spellCheck={false}
            style={{ ...ta, minHeight: 110 }} placeholder={"mcp__loom-tasks\nBash(git status:*)\nBash(pnpm *)"} />
          <Hint>one permission glob per line · overriding REPLACES the default allowlist · blank inherits it</Hint>
          <Hint>inherited default: <span style={{ color: color.text2 }}>{defaults.permission.allow.join(", ") || "—"}</span></Hint>
        </Field>
      </Panel>

      <Panel>
        <SectionLabel>Orchestration Caps</SectionLabel>
        <div className="loom-field-grid loom-field-grid-3">
          <NumField label="Max workers / manager" value={maxWorkers} set={setMaxWorkers} effective={resolved.orchestration.maxConcurrentWorkers} def={defaults.orchestration.maxConcurrentWorkers} />
          <NumField label="Max managers (no scheduler effect)" value={maxManagers} set={setMaxManagers} effective={resolved.orchestration.maxConcurrentManagers} def={defaults.orchestration.maxConcurrentManagers} note="The cron Scheduler is one fleet-wide service; its manager cap is set under Settings → Global → Scheduler, not per-project here." />
          <NumField label="Recycle @ ctx ratio" value={recycle} set={setRecycle} effective={resolved.orchestration.recycleAtContextRatio} def={defaults.orchestration.recycleAtContextRatio} />
          <NumField label="Emergency recycle @ ctx ratio" value={emergencyRecycle} set={setEmergencyRecycle} effective={resolved.orchestration.emergencyRecycleAtContextRatio} def={defaults.orchestration.emergencyRecycleAtContextRatio} note="bypasses the queue and interrupts the manager's turn; 0 disables, clamped to never sit below the recycle ratio" />
          <NumField label="Worker warn @ ctx ratio" value={workerCtxWarn} set={setWorkerCtxWarn} effective={resolved.orchestration.workerContextWarnRatio} def={defaults.orchestration.workerContextWarnRatio} note="notifies the owning manager that a worker's context is running high; 0 to 1, 0 disables" />
          <NumField label="Worker interrupt @ ctx ratio" value={workerCtxInterrupt} set={setWorkerCtxInterrupt} effective={resolved.orchestration.workerContextInterruptRatio} def={defaults.orchestration.workerContextInterruptRatio} note="interrupts the worker's own turn directly; 0 to 1, 0 disables, clamped to never sit below the warn ratio" />
          <NumField label="Idle nudge (min)" value={idleNudge} set={setIdleNudge} effective={resolved.orchestration.idleNudgeMinutes} def={defaults.orchestration.idleNudgeMinutes} />
          <NumField label="Worker stuck (min)" value={stuckWorker} set={setStuckWorker} effective={resolved.orchestration.stuckWorkerMinutes} def={defaults.orchestration.stuckWorkerMinutes} note="0 disables the stuck-worker watchdog" />
          <NumField label="Manager blind turn (min)" value={blindTurn} set={setBlindTurn} effective={resolved.orchestration.managerBlindTurnMinutes} def={defaults.orchestration.managerBlindTurnMinutes} note="0 disables the blind-turn watchdog" />
          <NumField label="Max unanswered nudges" value={maxUnanswered} set={setMaxUnanswered} effective={resolved.orchestration.maxUnansweredNudges} def={defaults.orchestration.maxUnansweredNudges} />
          <NumField label="Idle snooze (min)" value={idleSnooze} set={setIdleSnooze} effective={resolved.orchestration.idleDefaultSnoozeMinutes} def={defaults.orchestration.idleDefaultSnoozeMinutes} />
        </div>
        <div style={{ marginTop: 12 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420 }}>
            <span style={fieldLabel}>Gate command</span>
            <Input mono value={gateCommand} onChange={(e) => setGateCommand(e.target.value)} placeholder="e.g. pnpm build (blank = no gate)" />
            <Hint>build/test command run in a worker's worktree before merge · {effHint(resolved.orchestration.gateCommand || "none")}</Hint>
          </label>
        </div>
        <div style={{ marginTop: 12 }}>
          <SectionLabel style={{ margin: "0 0 8px" }}>Merge gate</SectionLabel>
          {/* The live gate strip (card acbb6df6, re-homed unchanged from the deleted classic Overview):
              status counts, "Gate the next merge" (api.gateNextMerge's only caller) and the gate-log
              link. Its own inline cadence editor saves through its OWN read-modify-write, so it never
              rides this form's Save. Its failed-gate ALERT lives on the project Home tab instead. */}
          <div style={{ marginBottom: 10 }}>
            <MergeGateStrip projectId={project.id} override={ov?.orchestration} gateCommand={resolved.orchestration.gateCommand}
              multiRepo={(project.repos?.length ?? 0) > 0} />
          </div>
          <MergeGateCadencePanel projectId={project.id} draft={cadence} onChange={setCadence} />
          <ProjectHostsPanel projectId={project.id} />
          <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 8 }}>
            <span style={fieldLabel}>Ungated landing check command</span>
            <Input mono value={ungatedLandingCheckCommand} onChange={(e) => setUngatedLandingCheckCommand(e.target.value)} placeholder="e.g. pnpm build (blank = no check)" />
            <Hint>runs INSTEAD of the real gate, right before an interval-SKIPPED landing's squash — a red refuses the landing without counting as a gated pass or touching the interval counter · {effHint(resolved.orchestration.ungatedLandingCheckCommand || "none")}</Hint>
            {ungatedLandingCheckCommand.trim() && !gateCommand.trim() && (
              <Hint style={{ color: color.attnText }}>no gate command is configured for this project — this check is nested inside the same gate-skip logic, so with no gate command there is no interval to skip and it will never run</Hint>
            )}
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 8 }}>
            <span style={fieldLabel}>Left out of review worktrees</span>
            <Input mono value={reviewWorktreeExclude} onChange={(e) => setReviewWorktreeExclude(e.target.value)} placeholder="e.g. /evidence/**/*.log (blank = full tree)" />
            <Hint>space-separated patterns, each starting with / and a top-level name · only a REVIEW worker's worktree of the primary repo is cut without them, and the reviewer is told · files the reviewed branch changes stay · the first such cut turns extensions.worktreeConfig on in the repo's own git config, for good, and moves core.worktree (a submodule) or core.bare = true (a bare repo) from config to config.worktree</Hint>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 8 }} data-testid="kickoff-plan-file-field">
            <span style={fieldLabel}>Current-plan file</span>
            <div style={{ display: "flex", gap: 6 }}>
              <Input mono style={{ flex: 1 }} data-testid="kickoff-plan-file-input" value={kickoffPlanFile} onChange={(e) => setKickoffPlanFile(e.target.value)} placeholder="e.g. docs/PLAN.md (blank = none)" />
              <Button data-testid="kickoff-plan-file-clear" disabled={!kickoffPlanFile} onClick={() => setKickoffPlanFile("")}>Clear</Button>
            </div>
            <Hint>repo-relative path of a file in the PRIMARY checkout, read live and injected at session start (managers and workers) — authority: hard limits &gt; this plan &gt; project memory · {effHint(resolved.orchestration.kickoffPlanFile || "none")}</Hint>
            {kickoffPlanFileError && <div data-testid="kickoff-plan-file-error"><Hint style={{ color: color.attnText }}>Current-plan file {kickoffPlanFileError}</Hint></div>}
          </label>
          <div style={{ marginTop: 8, maxWidth: 420 }}>
            <MsField label="Ungated landing check timeout (s)" value={ungatedLandingCheckTimeout} set={setUngatedLandingCheckTimeout} effectiveMs={resolved.orchestration.ungatedLandingCheckTimeoutMs} defMs={defaults.orchestration.ungatedLandingCheckTimeoutMs} unit="s" bounds={ORCHESTRATION_TIMEOUT_MS_BOUNDS.ungatedLandingCheckTimeoutMs} />
          </div>
          {/* What a landing WRITES into its commit message (card bd828fb3) — the trailer paragraph Loom
              reads back to discover a merge, and the worker commit log in a squash commit's body. Kept
              inside this section (they are properties of a merge) but below the cadence/interval/ungated
              cluster, which is one mechanism read top to bottom. */}
          <div style={{ marginTop: 14, paddingTop: 12, borderTop: `1px solid ${color.line}` }}>
            <SectionLabel style={{ margin: "0 0 8px" }}>Commit message</SectionLabel>
            <CommitMessagePanel draft={commitMessage} onChange={setCommitMessage} />
          </div>
          {/* The automatic advisory test check after an ungated landing (card d0d9326f). */}
          <div style={{ marginTop: 14, paddingTop: 12, borderTop: `1px solid ${color.line}` }}>
            <SectionLabel style={{ margin: "0 0 8px" }}>Dist-importer advisory</SectionLabel>
            <DistImporterAdvisoryPanel value={distAdvisory} onChange={setDistAdvisory} />
          </div>
        </div>
        <div style={{ marginTop: 12 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420 }}>
            <span style={fieldLabel}>Deploy command</span>
            <Input mono value={deployCommand} onChange={(e) => setDeployCommand(e.target.value)} placeholder="e.g. git push (blank = no deploy configured)" />
            <Hint>run in this project's repo by the `deploy` manager tool · host-exec, human-set only · {effHint(resolved.orchestration.deployCommand || "none")}</Hint>
          </label>
        </div>
        <div className="loom-field-grid loom-field-grid-2" style={{ marginTop: 12 }}>
          <MsField label="Gate command timeout (s)" value={gateTimeout} set={setGateTimeout} effectiveMs={resolved.orchestration.gateCommandTimeoutMs} defMs={defaults.orchestration.gateCommandTimeoutMs} unit="s" bounds={ORCHESTRATION_TIMEOUT_MS_BOUNDS.gateCommandTimeoutMs} />
          <MsField label="Deploy command timeout (s)" value={deployTimeout} set={setDeployTimeout} effectiveMs={resolved.orchestration.deployCommandTimeoutMs} defMs={defaults.orchestration.deployCommandTimeoutMs} unit="s" bounds={ORCHESTRATION_TIMEOUT_MS_BOUNDS.deployCommandTimeoutMs} />
          <MsField label="Alert webhook timeout (s)" value={webhookTimeout} set={setWebhookTimeout} effectiveMs={resolved.orchestration.alertWebhookTimeoutMs} defMs={defaults.orchestration.alertWebhookTimeoutMs} unit="s" bounds={ORCHESTRATION_TIMEOUT_MS_BOUNDS.alertWebhookTimeoutMs} />
        </div>
        <div style={{ marginTop: 12 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Alert webhook URL</span>
            <Input value={alertWebhookUrl} onChange={(e) => setAlertWebhookUrl(e.target.value)} spellCheck={false}
              placeholder="e.g. https://hooks.slack.com/services/… (blank = no webhook configured)" />
            <Hint>outbound POST destination for orchestration events · data leaves this box · human-set only · {effHint(resolved.orchestration.alertWebhook?.url ?? "none")}</Hint>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
            <span style={fieldLabel}>Alert webhook events</span>
            <textarea value={alertWebhookEventsText} onChange={(e) => setAlertWebhookEventsText(e.target.value)} spellCheck={false}
              style={{ ...ta, minHeight: 70 }} placeholder={"merge_done\nmerge_rejected\nidle_escalated"} />
            <Hint>one event kind per line · which orchestration events trigger a POST · both URL and events are required together</Hint>
          </label>
        </div>
      </Panel>

      <Panel>
        <SectionLabel>Resume Doc Rotation</SectionLabel>
        {/* Hint renders a <span>, so two as bare siblings would run together on one line — stack them. */}
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <Hint>
            Durable tokens a rotation of this project's resume doc ({resolved.orchestration.resumeDocFilename}) must not
            silently drop, checked by the resume_doc_check tool. No markers means unprotected, which that tool reports as
            <span style={{ color: color.text }}> configured:false</span> — never as a pass.
          </Hint>
          {/* The reason this panel exists (card 2830748c). Agents can only ever GROW this set; the human path
              is symmetric. Stated at the control, because this is the only place the asymmetry is actionable —
              a reader who does not know it will assume a manager can undo its own marker write. */}
          <Hint>
            Agent config writes here are <span style={{ color: color.text }}>additive-only</span> — a manager can add a
            marker or raise the floor, never remove or lower one. Removing and clearing are possible from this panel only.
          </Hint>
        </div>
        <RotationMarkersEditor markers={rotationMarkers} set={setRotationMarkers} effectiveCount={resolved.orchestration.rotationMarkers.length} />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: 12, marginTop: 12 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <span style={fieldLabel}>Live-commitments heading</span>
            <Input value={rotationHeading} onChange={(e) => setRotationHeading(e.target.value)} spellCheck={false}
              placeholder="e.g. LIVE COMMITMENTS (blank = no section check)" aria-label="Live-commitments heading" />
            <Hint>markdown heading opening the protected numbered section · matched case-insensitively · blank disables the floor check · {effHint(resolved.orchestration.rotationLiveCommitmentsHeading || "none")}</Hint>
          </label>
          <NumField label="Numbered-item floor" value={rotationFloor} set={setRotationFloor}
            effective={resolved.orchestration.rotationLiveCommitmentsFloor} def={defaults.orchestration.rotationLiveCommitmentsFloor}
            note="fewest items that must survive · a floor, never an exact count · ignored while the heading is blank" />
        </div>
        {rotationWeakenings.length > 0 && (
          <div role="status" style={{ marginTop: 12, padding: "8px 10px", border: `1px solid ${color.attn}`, borderRadius: radius.sm, background: color.inset }}>
            <span style={{ fontSize: fs.sm, color: color.attnText, lineHeight: 1.6 }}>
              This save weakens the rotation guard: {rotationWeakenings.join(" · ")}. No agent can make this
              change, and re-adding it later is a fresh decision, not an undo.
            </span>
          </div>
        )}
      </Panel>

      <Panel data-testid="default-harness-project">
        <SectionLabel>Default Harness</SectionLabel>
        <Hint>
          Which vendor CLI this project&apos;s unpinned spawns run. Overrides the fleet-wide default under
          Settings → Global; a Profile&apos;s own harness still wins over both.
        </Hint>
        <div style={{ marginTop: 10 }}>
          <DefaultHarnessFields value={harnessDefault} scope={harnessScope}
            setValue={setHarnessDefault} setScope={setHarnessScope}
            effective={harnessEffective} inherited={harnessInherited} />
        </div>
        <div style={{ marginTop: 12 }}>
          <HarnessDrainBanner projectId={project.id} />
        </div>
      </Panel>

      <Panel>
        <ProjectRemoteControl projectId={project.id} config={ov} value={remoteControl}
          onChange={setRemoteControl} dirty={changedSet.has("remoteControl")} />
      </Panel>

      <Panel>
        <SectionLabel>Doc Lint</SectionLabel>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 280 }}>
          <span style={fieldLabel}>Vault-lint hook on .md writes</span>
          <TriSelect value={docLint} set={setDocLint} def={defaults.docLint} />
        </label>
      </Panel>


      <Panel>
        <SectionLabel>Python</SectionLabel>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Python interpreter</span>
          <Input value={pythonInterpreter} onChange={(e) => setPythonInterpreter(e.target.value)} spellCheck={false}
            placeholder={`inherit (PATH: ${defaults.python.interpreterPath ?? "python3 → python → py -3"})`} />
          <Hint>host path to a base Python ≥3.10 (e.g. C:\Python312\python.exe) · Loom builds its own shared venv from it for document conversion · blank inherits PATH discovery</Hint>
        </label>
      </Panel>

      <Panel>
        <SectionLabel>Session Environment</SectionLabel>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <Hint>
            Extra environment variables merged into every session this project spawns. Takes effect on the
            NEXT spawn — a session already running never sees a change made here.
          </Hint>
          {/* DoD-2's consequence, stated at the control: a reader who does not know values are never
              read will assume a blank field clears the entry, which is the one mistake that destroys a
              secret. The blank-keeps / Remove-deletes split is the whole design, so it is said first. */}
          <Hint>
            Stored values are <span style={{ color: color.text }}>never displayed and never sent back</span> —
            only their names and lengths are read. Leave a value blank to
            <span style={{ color: color.text }}> keep </span>what is stored; use
            <span style={{ color: color.text }}> Remove </span>to delete an entry.
          </Hint>
        </div>
        {/* DoD-6 — the unencrypted-storage warning, at the point of ENTRY rather than in a panel footer,
            because it has to be read before a private key gets pasted, not after. */}
        <div role="note" style={{ marginTop: 10, padding: "8px 10px", border: `1px solid ${color.attn}`, borderRadius: radius.sm, background: color.inset }}>
          <span style={{ fontSize: fs.sm, color: color.attnText, lineHeight: 1.6 }}>
            ⚠ A value typed here is stored <strong>unencrypted</strong> in this project's config row, and is
            readable by any surface that can read the project's config. This is the right tool for a
            non-secret variable, and only an honest stopgap for a real secret — prefer the encrypted
            credential channel, which delivers a secret into session env without it ever being stored in
            plaintext here.
          </span>
        </div>
        <SessionEnvEditor rows={sessionEnvRows} set={setSessionEnvRows} />
      </Panel>

      <Panel>
        <SectionLabel>Memory</SectionLabel>
        <Hint>Shared project-notes tuning for the FTS5 kickoff-injection budget (card 2fd9abf9).</Hint>
        <div className="loom-field-grid loom-field-grid-3" style={{ marginTop: 8 }}>
          <NumField label="Budget (tokens)" value={memoryBudgetTokens} set={setMemoryBudgetTokens}
            effective={resolved.memory.budgetTokens} def={defaults.memory.budgetTokens} note={`0-${MEMORY_CONFIG_MAX.budgetTokens}`} />
          <NumField label="Related notes (top K)" value={memoryTopK} set={setMemoryTopK}
            effective={resolved.memory.topK} def={defaults.memory.topK} note={`1-${MEMORY_CONFIG_MAX.topK}`} />
          <NumField label="Max unpinned notes" value={memoryMaxNotes} set={setMemoryMaxNotes}
            effective={resolved.memory.maxNotes} def={defaults.memory.maxNotes} note={`0-${MEMORY_CONFIG_MAX.maxNotes} · <= 0 disables the cap`} />
          <NumField label="Duplicate-report sweep interval (hours)" value={memoryDuplicateReportIntervalHours} set={setMemoryDuplicateReportIntervalHours}
            effective={resolved.memory.duplicateReportIntervalHours} def={defaults.memory.duplicateReportIntervalHours}
            note={`0-${MEMORY_CONFIG_MAX.duplicateReportIntervalHours} · <= 0 disables the sweep`} />
        </div>
      </Panel>

      {confirmCodex && (
        <CodexDefaultConfirm layer="project" scopeNote={rolesAffected(harnessScope, harnessInherited.scope)}
          onCancel={() => setConfirmCodex(false)}
          onConfirm={() => { setConfirmCodex(false); submitSave(); }} />
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <Button variant="primary" disabled={!dirty || save.isPending || blockingErrors.length > 0}
          onClick={() => (codexSwitch ? setConfirmCodex(true) : submitSave())}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        {/* "saved" only after a Save in this session landed (card f58b1250, audit A-12), never on an
            untouched form. `isSuccess` resets on the next attempt, so a refused save can't read saved. */}
        {dirty
          ? <span style={{ color: color.attnText, fontSize: fs.sm }}>unsaved changes</span>
          : save.isSuccess && <span data-testid="project-config-saved" style={{ color: color.liveFg, fontSize: fs.sm }}>saved</span>}
        {/* Card 65aa951c. A field the human has NOT touched silently adopts whatever landed while this
            page was open — that is just the truth arriving. A field they ARE editing cannot be adopted,
            so Save will overwrite the other write: name those, with the two real options. */}
        {liveConflicts.length > 0 && (
          <span data-testid="config-conflict-notice" style={{ color: color.attnText, fontSize: fs.sm, lineHeight: 1.5 }}>
            changed elsewhere since you opened this: {liveConflicts.map((f) => PROJECT_CONFIG_FIELD_LABELS[f]).join(", ")} — Save keeps your version
          </span>
        )}
        <span style={{ flex: 1 }} />
        {/* An out-of-range timeout takes the error slot: it's what's blocking Save, and it states the
            limit in the field's own unit — unlike a stale server error still quoting raw ms. */}
        {blockingErrors.length > 0 ? (
          <span role="alert" style={{ color: color.danger, fontSize: fs.sm, textAlign: "right" }}>
            {blockingErrors.join(" · ")}
          </span>
        ) : save.isError && (
          <span style={{ color: color.danger, fontSize: fs.sm, textAlign: "right" }}>
            {errorText(save.error)}
          </span>
        )}
      </div>
    </div>
  );
}

// --- Global / Daemon config (NOT project-scoped) ------------------------------------------------

// The Tier-1 platform tuning fields, grouped into the three sub-panels. Each maps a canonical-ms key
// to a human display unit. Keys are unique ACROSS groups, so the form holds one flat string dict.
//
// A field's `unit` is NOT a free aesthetic choice: MsField renders BOTH halves of the field's shared
// PLATFORM_MS_BOUNDS entry in it, twice (the always-on range hint, and the inline out-of-range error),
// so the unit has to be one those two figures read legibly in. That rules hours out for any field whose
// floor is sub-hour — 60_000ms in `h` is 0.016666666666666666, which reads as a broken hint rather than
// a policy minimum (card 7663eeb4; it shipped that way on two fields before anyone looked at the
// rendered page). Pick the coarsest unit in which both bounds still render as short figures, and prefer
// the unit a related field already uses so the two stay comparable at a glance. test/ms-units.mjs
// asserts this over the whole table, so a new entry in the wrong unit fails the build rather than the
// eyeball.
type Grp = "rateLimit" | "watchers" | "timeouts";
/** `grp` is the CONFIG group (it drives both the PATCH body and the bounds lookup, so it must stay the
 *  real key name). `sub` is a purely PRESENTATIONAL second axis: a coherent sub-mechanism that earns its
 *  own panel rather than swelling its group's grid, while still PATCHing into `grp`. Today's one member
 *  is the rate-limit loop breaker (card 826483a7) — 4 controls whose escalation semantics are unrelated
 *  to the park-math fields they would otherwise sit indistinguishably beside. */
type GlobalFieldSub = "loopBreaker";
interface GlobalFieldDesc { grp: Grp; sub?: GlobalFieldSub; key: string; label: string; unit: Unit; note?: string; }
/** This field's accepted canonical-ms range, read from the SHARED table (card 0a5d61c9) — never a local
 *  literal. Every ms-keyed member of these three groups has an entry, so the lookup is always defined. */
const globalBounds = (f: GlobalFieldDesc): MsBounds =>
  (PLATFORM_MS_BOUNDS[f.grp] as unknown as Record<string, MsBounds>)[f.key] as MsBounds;
const GLOBAL_FIELDS: GlobalFieldDesc[] = [
  // Rate Limits. The two backoff/deadline fields read in MINUTES, not hours (card 7663eeb4): their
  // floors are 1 minute and 10 minutes, which hours cannot state legibly, and minutes also makes
  // "Deadline after reset" / "Deadline, no reset" one comparable pair instead of two units. Recency
  // window keeps hours — its 0..24h bounds render whole either way, and the span it describes is read in
  // hours. Defaults are hours-scale, so these two show as 300m / 360m: deliberately traded, since the
  // placeholder and `effective:` hint both carry the resolved figure in the same unit as the bound.
  { grp: "rateLimit", key: "defaultBackoffMs", label: "Default backoff (m)", unit: "m" },
  { grp: "rateLimit", key: "deadlineAfterResetMs", label: "Deadline after reset (m)", unit: "m" },
  { grp: "rateLimit", key: "deadlineNoResetMs", label: "Deadline, no reset (m)", unit: "m" },
  { grp: "rateLimit", key: "recencyWindowMs", label: "Recency window (h)", unit: "h" },
  { grp: "rateLimit", key: "resetBufferMs", label: "Reset buffer (s)", unit: "s" },
  // Rate-limit Loop Breaker (card dfef375f's fields, surfaced by card 826483a7). Each unit is the one
  // that renders its SHARED bound as a whole number: `loopBreakerQuickGapMs`'s floor is deliberately
  // seconds (a "quick" gap is short by design), and both backoff fields are shown in MINUTES — the same
  // unit on purpose, so "base must not exceed ceiling" is readable without converting between the two.
  { grp: "rateLimit", sub: "loopBreaker", key: "loopBreakerQuickGapMs", label: "Quick re-cap gap (s)", unit: "s",
    note: "A cap arriving this soon after the session's own resume counts as a quick re-cap. Any later cap resets the streak to 0." },
  { grp: "rateLimit", sub: "loopBreaker", key: "loopBreakerBackoffBaseMs", label: "Backoff base (m)", unit: "m",
    note: "First escalated park once the breaker trips; doubles on each further quick re-cap. Clamped to never exceed the backoff ceiling." },
  { grp: "rateLimit", sub: "loopBreaker", key: "loopBreakerBackoffCeilingMs", label: "Backoff ceiling (m)", unit: "m",
    note: "Upper limit on that doubling. Reaching it never bails the episode on its own — only Max consecutive re-caps does." },
  // Watcher Cadences
  { grp: "watchers", key: "contextWatchMs", label: "Context watch (s)", unit: "s" },
  { grp: "watchers", key: "idleWatchMs", label: "Idle watch (s)", unit: "s" },
  { grp: "watchers", key: "rateLimitWatchMs", label: "Rate-limit watch (s)", unit: "s" },
  { grp: "watchers", key: "usagePollMs", label: "Usage poll (s)", unit: "s", note: "Claude-usage sampler cadence — not the Poll-job service tick." },
  { grp: "watchers", key: "wakeMs", label: "Wake tick (s)", unit: "s" },
  { grp: "watchers", key: "schedulerMs", label: "Scheduler tick (s)", unit: "s" },
  { grp: "watchers", key: "reconcileMs", label: "Reconcile (s)", unit: "s" },
  { grp: "watchers", key: "snapshotMs", label: "Transcript snapshot (s)", unit: "s" },
  { grp: "watchers", key: "crashRecoveryWatchMs", label: "Crash-recovery watch (s)", unit: "s" },
  { grp: "watchers", key: "pollMs", label: "Poll-job service tick (s)", unit: "s", note: "PollService's own tick — local poll-job triggers, not the Usage poll sampler." },
  // Timeouts
  { grp: "timeouts", key: "gitOpMs", label: "Git remote op (s)", unit: "s" },
  { grp: "timeouts", key: "gitLocalMs", label: "Git local op (s)", unit: "s" },
  { grp: "timeouts", key: "gitPushMs", label: "Git push (s)", unit: "s" },
  { grp: "timeouts", key: "provisionMs", label: "Worktree provision (s)", unit: "s" },
  { grp: "timeouts", key: "busyStaleMs", label: "PTY busy-stale (s)", unit: "s" },
  { grp: "timeouts", key: "runMs", label: "Agent Run hard timeout (s)", unit: "s" },
];

// Loads /api/platform/config then mounts the form (state seeded from the loaded override). Keeping the
// form behind the load means its state seeds once from real data — no init-from-async dance.
function GlobalConfigEditor() {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["platformConfig"],
    queryFn: ({ signal }) => api.getPlatformConfig(signal),
  });
  if (isLoading) {
    return <Panel><Hint>loading daemon config…</Hint></Panel>;
  }
  if (isError || !data) {
    return <Panel><span style={{ color: color.danger, fontSize: fs.sm }}>{(error as Error)?.message ?? "failed to load /api/platform/config"}</span></Panel>;
  }
  return <GlobalConfigForm override={data.override} resolved={data.resolved} />;
}

/** Bind targets that open EVERY interface (IPv4 `0.0.0.0` / IPv6 `::`) — mirrors the daemon's own
 *  `gateway/trust-tier.ts` `isAllInterfacesBindHost`, kept as a tiny local check here since web doesn't
 *  depend on the daemon package. Used only to show the "reachable from your LAN" hint below. */
const isAllInterfacesBindHost = (host: string): boolean => host === "0.0.0.0" || host === "::";

function GlobalConfigForm({ override, resolved }: { override: PlatformConfigOverride; resolved: PlatformConfig & { remoteAccess: RemoteAccessConfig } }) {
  const qc = useQueryClient();
  // The platform DEFAULT group (resolveConfig with no override) — what blanking a field reverts to, shown
  // in the "inherit (…)" placeholder. Browser-pure (no daemon read), like the per-project `defaults`.
  const defaults = resolveConfig(undefined).platform;
  // schedulerEnabled lives on ResolvedConfig.orchestration, not the `platform` sub-group above, so its
  // default/effective values are resolved separately — same pure resolveConfig call the daemon itself
  // makes at boot (index.ts), so this hint can never drift from what a restart will actually pick up.
  const schedulerDefault = resolveConfig(undefined).orchestration.schedulerEnabled;
  const schedulerResolved = resolveConfig(undefined, override).orchestration.schedulerEnabled;
  // maxConcurrentGates is likewise a top-level PlatformConfigOverride key surfaced on
  // ResolvedConfig.orchestration (not the `platform` sub-group), so its default/effective values are
  // resolved separately via the same pure resolveConfig call — this hint can't drift from the cap the
  // gate semaphore actually reads (it re-reads `cap` on every gate run, so no restart is involved).
  const gatesDefault = resolveConfig(undefined).orchestration.maxConcurrentGates;
  const gatesResolved = resolveConfig(undefined, override).orchestration.maxConcurrentGates;
  // Sweep G3: gateRetry (see PlatformConfigOverride.gateRetry / OrchestrationConfig.gateRetry) is
  // likewise a top-level PlatformConfigOverride key surfaced on ResolvedConfig.orchestration, same
  // resolution shape as maxConcurrentGates above — LIVE (re-read fresh at the same merge-gate call site
  // maxConcurrentGates already is), so this hint can never drift from what the very next gate retry
  // actually uses; no restart involved.
  const gateRetryDefault = resolveConfig(undefined).orchestration.gateRetry;
  const gateRetryResolved = resolveConfig(undefined, override).orchestration.gateRetry;
  // maxConcurrentManagers (card 52ab5d45) is likewise a top-level PlatformConfigOverride key surfaced on
  // ResolvedConfig.orchestration — same resolution shape as maxConcurrentGates above. UNLIKE
  // maxConcurrentGates (re-read live on every gate run), the cron Scheduler is constructed ONCE at boot
  // (index.ts), so a saved change here needs a daemon restart before it actually changes the Scheduler's
  // budget — this hint shows what WILL take effect on the next restart, not a live-reread value.
  const managersDefault = resolveConfig(undefined).orchestration.maxConcurrentManagers;
  const managersResolved = resolveConfig(undefined, override).orchestration.maxConcurrentManagers;
  // maxConcurrentAuditors (sweep G2, mirrors maxConcurrentManagers immediately above exactly) — its own
  // SEPARATE fleet-wide budget for scheduler-spawned auditor sessions. Same boot-bound caveat: the
  // Scheduler reads this once at construction (index.ts), so a saved change needs a daemon restart.
  const auditorsDefault = resolveConfig(undefined).orchestration.maxConcurrentAuditors;
  const auditorsResolved = resolveConfig(undefined, override).orchestration.maxConcurrentAuditors;
  // Sweep G4/G5/G6: backup / usage-sample telemetry / update-check cadence all live on ResolvedConfig's
  // TOP LEVEL (like backup itself always has), not the `platform` sub-group `resolved`/`defaults` above
  // hold — so their default/effective hints are resolved separately, same pattern as
  // gatesDefault/managersDefault/auditorsDefault above. All three are boot-bound (their watcher/sampler
  // is constructed ONCE at boot), so a saved change needs a daemon restart, like the Scheduler caps above.
  const backupDefault = resolveConfig(undefined).backup;
  const backupResolved = resolveConfig(undefined, override).backup;
  const usageIntervalDefault = resolveConfig(undefined).usageSampleIntervalMs;
  const usageIntervalResolved = resolveConfig(undefined, override).usageSampleIntervalMs;
  const usageRetentionDefault = resolveConfig(undefined).usageSampleRetentionDays;
  const usageRetentionResolved = resolveConfig(undefined, override).usageSampleRetentionDays;
  const fileRetentionDefault = resolveConfig(undefined).sessionFileRetentionDays;
  const fileRetentionResolved = resolveConfig(undefined, override).sessionFileRetentionDays;
  const updateCheckDefault = resolveConfig(undefined).updateCheckIntervalMs;
  const updateCheckResolved = resolveConfig(undefined, override).updateCheckIntervalMs;

  // One flat string dict keyed by field key (unique across groups). "" = inherit. Seeded from the loaded
  // override, each value displayed in its human unit (canonical ms ÷ the unit).
  const seed: Record<string, string> = {};
  for (const f of GLOBAL_FIELDS) {
    const ovVal = (override[f.grp] as Record<string, number> | undefined)?.[f.key];
    seed[f.key] = msStr(ovVal, f.unit);
  }
  const [vals, setVals] = useState(seed);
  // Message-delivery behavior toggle (owner-directed 2026-07-03): a top-level boolean, not part of the
  // ms-keyed GLOBAL_FIELDS grid, so it gets its own tri-state seeded straight from the loaded override.
  const [coalesceAgentMsgs, setCoalesceAgentMsgs] = useState(triStr(override.coalesceAgentMessages));
  // Card 51a80b4d — the browser-notification mute set. Held as a Set of MUTED kinds (matching the stored
  // denylist shape exactly, so there is no on/off inversion to get wrong between here and the config),
  // while each checkbox reads and writes the INVERSE: checked = notify = NOT in this set.
  const [mutedNotifications, setMutedNotifications] = useState<Set<BrowserNotificationKind>>(
    () => new Set(override.mutedBrowserNotifications ?? []),
  );
  const toggleNotification = (kind: BrowserNotificationKind) => setMutedNotifications((prev) => {
    const next = new Set(prev);
    if (next.has(kind)) next.delete(kind); else next.add(kind);
    return next;
  });
  // Card 7c1d6dbf — shared notes-vault roots: one absolute path per line. Blank = none (sends the `null`
  // clear sentinel); the daemon validator 400s a relative entry with a readable reason.
  const [sharedVaultRoots, setSharedVaultRoots] = useState((override.sharedVaultRoots ?? []).join("\n"));
  // Pillar-B cron Scheduler gate (§19b) — daemon-global (one shared daemon), same tri-state pattern.
  // Boot-time-gated by design: a flip here needs a daemon restart to start/stop the ticker (see the
  // banner above and the Schedules page hint).
  const [schedulerEnabled, setSchedulerEnabled] = useState(triStr(override.schedulerEnabled));
  // Host-load gate cap (card 301d8c01, 13eda2eb) — daemon-global top-level int, its OWN control (not the
  // ms-keyed GLOBAL_FIELDS grid). Blank = inherit the default. A non-numeric entry sends NaN → the
  // strict-zod PATCH 400s with a readable reason (same demonstrable invalid path as the other fields).
  const [maxConcurrentGates, setMaxConcurrentGates] = useState(numStr(override.maxConcurrentGates));
  // Fleet-wide scheduler manager cap (card 52ab5d45) — same blank-to-inherit tri-state-adjacent pattern
  // as maxConcurrentGates above, its own control (not the ms-keyed GLOBAL_FIELDS grid).
  const [maxConcurrentManagers, setMaxConcurrentManagers] = useState(numStr(override.maxConcurrentManagers));
  // Sweep G2 — its own blank-to-inherit control, same pattern as maxConcurrentManagers above.
  const [maxConcurrentAuditors, setMaxConcurrentAuditors] = useState(numStr(override.maxConcurrentAuditors));
  // Sweep G3 — the `gateRetry` deep-partial group (like `backup` below, but LIVE not restart-bound): a
  // bool (enabled) + an ms field (settleMs), its own 2-field block rather than joining the ms-keyed
  // GLOBAL_FIELDS grid (which assumes every field in a group is ms-shaped).
  const [gateRetryEnabled, setGateRetryEnabled] = useState(triStr(override.gateRetry?.enabled));
  const [gateRetrySettleMs, setGateRetrySettleMs] = useState(numStr(override.gateRetry?.settleMs));
  // Sweep G4 — the `backup` deep-partial group (like rateLimit/watchers/timeouts, but mixed int/bool
  // fields so it gets its own 3-field block rather than joining the ms-keyed GLOBAL_FIELDS grid).
  const [backupEnabled, setBackupEnabled] = useState(triStr(override.backup?.enabled));
  const [backupIntervalMinutes, setBackupIntervalMinutes] = useState(numStr(override.backup?.intervalMinutes));
  const [backupKeep, setBackupKeep] = useState(numStr(override.backup?.keep));
  // Sweep G5 (fixes a doc/code mismatch) — session-usage telemetry cadence/retention, top-level scalar
  // keys mirroring maxConcurrentManagers's own-control pattern. Cadence is stored/displayed in minutes
  // (MsField's human-unit convention); retention is a plain day count.
  const [usageSampleIntervalMinutes, setUsageSampleIntervalMinutes] = useState(msStr(override.usageSampleIntervalMs, "m"));
  const [usageSampleRetentionDays, setUsageSampleRetentionDays] = useState(numStr(override.usageSampleRetentionDays));
  // Session-file retention — same own-control pattern; 0 disables the age-based reclaim.
  const [sessionFileRetentionDays, setSessionFileRetentionDays] = useState(numStr(override.sessionFileRetentionDays));
  // Sweep G6 — update-check poll cadence, top-level scalar, displayed in hours.
  const [updateCheckHours, setUpdateCheckHours] = useState(msStr(override.updateCheckIntervalMs, "h"));
  // Default harness (card 66b1b40d) — the daemon-global layer of the same two-layer key the per-project
  // panel above edits. A deep-partial group (one of server.ts's DEEP_MERGE_GROUPS), so each half takes the
  // per-field `null` clear sentinel rather than the whole group being replaced.
  const [harnessDefault, setHarnessDefault] = useState<DefaultValue>(override.harness?.default ?? "");
  const [harnessScope, setHarnessScope] = useState<ScopeValue>(override.harness?.scope ?? "");
  const harnessEffective = resolveHarnessConfig(undefined, override);
  const harnessInherited = resolveHarnessConfig(undefined, undefined);
  // Sweep §2 — rateLimit.exhaustedThresholdPct: a plain percentage (not ms-keyed), so it gets its own
  // control alongside the GLOBAL_FIELDS ms grid rather than joining it. Per-field-nullable already
  // (rateLimitPatchOverride is derived from rateLimitOverride.shape), so blank clears just this field.
  const [exhaustedThresholdPct, setExhaustedThresholdPct] = useState(numStr(override.rateLimit?.exhaustedThresholdPct));
  // Card 826483a7 — `rateLimit.loopBreakerMaxRecaps` is likewise a plain count (no ms unit, so it is
  // deliberately absent from PLATFORM_MS_BOUNDS), and takes exhaustedThresholdPct's own-control shape
  // rather than joining the GLOBAL_FIELDS ms grid. Its 3 ms siblings DO ride the grid, under `sub`.
  const [loopBreakerMaxRecaps, setLoopBreakerMaxRecaps] = useState(numStr(override.rateLimit?.loopBreakerMaxRecaps));
  // Sweep §2 — the whole `connections` (P2 authenticated_request guard) group had zero UI. Unlike
  // rateLimit/watchers/timeouts, `connections` is NOT one of server.ts's DEEP_MERGE_GROUPS — a submitted
  // group REPLACES the persisted one wholesale (same as `integrations` below) — so all 4 fields must be
  // modeled here and ALWAYS emitted together (a field left blank clears to default rather than surviving
  // as a stale persisted value the next unrelated save would silently keep).
  const [connRequestTimeoutS, setConnRequestTimeoutS] = useState(msStr(override.connections?.requestTimeoutMs, "s"));
  const [connMaxResponseBytes, setConnMaxResponseBytes] = useState(numStr(override.connections?.maxResponseBytes));
  const [connRateLimitMax, setConnRateLimitMax] = useState(numStr(override.connections?.rateLimitMax));
  // The window reads in SECONDS, not minutes (card cb6a51b8): its shared floor is 1000ms, which minutes
  // cannot state legibly — MsField rendered "min 0.016666666666666666m" in the hint AND in the inline
  // error. Seconds state the whole 1000ms..3_600_000ms range as "min 1s · max 3600s" and match the
  // "Request timeout (s)" field beside it. The 5-minute default therefore displays as 300s: the same
  // trade card 7663eeb4 accepted on the Rate Limits grid, since placeholder, `effective:` hint and bound
  // then all speak one unit.
  const [connRateLimitWindowS, setConnRateLimitWindowS] = useState(msStr(override.connections?.rateLimitWindowMs, "s"));

  // Build the PATCH body from the form — every non-blank field converted to canonical ms (× the unit).
  // A blank field sends the explicit PER-FIELD `null` clear-to-inherit sentinel (card ba9ccd75) — NOT
  // omitted — so a set→blank→save round-trip actually reverts that field instead of leaving the
  // last-saved value stranded. The PATCH handler now DEEP-merges each group field by field, so sending
  // only the fields this grid renders is safe: a field this form doesn't present (e.g.
  // rateLimit.exhaustedThresholdPct — one of the 3 daemon-global fields with no GLOBAL_FIELDS control,
  // human-settable only via direct REST) is simply never mentioned in the submitted group, and "omitted
  // = leave alone" now holds at the field level too — no need to read back and re-carry the persisted
  // override's non-grid keys the way the old shallow-merge server contract required.
  //
  // @decision ba9ccd75 — a non-finite parse (`Number("abc")` → NaN, `Number("1e999")` → Infinity)
  // must be sent as the ORIGINAL STRING, never the number: both JSON-serialize to `null`, the same
  // wire shape as the clear sentinel above, so a raw NaN/Infinity would silently "succeed" as a clear.
  function buildGlobalOverride(): PlatformConfigPatch {
    const o: PlatformConfigPatch = {};
    const msGroups = ["rateLimit", "watchers", "timeouts"] as const;
    for (const grp of msGroups) {
      const entries: Record<string, number | string | null> = {};
      for (const f of GLOBAL_FIELDS) {
        if (f.grp !== grp) continue;
        const s = vals[f.key] ?? "";
        if (s.trim() === "") { entries[f.key] = null; continue; }
        const n = msFromUnit(s, f.unit);
        entries[f.key] = Number.isFinite(n) ? n : s;
      }
      // exhaustedThresholdPct is a plain percentage (no ms unit) sharing the rateLimit group's own
      // per-field-nullable PATCH schema, so it's folded into the same entries object as the ms fields
      // above rather than joining the GLOBAL_FIELDS grid.
      if (grp === "rateLimit") {
        const t = exhaustedThresholdPct.trim();
        if (t === "") { entries.exhaustedThresholdPct = null; } else {
          const n = Number(t);
          entries.exhaustedThresholdPct = Number.isFinite(n) ? n : t;
        }
        // Card 826483a7 — same plain-count treatment as exhaustedThresholdPct above (its 3 ms siblings
        // are already covered by the GLOBAL_FIELDS loop, `sub` being presentational only).
        const r = loopBreakerMaxRecaps.trim();
        if (r === "") { entries.loopBreakerMaxRecaps = null; } else {
          const n = Number(r);
          entries.loopBreakerMaxRecaps = Number.isFinite(n) ? n : r;
        }
      }
      (o as Record<string, unknown>)[grp] = entries;
    }
    // Sweep §2: `connections` (P2 authenticated_request guard) is NOT a DEEP_MERGE_GROUPS member — a
    // submitted group replaces the persisted one wholesale, exactly like `integrations` below — so it's
    // ALWAYS emitted from all 4 fields' current state (blank omits that field, clearing it to default)
    // rather than the blank→null clear-sentinel dance the deep-merged groups use.
    {
      const entries: Record<string, number | string> = {};
      const rt = connRequestTimeoutS.trim();
      if (rt !== "") {
        const n = msFromUnit(rt, "s");
        entries.requestTimeoutMs = Number.isFinite(n) ? n : rt;
      }
      const mrb = connMaxResponseBytes.trim();
      if (mrb !== "") {
        const n = Number(mrb);
        entries.maxResponseBytes = Number.isFinite(n) ? n : mrb;
      }
      const rlm = connRateLimitMax.trim();
      if (rlm !== "") {
        const n = Number(rlm);
        entries.rateLimitMax = Number.isFinite(n) ? n : rlm;
      }
      const rlw = connRateLimitWindowS.trim();
      if (rlw !== "") {
        const n = msFromUnit(rlw, "s");
        entries.rateLimitWindowMs = Number.isFinite(n) ? n : rlw;
      }
      (o as Record<string, unknown>).connections = entries;
    }
    o.coalesceAgentMessages = coalesceAgentMsgs === "inherit" ? null : coalesceAgentMsgs === "true";
    // Card 51a80b4d: always emit the FULL muted set (the panel renders every kind, so its state is always
    // complete — the PATCH handler replaces this key wholesale, it is not deep-merged). Nothing muted
    // sends the `null` clear sentinel rather than `[]`, so an all-notifications-on config leaves no stored
    // key behind at all and reads identically to a daemon that never had this setting.
    o.mutedBrowserNotifications = mutedNotifications.size === 0
      ? null
      : BROWSER_NOTIFICATION_KINDS.filter((k) => mutedNotifications.has(k));
    // Card 7c1d6dbf: the full list is always emitted (the PATCH replaces it wholesale); empty clears it.
    const rootLines = sharedVaultRoots.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
    o.sharedVaultRoots = rootLines.length === 0 ? null : rootLines;
    o.schedulerEnabled = schedulerEnabled === "inherit" ? null : schedulerEnabled === "true";
    // Number("") would be 0 (a deadlocking cap), so blank must send the clear sentinel, not 0. A
    // non-numeric entry is routed through as the ORIGINAL STRING rather than Number()'s NaN — NaN
    // JSON-serializes to `null`, which would collide with the clear sentinel and silently "succeed" as
    // an inherit instead of 400ing; a string fails the number|null shape check and still 400s readably,
    // same demonstrable-invalid path as before this card.
    const gatesTrim = maxConcurrentGates.trim();
    if (gatesTrim === "") {
      o.maxConcurrentGates = null;
    } else {
      const n = Number(gatesTrim);
      (o as Record<string, unknown>).maxConcurrentGates = Number.isFinite(n) ? n : gatesTrim;
    }
    // Same blank/non-finite handling as maxConcurrentGates above (card 52ab5d45).
    const managersTrim = maxConcurrentManagers.trim();
    if (managersTrim === "") {
      o.maxConcurrentManagers = null;
    } else {
      const n = Number(managersTrim);
      (o as Record<string, unknown>).maxConcurrentManagers = Number.isFinite(n) ? n : managersTrim;
    }
    // Same blank/non-finite handling as maxConcurrentManagers above (sweep G2).
    const auditorsTrim = maxConcurrentAuditors.trim();
    if (auditorsTrim === "") {
      o.maxConcurrentAuditors = null;
    } else {
      const n = Number(auditorsTrim);
      (o as Record<string, unknown>).maxConcurrentAuditors = Number.isFinite(n) ? n : auditorsTrim;
    }
    // Sweep G3: `gateRetry` is a deep-partial group (like `backup` below) mixing a bool (enabled) and an
    // int (settleMs). Same blank→null / non-finite→original-string discipline as every other field here.
    {
      const entries: Record<string, number | boolean | string | null> = {};
      entries.enabled = gateRetryEnabled === "inherit" ? null : gateRetryEnabled === "true";
      const settleTrim = gateRetrySettleMs.trim();
      if (settleTrim === "") { entries.settleMs = null; } else {
        const n = Number(settleTrim);
        entries.settleMs = Number.isFinite(n) ? n : settleTrim;
      }
      (o as Record<string, unknown>).gateRetry = entries;
    }
    // Sweep G4: `backup` is a deep-partial group (like rateLimit/watchers/timeouts) but mixes an int
    // (intervalMinutes), an int (keep), and a bool (enabled) — built as its own per-field-nullable entry
    // object rather than joining the pure-ms GLOBAL_FIELDS loop above. Same blank→null / non-finite→
    // original-string discipline as every other field on this form.
    {
      const entries: Record<string, number | boolean | string | null> = {};
      const ivTrim = backupIntervalMinutes.trim();
      if (ivTrim === "") { entries.intervalMinutes = null; } else {
        const n = Number(ivTrim);
        entries.intervalMinutes = Number.isFinite(n) ? n : ivTrim;
      }
      const keepTrim = backupKeep.trim();
      if (keepTrim === "") { entries.keep = null; } else {
        const n = Number(keepTrim);
        entries.keep = Number.isFinite(n) ? n : keepTrim;
      }
      entries.enabled = backupEnabled === "inherit" ? null : backupEnabled === "true";
      (o as Record<string, unknown>).backup = entries;
    }
    // Sweep G5 — usage-sample cadence (stored/displayed in minutes, converted to canonical ms) + retention
    // (plain days). Same blank/non-finite handling as every other field on this form.
    const usiTrim = usageSampleIntervalMinutes.trim();
    if (usiTrim === "") {
      o.usageSampleIntervalMs = null;
    } else {
      const n = msFromUnit(usiTrim, "m");
      (o as Record<string, unknown>).usageSampleIntervalMs = Number.isFinite(n) ? n : usiTrim;
    }
    const usrTrim = usageSampleRetentionDays.trim();
    if (usrTrim === "") {
      o.usageSampleRetentionDays = null;
    } else {
      const n = Number(usrTrim);
      (o as Record<string, unknown>).usageSampleRetentionDays = Number.isFinite(n) ? n : usrTrim;
    }
    // Same blank→null / non-integer or out-of-range→original-string discipline (the daemon validator
    // 400s it readably; valid range is whole 0–3650).
    const sfrTrim = sessionFileRetentionDays.trim();
    if (sfrTrim === "") {
      o.sessionFileRetentionDays = null;
    } else {
      const n = Number(sfrTrim);
      (o as Record<string, unknown>).sessionFileRetentionDays =
        Number.isInteger(n) && n >= 0 && n <= 3650 ? n : sfrTrim;
    }
    // Sweep G6 — update-check cadence (stored/displayed in hours, converted to canonical ms).
    const ucTrim = updateCheckHours.trim();
    if (ucTrim === "") {
      o.updateCheckIntervalMs = null;
    } else {
      const n = msFromUnit(ucTrim, "h");
      (o as Record<string, unknown>).updateCheckIntervalMs = Number.isFinite(n) ? n : ucTrim;
    }
    // harness: a DEEP_MERGE_GROUPS member whose shape is per-field nullable, so a blank half sends the
    // explicit clear sentinel while the other half survives — the same contract the ms groups above use.
    o.harness = {
      default: harnessDefault === "" ? null : harnessDefault,
      scope: harnessScope === "" ? null : harnessScope,
    };
    // Card 503a30a0: the "Codescape" host-tool integration row was REMOVED from this form (codescape is a
    // private internal tool — end users must not see it referenced anywhere in Settings). This form
    // therefore never emits `integrations` at all; an existing persisted `integrations.codescape.path`
    // (set directly via REST, if ever) is left alone, matching "omitted = leave alone" for every other
    // untouched field on this PATCH.
    return o;
  }

  const built = buildGlobalOverride();
  const builtJson = JSON.stringify(built);
  const baseline = useRef(builtJson);
  const dirty = builtJson !== baseline.current;

  // Same effective-value comparison as the per-project gate. At THIS layer "inherit" is just the built-in
  // claude default, so the effective value of the form is the one-liner below rather than another
  // resolveHarnessConfig call.
  const codexSwitch = switchesToCodex(
    harnessEffective.default,
    harnessDefault === "" ? harnessInherited.default : harnessDefault,
  );
  const [confirmCodex, setConfirmCodex] = useState(false);

  const save = useMutation({
    mutationFn: () => api.updatePlatformConfig(built),
    meta: { inlineError: true },
    onSuccess: () => {
      baseline.current = builtJson;
      qc.invalidateQueries({ queryKey: ["platformConfig"] });
      // Derived straight from this setting, so it is stale the instant the save lands.
      qc.invalidateQueries({ queryKey: ["harnessDrain"] });
    },
  });

  // Every bounded ms field on THIS form, validated against the SHARED canonical-ms bounds before submit —
  // the daemon-global twin of the project form's `timeoutRangeErrors` (card 48365fda, widened here by card
  // 0a5d61c9). An out-of-range entry blocks Save rather than round-tripping to a 400 that quotes the raw ms
  // ceiling under an s/m/h label. Each field also renders its own inline message; this list is what names
  // the offending field next to the Save button.
  // Card 826483a7 — the loop breaker's ONE cross-field relation, surfaced LIVE as the user types.
  // `resolvePlatform` CLAMPS a backoff base above its ceiling rather than rejecting it (base and ceiling
  // are independently valid; only the COMBINATION is wrong, and a human editing one field at a time must
  // not get a 400 for a transient combination), so this must NOT join `globalRangeErrors` below and must
  // not block Save. Without it the clamp is only inferable by cross-reading two fields' `effective:`
  // hints — and those read the STORED override, so they do not move until after a save.
  const loopBreakerClamp = (() => {
    const read = (key: string, fallbackMs: number): number => {
      const s = vals[key] ?? "";
      return s.trim() === "" ? fallbackMs : msFromUnit(s, "m");
    };
    const base = read("loopBreakerBackoffBaseMs", defaults.rateLimit.loopBreakerBackoffBaseMs);
    const ceiling = read("loopBreakerBackoffCeilingMs", defaults.rateLimit.loopBreakerBackoffCeilingMs);
    // A junk/out-of-range entry is somebody else's complaint (the strict-zod 400 and msRangeError own
    // those) — never shadow one with a clamp advisory derived from NaN.
    if (!Number.isFinite(base) || !Number.isFinite(ceiling) || base <= ceiling) return null;
    return msInUnit(ceiling, "m");
  })();

  const globalRangeErrors = msRangeErrors([
    ...GLOBAL_FIELDS.map((f) => [f.label, vals[f.key] ?? "", f.unit, globalBounds(f)] as const),
    ["Request timeout (s)", connRequestTimeoutS, "s", PLATFORM_MS_BOUNDS.connections.requestTimeoutMs],
    ["Rate limit window (s)", connRateLimitWindowS, "s", PLATFORM_MS_BOUNDS.connections.rateLimitWindowMs],
    ["Usage-sample cadence (m)", usageSampleIntervalMinutes, "m", PLATFORM_MS_BOUNDS.usageSampleIntervalMs],
    ["Update-check cadence (h)", updateCheckHours, "h", PLATFORM_MS_BOUNDS.updateCheckIntervalMs],
  ]);

  // Both axes, always — `group("rateLimit")` must NOT also return the loopBreaker fields, or they render
  // twice (once in their own panel, once in the group's grid). Passing `sub` undefined is the real filter
  // for "the group's own fields", not a defaulted-away argument.
  const group = (grp: Grp, sub?: GlobalFieldSub) => GLOBAL_FIELDS.filter((f) => f.grp === grp && f.sub === sub);
  // resolved/defaults sub-groups are typed structs (no index signature); the field key is known to
  // exist, so read it through an `unknown`-cast Record. ?? 0 satisfies noUncheckedIndexedAccess.
  const msOf = (g: PlatformConfig[Grp], key: string): number => (g as unknown as Record<string, number>)[key] ?? 0;
  const renderField = (f: GlobalFieldDesc) => (
    <MsField key={f.key} label={f.label} value={vals[f.key] ?? ""}
      set={(v) => setVals((s) => ({ ...s, [f.key]: v }))}
      effectiveMs={msOf(resolved[f.grp], f.key)}
      defMs={msOf(defaults[f.grp], f.key)} unit={f.unit} note={f.note} bounds={globalBounds(f)} />
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Panel>
        <p style={{ color: color.attnText, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          Watcher cadences and git/provision timeouts take effect after a daemon restart. Rate-limit and
          webhook values apply immediately.
        </p>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: "6px 0 0", lineHeight: 1.5 }}>
          Daemon-wide (not per-project). Each field overrides the platform default; leave it blank /
          <em> inherit</em> to fall back. The hint shows the current effective value.
        </p>
      </Panel>

      <Panel>
        <SectionLabel>Rate Limits</SectionLabel>
        <div className="loom-field-grid loom-field-grid-3">
          {group("rateLimit").map(renderField)}
          <NumField label="Exhausted threshold (%)" value={exhaustedThresholdPct} set={setExhaustedThresholdPct}
            effective={resolved.rateLimit.exhaustedThresholdPct} def={defaults.rateLimit.exhaustedThresholdPct}
            note="Usage % at which a session is treated as rate-limit exhausted. Whole number, 50-100." />
        </div>
      </Panel>

      {/* Card 826483a7 — the loop breaker's own panel, not four more cells in the Rate Limits grid above:
          these decide whether to STOP retrying, while that grid tunes how long one ordinary park waits.
          The mechanism is explained once here so each field's own note can stay to a line. */}
      <Panel>
        <SectionLabel>Rate-limit Loop Breaker</SectionLabel>
        <Hint style={{ display: "block", maxWidth: "68ch", lineHeight: 1.6 }}>
          Catches a session whose resume lands straight back in a still-capped account, because the reported
          reset keeps arriving early. Each consecutive quick re-cap parks it for a doubling backoff instead;
          once the streak reaches Max consecutive re-caps, the episode bails and stops resuming on its own.
          Applies immediately, no restart.
        </Hint>
        <div className="loom-field-grid loom-field-grid-2" style={{ marginTop: 12 }}>
          {group("rateLimit", "loopBreaker").map(renderField)}
          <NumField label="Max consecutive re-caps" value={loopBreakerMaxRecaps} set={setLoopBreakerMaxRecaps}
            effective={resolved.rateLimit.loopBreakerMaxRecaps} def={defaults.rateLimit.loopBreakerMaxRecaps}
            note="Consecutive quick re-caps before the episode bails. Whole number, 1-20." />
        </div>
        {/* An advisory, never an error: this combination saves cleanly and is clamped at resolve time, so
            it takes `role="status"` and leaves Save alone — unlike the out-of-range row beside Save, which
            blocks it. Names both fields rather than pointing at one by position. */}
        {loopBreakerClamp && (
          <span role="status" data-testid="loop-breaker-clamp-note"
            style={{ display: "block", marginTop: 10, color: color.attnText, fontSize: fs.sm, lineHeight: 1.5 }}>
            Backoff base sits above Backoff ceiling — it saves as entered, but the daemon will back off by
            no more than {loopBreakerClamp}.
          </span>
        )}
      </Panel>

      <Panel>
        <SectionLabel>Watcher Cadences</SectionLabel>
        <div className="loom-field-grid loom-field-grid-3">
          {group("watchers").map(renderField)}
        </div>
      </Panel>

      <Panel>
        <SectionLabel>Timeouts</SectionLabel>
        <div className="loom-field-grid loom-field-grid-3">
          {group("timeouts").map(renderField)}
        </div>
      </Panel>

      <Panel>
        <SectionLabel>Authenticated Request Guard</SectionLabel>
        <Hint>
          Bounds for the P2 <code>authenticated_request</code> MCP tool — the outbound request timeout,
          response-size cap, and per-connection rate limit that keep a hung/huge upstream response, or a
          runaway agent loop, from wedging the daemon or burning through a connection&apos;s quota.
        </Hint>
        <div className="loom-field-grid loom-field-grid-2" style={{ marginTop: 12 }}>
          <MsField label="Request timeout (s)" value={connRequestTimeoutS} set={setConnRequestTimeoutS}
            effectiveMs={resolved.connections.requestTimeoutMs} defMs={defaults.connections.requestTimeoutMs} unit="s"
            bounds={PLATFORM_MS_BOUNDS.connections.requestTimeoutMs} />
          <NumField label="Max response bytes" value={connMaxResponseBytes} set={setConnMaxResponseBytes}
            effective={resolved.connections.maxResponseBytes} def={defaults.connections.maxResponseBytes}
            note="1KB-20MB" />
          <NumField label="Rate limit (requests / window)" value={connRateLimitMax} set={setConnRateLimitMax}
            effective={resolved.connections.rateLimitMax} def={defaults.connections.rateLimitMax} />
          <MsField label="Rate limit window (s)" value={connRateLimitWindowS} set={setConnRateLimitWindowS}
            effectiveMs={resolved.connections.rateLimitWindowMs} defMs={defaults.connections.rateLimitWindowMs} unit="s"
            bounds={PLATFORM_MS_BOUNDS.connections.rateLimitWindowMs} />
        </div>
      </Panel>

      <Panel>
        <SectionLabel>Message Delivery</SectionLabel>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 360 }}>
          <span style={fieldLabel}>Group agent & worker messages into a single turn (legacy)</span>
          <TriSelect value={coalesceAgentMsgs} set={setCoalesceAgentMsgs} def={defaults.coalesceAgentMessages} />
          <Hint>{effHint(resolved.coalesceAgentMessages)}</Hint>
          <Hint>
            Off (default): each agent/worker message — a manager&apos;s direction, a worker&apos;s report, a
            human composer turn — is delivered as its own turn. On: multiple queued messages are concatenated
            into one turn (the pre-2026-07 behavior). Loom&apos;s own routine nudges (idle/context/rate-limit
            watchdogs, etc.) still coalesce regardless of this setting; action-required nudges (a merge
            rejection, an already-merged notice) stay on their own turn either way.
          </Hint>
        </label>
      </Panel>

      {/* Card 51a80b4d — one general set of toggles (owner: "General toggles no project specific
          toggles") over the DESKTOP notification only. Rendered from the shared
          BROWSER_NOTIFICATION_KINDS order, so this list cannot drift from what actually fires. */}
      <Panel>
        <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
          <SectionLabel>Browser notifications</SectionLabel>
          <span style={{ flex: 1 }} />
          <span data-testid="notify-muted-count">
            <Hint>
              {mutedNotifications.size === 0
                ? "all on"
                : `${mutedNotifications.size} of ${BROWSER_NOTIFICATION_KINDS.length} muted`}
            </Hint>
          </span>
          <Button data-testid="notify-mute-all" onClick={() => setMutedNotifications(new Set(BROWSER_NOTIFICATION_KINDS))}
            disabled={mutedNotifications.size === BROWSER_NOTIFICATION_KINDS.length}>Mute all</Button>
          <Button data-testid="notify-unmute-all" onClick={() => setMutedNotifications(new Set())}
            disabled={mutedNotifications.size === 0}>Unmute all</Button>
        </div>
        {/* Capped measure: this panel is full-width, and an uncapped hint runs past 90 characters a line
            — well over the ~75ch the rest of the page reads at (its sibling hints are narrow only because
            they sit inside maxWidth-ed field labels, which this one has no reason to be). */}
        <Hint style={{ display: "block", marginTop: 8, maxWidth: "68ch", lineHeight: 1.6 }}>
          Which alerts may raise a desktop notification from your browser. Unchecking one silences only its
          desktop ping — its on-screen toast, the pending-request pill and the sidebar count all stay, so
          nothing disappears from this page. Daemon-wide, not per-project.
        </Hint>
        <div className="loom-field-grid loom-field-grid-2" style={{ marginTop: 14 }}>
          {BROWSER_NOTIFICATION_KINDS.map((kind) => {
            const { label, hint } = BROWSER_NOTIFICATION_LABELS[kind];
            const notify = !mutedNotifications.has(kind);
            return (
              <label key={kind} style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer", padding: "2px 0" }}>
                <input type="checkbox" data-testid={`notify-${kind}`} checked={notify}
                  onChange={() => toggleNotification(kind)}
                  style={{ marginTop: 2, accentColor: color.accent, width: 16, height: 16, flexShrink: 0 }} />
                <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  <span style={{ ...fieldLabel, fontSize: fs.body,
                    color: notify ? color.text : color.text3 }}>{label}</span>
                  <Hint style={{ lineHeight: 1.5 }}>{hint}</Hint>
                </span>
              </label>
            );
          })}
        </div>
      </Panel>

      {/* Card 7c1d6dbf — the human-only list of shared NOTES vault roots the vault auto-committer may commit
          into even though a project also registers that repo. Seeded once at boot for an existing install. */}
      <Panel>
        <SectionLabel>Shared vault roots</SectionLabel>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: "68ch" }}>
          <span style={fieldLabel}>Shared notes vaults (one absolute path per line)</span>
          <textarea data-testid="shared-vault-roots" rows={4} value={sharedVaultRoots} spellCheck={false}
            onChange={(e) => setSharedVaultRoots(e.target.value)}
            style={{ fontFamily: "var(--font-mono, monospace)", fontSize: fs.body, padding: 8, resize: "vertical" }} />
          <Hint style={{ lineHeight: 1.6 }}>
            Only list pure notes vaults; a listed repo&apos;s files are auto-committed by Loom. A repo is only
            exempt from the &quot;registered code repo&quot; auto-commit refusal when its root EQUALS an entry here
            (a subfolder or parent does not count). Leave blank for none. Changes apply to the next commit, no restart.
          </Hint>
        </label>
      </Panel>

      <Panel>
        <SectionLabel>Scheduler</SectionLabel>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420 }}>
          <span style={fieldLabel}>Cron Scheduler enabled (off by default)</span>
          <TriSelect value={schedulerEnabled} set={setSchedulerEnabled} def={schedulerDefault} />
          <Hint>{effHint(schedulerResolved)}</Hint>
          <Hint>
            When on, the daemon starts the cron Scheduler so due schedules auto-spawn a manager session.
            Daemon-wide (one shared daemon), not per-project. Boot-time-gated: a flip here takes effect on
            the next daemon restart, same as the watcher cadences above.
          </Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Max concurrent scheduler-spawned managers · restart required</span>
          <Input value={maxConcurrentManagers} onChange={(e) => setMaxConcurrentManagers(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${managersDefault})`} />
          <Hint>{effHint(managersResolved)} (takes effect after a daemon restart)</Hint>
          <Hint>
            Caps how many managers the cron Scheduler itself may have live at once — only its OWN spawns
            count; a standing human/Lead-spawned fleet never competes for this budget, however large it
            grows. Fleet-wide, not per-project. Boot-time-gated: unlike the gate cap below (re-read on
            every gate run), the Scheduler reads this ONCE at construction, so a saved change here needs
            the next daemon restart to actually change its budget — same as the toggle above. Whole
            number, 1–100.
          </Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Max concurrent scheduler-spawned auditors · restart required</span>
          <Input value={maxConcurrentAuditors} onChange={(e) => setMaxConcurrentAuditors(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${auditorsDefault})`} />
          <Hint>{effHint(auditorsResolved)} (takes effect after a daemon restart)</Hint>
          <Hint>
            Caps how many auditor sessions (the dev Platform Auditor + the end-user Workspace Auditor) the
            cron Scheduler itself may have live at once — a SEPARATE budget from the manager cap above, so
            a fired auditor never consumes a manager slot and is never blocked by a full manager cap (and
            vice versa). Fleet-wide, not per-project. Boot-time-gated: the Scheduler reads this ONCE at
            construction, so a saved change here needs the next daemon restart to actually change its
            budget. Whole number, 1–50.
          </Hint>
        </label>
      </Panel>

      <Panel data-testid="default-harness-platform">
        <SectionLabel>Default Harness</SectionLabel>
        <Hint>
          Which vendor CLI a spawn runs when its Profile pins none, across every project. A single project
          can override this under Settings → Project; a Profile&apos;s own harness wins over both.
        </Hint>
        <div style={{ marginTop: 10 }}>
          <DefaultHarnessFields value={harnessDefault} scope={harnessScope}
            setValue={setHarnessDefault} setScope={setHarnessScope}
            effective={harnessEffective} inherited={harnessInherited} />
        </div>
        <div style={{ marginTop: 12 }}>
          <HarnessDrainBanner />
        </div>
      </Panel>

      <Panel>
        <SectionLabel>Gate Concurrency</SectionLabel>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420 }}>
          <span style={fieldLabel}>Max concurrent merge/deploy gates</span>
          <Input value={maxConcurrentGates} onChange={(e) => setMaxConcurrentGates(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${gatesDefault})`} />
          <Hint>{effHint(gatesResolved)}</Hint>
          <Hint>
            Caps how many heavy merge/deploy gate runs execute at once across the whole host. Default 1
            (fully serialized). Takes effect on the next gate run, no daemon restart. Whole number, 1–50.
          </Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Merge-gate auto-retry enabled</span>
          <TriSelect value={gateRetryEnabled} set={setGateRetryEnabled} def={gateRetryDefault.enabled} />
          <Hint>{effHint(gateRetryResolved.enabled)}</Hint>
          <Hint>
            Whether the merge gate auto-retries ONCE, after a settle delay, on a transient-kill
            classification (an OOM/SIGKILL or the gate&apos;s own timeout) before reporting a rejection — a
            genuine non-zero exit is never retried. Takes effect on the next gate retry, no daemon restart.
          </Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Merge-gate retry settle delay (ms)</span>
          <Input value={gateRetrySettleMs} onChange={(e) => setGateRetrySettleMs(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${gateRetryDefault.settleMs})`} />
          <Hint>{effHint(gateRetryResolved.settleMs)}</Hint>
          <Hint>
            Delay before that one auto-retry, giving transient memory pressure a chance to actually clear.
            Takes effect on the next gate retry, no daemon restart. Whole number, 0–60000.
          </Hint>
        </label>
      </Panel>

      <Panel>
        <SectionLabel>Backups &amp; Telemetry</SectionLabel>
        <Hint>
          Daemon-wide (one shared daemon/DB), not per-project. Every field here except Session-file
          retention is boot-bound — its watcher/sampler is constructed once at daemon start, so a saved
          change takes effect on the next daemon restart, not live.
        </Hint>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Auto-backup enabled · restart required</span>
          <TriSelect value={backupEnabled} set={setBackupEnabled} def={backupDefault.enabled} />
          <Hint>{effHint(backupResolved.enabled)} (takes effect after a daemon restart)</Hint>
          <Hint>
            Master switch for automatic loom.db snapshots (boot + periodic + before a self-host restart).
            Off disables all three triggers.
          </Hint>
          <Hint>
            Caveat: the pre-migration boot snapshot fires before the DB opens, so it can&apos;t consult
            this override — one snapshot is still taken on every daemon boot (using the env/default, not
            this setting), even with this off. Intentional: it&apos;s the safety net for a bad migration.
          </Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Backup interval (minutes) · restart required</span>
          <Input value={backupIntervalMinutes} onChange={(e) => setBackupIntervalMinutes(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${backupDefault.intervalMinutes})`} />
          <Hint>{effHint(backupResolved.intervalMinutes)} (takes effect after a daemon restart)</Hint>
          <Hint>
            Minutes between periodic auto-snapshots. 0 disables only the periodic ticker — boot and
            pre-restart snapshots still fire while enabled above. Whole number, 0–1440.
          </Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Backups to keep · restart required</span>
          <Input value={backupKeep} onChange={(e) => setBackupKeep(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${backupDefault.keep})`} />
          <Hint>{effHint(backupResolved.keep)} (takes effect after a daemon restart)</Hint>
          <Hint>How many newest auto snapshots to retain (older pruned by mtime). Whole number, 1–500.</Hint>
        </label>
        <div style={{ maxWidth: 420, marginTop: 12 }}>
          <MsField label="Usage-sample cadence (m) · restart required" value={usageSampleIntervalMinutes}
            set={setUsageSampleIntervalMinutes} effectiveMs={usageIntervalResolved} defMs={usageIntervalDefault}
            unit="m" bounds={PLATFORM_MS_BOUNDS.usageSampleIntervalMs}
            note="Takes effect after a daemon restart. How often the background sampler reads each live session's transcript and records a usage delta." />
        </div>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Usage-sample retention (days) · restart required</span>
          <Input value={usageSampleRetentionDays} onChange={(e) => setUsageSampleRetentionDays(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${usageRetentionDefault})`} />
          <Hint>{effHint(usageRetentionResolved)} (takes effect after a daemon restart)</Hint>
          <Hint>Samples older than this are pruned so the usage-telemetry table stays bounded. Whole number, 1–3650.</Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 420, marginTop: 12 }}>
          <span style={fieldLabel}>Session-file retention (days)</span>
          <Input value={sessionFileRetentionDays} onChange={(e) => setSessionFileRetentionDays(e.target.value)}
            inputMode="numeric" placeholder={`inherit (default ${fileRetentionDefault})`} />
          <Hint>{effHint(fileRetentionResolved)}</Hint>
          <Hint>
            Deletes the per-session logs and scratch folders of sessions that have been idle longer than this.
            Never touches live sessions, sessions being crash-recovered, parked workers with an open card, or
            standing manager/platform/setup/assistant sessions. Plain (role-less) sessions keep their scratch
            folders; only their logs age out. 0 turns it off. Applies from the next cleanup pass (every 30
            minutes); no restart needed. Whole number, 0–3650.
          </Hint>
        </label>
        <div style={{ maxWidth: 420, marginTop: 12 }}>
          <MsField label="Update-check cadence (h) · restart required" value={updateCheckHours}
            set={setUpdateCheckHours} effectiveMs={updateCheckResolved} defMs={updateCheckDefault}
            unit="h" bounds={PLATFORM_MS_BOUNDS.updateCheckIntervalMs}
            note="Takes effect after a daemon restart. How often the daemon polls the npm registry for a newer loomctl release (packaged installs only)." />
        </div>
      </Panel>

      <Panel>
        <SectionLabel>Remote Access</SectionLabel>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Bind host (read-only — set via remoteAccess.bindHost)</span>
          <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text }}>
            {resolved.remoteAccess.enabled ? resolved.remoteAccess.bindHost : "disabled (loopback only)"}
          </span>
        </div>
        {resolved.remoteAccess.enabled && isAllInterfacesBindHost(resolved.remoteAccess.bindHost) && (
          <Hint>
            Bound to all interfaces (<code>{resolved.remoteAccess.bindHost}</code>) — reachable from any
            device on your local network, not just this machine. Still gated by the access token + TLS;
            this is a supported mode, just a broad one worth knowing about.
          </Hint>
        )}
      </Panel>

      {confirmCodex && (
        <CodexDefaultConfirm layer="platform" scopeNote={rolesAffected(harnessScope, harnessInherited.scope)}
          onCancel={() => setConfirmCodex(false)}
          onConfirm={() => { setConfirmCodex(false); save.mutate(); }} />
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <Button variant="primary" disabled={!dirty || save.isPending || globalRangeErrors.length > 0}
          onClick={() => (codexSwitch ? setConfirmCodex(true) : save.mutate())}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        {/* Same session-save rule as the project form above (card f58b1250, audit A-12). */}
        {dirty
          ? <span style={{ color: color.attnText, fontSize: fs.sm }}>unsaved changes</span>
          : save.isSuccess && <span data-testid="platform-config-saved" style={{ color: color.liveFg, fontSize: fs.sm }}>saved</span>}
        <span style={{ flex: 1 }} />
        {/* A blocked Save is never silent about WHICH entry blocks it — the range errors take the error
            slot ahead of any server error, mirroring the project form's own blockingErrors row. */}
        {globalRangeErrors.length > 0 ? (
          <span style={{ color: color.danger, fontSize: fs.sm, textAlign: "right" }}>
            {globalRangeErrors.join(" · ")}
          </span>
        ) : save.isError && (
          <span style={{ color: color.danger, fontSize: fs.sm, textAlign: "right" }}>
            {errorText(save.error)}
          </span>
        )}
      </div>
    </div>
  );
}

// --- Connections (owner-controlled encrypted credential store, agent-tooling epic P1; oauth2 added P5a) -
// HUMAN-only loopback REST — there is intentionally NO agent-facing surface (agents only ever reach a
// connection THROUGH the authenticated_request tool, never this panel's data). List/add/revoke for
// api-key/bearer: the secret is write-only (accepted on create, never returned by any read, never
// re-editable in place — revoke + recreate). oauth2 is a two-step flow instead: register the provider app
// (client id/secret + auth/token URLs + scopes — still write-only), then "Connect" opens the provider's
// consent page in a new tab; the daemon's own fixed loopback callback completes the token exchange
// out-of-band, so this panel just reflects the resulting status (connected / token expiry / needs-reauth)
// once the browser tab returns focus here (react-query's default refetch-on-window-focus picks it up).
// The New-connection form leads with turnkey presets: "Google Analytics" (provider google, endpoints
// pre-filled by the daemon template, per-product read scopes as checkboxes, over the oauth2 surface) and
// "SonarQube" (card 1e8e9b1e — a bearer connection, host+token validated live against the target host
// BEFORE saving via POST /api/connections/sonarqube/validate); "Custom" is the full free-text form for
// api-key/bearer/oauth2. Daemon-global, like the tuning panel above (one shared store).

const AUTH_SCHEMES: ConnectionAuthScheme[] = ["api-key", "bearer", "oauth2"];
const OAUTH_PROVIDERS: { value: OAuthProviderSlug; label: string }[] = [
  { value: "google", label: "Google" },
  { value: "github", label: "GitHub" },
  { value: "custom", label: "Custom" },
];

// Short human label for a stored scope URL — a known GA preset scope maps to its product name; anything
// else falls back to its last path segment (e.g. ".../auth/drive.readonly" → "drive.readonly").
function scopeLabel(scope: string): string {
  const known = GOOGLE_ANALYTICS_SCOPE_PRESETS.find((p) => p.scope === scope);
  return known ? known.label : (scope.split("/").pop() || scope);
}

function oauthStatus(c: { connected?: boolean; needsReauth?: boolean; tokenExpiresAt?: string | null }): { tone: "live" | "danger" | "muted"; label: string } {
  if (c.needsReauth) return { tone: "danger", label: "Needs re-auth" };
  if (c.connected) return { tone: "live", label: c.tokenExpiresAt ? `Connected · expires ${new Date(c.tokenExpiresAt).toLocaleString()}` : "Connected" };
  return { tone: "muted", label: "Not connected" };
}

/** The ssh create mutation's cache key — the handle its on-success eviction finds it by. */
const SSH_CREATE_MUTATION_KEY = ["connections", "ssh-create"] as const;
/** The mail create mutation's cache key — same eviction posture as ssh's (its variables carry the password). */
const MAIL_CREATE_MUTATION_KEY = ["connections", "mail-create"] as const;

function ConnectionsPanel() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["connections"],
    queryFn: ({ signal }) => api.connections(signal),
  });
  // Project scope (card f2abce7e): loaded once here for BOTH the create form's scope selector and the
  // list row's scope badge (project id -> name), same pattern as ProjectLinksPanel below.
  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: ({ signal }) => api.projects(signal) });
  const projectName = (id: string) => projects?.find((p) => p.id === id)?.name ?? id;
  // Bound/unbound state (card 12dc7fc9): a connection is "bound" once at least one AGENT allowlists it
  // (card afe1bc90: grants live on the agent row, not the profile). Derived client-side from the
  // cross-project agent list — no dedicated backend surface. An auto-provisioned connection reads
  // `unbound` until granted.
  const allAgentsForBound = useAllAgents();
  // The agent mail log's own query (shared cache entry with MailSendLog): the log stays reachable after the last
  // mail account is revoked, which is exactly when the owner needs to see what was sent through it.
  const mailLedger = useMailSendEvents();
  const boundConnectionIds = new Set((allAgentsForBound.data ?? []).flatMap((a) => a.connections ?? []));

  // A re-saved secret clears its own "re-enter" flag (derived by the daemon), so re-read the key status too.
  const invalidate = () => { void qc.invalidateQueries({ queryKey: ["connections"] }); void qc.invalidateQueries({ queryKey: ["secretKey"] }); };
  const reenterIds = useReenterIds();
  const create = useMutation({
    meta: { inlineError: true },
    mutationFn: (b: { name: string; host: string; authScheme: ConnectionAuthScheme; secret: string; projectId: string | null; allowPlainHttp?: boolean; apiKeyHeader?: string }) => api.createConnection(b),
    onSuccess: () => { setAdding(false); invalidate(); },
  });
  const createOAuth = useMutation({
    meta: { inlineError: true },
    mutationFn: (b: { name: string; host: string; provider: OAuthProviderSlug; clientId: string; clientSecret: string; authUrl?: string; tokenUrl?: string; scopes?: string[]; projectId: string | null }) =>
      api.createOAuthConnection(b),
    onSuccess: () => { setAdding(false); invalidate(); },
  });
  // SSH (card b5565d4c). The mutation's `state.variables` carry the pasted key and passphrase, and the
  // Mutation lives in the client's MutationCache, not in this hook: `reset()` alone only detaches the
  // observer and schedules GC after `gcTime` (default 5 min in @tanstack/query-core 5.x), so the key would
  // stay readable from the cache that long. So: `gcTime: 0` evicts it on the next tick whenever it loses its
  // observer (cancel after an error, unmount, a retry superseding it), and on success it is removed from
  // the cache synchronously. While the form is open after a failed save it stays, like the form's own draft.
  const createSsh = useMutation({
    meta: { inlineError: true },
    mutationKey: SSH_CREATE_MUTATION_KEY,
    gcTime: 0,
    mutationFn: (b: Parameters<typeof api.createSshConnection>[0]) => api.createSshConnection(b),
    onSuccess: () => {
      setAdding(false); invalidate(); createSsh.reset();
      const cache = qc.getMutationCache();
      for (const m of cache.findAll({ mutationKey: SSH_CREATE_MUTATION_KEY })) cache.remove(m);
    },
  });
  // Mail (card 4e8d6e1c): the variables carry the password, so the same gcTime:0 + remove-on-success as ssh above.
  const createMail = useMutation({
    meta: { inlineError: true },
    mutationKey: MAIL_CREATE_MUTATION_KEY,
    gcTime: 0,
    mutationFn: (b: Parameters<typeof api.createMailConnection>[0]) => api.createMailConnection(b),
    onSuccess: () => {
      setAdding(false); invalidate(); createMail.reset();
      const cache = qc.getMutationCache();
      for (const m of cache.findAll({ mutationKey: MAIL_CREATE_MUTATION_KEY })) cache.remove(m);
    },
  });
  // Grant reach for an ssh row: which AGENTS carry it in their own credential grants (card caca806c — ssh
  // connections are bound on the agent, never the profile). `null` until the list has really loaded, so a
  // pending fetch never renders as "Not granted".
  const allAgents = useAllAgents();
  const grantedTo = (id: string): string[] | null =>
    allAgents.isSuccess ? allAgents.data.filter((a) => (a.connections ?? []).includes(id)).map((a) => `${a.projectName} / ${a.name}`) : null;
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteConnection(id),
    onSuccess: () => invalidate(),
  });
  const consent = useMutation({
    mutationFn: (id: string) => api.initiateOAuthConsent(id),
    onSuccess: (r) => { window.open(r.authUrl, "_blank", "noopener,noreferrer"); },
  });

  const rows = data ?? [];
  // Names shared by 2+ rows (exact match, the daemon's by-name identity). Such rows predate the create-time
  // refusal; they are flagged here, never auto-renamed.
  const nameCounts = new Map<string, number>();
  for (const r of rows) nameCounts.set(r.name, (nameCounts.get(r.name) ?? 0) + 1);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          Owner-only credentials for connecting Loom to external services. Secrets are encrypted at rest
          and never shown again after creation. There is no agent-facing tool that can read, list, or use
          them directly — an allowlisted session can only reach one THROUGH a Loom tool that uses it on the
          session's behalf (authenticated_request, ssh_exec, or the mail send and draft tools).
        </p>
      </Panel>

      <Panel>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <SectionLabel style={{ margin: 0 }}>Connections ({rows.length})</SectionLabel>
          <span style={{ flex: 1 }} />
          {!adding && <Button variant="primary" onClick={() => { setAdding(true); create.reset(); createOAuth.reset(); createSsh.reset(); createMail.reset(); }}>New connection</Button>}
        </div>

        {isLoading && <Hint>loading connections…</Hint>}
        {isError && <span style={{ color: color.danger, fontSize: fs.sm }}>{(error as Error)?.message ?? "failed to load /api/connections"}</span>}

        {adding && (
          <div style={{ marginBottom: 10, padding: 12, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm }}>
            <ConnectionForm
              pending={create.isPending || createOAuth.isPending || createSsh.isPending || createMail.isPending}
              error={(create.error ? errorText(create.error) : null) ?? (createOAuth.error ? errorText(createOAuth.error) : null) ?? (createSsh.error ? errorText(createSsh.error) : null) ?? (createMail.error ? errorText(createMail.error) : null)}
              projects={projects ?? []}
              onSubmit={(v) => create.mutate(v)}
              onSubmitOAuth={(v) => createOAuth.mutate(v)}
              onSubmitSsh={(v) => createSsh.mutate(v)}
              onSubmitMail={(v) => createMail.mutate(v)}
              onCancel={() => { setAdding(false); create.reset(); createOAuth.reset(); createSsh.reset(); createMail.reset(); }}
            />
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {rows.length === 0 && !adding && !isLoading && (
            <span style={{ color: color.text3, fontSize: fs.body }}>Noconnections yet.</span>
          )}
          {rows.map((c) => {
            const status = c.authScheme === "oauth2" ? oauthStatus(c) : null;
            return (
              <div key={c.id} data-testid={`connection-row-${c.id}`} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, flexWrap: "wrap" }}>
                <span style={{ fontSize: fs.body, color: color.text }}>{c.name}</span>
                {/* An ssh row names its full user@host:port target, and a mail row its SMTP/IMAP servers, on its own detail line below. */}
                {c.authScheme !== "ssh" && c.authScheme !== "mail" && <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text3 }}>{c.host}</span>}
                <span style={{ fontSize: fs.sm, color: color.text2 }}>
                  {c.authScheme}{c.provider ? ` · ${c.provider}` : ""}
                </span>
                {/* Scope is identity, not liveness: a project name or "Global", both neutral. */}
                <Badge tone="muted">{c.projectId ? projectName(c.projectId) : "Global"}</Badge>
                {c.autoProvisioned && <Badge tone="muted">Auto-provisioned</Badge>}
                <ReenterBadge id={c.id} ids={reenterIds} />
                {/* A stored host the current validator refuses (e.g. a scheme/port/path pasted into it): this
                    connection can never resolve, so say so instead of letting it read as bound-and-fine. */}
                {c.invalidHost && <Badge tone="attn" title={c.invalidHostReason} data-testid="connection-invalid-host">Invalid host</Badge>}
                {c.invalidApiKeyHeader && <Badge tone="attn" title={c.invalidApiKeyHeaderReason} data-testid="connection-invalid-api-key-header">Invalid header</Badge>}
                {(nameCounts.get(c.name) ?? 0) > 1 && (
                  <Badge tone="attn" title="Another connection has this name; rename one" data-testid="connection-duplicate-name">Duplicate name</Badge>
                )}
                {/* The owner opted this connection into unencrypted http for a private/LAN host: say so on the row.
                    attn, not work: it is a standing risk the owner should keep in view, not activity. */}
                {c.allowPlainHttp && <Badge tone="attn" title="The secret is sent unencrypted on your local network" data-testid="connection-plain-http">HTTP (LAN)</Badge>}
                {/* Bound/unbound (api-key/bearer ALLOWLIST, matching the server's RAW_SECRET_AUTH_SCHEMES
                    in connections/store.ts): an oauth2 row shows its own connectedness instead, and an ssh
                    row's secret is never resolvable through this static-injection seam either — the
                    allowlist-binding badge only reads for the two schemes it can actually describe. */}
                {(c.authScheme === "api-key" || c.authScheme === "bearer") && (
                  boundConnectionIds.has(c.id)
                    ? <Badge tone="live">Bound</Badge>
                    : <Badge tone="attn">Unbound</Badge>
                )}
                {status && <Badge tone={status.tone}>{status.label}</Badge>}
                {c.authScheme === "oauth2" && c.scopes && c.scopes.length > 0 && (
                  <span style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    {c.scopes.map((s) => (
                      <span key={s} title={s} style={{ fontFamily: font.mono, fontSize: fs.xs, color: color.text3, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, padding: "1px 5px" }}>
                        {scopeLabel(s)}
                      </span>
                    ))}
                  </span>
                )}
                <span style={{ flex: 1 }} />
                <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text3 }}>{new Date(c.createdAt).toLocaleString()}</span>
                {c.authScheme === "oauth2" && (
                  <Button variant="ghost" disabled={consent.isPending} onClick={() => consent.mutate(c.id)}>
                    {c.connected && !c.needsReauth ? "Reconnect" : "Connect"}
                  </Button>
                )}
                {c.authScheme !== "ssh" && c.authScheme !== "mail" && editingId !== c.id && (
                  <Button variant="ghost" data-testid={`connection-edit-open-${c.id}`} onClick={() => setEditingId(c.id)}>Edit</Button>
                )}
                <Button variant="danger" disabled={remove.isPending}
                  onClick={() => { if (window.confirm(`Revoke "${c.name}"? This cannot be undone — you'll need to re-create it with the secret to restore it.`)) remove.mutate(c.id); }}>
                  Revoke
                </Button>
                {c.authScheme === "ssh" && <SshConnectionRowDetail c={c} grantedTo={grantedTo(c.id)} />}
                {c.authScheme === "mail" && <MailConnectionRowDetail c={c} />}
                {c.authScheme !== "ssh" && c.authScheme !== "mail" && editingId === c.id && (
                  <ConnectionEditForm c={c} onDone={() => { setEditingId(null); invalidate(); }} onCancel={() => setEditingId(null)} />
                )}
              </div>
            );
          })}
        </div>
      </Panel>

      {/* Card 4e8d6e1c: what agents sent or drafted through a mail connection. Shown while a mail account exists OR
          the ledger has rows, so revoking the last account never hides what was sent through it. */}
      {(rows.some((c) => c.authScheme === "mail") || (mailLedger.data?.events.length ?? 0) > 0) && (
        <MailSendLog connectionName={(id) => rows.find((c) => c.id === id)?.name ?? null} />
      )}
    </div>
  );
}

// The owner's opt-in to plain http for a private/LAN host (card 1d882a8c), shared by the create and edit forms.
// The warning uses the attn ("needs you") colour (no new tokens). The daemon owns every rule (private
// address only, checked again at each request); this is only the switch and its honest warning.
function PlainHttpToggle({ checked, onChange, testId }: { checked: boolean; onChange: (v: boolean) => void; testId: string }) {
  return (
    <label style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "7px 9px", background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, cursor: "pointer" }}>
      <input
        type="checkbox"
        data-testid={testId}
        aria-label="Allow plain HTTP (LAN only)"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ accentColor: color.accent, width: 15, height: 15, marginTop: 1, flexShrink: 0 }}
      />
      <span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
        <span style={{ fontSize: fs.body, color: color.text }}>Allow plain HTTP (LAN only)</span>
        <span style={{ fontSize: fs.sm, color: color.attnText }}>
          The token is sent unencrypted on your local network. Only for a private address (10.x, 172.16-31.x, 192.168.x, loopback, link-local); enter the host as host:port, for example 192.168.1.20:32400.
        </span>
      </span>
    </label>
  );
}

// Inline owner edit of an api-key / bearer / oauth2 connection (card 923dfc9d). The secret is WRITE-ONLY: its
// field starts empty (there is nothing to pre-fill it from) and blank means "keep the stored secret". An oauth2
// row edits name/host only; scope is immutable for every kind (delete and re-create to change it). A saved
// change applies at the next use, not to a call or spawn already made.
function ConnectionEditForm({ c, onDone, onCancel }: { c: ConnectionMetadata; onDone: () => void; onCancel: () => void }) {
  const isOauth = c.authScheme === "oauth2";
  const [name, setName] = useState(c.name);
  const [host, setHost] = useState(c.host);
  const [authScheme, setAuthScheme] = useState<ConnectionAuthScheme>(c.authScheme);
  const [secret, setSecret] = useState("");
  const [allowPlainHttp, setAllowPlainHttp] = useState(c.allowPlainHttp === true);
  const [apiKeyHeader, setApiKeyHeader] = useState(c.apiKeyHeader ?? "");
  const [localErr, setLocalErr] = useState<string | null>(null);
  // gcTime: 0 so the rotated secret does not linger in the MutationCache once this form unmounts.
  const save = useMutation({
    meta: { inlineError: true },
    gcTime: 0,
    mutationFn: (b: Parameters<typeof api.updateConnection>[1]) => api.updateConnection(c.id, b),
    onSuccess: () => { setSecret(""); onDone(); },
  });
  const submit = () => {
    setLocalErr(null);
    if (!name.trim()) { setLocalErr("A name is required."); return; }
    if (!host.trim()) { setLocalErr("A host is required."); return; }
    save.mutate({
      name: name.trim(), host: host.trim(),
      // A blank header on an api-key row sends null: that CLEARS a stored name back to the X-API-Key default.
      ...(isOauth ? {} : { authScheme, allowPlainHttp, ...(authScheme === "api-key" ? { apiKeyHeader: apiKeyHeader.trim() === "" ? null : apiKeyHeader.trim() } : {}), ...(secret.trim() !== "" ? { secret: secret.trim() } : {}) }),
    });
  };
  return (
    <div data-testid={`connection-edit-${c.id}`} style={{ display: "flex", flexDirection: "column", gap: 10, width: "100%", paddingTop: 8, borderTop: `1px solid ${color.line}` }}>
      <Hint>A saved change applies the next time an agent uses this connection (its next request), or at its next spawn for a codex provider or capability. The secret is never shown; leave it blank to keep the stored one. Scope cannot be changed: revoke and re-create to change it.</Hint>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Name</span>
        <Input aria-label="Connection name" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Host</span>
        <Input aria-label="Connection host" value={host} onChange={(e) => setHost(e.target.value)} spellCheck={false} />
        {!isOauth && <span data-testid="connection-host-hint"><Hint>Use host[:port], never a URL. HTTPS by default; tick "Allow plain HTTP" for http.</Hint></span>}
      </label>
      {!isOauth && (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Auth scheme</span>
            <Select aria-label="Connection auth scheme" value={authScheme} onChange={(e) => setAuthScheme(e.target.value as ConnectionAuthScheme)}>
              <option value="api-key">api-key</option>
              <option value="bearer">bearer</option>
            </Select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>New secret</span>
            <Input type="password" aria-label="New connection secret" value={secret} onChange={(e) => setSecret(e.target.value)} spellCheck={false} autoComplete="off" placeholder="leave blank to keep the stored secret" />
          </label>
          <PlainHttpToggle checked={allowPlainHttp} onChange={setAllowPlainHttp} testId={`connection-edit-plain-http-${c.id}`} />
          {authScheme === "api-key" && (
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={fieldLabel}>Header name</span>
              <Input aria-label="API key header name" data-testid={`connection-edit-api-key-header-${c.id}`} value={apiKeyHeader} onChange={(e) => setApiKeyHeader(e.target.value)} placeholder="X-API-Key" spellCheck={false} autoComplete="off" />
              <Hint>the request header that carries the secret, e.g. X-Plex-Token · blank sends X-API-Key</Hint>
            </label>
          )}
        </>
      )}
      {(localErr || save.error) && <span role="alert" style={{ color: color.danger, fontSize: fs.sm }}>{localErr ?? errorText(save.error)}</span>}
      <div style={{ display: "flex", gap: 8 }}>
        <Button variant="primary" onClick={submit} disabled={save.isPending}>{save.isPending ? "Saving…" : "Save changes"}</Button>
        <Button variant="ghost" onClick={onCancel} disabled={save.isPending}>Cancel</Button>
      </div>
    </div>
  );
}

// --- Pending bindings (credential auto-provisioning v1 binding UX, card 12dc7fc9 — "Direction B") -------
// The owner-approval queue: each row is an agent-requested profile→connection grant recorded when a
// credential Request was answered (the secret was stored + a Connection auto-provisioned, but the binding
// was DELIBERATELY never applied). Card afe1bc90: the grant targets the REQUESTING AGENT only (never the
// whole profile — least privilege). "Review & grant" opens an inline confirm; only its explicit Grant button
// writes, through the human-only atomic add-one REST (POST /api/agents/:id/connections). HUMAN-only read (GET /api/pending-bindings).
// Binding stays the deliberate owner-only trust decision — the whole point of Direction B.
function PendingBindingsPanel() {
  const qc = useQueryClient();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["pendingBindings"],
    queryFn: ({ signal }) => api.pendingBindings(signal),
  });
  const rows = data ?? [];
  const [confirming, setConfirming] = useState<string | null>(null); // questionId whose inline confirm is open
  const grant = useMutation({
    meta: { inlineError: true },
    // Server-side atomic add-one: the daemon appends this one id to the agent's CURRENT list in a single
    // statement, so a grant landed elsewhere (another tab, the agent editor) is never overwritten.
    mutationFn: ({ agentId, connectionId }: { agentId: string; connectionId: string }) =>
      api.addAgentConnection(agentId, connectionId),
    onSuccess: () => {
      setConfirming(null);
      qc.invalidateQueries({ queryKey: ["pendingBindings"] });
      qc.invalidateQueries({ queryKey: ["allAgents"] });
      qc.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          When you answer a credential an agent asked for, Loom stores the secret and creates a Connection —
          but it never grants that Connection to an agent on its own. Each grant an agent requested waits
          here for your explicit approval. "Review &amp; grant" asks you to confirm granting the connection to
          the REQUESTING agent only (not its whole profile); nothing is granted until you confirm. The grant
          then reaches only a session spawned fresh afterward — a session that is merely resumed or recycled
          keeps whatever connections it already had.
        </p>
      </Panel>

      <Panel>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <SectionLabel style={{ margin: 0 }}>Pending bindings ({rows.length})</SectionLabel>
        </div>

        {isLoading && <Hint>loading pending bindings…</Hint>}
        {isError && <span style={{ color: color.danger, fontSize: fs.sm }}>{(error as Error)?.message ?? "failed to load /api/pending-bindings"}</span>}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {rows.length === 0 && !isLoading && !isError && (
            <span style={{ color: color.text3, fontSize: fs.body }}>No pending bindings — nothing waiting for your approval.</span>
          )}
          {rows.map((b) => (
            <div key={b.questionId} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, flexWrap: "wrap" }}>
              <span style={{ fontSize: fs.body, color: color.text }}>{b.connectionName}</span>
              {b.connectionHost && <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text3 }}>{b.connectionHost}</span>}
              <span style={{ fontSize: fs.sm, color: color.text2 }}>→</span>
              <span style={{ fontSize: fs.body, color: color.text2 }}>{b.agentName}</span>
              <Badge tone="muted">profile {b.profileName}</Badge>
              <Badge tone="muted">{b.projectName}</Badge>
              {b.alreadyGranted && <Badge tone="live">Granted</Badge>}
              <span style={{ flex: 1 }} />
              <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text3 }}>{new Date(b.requestedAt).toLocaleString()}</span>
              {!b.alreadyGranted && b.agentId && confirming !== b.questionId && (
                <Button variant="primary" onClick={() => setConfirming(b.questionId)}>Review &amp; grant</Button>
              )}
              {!b.alreadyGranted && !b.agentId && (
                <span style={{ fontSize: fs.sm, color: color.text3 }}>requesting agent was deleted — nothing to grant</span>
              )}
              {!b.alreadyGranted && b.agentId && confirming === b.questionId && (
                <div data-testid={`pending-binding-confirm-${b.questionId}`} style={{ display: "flex", alignItems: "center", gap: 8, flexBasis: "100%", flexWrap: "wrap" }}>
                  <span style={{ fontSize: fs.sm, color: color.attnText }}>
                    Grant {b.connectionName} to agent {b.agentName} only? It reaches only a session spawned fresh afterward.
                  </span>
                  <Button variant="primary" disabled={grant.isPending}
                    onClick={() => grant.mutate({ agentId: b.agentId!, connectionId: b.connectionId })}>Grant</Button>
                  <Button variant="ghost" disabled={grant.isPending} onClick={() => setConfirming(null)}>Cancel</Button>
                  {grant.isError && <span style={{ color: color.danger, fontSize: fs.sm }}>{errorText(grant.error as Error)}</span>}
                </div>
              )}
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}

// The New-connection form leads with a CONNECTOR picker: a turnkey "Google Analytics" preset (the
// first-class oauth2 path — provider google, endpoints pre-filled by the daemon template, read scopes
// ticked as checkboxes) vs. "Custom" (the full api-key/bearer/oauth2 form with free-text URLs). The
// preset is UX-only: it POSTs the SAME /api/connections/oauth surface, just with the fields pre-shaped.
// v1 uses USER-supplied client id/secret (the user registers their own Google Cloud OAuth app) — a
// shared Loom-owned OAuth app is a separate owner-liability decision, not built here.
type ConnectorMode = "google-analytics" | "sonarqube" | "ssh" | "mail" | "custom";
// Card 7fba8d90: the Name each preset pre-fills. "custom" has no product name of its own, so its
// preset-derived default is the EMPTY string — the field's own placeholder ("e.g. GitHub personal token")
// is the guidance there, and an empty box is honest where a borrowed product name would be a lie.
// "ssh" is the same case: a host is the owner's own machine, so there is no product name to borrow.
const CONNECTOR_PRESET_NAMES: Record<ConnectorMode, string> = {
  "google-analytics": "Google Analytics",
  sonarqube: "SonarQube",
  ssh: "",
  mail: "",
  custom: "",
};
// GA products span several googleapis.com hosts (analyticsdata / searchconsole / adsense); host is
// metadata-only + unenforced today, so the preset pins the headline GA4 Data API host and hides the field.
const GA_PRESET_HOST = "analyticsdata.googleapis.com";

// Card 1e8e9b1e: a bare-hostname normalizer for the SonarQube preset — SonarQube's own docs commonly give
// a full URL ("https://sonarcloud.io/"), but every connection host in this system is a BARE hostname (see
// connections/request.ts's buildRequestUrl) — strip a pasted scheme/trailing slash rather than reject it.
function normalizeSonarQubeHost(raw: string): string {
  return raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function ConnectionForm({ pending, error, projects, onSubmit, onSubmitOAuth, onSubmitSsh, onSubmitMail, onCancel }: {
  pending: boolean; error: string | null;
  projects: { id: string; name: string }[];
  onSubmit: (v: { name: string; host: string; authScheme: ConnectionAuthScheme; secret: string; projectId: string | null; allowPlainHttp?: boolean; apiKeyHeader?: string }) => void;
  onSubmitOAuth: (v: { name: string; host: string; provider: OAuthProviderSlug; clientId: string; clientSecret: string; authUrl?: string; tokenUrl?: string; scopes?: string[]; projectId: string | null }) => void;
  onSubmitSsh: (v: Parameters<typeof api.createSshConnection>[0]) => void;
  onSubmitMail: (v: Parameters<typeof api.createMailConnection>[0]) => void;
  onCancel: () => void;
}) {
  // SSH draft (card b5565d4c) — held HERE, not in SshConnectionFields, so switching presets away and back
  // never discards a pasted key (decision 2790ce05: credential fields persist across a preset switch).
  const [sshDraft, setSshDraft] = useState<SshDraft>(emptySshDraft);
  // Mail draft (card 4e8d6e1c) — held here for the same reason: a preset switch never discards a typed password.
  const [mailDraft, setMailDraft] = useState<MailDraft>(emptyMailDraft);
  const [mode, setMode] = useState<ConnectorMode>("google-analytics");
  const [name, setName] = useState(CONNECTOR_PRESET_NAMES["google-analytics"]);
  // Card 7fba8d90: switching presets used to leave the PREVIOUS preset's Name in place, so a SonarQube
  // connection saved as "Google Analytics" — disguised by a placeholder that had correctly updated. The
  // fix must not swing to an unconditional reset: this project has a standing rule never to destroy a
  // user's unfinished input. `nameTouched` is that discriminator — the field is USER-OWNED the moment it
  // holds text the user typed, and reverts to preset-derived the moment they clear it back to empty (so
  // an emptied field still picks up the next preset's default instead of stranding at "").
  const [nameTouched, setNameTouched] = useState(false);
  const onNameChange = (v: string) => { setName(v); setNameTouched(v.trim().length > 0); };
  const [host, setHost] = useState("");
  const [authScheme, setAuthScheme] = useState<ConnectionAuthScheme>("api-key");
  // Project scope (card f2abce7e): "" = Global (every profile that allowlists it), else one project's id —
  // usable ONLY by that project's own sessions. Applies to BOTH the api-key/bearer and oauth2 branches.
  const [scopeProjectId, setScopeProjectId] = useState("");
  const [secret, setSecret] = useState("");
  // Opt-in plain http for a private/LAN host (card 1d882a8c). Default off; api-key/bearer only.
  const [allowPlainHttp, setAllowPlainHttp] = useState(false);
  const [apiKeyHeader, setApiKeyHeader] = useState("");
  const [provider, setProvider] = useState<OAuthProviderSlug>("google");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [authUrl, setAuthUrl] = useState("");
  const [tokenUrl, setTokenUrl] = useState("");
  const [scopesText, setScopesText] = useState("");
  // Which GA product read-scopes are ticked (Analytics Data API on by default — the headline use).
  const [gaScopes, setGaScopes] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(GOOGLE_ANALYTICS_SCOPE_PRESETS.map((p) => [p.key, p.key === "analytics"])),
  );
  const [localErr, setLocalErr] = useState<string | null>(null);
  // Card 1e8e9b1e (DoD-1): a live pre-save probe — the SonarQube branch of submit() calls this FIRST and
  // only proceeds to onSubmit (the real createConnection POST) once it resolves ok. Never persists anything.
  const validateSonar = useMutation({ meta: { inlineError: true }, mutationFn: (b: { host: string; token: string }) => api.validateSonarQubeConnection(b) });

  const submit = () => {
    setLocalErr(null);
    if (mode === "ssh") {
      const built = buildSshCreateBody(name, host, sshDraft, scopeProjectId || null);
      if (!built.ok) { setLocalErr(built.error); return; }
      onSubmitSsh(built.body);
      return;
    }
    if (mode === "mail") {
      const built = buildMailCreateBody(name, host, mailDraft, scopeProjectId || null);
      if (!built.ok) { setLocalErr(built.error); return; }
      onSubmitMail(built.body);
      return;
    }
    if (mode === "sonarqube") {
      if (!name.trim()) { setLocalErr("A name is required."); return; }
      if (!host.trim()) { setLocalErr("A host is required."); return; }
      if (!secret.trim()) { setLocalErr("A user token is required."); return; }
      const normalizedHost = normalizeSonarQubeHost(host);
      validateSonar.mutate({ host: normalizedHost, token: secret.trim() }, {
        onSuccess: () => onSubmit({ name: name.trim(), host: normalizedHost, authScheme: "bearer", secret: secret.trim(), projectId: scopeProjectId || null }),
      });
      return;
    }
    if (mode === "google-analytics") {
      if (!name.trim()) {
        setLocalErr("A name is required.");
        return;
      }
      if (!clientId.trim() || !clientSecret.trim()) {
        setLocalErr("Client ID and client secret are required.");
        return;
      }
      const scopes = GOOGLE_ANALYTICS_SCOPE_PRESETS.filter((p) => gaScopes[p.key]).map((p) => p.scope);
      if (scopes.length === 0) {
        setLocalErr("Tick at least one product to read.");
        return;
      }
      // provider "google" ⇒ the daemon fills authUrl/tokenUrl from its template; we send only the scopes.
      onSubmitOAuth({
        name: name.trim(), host: GA_PRESET_HOST, provider: "google",
        clientId: clientId.trim(), clientSecret: clientSecret.trim(), scopes,
        projectId: scopeProjectId || null,
      });
      return;
    }
    if (!name.trim() || !host.trim()) {
      setLocalErr("Name and host are required.");
      return;
    }
    if (authScheme === "oauth2") {
      if (!clientId.trim() || !clientSecret.trim()) {
        setLocalErr("Client id and client secret are required.");
        return;
      }
      if (provider === "custom" && (!authUrl.trim() || !tokenUrl.trim())) {
        setLocalErr("A custom provider needs both an authorization URL and a token URL.");
        return;
      }
      const scopes = scopesText.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      onSubmitOAuth({
        name: name.trim(), host: host.trim(), provider, clientId: clientId.trim(), clientSecret: clientSecret.trim(),
        authUrl: authUrl.trim() || undefined, tokenUrl: tokenUrl.trim() || undefined, scopes: scopes.length > 0 ? scopes : undefined,
        projectId: scopeProjectId || null,
      });
      return;
    }
    if (!secret.trim()) {
      setLocalErr("Secret is required.");
      return;
    }
    onSubmit({ name: name.trim(), host: host.trim(), authScheme, secret: secret.trim(), projectId: scopeProjectId || null, ...(allowPlainHttp ? { allowPlainHttp: true } : {}), ...(authScheme === "api-key" && apiKeyHeader.trim() !== "" ? { apiKeyHeader: apiKeyHeader.trim() } : {}) });
  };

  // Card 7fba8d90: re-derive the Name from the newly-picked preset ONLY while it is still preset-derived.
  // @decision 2790ce05 — do NOT extend this reset to host/secret/clientId/clientSecret: the Name is the
  // only field with a preset default to revert to, so a reset there destroys user-typed input outright.
  const selectMode = (m: ConnectorMode) => {
    setMode(m);
    setLocalErr(null);
    validateSonar.reset();
    if (!nameTouched) setName(CONNECTOR_PRESET_NAMES[m]);
  };

  const modeBtn = (m: ConnectorMode, label: string) => (
    <Button variant={mode === m ? "primary" : "ghost"} onClick={() => selectMode(m)}>{label}</Button>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Connector</span>
        <div style={{ display: "flex", gap: 6 }} role="group" aria-label="Connector type">
          {modeBtn("google-analytics", "Google Analytics")}
          {modeBtn("sonarqube", "SonarQube")}
          {modeBtn("ssh", "SSH host")}
          {modeBtn("mail", "Email account")}
          {modeBtn("custom", "Custom")}
        </div>
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Scope</span>
        <Select value={scopeProjectId} onChange={(e) => setScopeProjectId(e.target.value)}>
          <option value="">Global — any profile that allowlists it</option>
          {projects.map((p) => <option key={p.id} value={p.id}>This project: {p.name}</option>)}
        </Select>
        <Hint>Global is reachable daemon-wide, exactly like today. Scoping to a project bounds the credential to that project's own sessions only.</Hint>
      </label>

      {mode === "ssh" ? (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Name</span>
            <Input value={name} onChange={(e) => onNameChange(e.target.value)} placeholder="e.g. Homelab NAS" />
          </label>
          <SshConnectionFields host={host} setHost={setHost} draft={sshDraft} setDraft={setSshDraft} />
        </>
      ) : mode === "mail" ? (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Name</span>
            <Input aria-label="Connection name" data-testid="mail-create-name" value={name} onChange={(e) => onNameChange(e.target.value)} placeholder="e.g. Work mail" />
          </label>
          <MailConnectionFields host={host} setHost={setHost} draft={mailDraft} setDraft={setMailDraft} />
        </>
      ) : mode === "sonarqube" ? (
        <>
          <Hint>
            Let an agent read code-quality signal — quality gate status, issues, coverage — from a SonarQube
            project via the authenticated_request tool. Works with both self-hosted SonarQube Server and
            SonarCloud. Generate a User Token (My Account → Security) with just Browse access on the
            project(s) you want visible — no admin scope is needed for read-only use.
          </Hint>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Name</span>
            <Input value={name} onChange={(e) => onNameChange(e.target.value)} placeholder="e.g. SonarQube" />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Host</span>
            <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="sonarcloud.io — or your self-hosted host, e.g. sonarqube.mycompany.com" spellCheck={false} />
            <Hint>A bare hostname (a pasted https:// URL is stripped automatically). Use "sonarcloud.io" for SonarCloud.</Hint>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>User token</span>
            <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} spellCheck={false} autoComplete="off" />
            <Hint>checked against the host before saving · encrypted at rest immediately · never shown again</Hint>
          </label>
        </>
      ) : mode === "google-analytics" ? (
        <>
          <Hint>Read GA4, Search Console &amp; AdSense numbers through one connection. Register your own Google Cloud OAuth app, then paste its client ID/secret below — Loom fills the rest and walks you through one consent.</Hint>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Name</span>
            <Input value={name} onChange={(e) => onNameChange(e.target.value)} placeholder="e.g. Google Analytics" />
          </label>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span style={fieldLabel}>Read scopes</span>
            {GOOGLE_ANALYTICS_SCOPE_PRESETS.map((p) => (
              <label key={p.key} style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "7px 9px", background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={!!gaScopes[p.key]}
                  onChange={(e) => setGaScopes((s) => ({ ...s, [p.key]: e.target.checked }))}
                  style={{ accentColor: color.accent, width: 15, height: 15, marginTop: 1, flexShrink: 0 }}
                />
                <span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                  <span style={{ fontSize: fs.body, color: color.text }}>{p.label}</span>
                  <span style={{ fontSize: fs.sm, color: color.text3 }}>{p.description}</span>
                </span>
              </label>
            ))}
            <Hint>Only the products you tick are requested — every scope is read-only.</Hint>
          </div>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Client ID</span>
            <Input value={clientId} onChange={(e) => setClientId(e.target.value)} spellCheck={false} autoComplete="off" />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Client secret</span>
            <Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} spellCheck={false} autoComplete="off" />
            <Hint>encrypted at rest immediately · never shown again after this form is submitted</Hint>
          </label>
        </>
      ) : (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Name</span>
            <Input value={name} onChange={(e) => onNameChange(e.target.value)} placeholder="e.g. GitHub personal token" />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Host</span>
            <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="e.g. api.github.com" spellCheck={false} />
            <Hint>the target host this connection's secret is scoped to (requests are only ever sent to this host). Use host[:port], never a URL; HTTPS by default, tick "Allow plain HTTP" for http.</Hint>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Auth scheme</span>
            <Select value={authScheme} onChange={(e) => setAuthScheme(e.target.value as ConnectionAuthScheme)}>
              {AUTH_SCHEMES.map((s) => <option key={s} value={s}>{s}</option>)}
            </Select>
          </label>

          {authScheme === "oauth2" ? (
            <>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={fieldLabel}>Provider</span>
                <Select value={provider} onChange={(e) => setProvider(e.target.value as OAuthProviderSlug)}>
                  {OAUTH_PROVIDERS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                </Select>
                <Hint>Google/GitHub prefill the standard auth+token endpoints — register a matching OAuth app there first.</Hint>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={fieldLabel}>Client ID</span>
                <Input value={clientId} onChange={(e) => setClientId(e.target.value)} spellCheck={false} />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={fieldLabel}>Client secret</span>
                <Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} spellCheck={false} autoComplete="off" />
                <Hint>encrypted at rest immediately · never shown again after this form is submitted</Hint>
              </label>
              {provider === "custom" && (
                <>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={fieldLabel}>Authorization URL</span>
                    <Input value={authUrl} onChange={(e) => setAuthUrl(e.target.value)} placeholder="https://…/authorize" spellCheck={false} />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={fieldLabel}>Token URL</span>
                    <Input value={tokenUrl} onChange={(e) => setTokenUrl(e.target.value)} placeholder="https://…/token" spellCheck={false} />
                  </label>
                </>
              )}
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={fieldLabel}>Scopes <span style={{ fontWeight: 400, color: color.text3 }}>(space or comma separated — optional, uses the provider default)</span></span>
                <Input value={scopesText} onChange={(e) => setScopesText(e.target.value)} placeholder="e.g. repo read:user" spellCheck={false} />
              </label>
            </>
          ) : (
            <>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span style={fieldLabel}>Secret</span>
                <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} spellCheck={false} autoComplete="off" />
                <Hint>encrypted at rest immediately · never shown again after this form is submitted</Hint>
              </label>
              <PlainHttpToggle checked={allowPlainHttp} onChange={setAllowPlainHttp} testId="connection-create-plain-http" />
              {authScheme === "api-key" && (
                <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <span style={fieldLabel}>Header name <span style={{ fontWeight: 400, color: color.text3 }}>(optional)</span></span>
                  <Input aria-label="API key header name" data-testid="connection-create-api-key-header" value={apiKeyHeader} onChange={(e) => setApiKeyHeader(e.target.value)} placeholder="X-API-Key" spellCheck={false} autoComplete="off" />
                  <Hint>the request header that carries the secret, e.g. X-Plex-Token · blank sends X-API-Key</Hint>
                </label>
              )}
            </>
          )}
        </>
      )}

      {(localErr || error || validateSonar.error) && (
        <div style={{ fontSize: fs.sm, color: color.danger }}>
          {localErr ?? error ?? errorText(validateSonar.error)}
        </div>
      )}

      <div style={{ display: "flex", gap: 8 }}>
        <Button variant="primary" onClick={submit} disabled={pending || validateSonar.isPending}>
          {validateSonar.isPending ? "Checking SonarQube…" : pending ? "Saving…" : "Create connection"}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={pending}>Cancel</Button>
      </div>
    </div>
  );
}

// --- Poll jobs (agent-tooling epic P3) ----------------------------------------------------------
// The 60s cadence floor — MIRRORS the daemon's exported MIN_POLL_INTERVAL_MS (orchestration/poll.ts).
// Web can't import from @loom/daemon, so this is a cheap client-side gate (same idiom as Schedules'
// `looksLikeCron`); the daemon does the REAL enforcement and 400s anything below it.
const MIN_POLL_INTERVAL_MS = 60_000;
const POLL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function fmtWhen(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : "never";
}

// Owner-declared symmetric project links (board card 2349d90c) — the sole gate for the manager↔manager
// `peer_message` cross-project channel. Daemon-global (like Connections/Capabilities), HUMAN-only REST —
// there is intentionally no agent MCP path that can create or remove a link. A minimal list + two-project
// picker; project names are resolved from the already-loaded active-project list (api.projects()).
function ProjectLinksPanel() {
  const qc = useQueryClient();
  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: ({ signal }) => api.projects(signal) });
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["projectLinks"],
    queryFn: ({ signal }) => api.projectLinks(signal),
  });

  const nameFor = (id: string) => projects?.find((p) => p.id === id)?.name ?? id;

  const invalidate = () => qc.invalidateQueries({ queryKey: ["projectLinks"] });
  const [projectA, setProjectA] = useState("");
  const [projectB, setProjectB] = useState("");
  const create = useMutation({
    meta: { inlineError: true },
    mutationFn: () => api.createProjectLink({ projectA, projectB }),
    onSuccess: () => { setProjectA(""); setProjectB(""); invalidate(); },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteProjectLink(id),
    onSuccess: () => invalidate(),
  });

  const rows = data ?? [];
  const options = projects ?? [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          Link two projects to let their managers message each other directly (the <code>peer_message</code> tool) —
          e.g. to answer contract questions without hand-relaying them through the Platform Lead. A manager can
          reach ONLY a project linked here; there is no agent-facing way to create a link.
        </p>
      </Panel>

      <Panel>
        <SectionLabel style={{ margin: "0 0 8px" }}>Links ({rows.length})</SectionLabel>

        {isLoading && <Hint>loading project links…</Hint>}
        {isError && <span style={{ color: color.danger, fontSize: fs.sm }}>{(error as Error)?.message ?? "failed to load /api/project-links"}</span>}

        <div style={{ display: "flex", alignItems: "flex-end", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
          {/* A native <select> auto-sizes its CLOSED box to its widest <option> text (card 7539206b) —
              with no cap, one long project name (e.g. a 46-char UUID-suffixed name) pushes this select,
              and the page, past the viewport at phone width. minWidth:0 lets the flex item shrink;
              maxWidth:"100%" stops the select from ever exceeding the space that leaves it (the browser
              clips the closed control's rendered text to the box, same as any overflow:hidden field). */}
          <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <span style={fieldLabel}>Project A</span>
            <Select value={projectA} onChange={(e) => setProjectA(e.target.value)} style={{ width: 200, maxWidth: "100%" }}>
              <option value="">select…</option>
              {options.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <span style={fieldLabel}>Project B</span>
            <Select value={projectB} onChange={(e) => setProjectB(e.target.value)} style={{ width: 200, maxWidth: "100%" }}>
              <option value="">select…</option>
              {options.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </label>
          <Button variant="primary" disabled={!projectA || !projectB || create.isPending} onClick={() => create.mutate()}>
            Link
          </Button>
        </div>
        {create.error && <span style={{ color: color.danger, fontSize: fs.sm, display: "block", marginBottom: 8 }}>{errorText(create.error)}</span>}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {rows.length === 0 && !isLoading && (
            <span style={{ color: color.text3, fontSize: fs.body }}>No project links yet.</span>
          )}
          {rows.map((l) => (
            <div key={l.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, flexWrap: "wrap" }}>
              <span style={{ fontSize: fs.body, color: color.text }}>{nameFor(l.projectAId)}</span>
              <span style={{ color: color.text2 }}>↔</span>
              <span style={{ fontSize: fs.body, color: color.text }}>{nameFor(l.projectBId)}</span>
              <span style={{ flex: 1 }} />
              <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text3 }}>{new Date(l.createdAt).toLocaleString()}</span>
              <Button variant="danger" disabled={remove.isPending}
                onClick={() => { if (window.confirm(`Unlink "${nameFor(l.projectAId)}" and "${nameFor(l.projectBId)}"? Their managers will no longer be able to peer_message each other.`)) remove.mutate(l.id); }}>
                Unlink
              </Button>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}

// ── node_modules reclaim (card 08ac5925) ──────────────────────────────────────────────────────────
// The owner-facing surface for card 1008e305's two human-only loopback routes: list the worktrees whose
// node_modules can be reclaimed, then delete them behind an explicit confirm.
//
// @decision 08ac5925 — send the GET's own `worktreePath` strings back VERBATIM, and keep this view
// daemon-global rather than scoping it to the active project: a re-joined/normalised/re-cased Windows
// path silently lands in `noLongerEligible`, and a scoped view hides other projects' reclaimable space.
const RECLAIM_DEFAULT_MIN_AGE_HOURS = 24; // mirrors the daemon's DEFAULT_NODE_MODULES_RECLAIM_MIN_AGE_HOURS

// Per-outcome presentation. The load-bearing rule (DoD-3): `bytesReclaimed` is non-null ONLY for
// "removed", but the four nulls do NOT mean the same thing and NONE of them means zero — so this branches
// on the OUTCOME, never on `bytesReclaimed === null`. "wedged" is the one that matters: the removal was
// force-stopped part-way and is never retried, so a real fraction of that tree may already be gone.
// Rendering it as "0 bytes freed" would tell the owner nothing happened when something did.
const RECLAIM_OUTCOME: Record<NodeModulesReclaimOutcome, { tone: Tone; label: string; freed: string; note: string }> = {
  removed: { tone: "live", label: "Removed", freed: "", note: "" },
  wedged: {
    tone: "danger", label: "Interrupted", freed: "Freed: unknown",
    note: "the removal was force-stopped part-way and is never retried, so part of this tree may already be deleted. Scan again to see what is left.",
  },
  "left-on-disk": {
    tone: "attn", label: "Not removed", freed: "Freed: nothing",
    note: "the removal failed cleanly — most likely a file handle was still held. Nothing was deleted.",
  },
  rejected: {
    tone: "danger", label: "Failed to start", freed: "Freed: nothing",
    note: "the removal never started — nothing on disk was touched.",
  },
  missing: {
    tone: "muted", label: "Already gone", freed: "Freed: nothing",
    note: "node_modules was no longer there when the reclaim ran. Nothing was deleted.",
  },
  "no-longer-eligible": {
    tone: "muted", label: "Skipped", freed: "Freed: nothing",
    note: "this worktree stopped being eligible between the scan and the reclaim, so it was never touched.",
  },
};
// An outcome this build doesn't recognise (the daemon grew one) must fail SAFE — never as a success and
// never as a quantity. "Unknown" is the honest reading, and it keeps the same rule as "wedged": we cannot
// say nothing happened to that tree.
const RECLAIM_OUTCOME_UNKNOWN = {
  tone: "attn" as Tone, label: "Unknown outcome", freed: "Freed: unknown",
  note: "this version of the UI does not recognise the outcome the daemon reported for this worktree.",
};
const reclaimOutcome = (o: NodeModulesReclaimOutcome) => RECLAIM_OUTCOME[o] ?? RECLAIM_OUTCOME_UNKNOWN;

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function idleLabel(ageHours: number): string {
  if (ageHours < 48) return `idle ${ageHours}h`;
  return `idle ${Math.floor(ageHours / 24)}d`;
}

// The headline for a settled run. Never prints a bytes figure that would read as "nothing happened" when
// an interrupted removal means the real answer is unknown — the two are separate clauses on purpose.
function reclaimHeadline(r: NodeModulesReclaimRunResult): string {
  const freed = r.removed > 0
    ? `freed ${r.sizeTruncatedCount > 0 ? "at least " : ""}${humanBytes(r.bytesReclaimed)}`
    : "freed nothing";
  const cleared = r.removed > 0
    ? `Cleared ${r.removed} of ${r.candidatesConsidered} · ${freed}`
    : "Nothing was cleared";
  const notes: string[] = [];
  if (r.wedged > 0) notes.push(`${r.wedged} interrupted, amount freed unknown`);
  if ((r.rejected ?? 0) > 0) notes.push(`${r.rejected} failed to start`);
  return notes.length > 0 ? `${cleared} · ${notes.join(" · ")}` : cleared;
}

function NodeModulesReclaimPanel() {
  const [minAgeText, setMinAgeText] = useState(String(RECLAIM_DEFAULT_MIN_AGE_HOURS));
  // Selection holds the GET's OWN path strings, untouched. See this section's header comment.
  const [selected, setSelected] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<NodeModulesReclaimRunResult | null>(null);

  const parsedAge = Number(minAgeText);
  const minAgeHours = minAgeText.trim() !== "" && Number.isFinite(parsedAge) && parsedAge >= 0
    ? parsedAge : RECLAIM_DEFAULT_MIN_AGE_HOURS;

  const listing = useQuery({
    queryKey: ["nodeModulesReclaimable", minAgeHours],
    queryFn: ({ signal }) => api.nodeModulesReclaimable(minAgeHours, signal),
  });
  const entries = listing.data?.entries ?? [];

  // Rebuilt from the CURRENT listing every render, so a path that aged out (or went live) between the
  // scan and the click can never reach the POST body at all — and every string in it demonstrably came
  // from this response.
  const chosen = entries.filter((e) => selected.includes(e.worktreePath));

  const reclaim = useMutation({
    meta: { inlineError: true },
    // Same `minAgeHours` the listing above was read at: the POST re-derives eligibility at whatever
    // threshold it is handed, so sending a different one would make every requested path ineligible.
    mutationFn: () => api.reclaimNodeModules({ minAgeHours, worktreePaths: chosen.map((e) => e.worktreePath) }),
    onSuccess: (r) => {
      setResult(r);
      setConfirming(false);
      setSelected([]);
      void listing.refetch();
    },
  });

  // Any change to what is on screen disarms the confirm — a primed destructive action must never survive
  // the list underneath it changing.
  const resetArming = () => { setConfirming(false); reclaim.reset(); };
  const toggle = (p: string) => {
    resetArming();
    setSelected((s) => (s.includes(p) ? s.filter((x) => x !== p) : [...s, p]));
  };

  const busy = reclaim.isPending;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          Loom keeps a worker's worktree on disk after its session ends, and each one can hold a full
          <code style={{ color: color.text2 }}> node_modules</code> install. This clears
          <strong style={{ color: color.text }}> only the node_modules directory</strong> from worktrees
          whose sessions are all finished and unresumable — never the worktree itself, its branch, or any
          git state. A worktree that is reused later reinstalls on its own.
        </p>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: "8px 0 0", lineHeight: 1.5 }}>
          This covers every project on this daemon. Sizes are
          measured as each tree is removed, so nothing here estimates what you will get back before it runs
          — the figure you see afterwards is a real measurement.
        </p>
      </Panel>

      <Panel>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
          <SectionLabel style={{ margin: 0 }}>Reclaimable worktrees ({entries.length})</SectionLabel>
          <span style={{ flex: 1 }} />
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: fs.sm, color: color.text2 }}>
            idle at least
            <Input type="number" min={0} value={minAgeText} aria-label="Minimum idle hours" style={{ width: 66 }}
              onChange={(e) => { setMinAgeText(e.target.value); setSelected([]); resetArming(); }} />
            hours
          </label>
          <Button variant="ghost" disabled={listing.isFetching || busy}
            onClick={() => { resetArming(); void listing.refetch(); }}>
            {listing.isFetching ? "Scanning…" : "Scan again"}
          </Button>
        </div>

        {listing.isLoading && <Hint>scanning for reclaimable worktrees…</Hint>}
        {listing.isError && (
          <span style={{ color: color.danger, fontSize: fs.sm }}>
            {(listing.error as Error)?.message ?? "failed to load /api/worktrees/node-modules-reclaimable"}
          </span>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {entries.length === 0 && !listing.isLoading && !listing.isError && (
            <span style={{ color: color.text3, fontSize: fs.body }}>
              Nothing to reclaim — no finished worktree has been idle this long with node_modules still on disk.
            </span>
          )}
          {entries.map((e) => {
            const on = selected.includes(e.worktreePath);
            return (
              <label key={e.worktreePath}
                style={{
                  display: "flex", alignItems: "flex-start", gap: 10, padding: "8px 10px", cursor: "pointer",
                  background: color.inset, borderRadius: radius.sm,
                  border: `1px solid ${on ? color.danger : color.line}`,
                }}>
                <input type="checkbox" checked={on} disabled={busy} onChange={() => toggle(e.worktreePath)}
                  aria-label={`Select ${e.worktreePath}`} style={{ marginTop: 3, accentColor: color.danger }} />
                <span style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                  {/* The FULL path, wrapped rather than truncated: it is the exact string the reclaim acts
                      on, and the owner's only way to recognise which worktree this is. */}
                  <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text, wordBreak: "break-all", lineHeight: 1.45 }}>
                    {e.worktreePath}
                  </span>
                  <span style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Badge tone="muted">{e.projectName}</Badge>
                    <span style={{ fontSize: fs.sm, color: color.text2 }}>{idleLabel(e.ageHours)}</span>
                    <span style={{ fontSize: fs.sm, color: color.text3 }}>
                      last active {new Date(e.lastActivityAt).toLocaleString()}
                    </span>
                  </span>
                </span>
              </label>
            );
          })}
        </div>

        {entries.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
            <Button variant="ghost" disabled={busy}
              onClick={() => { resetArming(); setSelected(selected.length === entries.length ? [] : entries.map((e) => e.worktreePath)); }}>
              {selected.length === entries.length ? "Clear selection" : `Select all ${entries.length}`}
            </Button>
            <span style={{ flex: 1 }} />
            {!confirming && (
              <Button variant="danger" disabled={chosen.length === 0 || busy || listing.isFetching}
                onClick={() => setConfirming(true)}>
                Delete node_modules from {chosen.length} {chosen.length === 1 ? "worktree" : "worktrees"}
              </Button>
            )}
          </div>
        )}

        {/* The confirm step (DoD-2). It names the exact worktrees, states plainly that this is permanent
            and local, and is the ONLY place the POST can be fired from. A bare button is never enough for
            an irreversible delete on the owner's own machine. */}
        {confirming && chosen.length > 0 && (
          <div role="status" style={{ marginTop: 10, padding: 10, border: `1px solid ${color.danger}`, borderRadius: radius.sm, background: color.inset, display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: fs.body, color: color.danger, lineHeight: 1.5 }}>
              Permanently delete node_modules from {chosen.length} {chosen.length === 1 ? "worktree" : "worktrees"} on this machine. This cannot be undone.
            </span>
            <div style={{ display: "flex", flexDirection: "column", gap: 3, maxHeight: 170, overflowY: "auto" }}>
              {chosen.map((e) => (
                <span key={e.worktreePath} style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text2, wordBreak: "break-all", lineHeight: 1.45 }}>
                  {e.worktreePath}<span style={{ color: color.text3 }}>\node_modules</span>
                </span>
              ))}
            </div>
            <span style={{ fontSize: fs.sm, color: color.text3, lineHeight: 1.5 }}>
              Branches, commits and the worktrees themselves are left untouched. Loom re-checks eligibility
              as it runs, so anything that went live since the scan is skipped rather than deleted.
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Button variant="danger" disabled={busy} onClick={() => reclaim.mutate()}>
                {busy ? "Deleting…" : `Delete ${chosen.length} node_modules ${chosen.length === 1 ? "directory" : "directories"}`}
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
                {chosen.length === 1 ? "Keep it" : "Keep them"}
              </Button>
            </div>
          </div>
        )}

        {reclaim.isError && (
          <span style={{ display: "block", marginTop: 8, color: color.danger, fontSize: fs.sm }}>
            {errorText(reclaim.error) ?? "reclaim failed"}
          </span>
        )}

        {result && <ReclaimResultReadout result={result} onDismiss={() => setResult(null)} />}
      </Panel>
    </div>
  );
}

// The settled-run readout. Every number here is measured by the daemon during the run — the only
// estimate-free source there is — and an entry whose freed amount is genuinely UNKNOWN says so in those
// words rather than borrowing zero's typography (DoD-3).
function ReclaimResultReadout({ result, onDismiss }: { result: NodeModulesReclaimRunResult; onDismiss: () => void }) {
  const clean = result.wedged === 0 && result.leftOnDisk === 0 && result.noLongerEligible === 0 && (result.rejected ?? 0) === 0;
  return (
    <div data-testid="reclaim-result" style={{ marginTop: 12, paddingTop: 10, borderTop: `1px solid ${color.line}`, display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <StatusPill tone={clean ? "live" : "attn"} label="last reclaim" />
        <span style={{ fontSize: fs.body, color: clean ? color.text : color.attnText, lineHeight: 1.5 }}>
          {reclaimHeadline(result)}
        </span>
        <span style={{ flex: 1 }} />
        <Button variant="ghost" onClick={onDismiss}>Dismiss</Button>
      </div>
      {result.sizeTruncatedCount > 0 && (
        <span style={{ fontSize: fs.sm, color: color.text3, lineHeight: 1.5 }}>
          {result.sizeTruncatedCount} {result.sizeTruncatedCount === 1 ? "tree was" : "trees were"} too large to
          measure completely, so the total above is a lower bound — the real figure is higher.
        </span>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        {result.results.map((r) => {
          const o = reclaimOutcome(r.outcome);
          // A real measured number ONLY on "removed"; every other outcome reads its own words for what
          // happened to it. `bytesReclaimed === null` is never rendered as a quantity.
          const freed = r.outcome === "removed" && r.bytesReclaimed !== null
            ? `Freed ${humanBytes(r.bytesReclaimed)}`
            : o.freed;
          // A "rejected" row carries the real error text from the daemon — show it ALONGSIDE the static
          // note (never in place of it), so the reassurance that nothing on disk was touched survives.
          const noteLines = [
            o.note,
            r.outcome === "rejected" && r.rejectionMessage ? r.rejectionMessage : null,
          ].filter((line): line is string => !!line);
          return (
            <div key={`${r.outcome}:${r.worktreePath}`} data-testid="reclaim-row" data-outcome={r.outcome}
              style={{ display: "flex", flexDirection: "column", gap: 3, padding: "7px 9px", background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Badge tone={o.tone}>{o.label}</Badge>
                <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: o.tone === "live" ? color.text : tone[o.tone] }}>{freed}</span>
                {r.projectName && <Badge tone="muted">{r.projectName}</Badge>}
              </div>
              <span style={{ fontFamily: font.mono, fontSize: fs.mono, color: color.text2, wordBreak: "break-all", lineHeight: 1.45 }}>{r.worktreePath}</span>
              {noteLines.map((line, i) => (
                <span key={i} style={{ fontSize: fs.sm, color: color.text3, lineHeight: 1.5 }}>{line}</span>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PollJobsPanel() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const jobs = useQuery({ queryKey: ["pollJobs"], queryFn: ({ signal }) => api.pollJobs(signal) });
  const connections = useQuery({ queryKey: ["connections"], queryFn: ({ signal }) => api.connections(signal) });
  const sessions = useQuery({ queryKey: ["allSessions"], queryFn: ({ signal }) => api.allSessions(signal) });
  // Flat cross-project "Project / Agent" labels for the spawn-mode target picker. Poll jobs are
  // daemon-global, so the target can be any project's agent.
  const agents = useAllAgentLabels();

  const invalidate = () => qc.invalidateQueries({ queryKey: ["pollJobs"] });
  const create = useMutation({
    meta: { inlineError: true },
    mutationFn: (b: Parameters<typeof api.createPollJob>[0]) => api.createPollJob(b),
    onSuccess: () => { setAdding(false); invalidate(); },
  });
  const update = useMutation({
    meta: { inlineError: true },
    mutationFn: (v: { id: string; patch: Parameters<typeof api.updatePollJob>[1] }) => api.updatePollJob(v.id, v.patch),
    onSuccess: () => { setEditingId(null); invalidate(); },
  });
  // Inline enable/disable + delete are quick actions (no inline error slot) — surface a rare 400 (a
  // now-missing target) as an alert so it isn't swallowed.
  const toggle = useMutation({
    mutationFn: (v: { id: string; enabled: boolean }) => api.updatePollJob(v.id, { enabled: v.enabled }),
    onSuccess: () => invalidate(),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deletePollJob(id),
    onSuccess: () => invalidate(),
  });

  const rows = jobs.data ?? [];
  const conns = (connections.data ?? []).map((c) => ({ id: c.id, name: c.name, host: c.host }));
  const sessionOpts = (sessions.data ?? []).map((s) => ({
    id: s.id, label: `${s.projectName} / ${s.agentName}${s.title ? ` · ${s.title}` : ""}`,
  }));
  const agentOpts = agents.data ?? [];
  const connName = (id: string) => conns.find((c) => c.id === id)?.name ?? id;
  const targetLabel = (job: PollJob): string =>
    job.mode === "wake"
      ? sessionOpts.find((s) => s.id === job.sessionId)?.label ?? job.sessionId ?? "—"
      : agentOpts.find((a) => a.id === job.agentId)?.label ?? job.agentId ?? "—";
  const noConns = !connections.isLoading && conns.length === 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          Scheduled local polls. On each due tick Loom fetches a connection's endpoint and, on an item it
          hasn't seen since the previous poll, wakes an existing session or spawns a fresh one with the new
          item(s) as its kickoff. Owner-managed only — there is no agent-facing tool that can read or edit
          these. Changes apply on the next tick.
        </p>
      </Panel>

      <Panel>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <SectionLabel style={{ margin: 0 }}>Poll jobs ({rows.length})</SectionLabel>
          <span style={{ flex: 1 }} />
          {!adding && (
            <Button variant="primary" disabled={noConns}
              title={noConns ? "Add a connection above first — a poll job fetches through one." : undefined}
              onClick={() => { setAdding(true); setEditingId(null); create.reset(); }}>
              New poll job
            </Button>
          )}
        </div>

        {jobs.isLoading && <Hint>loading poll jobs…</Hint>}
        {jobs.isError && <span style={{ color: color.danger, fontSize: fs.sm }}>{(jobs.error as Error)?.message ?? "failed to load /api/poll-jobs"}</span>}
        {noConns && <Hint>no connections yet — add one in the Connections section above before creating a poll job.</Hint>}

        {adding && (
          <div style={{ marginBottom: 10, padding: 12, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm }}>
            <PollJobForm connections={conns} sessions={sessionOpts} agents={agentOpts}
              agentsLoading={agents.isLoading} sessionsLoading={sessions.isLoading}
              pending={create.isPending} error={create.error ? errorText(create.error) : null}
              onSubmit={(v) => create.mutate(v)} onCancel={() => { setAdding(false); create.reset(); }} />
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {rows.length === 0 && !adding && !jobs.isLoading && (
            <span style={{ color: color.text3, fontSize: fs.body }}>Nopoll jobs yet.</span>
          )}
          {rows.map((job) => (
            editingId === job.id ? (
              <div key={job.id} style={{ padding: 12, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm }}>
                <PollJobForm initial={job} connections={conns} sessions={sessionOpts} agents={agentOpts}
                  agentsLoading={agents.isLoading} sessionsLoading={sessions.isLoading}
                  connName={connName(job.connectionId)}
                  pending={update.isPending} error={update.error ? errorText(update.error) : null}
                  onSubmit={(v) => update.mutate({ id: job.id, patch: v })} onCancel={() => { setEditingId(null); update.reset(); }} />
              </div>
            ) : (
              <PollJobRow key={job.id} job={job} connName={connName(job.connectionId)} target={targetLabel(job)}
                toggling={toggle.isPending} deleting={remove.isPending}
                onEdit={() => { setEditingId(job.id); setAdding(false); update.reset(); }}
                onToggle={() => toggle.mutate({ id: job.id, enabled: !job.enabled })}
                onDelete={() => remove.mutate(job.id)} />
            )
          ))}
        </div>
      </Panel>
    </div>
  );
}

function PollJobRow({ job, connName, target, toggling, deleting, onEdit, onToggle, onDelete }: {
  job: PollJob; connName: string; target: string; toggling: boolean; deleting: boolean;
  onEdit: () => void; onToggle: () => void; onDelete: () => void;
}) {
  const [confirmDel, setConfirmDel] = useState(false);
  const failing = job.consecutiveFailures > 0;
  return (
    <div style={{ padding: "10px 12px", background: color.inset, border: `1px solid ${failing ? color.attn : color.line}`, borderRadius: radius.sm, display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: fs.body, color: color.text }}>{connName}</span>
        <Chip label={job.method} value={job.path} />
        <span style={{ flex: 1 }} />
        <Badge tone={job.enabled ? "live" : "muted"}>{job.enabled ? "enabled" : "disabled"}</Badge>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", fontSize: fs.sm, color: color.text3 }}>
        <span>every {job.intervalMs / 1000}s</span>
        <span>{job.mode} → <span style={{ color: color.text2 }}>{target}</span></span>
        <span>items: {job.itemsPath || "(root)"} · id: {job.idPath || "(none)"}</span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", fontSize: fs.sm }}>
        <span style={{ color: color.text2 }}>last polled · <span style={{ color: color.text }}>{fmtWhen(job.lastPolledAt)}</span></span>
        {failing && (
          <span style={{ color: color.attnText }}>{job.consecutiveFailures} consecutive failure{job.consecutiveFailures === 1 ? "" : "s"}</span>
        )}
        {job.lastError && (
          <span style={{ color: color.danger, maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={job.lastError}>
            error: {job.lastError}
          </span>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Button onClick={onEdit}>Edit</Button>
        <Button onClick={onToggle} disabled={toggling} title={job.enabled ? "Pause this poll job (stops polling)" : "Resume this poll job"}>
          {job.enabled ? "Disable" : "Enable"}
        </Button>
        <span style={{ flex: 1 }} />
        {confirmDel ? (
          <>
            <span style={{ color: color.danger, fontSize: fs.sm }}>delete this poll job?</span>
            <Button variant="danger" disabled={deleting} onClick={onDelete}>Confirm</Button>
            <Button onClick={() => setConfirmDel(false)}>Cancel</Button>
          </>
        ) : <Button variant="danger" onClick={() => setConfirmDel(true)}>Delete</Button>}
      </div>
    </div>
  );
}

// Shared create/edit form. `initial` prefills for edit; `connectionId` is IMMUTABLE after create (the
// PATCH handler doesn't accept it — mirrors a schedule's fixed agentId), so edit shows the connection
// read-only via `connName`. The interval is edited in SECONDS (stored ms); the 60s floor is gated here
// and re-enforced by the daemon.
function PollJobForm({ initial, connections, sessions, agents, agentsLoading, sessionsLoading, connName, pending, error, onSubmit, onCancel }: {
  initial?: PollJob;
  connections: { id: string; name: string; host: string }[];
  sessions: { id: string; label: string }[];
  agents: { id: string; label: string }[];
  agentsLoading: boolean; sessionsLoading: boolean;
  connName?: string;
  pending: boolean; error: string | null;
  onSubmit: (v: {
    connectionId: string; path: string; method: string; intervalMs: number; itemsPath: string; idPath: string;
    mode: PollJob["mode"]; sessionId?: string; agentId?: string; enabled: boolean;
  }) => void;
  onCancel: () => void;
}) {
  const editing = !!initial;
  const [connectionId, setConnectionId] = useState(initial?.connectionId ?? "");
  const [path, setPath] = useState(initial?.path ?? "");
  const [method, setMethod] = useState<string>(initial?.method ?? "GET");
  const [intervalSec, setIntervalSec] = useState(String((initial?.intervalMs ?? MIN_POLL_INTERVAL_MS) / 1000));
  const [itemsPath, setItemsPath] = useState(initial?.itemsPath ?? "");
  const [idPath, setIdPath] = useState(initial?.idPath ?? "id");
  const [mode, setMode] = useState<PollJob["mode"]>(initial?.mode ?? "spawn");
  const [sessionId, setSessionId] = useState(initial?.sessionId ?? "");
  const [agentId, setAgentId] = useState(initial?.agentId ?? "");
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [localErr, setLocalErr] = useState<string | null>(null);

  const minSec = MIN_POLL_INTERVAL_MS / 1000;
  const sec = Number(intervalSec);
  const intervalValid = Number.isFinite(sec) && sec >= minSec;
  const pathValid = path.trim().startsWith("/");
  const targetValid = mode === "wake" ? !!sessionId : !!agentId;
  const connValid = editing || !!connectionId;
  const valid = connValid && pathValid && intervalValid && targetValid;

  const submit = () => {
    setLocalErr(null);
    if (!valid) {
      setLocalErr(`Need a connection, a path starting with "/", an interval ≥ ${minSec}s, and a ${mode === "wake" ? "session" : "agent"} target.`);
      return;
    }
    onSubmit({
      connectionId, path: path.trim(), method, intervalMs: msFromUnit(intervalSec, "s"),
      itemsPath: itemsPath.trim(), idPath: idPath.trim(), mode,
      sessionId: mode === "wake" ? sessionId : undefined,
      agentId: mode === "spawn" ? agentId : undefined,
      enabled,
    });
  };

  const noAgents = !agentsLoading && agents.length === 0;
  const noSessions = !sessionsLoading && sessions.length === 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <strong style={{ fontFamily: font.ui, color: color.text, fontSize: fs.body }}>
        {editing ? "Edit poll job" : "New poll job"}
      </strong>

      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Connection {editing && <span style={{ fontWeight: 400, color: color.text3 }}>· fixed after create</span>}</span>
        {editing
          ? <Input value={connName ?? connectionId} disabled />
          : (
            <Select value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
              <option value="">— select a connection —</option>
              {connections.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.host})</option>)}
            </Select>
          )}
      </label>

      <div className="loom-field-grid loom-field-grid-aside" style={{ gap: 10 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Method</span>
          <Select value={method} onChange={(e) => setMethod(e.target.value)}>
            {POLL_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
          </Select>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Path</span>
          <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/notifications" spellCheck={false} />
          {path.trim().length > 0 && !pathValid && <span style={{ color: color.attnText, fontSize: fs.sm }}>Path must start with "/".</span>}
        </label>
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Poll interval (seconds)</span>
        <Input value={intervalSec} onChange={(e) => setIntervalSec(e.target.value)} inputMode="numeric" min={minSec} type="number" placeholder={String(minSec)} />
        {intervalSec.trim().length > 0 && !intervalValid && <span style={{ color: color.attnText, fontSize: fs.sm }}>Minimum {minSec}s (the poll cadence floor).</span>}
      </label>

      <div className="loom-field-grid loom-field-grid-2" style={{ gap: 10 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Items path</span>
          <Input value={itemsPath} onChange={(e) => setItemsPath(e.target.value)} placeholder="(root array)" spellCheck={false} />
          <Hint>dot-path to the items array in the response · blank = the root</Hint>
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Id path</span>
          <Input value={idPath} onChange={(e) => setIdPath(e.target.value)} placeholder="id" spellCheck={false} />
          <Hint>dot-path to each item's stable id (the diff key)</Hint>
        </label>
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>On a new item</span>
        <Select value={mode} onChange={(e) => setMode(e.target.value as PollJob["mode"])}>
          <option value="spawn">Spawn a fresh session (pick an agent)</option>
          <option value="wake">Wake an existing session</option>
        </Select>
      </label>

      {mode === "spawn" ? (
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Target agent</span>
          <Select value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={agentsLoading || noAgents}>
            <option value="">{agentsLoading ? "Loading agents…" : noAgents ? "— no agents —" : "— select an agent —"}</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </Select>
          {noAgents && <span style={{ color: color.attnText, fontSize: fs.sm }}>No agents exist yet — create one on the project's Agents node first.</span>}
        </label>
      ) : (
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Target session</span>
          <Select value={sessionId} onChange={(e) => setSessionId(e.target.value)} disabled={sessionsLoading || noSessions}>
            <option value="">{sessionsLoading ? "Loading sessions…" : noSessions ? "— no sessions —" : "— select a session —"}</option>
            {sessions.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </Select>
          {noSessions && <span style={{ color: color.attnText, fontSize: fs.sm }}>No sessions exist yet — start one before targeting a wake.</span>}
        </label>
      )}

      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: fs.body, color: color.text }}>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Enabled
      </label>

      {(localErr || error) && <div style={{ fontSize: fs.sm, color: color.danger }}>{localErr ?? error}</div>}

      <div style={{ display: "flex", gap: 8 }}>
        <Button variant="primary" onClick={submit} disabled={pending || !valid}>
          {pending ? "Saving…" : editing ? "Save changes" : "Create poll job"}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={pending}>Cancel</Button>
      </div>
    </div>
  );
}

// --- Capabilities catalog (agent-tooling epic P4 + follow-on) -----------------------------------
// Mirrors ConnectionsPanel/PollJobsPanel above: list + create-form + delete. Unlike those, ONE catalog
// spans FOUR provision kinds with mutually-exclusive fields, so the create-form renders a field set
// CONDITIONAL on the chosen kind rather than one fixed shape. The two builtins (browser-testing /
// document-conversion) are read-only rows — no delete button — since they aren't `capability_defs` rows
// at all (see capabilities/registry.ts's BUILTIN_CAPABILITY_SUMMARIES).
const CAPABILITY_KINDS: CapabilityProvisionKind[] = ["node-package", "python-venv", "bundled", "command"];

function CapabilitiesPanel() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  // Which row's ambient-env editor is open, by slug — at most one. An accordion, not a per-row toggle:
  // the editor is several rows tall, and two open at once turns a scannable catalog into a wall of
  // inputs with no way to tell which capability you are widening.
  const [openPassEnv, setOpenPassEnv] = useState<string | null>(null);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["capabilities"],
    queryFn: ({ signal }) => api.capabilities(signal),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["capabilities"] });
  const create = useMutation({
    meta: { inlineError: true },
    mutationFn: (b: Parameters<typeof api.createCapability>[0]) => api.createCapability(b),
    onSuccess: () => { setAdding(false); invalidate(); },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteCapability(id),
    onSuccess: () => invalidate(),
  });

  const rows = data ?? [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          The catalog of MCP capabilities a Profile can grant a session — the two Loom-shipped builtins plus
          any you add here. Owner-only: there is no agent-facing tool that can create, edit, or delete a
          capability.
        </p>
      </Panel>

      <Panel>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <SectionLabel style={{ margin: 0 }}>Catalog ({rows.length})</SectionLabel>
          <span style={{ flex: 1 }} />
          {!adding && <Button variant="primary" onClick={() => { setAdding(true); create.reset(); }}>New capability</Button>}
        </div>

        {isLoading && <Hint>loading capabilities…</Hint>}
        {isError && <span style={{ color: color.danger, fontSize: fs.sm }}>{(error as Error)?.message ?? "failed to load /api/capabilities"}</span>}

        {adding && (
          <div style={{ marginBottom: 10, padding: 12, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm }}>
            <CapabilityForm pending={create.isPending} error={create.error ? errorText(create.error) : null}
              onSubmit={(v) => create.mutate(v)} onCancel={() => { setAdding(false); create.reset(); }} />
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {rows.length === 0 && !adding && !isLoading && (
            <span style={{ color: color.text3, fontSize: fs.body }}>Nocapabilities yet.</span>
          )}
          {rows.map((c) => {
            // A builtin is not a `capability_defs` row, so it has no id to PATCH and no `passEnv` concept
            // at all (capabilities/registry.ts › BUILTIN_CAPABILITY_SUMMARIES carries neither field). The
            // editor is therefore WITHHELD rather than shown disabled: there is no stored value to edit
            // and no route that would accept one, so a disabled control would imply a setting exists.
            // The row says so in words instead — see the `env n/a` badge below.
            const editable = !c.builtin && !!c.id;
            const names = c.passEnv ?? [];
            const open = openPassEnv === c.slug;
            return (
              <div key={c.slug} style={{ background: color.inset, border: `1px solid ${open ? color.lineStrong : color.line}`, borderRadius: radius.sm }}>
                {/* flexWrap + the description's minWidth:0 keep each row inside the panel at phone width: a
                    nowrap ellipsised flex item defaults to `min-width: auto`, so it refuses to shrink below
                    its FULL text width and pushes the row (and the page) sideways instead of ellipsising. */}
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, padding: "8px 10px" }}>
                  <span style={{ fontSize: fs.body, color: color.text }}>{c.name}</span>
                  <span style={{ fontSize: fs.sm, color: color.text2 }}>{c.kind}</span>
                  {/* The title carries the one thing a reader might wonder about the missing env control
                      below — cheaper than a second badge saying "n/a" on every builtin row forever. */}
                  {c.builtin && (
                    <Badge tone="muted" data-testid={`capability-builtin-${c.slug}`}
                      title="A builtin isn't a catalog row, so it has no ambient-env allowlist to widen.">
                      builtin
                    </Badge>
                  )}
                  {c.requiresConnection && <Badge tone="muted">needs connection</Badge>}
                  {/* Amber, and present on the ROW rather than only inside the editor: a non-empty list
                      widens this capability's env isolation, so it has to be legible while scanning the
                      catalog, not just while editing the one row you already opened. */}
                  {editable && names.length > 0 && (
                    <Badge tone="attn" data-testid={`capability-passenv-badge-${c.slug}`}>
                      ambient env · {names.length}
                    </Badge>
                  )}
                  <span style={{ flex: 1, minWidth: 0, color: color.text3, fontSize: fs.sm, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.description}</span>
                  {editable && (
                    <Button variant={open ? "primary" : "default"} data-testid={`capability-passenv-toggle-${c.slug}`}
                      aria-expanded={open} title={`Edit which ambient env vars reach ${c.name}`}
                      onClick={() => setOpenPassEnv(open ? null : c.slug)}>
                      {open ? "Close env" : "Ambient env"}
                    </Button>
                  )}
                  {editable && (
                    <Button variant="danger" disabled={remove.isPending}
                      onClick={() => { if (window.confirm(`Delete capability "${c.name}"? Any Profile granting it will simply skip mounting it.`)) remove.mutate(c.id!); }}>
                      Delete
                    </Button>
                  )}
                </div>
                {open && editable && (
                  <PassEnvEditor capability={c} onSaved={invalidate} onClose={() => setOpenPassEnv(null)} />
                )}
              </div>
            );
          })}
        </div>
      </Panel>
    </div>
  );
}

/**
 * The per-capability `passEnv` editor — card fafae623's human-only escape hatch, surfaced (card
 * dec4959a) so it no longer needs a hand-written `PATCH /api/capabilities/:id`.
 *
 * ⛔ Scope is ONE field. `passEnv` is the only post-create-editable thing on a capability; every other
 * field is create-time-only, and there is no general edit route to grow this into.
 * ⛔ The list holds env var NAMES, never values — the copy says so twice, because the failure it
 * prevents is pasting a secret into a field readable by every session granted this capability.
 *
 * Row idiom matches SessionEnvEditor / RotationMarkersEditor above so the three list editors read as
 * one control. Removal is immediate, not staged, and Save uses its own mutation rather than the shared
 * config PATCH — this list is not part of the big form, and a dropped name is retyped in seconds.
 */
function PassEnvEditor({ capability, onSaved, onClose }: {
  capability: CapabilitySummary; onSaved: () => void; onClose: () => void;
}) {
  const stored = capability.passEnv ?? [];
  const [rows, setRows] = useState<string[]>(stored);
  const [preflight, setPreflight] = useState<string | null>(null);

  const save = useMutation({
    // Rendered inline below (`save.error`), so the global mutation alert would be a second copy of the
    // same sentence — see components/agentEditor.tsx's note on the inverse hazard.
    meta: { inlineError: true },
    mutationFn: (passEnv: string[]) => api.updateCapabilityPassEnv(capability.id!, passEnv),
    onSuccess: () => { onSaved(); onClose(); },
  });

  // What would actually be sent: blanks are unfinished rows, not entries. Trimmed because a trailing
  // space is invisible in the input and would otherwise fail the server's charset check with a message
  // that looks wrong ("'PROXY ' is not a valid env var name" over a field that reads `PROXY`).
  const trimmed = rows.map((r) => r.trim());
  const payload = trimmed.filter(Boolean);
  // Indexed over `trimmed`, NOT `payload` — the two diverge the moment any row is blank, and a set of
  // payload indexes read against a row index silently marks the wrong row.
  const dupes = duplicatePassEnvIndexes(trimmed);
  const rowErrors = trimmed.map((r) => passEnvEntryError(r));
  const blocked = rowErrors.some(Boolean);
  const dirty = payload.join("\u0000") !== stored.join("\u0000");

  const edit = (i: number, v: string) => {
    setRows(rows.map((r, j) => (j === i ? v : r)));
    setPreflight(null);
    save.reset();
  };
  const submit = () => {
    // The mirror runs here as a last pre-flight, not just per row: it is the only place the
    // whole-array rules (the count cap) are checked, and its message is the server's own wording.
    const v = validatePassEnv(payload);
    if (!v.ok) { setPreflight(v.error); return; }
    setPreflight(null);
    save.mutate(v.value);
  };

  return (
    <div data-testid={`capability-passenv-editor-${capability.slug}`}
      style={{ padding: "10px 10px 12px", borderTop: `1px solid ${color.line}`, display: "flex", flexDirection: "column", gap: 8 }}>
      <SectionLabel style={{ margin: 0 }}>Ambient env for {capability.name}</SectionLabel>
      {/* No `maxWidth` here, deliberately: the panel's own intro copy above spans its full width, and a
          narrower measure for these two reads as a ragged half-column beside full-width inputs. */}
      <Hint style={{ lineHeight: 1.5 }}>
        This capability launches with an isolated environment. Name any extra variables it needs — a proxy
        (<code>HTTPS_PROXY</code>), a private registry (<code>npm_config_registry</code>) — and Loom
        forwards each one&apos;s value from the daemon&apos;s own environment.
      </Hint>
      {/* Kept to two lines on purpose: this is the one sentence that must actually get read, and a
          seven-line block of amber is skipped exactly like a wall of grey. */}
      <Hint style={{ color: color.attnText, lineHeight: 1.5 }}>
        Names only, never values — type <code>HTTPS_PROXY</code>, not the URL. Every session granted this
        capability can read what you name here, so don&apos;t name a variable holding a secret.
      </Hint>

      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 2 }}>
        {rows.length === 0 ? (
          <span style={{ fontSize: fs.sm, color: color.text3, padding: "2px 0" }}>
            No extra variables — this capability launches with the base allowlist only.
          </span>
        ) : (
          rows.map((r, i) => {
            const err = rowErrors[i];
            const dupe = dupes.has(i);
            return (
              <div key={i} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                {/* nowrap, unlike the sibling list editors above: those wrap a THREE-field row where a
                    reflow still reads correctly, but this row is one input plus its own ✕. Allowed to
                    wrap at phone width the ✕ orphans onto its own line under the field, and with several
                    rows open it stops being obvious which input each stray ✕ belongs to. */}
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "nowrap" }}>
                  <Input placeholder="HTTPS_PROXY" value={r} spellCheck={false} autoComplete="off"
                    data-testid={`passenv-name-${capability.slug}-${i}`}
                    aria-label={`Ambient env var ${i + 1} name`}
                    aria-invalid={err ? true : undefined}
                    onChange={(e) => edit(i, e.target.value)}
                    style={{ flex: 1, minWidth: 0, ...(err ? { borderColor: color.danger } : null) }} />
                  <Button variant="ghost" data-testid={`passenv-remove-${capability.slug}-${i}`}
                    title="Remove this variable" aria-label={`Remove ambient env var ${i + 1}`}
                    onClick={() => { setRows(rows.filter((_, j) => j !== i)); setPreflight(null); save.reset(); }}
                    style={{ padding: "4px 9px" }}>✕</Button>
                </div>
                {err && (
                  <span data-testid={`passenv-error-${capability.slug}-${i}`} role="alert"
                    style={{ fontSize: fs.sm, color: color.danger, lineHeight: 1.4 }}>{err}</span>
                )}
                {/* Not an error: the daemon ACCEPTS a repeat and silently collapses it. Said out loud so a
                    row doesn't just disappear on save with nothing having explained why. */}
                {!err && dupe && (
                  <span data-testid={`passenv-dupe-${capability.slug}-${i}`}
                    style={{ fontSize: fs.sm, color: color.text3, lineHeight: 1.4 }}>
                    Already listed above — saving keeps one copy.
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
        <Button data-testid={`passenv-add-${capability.slug}`} disabled={rows.length >= PASS_ENV_MAX_KEYS}
          title={rows.length >= PASS_ENV_MAX_KEYS ? `At most ${PASS_ENV_MAX_KEYS} variables` : undefined}
          onClick={() => { setRows([...rows, ""]); setPreflight(null); save.reset(); }}>＋ Add variable</Button>
        <span style={{ flex: 1 }} />
        <Button data-testid={`passenv-cancel-${capability.slug}`} variant="ghost"
          onClick={() => { setRows(stored); setPreflight(null); save.reset(); onClose(); }}>Cancel</Button>
        <Button variant="primary" data-testid={`passenv-save-${capability.slug}`}
          disabled={blocked || !dirty || save.isPending} onClick={submit}>
          {save.isPending ? "Saving…" : "Save ambient env"}
        </Button>
      </div>

      {/* The server is authoritative: its own `{ error }` text is shown verbatim, never re-worded, so a
          rule the mirror above has drifted from still reads correctly. */}
      {(preflight || save.error) && (
        <span data-testid={`passenv-save-error-${capability.slug}`} role="alert"
          style={{ fontSize: fs.sm, color: color.danger, lineHeight: 1.5 }}>
          {preflight ?? errorText(save.error)}
        </span>
      )}
    </div>
  );
}

function CapabilityForm({ pending, error, onSubmit, onCancel }: {
  pending: boolean; error: string | null;
  onSubmit: (v: Parameters<typeof api.createCapability>[0]) => void;
  onCancel: () => void;
}) {
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<CapabilityProvisionKind>("bundled");
  const [toolAllowlistText, setToolAllowlistText] = useState("");
  const [wantsScratchDir, setWantsScratchDir] = useState(false);
  const [requiresConnection, setRequiresConnection] = useState(false);
  const [secretEnvVar, setSecretEnvVar] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);

  // node-package fields
  const [pkg, setPkg] = useState("");
  const [binRelativeToPackageJson, setBinRelativeToPackageJson] = useState("");
  // python-venv fields
  const [packagesText, setPackagesText] = useState("");
  const [venvBinary, setVenvBinary] = useState("");
  const [probeImport, setProbeImport] = useState("");
  // bundled / command fields (same shape)
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");

  const splitLines = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

  const submit = () => {
    setLocalErr(null);
    if (!slug.trim() || !name.trim()) { setLocalErr("Slug and name are required."); return; }
    let provision: unknown;
    if (kind === "node-package") {
      if (!pkg.trim() || !binRelativeToPackageJson.trim()) { setLocalErr("Package and bin path are required for node-package."); return; }
      provision = { package: pkg.trim(), binRelativeToPackageJson: binRelativeToPackageJson.trim() };
    } else if (kind === "python-venv") {
      const packages = splitLines(packagesText);
      if (packages.length === 0 || !venvBinary.trim()) { setLocalErr("At least one package and a binary name are required for python-venv."); return; }
      provision = { packages, binary: venvBinary.trim(), probeImport: probeImport.trim() || undefined };
    } else {
      if (!command.trim()) { setLocalErr("Command is required."); return; }
      provision = { command: command.trim(), args: argsText.trim() ? splitLines(argsText) : undefined };
    }
    if (requiresConnection && !secretEnvVar.trim()) { setLocalErr("Secret env var is required when 'requires connection' is checked."); return; }
    onSubmit({
      slug: slug.trim(), name: name.trim(), description: description.trim(), transport: "stdio", kind,
      provision, toolAllowlist: splitLines(toolAllowlistText), wantsScratchDir, requiresConnection,
      secretEnvVar: requiresConnection ? secretEnvVar.trim() : undefined,
    });
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Slug</span>
        <Input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="e.g. gh-mcp" spellCheck={false} />
        <Hint>lowercase kebab-case — the id a Profile's capability grant references</Hint>
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Name</span>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. GitHub MCP" />
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Description</span>
        <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="shown in the Profile editor's capability picker" />
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Provision kind</span>
        <Select value={kind} onChange={(e) => setKind(e.target.value as CapabilityProvisionKind)}>
          {CAPABILITY_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
        </Select>
      </label>

      {kind === "node-package" && (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Package</span>
            <Input value={pkg} onChange={(e) => setPkg(e.target.value)} placeholder="e.g. @playwright/mcp" spellCheck={false} />
            <Hint>an already-installed daemon dependency, resolved via require.resolve</Hint>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Bin path (relative to package.json)</span>
            <Input value={binRelativeToPackageJson} onChange={(e) => setBinRelativeToPackageJson(e.target.value)} placeholder="e.g. cli.js" spellCheck={false} />
          </label>
        </>
      )}

      {kind === "python-venv" && (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>PyPI packages</span>
            <Input value={packagesText} onChange={(e) => setPackagesText(e.target.value)} placeholder="comma-separated, e.g. markitdown[all]" spellCheck={false} />
            <Hint>installed into Loom's shared managed venv on first use</Hint>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Binary</span>
            <Input value={venvBinary} onChange={(e) => setVenvBinary(e.target.value)} placeholder="the venv console-script name" spellCheck={false} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Probe import <span style={{ fontWeight: 400, color: color.text3 }}>(optional)</span></span>
            <Input value={probeImport} onChange={(e) => setProbeImport(e.target.value)} spellCheck={false} />
          </label>
        </>
      )}

      {(kind === "bundled" || kind === "command") && (
        <>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Command</span>
            <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder={kind === "command" ? "e.g. my-mcp-server, or an absolute path" : "an absolute path Loom ships"} spellCheck={false} />
            {kind === "command" && <Hint>resolved to an absolute path on save (searches PATH for a bare name) — the save fails if it can't be resolved</Hint>}
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={fieldLabel}>Args <span style={{ fontWeight: 400, color: color.text3 }}>(optional, comma-separated)</span></span>
            <Input value={argsText} onChange={(e) => setArgsText(e.target.value)} spellCheck={false} />
          </label>
          {kind === "command" && (
            <div style={{ padding: 10, background: color.surface, border: `1px solid ${color.attn}`, borderRadius: radius.sm, display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ ...fieldLabel, color: color.attnText }}>This launches a host process you control</span>
              <span style={{ fontWeight: 400, color: color.text3, fontSize: fs.sm, lineHeight: 1.5 }}>
                A session granted this capability spawns the command above directly (no shell — args are
                passed as an argv array, never a shell string). Loom trusts it because you typed it: the same
                model as the project Gate Command. Only add a command you'd run yourself.
              </span>
            </div>
          )}
          <div style={{ padding: 10, background: color.surface, border: `1px solid ${color.attn}`, borderRadius: radius.sm, display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ ...fieldLabel, color: color.attnText }}>No automatic .env protection here</span>
            <span style={{ fontWeight: 400, color: color.text3, fontSize: fs.sm, lineHeight: 1.5 }}>
              Loom's built-in protection against a tool reading secrets out of a project's own .env files
              applies only to the one capability Loom ships with it already in place. A row you add here —
              including one that launches shadcn, or any other tool that auto-loads .env files — runs
              without that protection.
            </span>
          </div>
        </>
      )}

      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={fieldLabel}>Tool allowlist <span style={{ fontWeight: 400, color: color.text3 }}>(comma-separated MCP tool names)</span></span>
        <Input value={toolAllowlistText} onChange={(e) => setToolAllowlistText(e.target.value)} placeholder="e.g. mcp__gh-mcp__list_issues" spellCheck={false} />
      </label>

      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: fs.body, color: color.text }}>
        <input type="checkbox" checked={wantsScratchDir} onChange={(e) => setWantsScratchDir(e.target.checked)} />
        Wants a scratch dir (passed --output-dir at spawn time)
      </label>

      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: fs.body, color: color.text }}>
        <input type="checkbox" checked={requiresConnection} onChange={(e) => setRequiresConnection(e.target.checked)} />
        Requires a bound connection (credential injected into the server's env)
      </label>
      {requiresConnection && (
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={fieldLabel}>Secret env var</span>
          <Input value={secretEnvVar} onChange={(e) => setSecretEnvVar(e.target.value)} placeholder="e.g. GITHUB_TOKEN" spellCheck={false} />
        </label>
      )}

      {(localErr || error) && <div style={{ fontSize: fs.sm, color: color.danger }}>{localErr ?? error}</div>}

      <div style={{ display: "flex", gap: 8 }}>
        <Button variant="primary" onClick={submit} disabled={pending}>{pending ? "Saving…" : "Create capability"}</Button>
        <Button variant="ghost" onClick={onCancel} disabled={pending}>Cancel</Button>
      </div>
    </div>
  );
}

// --- small presentational helpers ---------------------------------------------------------------

/**
 * The rotation-marker row list (card 2830748c). Row idiom deliberately mirrors Projects.tsx's registered-repos
 * editor — Input row + a ghost remove, one "add" button — so the two list editors read as one control, not two.
 * State is lifted: this component only edits the array; the Save/dirty/weakening logic lives with the rest of
 * the project-config form in ConfigEditor, which is what actually PATCHes it.
 *
 * The remove control is the whole point of the panel, so it is a real per-row button with its own accessible
 * name, not a hover-revealed affordance — a destructive-but-intended action should not be something you have
 * to discover.
 */
function RotationMarkersEditor({ markers, set, effectiveCount }:
  { markers: RotationMarker[]; set: (m: RotationMarker[]) => void; effectiveCount: number }) {
  const edit = (i: number, patch: Partial<RotationMarker>) =>
    set(markers.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const remove = (i: number) => set(markers.filter((_, j) => j !== i));
  const add = () => set([...markers, { token: "" }]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
      {markers.length === 0 ? (
        <span style={{ fontSize: fs.sm, color: color.text3, padding: "2px 0" }}>
          No protected markers — this seat's resume doc is unchecked.
        </span>
      ) : (
        markers.map((m, i) => (
          <div key={i} style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <Input placeholder="token — matched as an exact substring" value={m.token}
              onChange={(e) => edit(i, { token: e.target.value })} spellCheck={false}
              aria-label={`Marker ${i + 1} token`} style={{ flex: "2 1 220px", minWidth: 0 }} />
            <Input placeholder="note (optional, for readers — never checked)" value={m.note ?? ""}
              onChange={(e) => edit(i, { note: e.target.value })}
              aria-label={`Marker ${i + 1} note`} style={{ flex: "3 1 220px", minWidth: 0 }} />
            <label style={{ display: "flex", alignItems: "center", gap: 5, whiteSpace: "nowrap",
              fontSize: fs.sm, color: m.caseSensitive ? color.text : color.text3 }}>
              <input type="checkbox" checked={m.caseSensitive ?? false}
                onChange={(e) => edit(i, { caseSensitive: e.target.checked })}
                aria-label={`Marker ${i + 1} case-sensitive`} />
              case-sensitive
            </label>
            <Button variant="ghost" title="Remove this marker" aria-label={`Remove marker ${i + 1}`}
              onClick={() => remove(i)} style={{ padding: "4px 9px" }}>✕</Button>
          </div>
        ))
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 2 }}>
        <Button onClick={add}>＋ Add marker</Button>
        <Hint>{effHint(`${effectiveCount} marker(s)`)}</Hint>
      </div>
    </div>
  );
}

/**
 * One row of the sessionEnv editor — a WRITE-ONLY view of a project's session env map (card 32b23f0f).
 *
 * `value` ALWAYS starts "" for a stored entry: DoD-2 forbids ever rendering a stored value, because this
 * map holds live secrets (a service-account private key today). ⇒ BLANK IS THE NORMAL STATE OF EVERY
 * UNTOUCHED ROW, which is exactly why this editor must NOT reuse the blank-means-delete convention the
 * modeled scalar fields use — that would wipe the whole map on a render-then-save round-trip. Deleting is
 * `removed`, a separate explicit intent. See buildOverride's own sessionEnv block for the wire protocol.
 */
/** A POSIX-shaped environment variable name — the shape half of `envNameRefusal` below. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Why this panel cannot manage `name`, or null if it can. ONE predicate for BOTH ways a name fails,
 * because both land identically — as a secret silently lost with an HTTP 200 and a success in the UI.
 *
 * @decision 32b23f0f — refuse a name this panel can neither ADDRESS nor STORE, never just one of the two.
 *
 * `unsetConfigPath` splits on ".", so a dotted key can never be deleted — a rename of one orphans the old
 * secret, still delivered to every spawn. And `z.record` builds its output by plain assignment, so
 * `__proto__` never becomes an own property and the server drops it: a rename onto that name unsets the
 * old key and stores nothing at all. Nothing else in the stack validates these names.
 */
function envNameRefusal(name: string): string | null {
  if (!ENV_NAME_RE.test(name)) return "must be letters, digits and _, not starting with a digit";
  // Verified against the real validator: of 11 prototype-family names, this is the ONLY one dropped —
  // `constructor`, `prototype`, `hasOwnProperty`, `toString`, `valueOf`, `isPrototypeOf`,
  // `propertyIsEnumerable`, `__defineGetter__` and `_proto_` all persist correctly as own keys, so this
  // is deliberately a single name and not a prototype-name blocklist.
  if (name === "__proto__") return "is silently dropped by the config store, so it can never be saved";
  return null;
}
const envNameIsManageable = (name: string): boolean => envNameRefusal(name) === null;

/**
 * Is this row RENAMING its stored key?
 *
 * @decision 32b23f0f — compare `r.name === r.storedName` BEFORE trimming: an untouched row is NEVER a
 * rename, whatever trimming does to its name.
 *
 * Comparing a trimmed name against an untrimmed stored one made a row seeded from `" API_KEY "` read as
 * renamed on mount, which emitted an unset of the real key with nothing written — a pure deletion of a
 * live secret.
 */
function isSessionEnvRenamed(r: SessionEnvRow): boolean {
  if (r.storedName === null) return false; // a brand-new row renames nothing
  if (r.name === r.storedName) return false;
  return r.name.trim() !== r.storedName;
}

/** Nothing staged on this row: byte-identical name (pre-trim) and no value typed. */
function isSessionEnvUntouched(r: SessionEnvRow): boolean {
  return r.storedName !== null && r.name === r.storedName && r.value === "";
}

interface SessionEnvRow {
  /** The key as PERSISTED — the identity used for `unset` dot-paths. null for a brand-new row. */
  storedName: string | null;
  /** Character length of the persisted value; the ONLY thing derived from it. null for a new row. */
  storedLength: number | null;
  name: string;
  /** What the human typed. "" ⇒ leave the stored value alone — never "delete it". */
  value: string;
  /** Staged removal, reversible until Save. Only ever set on a row that has a storedName. */
  removed: boolean;
}

/**
 * Seed rows from the stored map's KEY NAMES and value LENGTHS only — never the values themselves.
 *
 * @decision 32b23f0f — the indicator is an EXACT length: ⛔ never add a hash/digest of a stored value
 * (a prefix is an offline verification oracle) and ⛔ never bucket the length (that hides a truncated
 * paste, the one failure it exists to catch).
 */
function seedSessionEnvRows(stored: Record<string, string> | undefined): SessionEnvRow[] {
  return Object.entries(stored ?? {}).map(([name, value]) => ({
    storedName: name, storedLength: value.length, name, value: "", removed: false,
  }));
}

/**
 * The sessionEnv row list. Row idiom mirrors RotationMarkersEditor above (Input row + a ghost remove, one
 * "add" button) so the list editors read as one control. State is lifted: this only edits the array;
 * Save/dirty/blocking-error logic lives with the rest of the form in ConfigEditor.
 *
 * Removal is STAGED rather than immediate — the row stays visible, struck through and labelled, with an
 * Undo — so it is deliberate and distinguishable from leaving a row alone (DoD-4) at the UI layer, the
 * same way the `unset` dot-path makes it distinguishable at the wire layer.
 */
function SessionEnvEditor({ rows, set }: { rows: SessionEnvRow[]; set: (r: SessionEnvRow[]) => void }) {
  const edit = (i: number, patch: Partial<SessionEnvRow>) =>
    set(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  // A STORED row stages its removal. A brand-new row has nothing persisted to unset, so its ✕ drops the
  // row outright — staging one would show a "will be removed" promise about a key that never existed.
  const removeOrStage = (i: number) => {
    const r = rows[i] as SessionEnvRow;
    if (r.storedName === null) set(rows.filter((_, j) => j !== i));
    else edit(i, { removed: true });
  };
  const add = () => set([...rows, { storedName: null, storedLength: null, name: "", value: "", removed: false }]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
      {rows.length === 0 ? (
        <span style={{ fontSize: fs.sm, color: color.text3, padding: "2px 0" }}>
          No session environment variables — sessions spawn with the inherited environment only.
        </span>
      ) : (
        rows.map((r, i) => {
          const id = r.storedName ?? `new-${i}`;
          if (r.removed) {
            return (
              <div key={id} data-testid={`senv-row-${id}`} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "4px 0" }}>
                <span style={{ fontFamily: font.mono, fontSize: fs.body, color: color.text3, textDecoration: "line-through" }}>
                  {r.storedName}
                </span>
                <span data-testid={`senv-staged-${id}`} style={{ fontSize: fs.sm, color: color.danger }}>
                  will be removed on Save
                </span>
                <Button variant="ghost" data-testid={`senv-undo-${id}`} aria-label={`Undo removing ${r.storedName}`}
                  onClick={() => edit(i, { removed: false })} style={{ padding: "4px 9px" }}>Undo</Button>
              </div>
            );
          }
          return (
            <div key={id} data-testid={`senv-row-${id}`} style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <Input placeholder="NAME" value={r.name} spellCheck={false}
                onChange={(e) => edit(i, { name: e.target.value })}
                data-testid={`senv-name-${id}`} aria-label={`Env var ${id} name`}
                style={{ flex: "2 1 200px", minWidth: 0 }} />
              {/* type="password" — the value the human is typing RIGHT NOW is necessarily in the input,
                  so mask it: DoD-2's "must not land in a screenshot" applies to the entry field too. */}
              <Input type="password" autoComplete="off" spellCheck={false} value={r.value}
                placeholder={r.storedName !== null ? "blank = keep stored value" : "value"}
                onChange={(e) => edit(i, { value: e.target.value })}
                data-testid={`senv-value-${id}`} aria-label={`Env var ${id} value`}
                style={{ flex: "3 1 220px", minWidth: 0 }} />
              {/* Fixed width + right-aligned: the indicator's text length varies per row ("2377 chars"
                  vs "40 chars" vs "new"), and letting it size to content drags each row's inputs to a
                  different x — a visibly ragged column down the list. */}
              <span data-testid={`senv-indicator-${id}`} style={{ fontSize: fs.sm, color: color.text3, whiteSpace: "nowrap", minWidth: 104, textAlign: "right" }}>
                {r.storedName !== null ? `set · ${r.storedLength} chars` : "new"}
              </span>
              <Button variant="ghost" data-testid={`senv-remove-${id}`}
                title={r.storedName !== null ? "Remove this variable on Save" : "Discard this row"}
                aria-label={r.storedName !== null ? `Remove ${r.storedName}` : `Discard new entry ${i + 1}`}
                onClick={() => removeOrStage(i)} style={{ padding: "4px 9px" }}>✕</Button>
            </div>
          );
        })
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 2 }}>
        <Button onClick={add} data-testid="senv-add">＋ Add variable</Button>
      </div>
    </div>
  );
}

/**
 * The two Default Harness selects — which vendor CLI an unpinned spawn takes, and which roles that
 * covers — shared verbatim by the platform and per-project panels so the two layers can never drift in
 * wording or in which scopes they offer. `effective` is resolved through BOTH layers (a project reading
 * only its own override would claim "claude" while the platform default said codex); `inherited` is what
 * blanking the field actually reverts to at this layer, which is a different value on each.
 */
function DefaultHarnessFields({ value, scope, setValue, setScope, effective, inherited }: {
  value: DefaultValue;
  scope: ScopeValue;
  setValue: (v: DefaultValue) => void;
  setScope: (v: ScopeValue) => void;
  effective: { default: Harness; scope: "workers" | "fleet" };
  inherited: { default: Harness; scope: "workers" | "fleet" };
}) {
  return (
    <div className="loom-field-grid loom-field-grid-2">
      <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        <span style={fieldLabel}>Vendor CLI</span>
        <Select value={value} onChange={(e) => setValue(e.target.value as DefaultValue)}>
          <option value="">inherit ({HARNESS_TITLE[inherited.default]})</option>
          <option value="claude">{HARNESS_TITLE.claude}</option>
          <option value="codex">{HARNESS_TITLE.codex}</option>
        </Select>
        <Hint>{effHint(HARNESS_TITLE[effective.default])}</Hint>
        <Hint>
          Which vendor CLI a spawn takes when its Profile pins none. A Profile&apos;s own harness always
          wins over this, and a session already running keeps the harness pinned on its row.
        </Hint>
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        <span style={fieldLabel}>Roles covered</span>
        <Select value={scope} onChange={(e) => setScope(e.target.value as ScopeValue)}>
          <option value="">inherit ({inherited.scope})</option>
          <option value="workers">workers</option>
          {/* Rendered DISABLED rather than hidden: an absent option reads as a UI that forgot it, and the
              owner would have no way to learn the fleet-wide switch exists but is gated. */}
          <option value="fleet" disabled={!fleetScopeAvailable}>
            fleet{fleetScopeAvailable ? "" : " — not available yet"}
          </option>
        </Select>
        <Hint>affects: <span style={{ color: color.text }}>{rolesAffected(scope, inherited.scope)}</span></Hint>
        {!fleetScopeAvailable && <Hint>{FLEET_SCOPE_DISABLED_REASON}</Hint>}
      </label>
    </div>
  );
}

function Field({ children, hint }: { children: ReactNode; hint?: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {children}
      {hint && <Hint>{hint}</Hint>}
    </div>
  );
}
function Hint({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <span style={{ color: color.text3, fontSize: fs.sm, ...style }}>{children}</span>;
}
function effHint(v: unknown): string {
  return `effective: ${String(v)}`;
}

// `effective` = the current resolved value (shown as the "effective:" hint); `def` = the platform
// default (shown in the "inherit (…)" placeholder, i.e. what blanking the field reverts to).
function NumField({ label, value, set, effective, def, note }:
  { label: string; value: string; set: (v: string) => void; effective: number; def: number; note?: string }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={fieldLabel}>{label}</span>
      <Input value={value} onChange={(e) => set(e.target.value)} inputMode="decimal" placeholder={`inherit (${def})`} />
      <Hint>{effHint(effective)}</Hint>
      {note && <Hint>{note}</Hint>}
    </label>
  );
}

// Unit-aware sibling of NumField for a CANONICAL-MS value. The form shows a human unit (s/m/h); the
// stored value is always ms. `effectiveMs`/`defMs` are ms and rendered in `unit` (÷ the unit's ms).
// Blank → inherit (the field is omitted from the override → falls back to the platform default).
//
// `bounds` (optional, canonical ms — pass the field's ORCHESTRATION_TIMEOUT_MS_BOUNDS entry) turns on the
// unit-translated range hint + inline out-of-range error. Every caller that passes it must ALSO gate its
// Save on `msRangeError` for the same field, so an out-of-range value never reaches the server and comes
// back quoting the raw ms bound. Omitting it leaves the field exactly as it was (card 48365fda).
function MsField({ label, value, set, effectiveMs, defMs, unit, note, bounds }:
  { label: string; value: string; set: (v: string) => void; effectiveMs: number; defMs: number; unit: Unit; note?: string; bounds?: MsBounds }) {
  const div = UNIT_MS[unit];
  const err = msRangeError(value, unit, bounds);
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={fieldLabel}>{label}</span>
      <Input value={value} onChange={(e) => set(e.target.value)} inputMode="decimal" placeholder={`inherit (${defMs / div}${unit})`}
        aria-invalid={err ? true : undefined}
        style={err ? { borderColor: color.danger } : undefined} />
      <Hint>{effHint(`${effectiveMs / div}${unit}`)}</Hint>
      {bounds && <Hint>{msRangeHint(bounds, unit)}</Hint>}
      {err && <span role="alert" style={{ color: color.danger, fontSize: fs.sm }}>{err}</span>}
      {note && <Hint>{note}</Hint>}
    </label>
  );
}

// `def` = the platform default shown in the "— inherit (…)" option (the revert target), NOT the
// current override-effective value.
function TriSelect({ value, set, def }:
  { value: TriState; set: (v: TriState) => void; def: boolean }) {
  return (
    <Select value={value} onChange={(e) => set(e.target.value as TriState)}>
      <option value="inherit">— inherit ({String(def)})</option>
      <option value="true">true</option>
      <option value="false">false</option>
    </Select>
  );
}

// --- override <-> form-state helpers ------------------------------------------------------------

type TriState = "inherit" | "true" | "false";
function triStr(v: boolean | undefined): TriState {
  return v === undefined ? "inherit" : v ? "true" : "false";
}
function numStr(v: number | undefined): string {
  return v === undefined ? "" : String(v);
}
// Set/clear a numeric orchestration key from a form string. Blank → delete locally AND record its
// dot-path on `unset` (card 546034fa: the PATCH now MERGES, so a merely-omitted key is left alone, not
// cleared — `unset` is what actually deletes it server-side). A non-numeric entry is passed through as
// NaN (→ null over JSON) so the strict-zod PATCH rejects it with a readable error — the demonstrable
// invalid-value path.
function applyNum(orch: Partial<OrchestrationConfig>, key: keyof OrchestrationConfig, s: string, unset: string[]): void {
  if (s.trim() === "") { delete (orch as Record<string, unknown>)[key]; unset.push(`orchestration.${String(key)}`); }
  else (orch as Record<string, unknown>)[key] = Number(s);
}
// Generic sibling of applyNum for a non-OrchestrationConfig numeric group (e.g. MemoryConfig) — same
// blank→delete+unset / non-numeric→NaN passthrough semantics, just not narrowed to one specific config
// shape. `prefix` is the group's own dot-path root (e.g. "memory").
function applyNumField<T extends Record<string, unknown>>(obj: T, key: keyof T, s: string, unset: string[], prefix: string): void {
  if (s.trim() === "") { delete obj[key]; unset.push(`${prefix}.${String(key)}`); }
  else (obj as Record<string, unknown>)[key as string] = Number(s);
}

// --- ms <-> human-unit helpers ------------------------------------------------------------------
//
// The pure conversion/bound-translation half lives in ../lib/msUnits.ts (extracted by card 0a5d61c9 so it
// can be unit-tested; see test/ms-units.mjs). Only this config-shaped setter stays here.

// Set/clear a canonical-ms orchestration key from a form string in `unit`. Blank -> delete + record its
// dot-path on `unset` (inherit the default -- see applyNum's own note on why `unset` is now required). A
// non-numeric entry passes through as NaN (-> null over JSON) so the strict-zod PATCH rejects it with a
// readable error -- the demonstrable invalid-value path (mirrors applyNum).
function applyMs(orch: Partial<OrchestrationConfig>, key: keyof OrchestrationConfig, s: string, unit: Unit, unset: string[]): void {
  if (s.trim() === "") { delete (orch as Record<string, unknown>)[key]; unset.push(`orchestration.${String(key)}`); }
  else (orch as Record<string, unknown>)[key] = msFromUnit(s, unit);
}
