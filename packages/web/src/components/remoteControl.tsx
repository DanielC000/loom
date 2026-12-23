// Remote Control's decision chain (card 3345bc27, owner pick C): agent, project and the owner's own Claude
// settings in order, with the level that decides marked. One component for both places that set it: project
// Settings (the page's own Save) and the agent editor (its own Save, see agentEditor.tsx).
import { useEffect, useRef, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { harnessDefaultForRole, resolveHarnessConfig, type Agent, type ProjectConfigOverride, type RemoteControlSetting, type SessionRole } from "@loom/shared";
import { api } from "../lib/api";
import { errorText } from "../lib/loopbackCredential";
import { codexReach, resolveChain, SETTING_WORD, USER_WORD, type ChainLevel, type CodexReach } from "../lib/remoteControl";
import { SectionLabel, Segmented } from "./ui";

const ITEMS: { key: RemoteControlSetting; label: string }[] =
  (["inherit", "on", "off"] as const).map((key) => ({ key, label: SETTING_WORD[key] }));
/** Where the agent editor's "Project Settings" link lands. */
const PANEL_HASH = "remote-control";

const useRemoteControlView = (projectId: string) =>
  useQuery({ queryKey: ["remoteControl", projectId], queryFn: ({ signal }) => api.remoteControl(projectId, signal) });
const useProfiles = () => useQuery({ queryKey: ["profiles"], queryFn: ({ signal }) => api.profiles(signal) });

/** Resolves an agent to how far Codex reaches it, through the same profile > project > platform order a spawn uses. */
function useCodexReach(config: ProjectConfigOverride | undefined) {
  const profiles = useProfiles();
  const platform = useQuery({ queryKey: ["platformConfig"], queryFn: ({ signal }) => api.getPlatformConfig(signal) });
  const harness = resolveHarnessConfig(config, platform.data?.override);
  const forRole = (role: SessionRole | undefined) => harnessDefaultForRole(harness, role);
  return {
    workersDefaultToCodex: forRole("worker") === "codex",
    reachOf: (profileId: string | null | undefined): CodexReach => {
      const profile = profiles.data?.find((p) => p.id === profileId);
      return codexReach(profile, forRole(profile?.role ?? undefined));
    },
  };
}

interface Row { level: ChainLevel; who: string; control: ReactNode }

function Chain({ rows, outcome, pendingSave, codex, note, error, testId }: {
  rows: Row[];
  outcome: ReturnType<typeof resolveChain>;
  pendingSave: boolean;
  codex: CodexReach;
  /** A page-specific line about Codex. */
  note?: ReactNode;
  error: Error | null;
  testId: string;
}) {
  // A codex-pinned agent has no level "in effect": nothing here reaches its sessions.
  const winner = codex === "pinned" ? -1 : rows.findIndex((r) => r.level === outcome?.level);
  return (
    <div className="loom-rc" data-testid={testId}>
      <p>
        Remote Control mirrors a session's conversation and repo diff to claude.ai. You can read along there or
        in the Claude mobile app, and send messages into the session.
      </p>
      <ul className="loom-rc-chain">
        {rows.map((r, i) => {
          const state = winner < 0 ? undefined : i === winner ? "win" : i > winner ? "lost" : undefined;
          return (
            <li key={r.level} data-state={state} data-testid={`${testId}-${r.level}`}>
              <span className="loom-rc-who">{r.who}</span>
              <span className="loom-rc-ctl">{r.control}</span>
              <span className="loom-rc-mark">
                {state === "win" ? (outcome?.value === "on" ? "In effect (requested)" : "In effect") : state === "lost" ? "Overridden" : ""}
              </span>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="loom-rc-error">Could not read the other levels: {errorText(error)}</p>}
      <p role="status" data-testid={`${testId}-result`}>
        {codex === "pinned" ? (
          <span className="loom-rc-warn">No effect: this agent's profile runs Codex CLI, which has no Remote Control. The setting is kept for when the profile runs Claude Code.</span>
        ) : (
          <>
            Reading from the top, the first level that is set decides.{" "}
            {pendingSave ? <span className="loom-rc-warn">After you save: </span> : "Result: "}
            <strong>{outcome?.text ?? (error ? "unknown" : "reading…")}</strong>
          </>
        )}
      </p>
      {codex !== "pinned" && outcome?.value === "unknown" && (
        <p>Your user-level Claude settings don't say on or off, so Loom can't tell which one new sessions get.</p>
      )}
      {codex !== "pinned" && outcome && outcome.value !== "off" && (
        <p>
          On is a request, not a guarantee. Claude Code can still keep it off: when the repo's own .claude
          settings turn it off, when you aren't signed in to claude.ai, or when your organization blocks it.
        </p>
      )}
      <p>
        <strong>Privacy:</strong> when it is on, the conversation and repo diff leave this machine, and the
        transcript is stored on Anthropic's servers under your Claude account.
      </p>
      <p>
        Applies to new Claude Code sessions. A recycled session counts as new and picks up the change; a running,
        resumed or forked session keeps the value it started with.
      </p>
      {note && <p>{note}</p>}
    </div>
  );
}

const userRow = (user: keyof typeof USER_WORD | undefined, failed: boolean): Row => ({
  level: "user", who: "Your Claude settings",
  control: <span className="loom-rc-val">{user ? USER_WORD[user] : failed ? "Not available" : "Reading…"}</span>,
});

/** The project Settings panel body. `value` is the form's draft; the page's Save writes it. */
export function ProjectRemoteControl({ projectId, config, value, onChange, dirty }: {
  projectId: string; config: ProjectConfigOverride; value: RemoteControlSetting;
  onChange: (v: RemoteControlSetting) => void; dirty: boolean;
}) {
  const view = useRemoteControlView(projectId);
  const agents = useQuery({ queryKey: ["agents", projectId], queryFn: ({ signal }) => api.agents(projectId, signal) });
  const { workersDefaultToCodex, reachOf } = useCodexReach(config);
  const data = view.data;
  const overrides = data?.agentOverrides ?? [];
  const total = agents.data?.length;

  // The agent editor's "Project Settings" link names this panel; it sits far down a long page.
  const ref = useRef<HTMLDivElement>(null);
  const { hash, key } = useLocation();
  useEffect(() => { if (hash === `#${PANEL_HASH}`) ref.current?.scrollIntoView({ block: "center" }); }, [hash, key]);

  const agentsCell = !data ? (view.isError ? "Not available" : "Reading…")
    : overrides.length === 0 ? (total === 0 ? "This project has no agents yet" : "No agent sets its own value")
    : (
      <>
        {total === undefined ? overrides.length : `${overrides.length} of ${total}`}{" "}
        {overrides.length === 1 ? "sets its own value: " : "set their own value: "}
        {overrides.map((o, i) => {
          const pinned = reachOf(agents.data?.find((a) => a.id === o.agentId)?.profileId) === "pinned";
          return (
            <span key={o.agentId}>
              {i > 0 && ", "}
              <Link className="loom-rc-link" to={`/agents?agent=${encodeURIComponent(o.agentId)}`}
                data-testid={`remote-control-override-${o.agentId}`}>
                {o.agentName} ({SETTING_WORD[o.setting]}{pinned ? ", no effect on Codex" : ""})
              </Link>
            </span>
          );
        })}
      </>
    );
  return (
    <div ref={ref}>
      <SectionLabel>Remote Control</SectionLabel>
      <Chain testId="remote-control-project" codex="none" pendingSave={dirty} error={view.error as Error | null}
        outcome={resolveChain({ project: value, user: data?.userSetting })}
        note={workersDefaultToCodex
          ? <span className="loom-rc-warn">New workers in this project default to Codex CLI, which has no Remote Control. This setting does nothing for them.</span>
          : "Codex sessions have no Remote Control, so this setting does nothing for them."}
        rows={[
          { level: "agent", who: "Agents", control: agentsCell },
          { level: "project", who: "This project", control: (
            <Segmented ariaLabel="Remote Control for this project" value={value} onChange={onChange} items={ITEMS} />
          ) },
          userRow(data?.userSetting, view.isError),
        ]} />
    </div>
  );
}

/** The agent editor's section body. `onLeave` runs before the Project Settings link navigates; `false` holds it. */
export function AgentRemoteControl({ agent, value, onChange, dirty, onLeave }: {
  agent: Agent; value: RemoteControlSetting; onChange: (v: RemoteControlSetting) => void; dirty: boolean;
  onLeave: () => boolean;
}) {
  const view = useRemoteControlView(agent.projectId);
  const projects = useQuery({ queryKey: ["projects"], queryFn: ({ signal }) => api.projects(signal) });
  const project = projects.data?.find((p) => p.id === agent.projectId);
  const { reachOf } = useCodexReach(project?.config);
  const codex = reachOf(agent.profileId);
  const data = view.data;
  return (
    <Chain testId="remote-control-agent" codex={codex} pendingSave={dirty} error={view.error as Error | null}
      outcome={resolveChain({ agent: value, project: data?.project, user: data?.userSetting })}
      note={codex === "default"
        ? <span className="loom-rc-warn">New sessions of this agent default to Codex CLI, which has no Remote Control. This setting only reaches the ones that run Claude Code.</span>
        : undefined}
      rows={[
        { level: "agent", who: "This agent", control: (
          <Segmented ariaLabel="Remote Control for this agent" value={value} onChange={onChange} items={ITEMS} />
        ) },
        { level: "project", who: project ? `Project: ${project.name}` : "Project", control: (
          <>
            <span className="loom-rc-val">{data ? SETTING_WORD[data.project] : view.isError ? "Not available" : "Reading…"}</span>
            <Link className="loom-rc-link" to={`/settings#${PANEL_HASH}`} data-testid="remote-control-project-link"
              onClick={(e) => { if (!onLeave()) e.preventDefault(); }}>Project Settings</Link>
          </>
        ) },
        userRow(data?.userSetting, view.isError),
      ]} />
  );
}
