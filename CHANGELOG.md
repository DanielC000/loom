# Changelog

All notable changes to Loom (the umbrella `loom` package) are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Loom adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (pre-1.0: minor = breaking/notable, patch = fixes — see [`docs/releasing.md`](docs/releasing.md)).

## [Unreleased]

## [0.35.0] — 2026-12-29

**A safety and reliability release. Some things that used to work are now refused or held; they are listed under Changed. If you use a Companion, update soon.** It stops a chat message from being taken as a shell command, makes merges and worker folders much less likely to lose work, lets a daemon-wide pause survive a restart, and hides more passwords and keys in what Loom shows. New: Remote Control per project and per agent. New tables and columns are added on first start. That start also narrows stored mail access to what each agent's profile allows, and may ask you about a Companion's tools.

**Until you have updated:** don't send or forward a message that begins with an exclamation mark to a Companion, and switch off a Companion in a group whose members you don't fully trust.

### Added
- **Remote Control per project and per agent.** Set it to on, off or inherit, in Project Settings and in the agent's editor, which show where the value in force comes from. Inherit is the default and leaves your own Claude setting as it is. On sends the conversation and the repo diff to claude.ai, and is a request that Claude can still refuse. It applies to new and recycled Claude sessions. Agents can't change it.
- **Leave files out of review folders.** You can name tracked files that a review worker's folder is cut without, to save disk space. The reviewer is told, and files the reviewed branch changes stay. Off by default. The first use turns on `extensions.worktreeConfig` in that repository's git config, for good.
- **A copy before a reset.** When Loom re-cuts a worker's folder onto main, it first saves the edits this would discard and names the copy. If they are too large to save, it doesn't reset. The copies stay in the project's work folder until you delete them.
- **Managers see how busy the computer is** (host load beside worker capacity and in the gate queue), can retry a failed worker start by its id, and can mark a message as "for information", which doesn't hold up a worker's done report.
- **A failing periodic gate says, for a single merge, whether the fault was already seen on another branch**, came with this branch, or can't be told.

### Changed
- **"Restricted tools" takes away more.** Besides Bash, file writes, subagents and web access it now names the other known shells (PowerShell, Monitor, REPL) and the tools that publish, schedule, message other sessions or notify you. It also holds on API runs, plain starts, revived workers, and a Companion moved from Codex to Claude. A restricted agent may be able to do less than before: look at your restricted profiles. It isn't a sandbox: reading files and answering in chat stay, and a tool that a later Claude version adds isn't covered until Loom names it.
- **Your choice of restricted tools for a Companion stays** when Loom restarts or refreshes it. Switching the restriction on in its profile replaces an "off" set on the Companion, and Loom tells you. A restricted profile that agents use can't be deleted: give them another one first, or switch the restriction off.
- **A Companion may ask you a question after the update.** If it runs unrestricted although its profile says restricted, it stays as it is until you answer on its page.
- **A daemon-wide pause holds until you lift it.** It now survives a restart, so restarting Loom no longer clears it: press Resume. While it stands, agents, schedules, triggers and wake-ups start no new worker; running workers go on. Workers that a restart found under the pause stay stopped after Resume until you or their manager resume them. Inbound webhooks are answered with 503 and not kept, and the webhook list counts them: send them again if your sender doesn't. A pause set for a single manager through the API also survives a restart, can only be lifted through the API, and doesn't hold back schedules or triggers.
- **Kill all stops the workers first**, catches those still starting, and says what it could not do.
- **A landed branch with new commits needs a review before they land.** Work that was reverted on main isn't quietly landed again; Loom then names the way on, usually a new card. A later change to the same lines can look like a revert and be held back too.
- **A landed card's kept folder takes no new worker.** Start a follow-up card instead.
- **Dependency installs in a worker's folder are kept inside it.** Loom doesn't run the install when a link or a known npm, pnpm or yarn setting would write elsewhere, and writes the reason to the daemon log; the worker then installs by itself. One unusual line in your own yarn settings can stop yarn installs in all worker folders. Install and build scripts no longer get Loom's own variables or the Anthropic, OpenAI, Claude and Codex ones. Registry tokens and proxies still pass.
- **Loom may stop committing a vault whose own git config names a program.** A filter installed only in that repository, for example by `nbstripout --install`, is refused until you define it in your global git config. git-lfs and git-crypt keep working. The page shows "VAULT NOT COMMITTING" with the reason, and your files stay on disk.
- **Very large changes are shown without their patch** in the review view: above 32 MB of changed files or 8 MB of patch you see the counts and the reason.
- **Git versions.** Automatic vault commits need git 2.26 or later. With a git older than 2.38, new commits on a branch that already landed can't be landed; put them on a new card.
- **Claude sessions no longer add a session link** to commits and pull requests. The co-author line was already off.

### Fixed
- **Security: text that Loom passes to a session is no longer taken as a shell command** when it begins with an exclamation mark. It arrives as plain text with a short note in front. What you type yourself into the message box of a session's page still works as a command.
- **Security: more passwords and keys are hidden** in merge and gate notices, logs, error answers and the output of programs Loom runs. This isn't complete: look over a log before you share it.
- **Security: workers and other Loom-driven Claude agents are refused the owner's local access key** in ordinary use. This isn't a full block, and managers, the Platform Lead and Codex sessions aren't covered. `loom open` is refused inside an agent session. Git settings and links in a repository have much less say over where Loom's own git, vault commits and skill delivery write.
- **Merges are much less likely to lose work.** Loom merges main only into a clean worker folder, leaves a merge or rebase you have open alone, and prepares a landing beside your main checkout. It refuses to land over files you have changed or staged there, and refuses when git gives no answer instead of taking silence for "nothing there". Don't reset main while a merge is running.
- **Worker folders with unsaved work are kept.** Loom looks for new or uncommitted work before it removes a folder, looks again before each retry, and tells the manager what it found. Files that git ignores, such as an `.env` you put there, still go with the folder after a landing: keep your own copy elsewhere.
- **Sessions survive transcripts that are locked, damaged or very large**, and one that can't be read right now is waited for instead of being given up.
- **Fewer lost and doubled messages.** A first message lost in a restart is reported in most cases, and a message put back in line is dropped or typed twice less often. In Claude sessions Loom waits while you have half-typed text in a terminal instead of writing onto it. A message may arrive a second time, marked as a possible repeat.
- **Mail access follows the profile.** A new, rebound or older session never keeps more mail access than its agent's profile allows.
- **Usage is no longer counted twice** when a session ends and is resumed. Earlier figures stay as they are and may be too high.
- **The setup assistant isn't upgraded over your settings.** If you changed its profile or access, Loom leaves it as it is and puts a card on your board with the choice. If an earlier upgrade dropped "Restricted tools", you get a notice in most cases.
- **Oversized git output fails one call instead of ending the daemon**, and the deploy status no longer freezes it for minutes.
- **A Claude worker whose Loom tools fail to connect on resume is restarted once by itself**, with its conversation. After that its manager is told.
- **Cargo test failures are recognised** in gate results, and many smaller fixes and tests are not listed one by one.

**If you go back to 0.34.0**, it ignores a stored pause and your Companion choices, and usage booked there is counted twice after you update again.

## [0.34.0] — 2026-12-22

**An agent-capabilities and hardening release.** Agents can now send mail from an account you choose and read Thunderbird folders you allow, managers get project playbooks that surface when a matching report arrives, workers can be parked between rounds, and SSH compute hosts can run your gate and named jobs. Underneath, it closes a long run of path, spoofing and secret-key edge cases, makes rate-limit and recycle recovery far more reliable, and fixes a Windows daemon crash. No breaking changes; every database change is an additive migration that runs on first boot.

### Added
- **Agents can send mail from an account you choose.** A human grants a session a mail account (SMTP, with an append-only Sent/Drafts copy over IMAP) in either draft-only or send mode in the Profiles page, which has a send-mail section for it, or through the REST API; Settings has a mail Connection form for the account. Widening a send grant is counted as an added grant in the reach confirm and the audit. Sending is held to a recipient allowlist, per-session, per-profile and per-account hourly caps, a duplicate window and a fixed From address; a mail that may have been delivered is counted and never re-sent, and the body is never stored or logged. The owner can read the send ledger. Off by default; humans only.
- **Agents can read Thunderbird mail folders you pick.** A Profile can grant a session read-only access to chosen folders of your local Thunderbird store (mbox or Maildir), with or without Thunderbird running. Mail text is shown to the agent as untrusted data and never logged. Off by default; humans only.
- **Project playbooks (trigger checklists).** When a worker report matches a trigger you defined for a project, the manager's next turn shows the matching playbook and asks for a structured answer, with a soft or hard gate. A project's triggers are set through its config, via REST or the Platform Lead; there is no Settings editor yet. Pending hard firings survive a worker recycle.
- **Park a worker between rounds.** A manager can park a worker and resume it later with its context intact, and a worker can park itself with `park_me`; messages sent to a parked worker are queued for its resume.
- **SSH compute hosts.** Register hosts in Settings → Hosts and enable them per project: a project's gate can run on a host as an extra Linux leg or as an offloaded `run_gate` self-check (a remote result never counts as the local merge gate), and workers can run human-defined named jobs on a host, with scrubbed logs, one lane per host, and automatic cancellation when the worker ends. A Settings editor manages each host's named jobs.
- **Inbound webhook endpoints are managed from Settings.**
- **A project's current-plan file is injected at kickoff**, ranked above project-memory notes, and each project-memory note records the session that wrote it.
- **Held terminal input is visible and recoverable.** The session page shows why queued messages are not draining and offers the actions that exist: Resume deliveries, discard a stranded terminal draft (after a confirm that shows it), and Recycle for a context-exhausted session even with an empty queue. A manager or the Platform Lead can release a session's modal hold.
- **Gates and Git pages.** A Gates panel lists and clears merge quarantines, the Git page shows a frozen mainline trust record with a Re-adopt button, and a clear of the usage limit shows when the gate stays held until a restart. Gate refusals name the dirty paths that caused them.
- **Secret-key safety.** The shell shows a banner while `secret.key` is missing, and Settings tells you when it is present but unreadable. Loom no longer mints a new key while sealed credentials already exist, and never creates one on the decrypt path.
- **Settings: session-file retention days** for per-session logs and scratch directories, which are now size-bounded.
- **Worktree reclamation.** Retired and already-landed worktrees are reclaimed instead of leaking, and the GC summaries say which were reclaimed by record.
- **A lead can re-adopt a repo's current mainline head** with the new `mainline_readopt` tool (a manager for its own project, or the Platform Lead). It moves forward only, and is refused when a raw ref write or a dropped Loom landing is on record.
- **More engine events are recorded.** Permission denials, notifications, context compaction and interrupts are relayed from the engine as durable session events, and a permission denial nudges the manager (throttled per session).
- **Context-window size comes from the engine.** Sessions use the window the engine reports instead of a built-in model table.
- **Project memory notes can be scoped to roles and repos.** `memory_write` takes `roles` and `repoKeys`, a session's kickoff includes only the notes that apply to it, and the Memory page shows each note's scope. A resumed session is re-sent only the notes that changed since it last saw them.

### Changed
- **Security: every path an agent can write that Loom later reads is now bounded and verified.** Skill injection, worktree pointer files, and other worker-writable reads are size-capped and read only when regular files; a worktree's identity is pinned before daemon git writes; a worktree admin entry must point back at its own worktree; and read-only git calls no longer leave `index.lock` behind. Spawns whose denied paths contain glob metacharacters are refused, a relocated Claude config dir's transcripts are denied by real path, and an environment with NUL or `=` smuggling is refused.
- **Security: relayed and untrusted text can no longer forge Loom frames.** Agent, companion and current-plan text has Loom frames, paste placeholders, invisible characters and lookalikes neutralised before it reaches another session, a SessionStart that reports another session's engine id is refused, and worker-chosen filenames are neutralised in crash-recovery notices.
- **Security: starting or stopping the daemon against your real home is refused from an agent session, and a second daemon cannot boot on a home another daemon owns.** This includes UNC loopback aliases and symlinked homes, a home swapped mid-boot, and `loom stop`, `restart` and `update`. The loopback secret is written atomically and opened so a swapped-in FIFO cannot hang boot.
- **Security: Loom sessions are locked out of the harness's own cross-session messaging.** Every Loom-spawned session, including those started by triggers, webhooks and agents, can neither send nor receive it, and a wake-mode webhook, event trigger or poll job that targets a human-started plain session is refused at save and at fire time.
- **node-pty 1.2.0-beta.18 has no winpty fallback**, so spawning fails outright on a Windows host below build 17763, and builds 17763-18308 have ConPTY but are untested and unsupported. The 18309 floor itself is unchanged, and the installer and README now say so.
- **`served_status` and `GET /api/deploy-status` are bounded** so they answer under load, and Request answer notes are bounded with an oversized one never consumed inline.
- **Taskless landings take their commit subject from the worker's last non-merge commit**, and a solo landing on a host with no git identity uses the Loom fallback instead of being refused.
- **The automatic dist-importer advisory check no longer holds the gate slot while a merge or landing waits.** After an ungated landing that touches daemon source, the advisory test run is now cancelled for queued merge or landing work and held out of admission until that work is done. A per-project switch in Settings → (project) → Merge gate (`orchestration.distImporterAdvisory`, `auto` or `off`) turns the check off, and a cancel is no longer echoed back to the session that made it.
- **Loom sessions start quieter and tighter.** Loom-driven roles other than manager and Platform Lead spawn with `--no-chrome`; harness auto-compaction and auto-memory are pinned off in every session's settings; the harness's new survey, prompt-suggestion and recap prompts are suppressed; and the tools that reach the human directly or switch worktree (notifications, file send, enter/exit worktree) are removed from Loom-driven roles.
- **`repo_grep` is faster on large trees.** Its walk is pruned by the glob prefix, and a capped walk is now flagged in the result.
- **Every manager has the peer tools** (`peer_list`, `peer_message`), so a project link made mid-session is usable at once, and the orchestrate skill's tool preload list is kept in sync with the tools its doctrine names.

### Fixed
- **A kickoff echoed as several pasted blocks is no longer reported as a possible loss** when the joined text matches what was sent. The sender's mismatch notice now says whether the intended text arrived (yes, no or unknown) and advises a resend only when the answer isn't yes.
- **A daemon booted by an agent session no longer launches the first-run Platform session**, and leaves the one-time first-run marker unstamped.
- **An idle nudge counts as unanswered only after it is delivered**, so a nudge still queued behind held input no longer earns a strike or an early escalation.
- **The daemon no longer crashes with an access violation (exit 0xC0000005) when a session is stopped on Windows.** node-pty 1.1.0 kept an unlocked global list of its pseudo-terminals that one session's exit-watcher thread edited while another session's stop read it, a use-after-free inside the daemon itself. Loom now ships node-pty 1.2.0-beta.18, which locks that list.
- **Rate-limit parks recover reliably.** A rate-limited session resumes after a restart or downtime, replays only the turn the cap killed, keeps its queued messages, never shortens a usage reset, and carries its park into recycled managers, workers and companions; a capped manager delivers its recycle handoff first.
- **A Lead's idle-nudge board delta survives a restart.** The board snapshot is kept across a session's exit or crash and its resume, and a recycled successor inherits it, so the nudge no longer reads "not computed" after every restart.
- **Request answers and `question_pull` go to the Lead lineage that asked.** Two Leads sharing one agent can no longer consume each other's answers.
- **Manager and worker recycles keep their place.** A recycled worker is parented to its live manager, a spawn that settles across a manager recycle is owned correctly, a halted manager's recycle stays within the fleet worker cap, and a dead manager's crash episode is closed on a stop.
- **Terminal input is safer.** The composer stays held after a lone Esc or an uncertain Enter, quoted dialog-footer text no longer raises a false modal hold, and a confirmed raw-terminal owner reply is attributed correctly.
- **Windows session start-up.** A session whose name contains `cmd.exe` metacharacters now starts on a `.cmd` claude, and a stale engine pid is no longer signalled after a hard stop.
- **On Linux, a secret key whose parent path is a plain file now reports as unwritable** instead of "could not be read", matching what Windows already did.
- **Smaller fixes.** Session id-prefix lookups escape LIKE wildcards, run caps are reserved before a run starts, `POST /api/tasks/:id` passes only allowlisted fields, and a Windows UNC loopback home resolves to one home lock.
- **Many smaller internal test and reliability fixes** are not listed individually.

## [0.33.0] — 2026-11-17

**A security-hardening and session-reliability release, and the first since the 0.32.0 Atlas UI.** It tightens what a worker's shell and the daemon's internal routes can reach, retires the Operator role, adds the worker lane rail, a backed-up purge for archived projects and a manager-to-manager worker handover, and fixes a run of boot-dialog, permission-mode and vault-safety edge cases. One change is breaking for anyone who used the Operator role — read the first item under *Changed*.

### Added
- **A worker lane rail on a manager's session page.** The manager's session shows each of its workers as a lane beside the terminal, with a start-aligned lane strip on phone widths.
- **Third-party MCP server calls show in a session's MCP activity card.** Calls a session makes to the MCP servers Loom mounts for it (the browser, document-conversion, GitHub and code-graph servers) now appear alongside Loom's own, with their timings and outcomes.
- **A backed-up, human-confirmed purge for archived projects.** An archived project can be permanently deleted after a per-kind preview of what goes with it; a database backup is taken first (kept outside the normal rotation), and the guards are re-checked after the backup.
- **Hand a stopped manager's live workers to the project's new manager.** A human, or the Platform Lead, can adopt the workers a stopped manager left behind onto the project's live manager; pending owner messages are merged, a starting or halted old manager is refused, and the new manager is told what it adopted. A stopped manager's undelivered inbound queue is likewise carried to the project's next manager instead of being dropped, and a worker's `done` report is no longer refused over direction from a sender that is gone.
- **A vault's versioner can start without a daemon restart.** A vault the daemon refused at boot (not under a shared vault root) now starts its versioner as soon as `sharedVaultRoots` is updated to include it.
- **The Atlas nav and agent cards are tidier**, following the owner's 2026-11-11 feedback.

### Changed
- **Breaking: the Operator role and its `loom-operator` MCP router are retired.** The role was off by default (`platform.operatorEnabled`) and could not be spawned from the web UI, so most installs are unaffected. For an install that did use it, the first boot after upgrading migrates what is left: operator-role session rows become plain; the seeded Operator agent is deleted when it is still pristine and kept untouched otherwise; the seeded "Elevated Operator" profile is deleted when it is still pristine and no surviving agent uses it; and every other operator-role profile, including one you made yourself, keeps its name, description, skills and model with its role set to plain. Anything that ran as an Operator loses the elevated tool surface (git and vault writes, `my_project`). **Upgrade note:** if you relied on an Operator agent, rebind it to the Platform Lead or to a role that carries what you need.
- **Security: every `/internal` route now requires the daemon's loopback secret by default.** A new `/internal` route is denied unless it is explicitly exempted, instead of being open unless someone remembered to guard it.
- **Security: a worker's Bash commands that name the real Loom home database, its backups or its secret files are refused.** This covers the database, backups, the secret key, the loopback key, the `.env` file and session settings, including through quoting, `./..` traversal and `<`/`>` separators; the guard fails closed on a malformed home argument and caps the command length it will inspect.
- **Project paths are checked against other projects' vaults.** A `vaultPath` that aliases or lies inside another project's repo, and a `repoPath` or `repos[]` entry that would contain another project's existing vault, are now refused. A shared vault root is exempted only on an explicit fact, and a vault whose git root is an unrecognized ancestor repo is no longer auto-committed (the owner is alerted instead).
- **Permission deny rules are written in Claude Code's documented absolute `//` form** through one shared helper, so a deny on an absolute path means what it says.

### Fixed
- **Session start-up and permission modes.** A `default` permission-mode climb is confirmed from the real footer after the key press rather than from the last labeled token; the start-up mode cycle waits out a boot dialog that is still settling before pressing Shift+Tab; both wordings of the workspace-trust dialog (including Claude Code 2.1.323's) are recognized; and the mid-session modal detector needs the dialog's real structure rather than just its question text, keeping the old verdict for signatures without option rows.
- **Worker and merge safety.** A resume or archive-restore of a worker is refused when its task already has a live worker; a non-conflict squash refusal now carries git's own error text; a failed `GitWriter` commit unstages what it staged; and a `worker_relink` on a session outside the caller's lineage returns the same unknown-id answer as a missing one.
- **Clearer errors from the API.** Spawning on an unknown agent, or resuming a session with no engine transcript, returns a 4xx instead of a 500, and restore and archive-delete refusals return 409 instead of a blanket 400.
- **Companion and suggestions.** `sessions_status` can find a stopped session to resume, and `preset_suggestion_suggest` validates its label the same way the REST suggestion route does.
- **Project deletion refreshes the Inbox.** Deleting a project now notifies the questions listener, so its open requests clear straight away.
- **Contributor tooling.** `vault-lint` no longer flags edit-scar patterns inside inline code, the EOL guard now catches untracked bare-LF files with non-ASCII names, and a few Atlas layout fixes (phone-width setup wizard and Platform node grids, consistent terminal card sizes).
- **Many smaller internal test and reliability fixes** are not listed individually.

## [0.32.0] — 2026-11-11

**The final TypeScript release before the Rust port.** This release brings a Graphite/Ink & Signal visual refresh with a system/light/dark theme and a keyboard-friendlier board, a rebuilt "Atlas" web UI that replaces the previous one outright, SSH connections that agents can use under an owner-approval hold, opt-in per-card policies, context-exhaustion protection for workers and Companions, and a large round of merge, session and skill-safety hardening. It also carries two breaking environment changes and the removal of the previous web UI — read the upgrade notes under *Changed*.

### Added
- **Atlas, the rebuilt web UI.** The sidebar is an entity tree (Workspace → projects → agents, sessions and cards) with per-node tabs, a node KPI strip, a Pulse band, a "Needs you" band with inline merge-request actions, a Launch Bay for agents, a project Overview roster, a Terminals page, a per-project Usage tab broken down by task, and former cross-project pages re-homed as Workspace tabs; the command palette also jumps to projects, agents and sessions. Atlas is the only web UI in this release: see *Changed* for what it replaced.
- **A visual refresh.** Graphite / Ink & Signal tokens with self-hosted fonts, an accent colour, and a system/light/dark theme (default: system), plus phone-width fixes such as stacked Inbox cards and a usable review diff.
- **A friendlier board.** Drag cards to reorder inside a lane, reorder and collapse lanes, multi-select cards for bulk move/priority/hold, keyboard navigation with an `n` shortcut, card-to-worker-session and review links, editable task relations, windowed loading of the Done lane, and card-detail filters in place of the old column chips.
- **SSH connections for agents.** Store an SSH connection with a pinned host key (create and bind it in the Connections UI, edit it afterwards, re-pin on a host-key mismatch), grant it to an agent, and let that agent run commands through an audited `ssh_exec` tool. Risky commands are held for owner approval (with Approve/Clear/Revoke in the UI, and `tee`, `truncate`, `shred` and `sed -i` held by default); an opted-in connection can run quoted and piped commands under the same hold. API-key connections can name their own header, and plain `http` is allowed only as an explicit opt-in for private LAN hosts.
- **Card policies (opt-in).** A human-only policy schema lets you require preconditions on cards, enforced at spawn and at merge, authored in Settings, with unmet policies shown on the card. None are defined by default. The guarded-path list for taskless landings (empty by default) also has its own Settings field; with paths set, taskless landings that touch them are refused.
- **Context-exhaustion protection.** A worker whose context runs high is warned and then interrupted; Loom holds its own deliveries to an exhausted session; a message sent above the context threshold is flagged; reviving a high- or unknown-context worker warns; and an exhausted Companion tells the owner once, can auto-recycle onto a fresh session when opted in, and retires the notice when it recovers. Thresholds are exposed in Settings.
- **Inbox improvements.** The Requests page is now an Inbox that agents can also message the owner through, with read/unread tracking, notices kept until dismissed, and structured file attachments on `question_ask` (served from a sandboxed route, garbage-collected, and openable in a viewer).
- **Session visibility.** A session's Loom MCP activity (with call times, durations, refused calls, and what opened each turn) shows under its composer, including for Codex sessions; MCP calls record latency and outcome; a transcript token-composition report is available; and live sessions whose MCP traffic goes silent are detected.
- **Project memory is smarter.** The kickoff digest is picked by task relevance and the pinned tier is smaller; notes can carry an `expiresAt`, keep a bounded history, warn on near-duplicates at write time, report likely duplicates on a schedule, index card/decision/path references, and flag wikilinks that resolve to no note.
- **Capabilities and skills.** Capability provisioning status and a network badge show in Settings, with a `passEnv` editor; npm-pinned capabilities get a Loom-owned lock; a generic `loom-shadcn` skill ships bound to the seeded shadcn/ui MCP; capability-bound skills are delivered only to granted worktrees; the Skills UI discloses permission-widening constructs and tracks released skill copies you can re-adopt per project; and the orchestrate skill is split into a core loop plus on-demand references.
- **Merge and orchestration controls.** `commitTrailers` and `commitLogBody` merge toggles (Settings); a manager can switch its project's checkout branch and deliberately re-stamp a worker's cut base; a merged card's record carries gate provenance; `daemon_restart` waits for live gate and merge ops; the policy cap on a project's `gateCommandTimeoutMs` is removed (it is now bounded only by Node's maximum timer delay, about 24.8 days; the default is unchanged); and confirmed clear/re-pin routes recover a stranded quarantine or commondir trust pin.
- **Setup and agents.** Rename an agent from its editor, pin seeded home agents by id, add only the agents a project lacks from a workflow template, and see orphaned project work dirs left after a delete. Each project gets a Loom-managed work dir, and pristine seeded prompts refresh automatically.
- **The running Loom version shows in Workspace → Settings → Interface.**
- **Internal tooling.** `negative-control --mutant`, an `--fix` mode for the EOL guard, and similar contributor-facing additions (not otherwise listed).
- **A Codex profile can point at your own model endpoint.** In Profiles, a profile on the Codex harness
  has a new "Model provider" field: pick Codex's built-in local `ollama` or `lmstudio`, or give a custom
  `https` endpoint (plain `http` only to a loopback address). A custom endpoint is paired with one of your
  stored API-key or bearer Connections, and its host must match that Connection's host, so a key is only
  ever sent to the host it was stored for. The key never sits on the profile: it is handed to the Codex
  process through its environment only. This is a human-only setting, not available to agents. If the
  session ends up not running on Codex (for example a default-harness fallback), the endpoint is not
  applied and a `codex_provider_dropped` event records which Connection it named; a Connection that can no
  longer be resolved fails the launch rather than falling back to a different provider.

### Changed
- **Connection and capability grants now live on the agent, not the profile.** A profile no longer
  carries a list of connections or registry capabilities; each is granted per agent (agent editor), so a
  grant reaches only the agent it was given to and not every agent sharing a rig. **What moved:** on first
  boot after upgrading, every grant that was on a profile is copied onto each agent bound to that profile —
  effective reach is unchanged. A grant on a connection scoped to a different project than the agent is
  dropped (it never had reach), except a capability's cross-project binding, where the capability is kept and
  only its connection binding removed; one naming a since-deleted connection is carried over and stays inert.
  **What to check:** (1) agents that inherited a grant can no longer have their role changed by an agent
  tool (a human still can, in the agent editor); (2) a profile edit or API call that still sends
  `connections`/`capabilities` is now rejected, with an error pointing at the agent endpoint; (3) "Review &
  grant" in Settings → Pending bindings now grants to the requesting agent only, after a confirm; (4) an
  agent that holds registry capabilities cannot be bound to, or have its profile switched to, a codex-harness
  profile. A one-time board card on your Platform home summarises what was copied and dropped.
- **Atlas replaces the previous web UI; the old UI and its switch are removed.** There is no per-browser UI switch any more, and a stored preference from an earlier build is ignored. Three pages went with the old shell, and their addresses now redirect (query string kept): Mission Control (`/`) and the Projects page (`/projects`, and the older `/workspace`) open the Workspace node (`/home`), and the project Overview (`/overview`) opens the project node (`/project`). **Upgrade note — where things moved:** the project board is the project node's **Board** tab (the same board, with the same lanes, drag and reorder, multi-select and card dialog), live terminals are its **Sessions** tab, and agents its **Agents** tab, so they are no longer on one page together. The merge-gate status strip, including "Gate the next merge", is on the project **Settings** tab; a failed periodic gate's alert shows in the project Overview's "Needs you" card. Creating a project goes through the **Platform** node's guided setup ("Start with an empty project" needs no template), and a new project's board columns are set on its Settings tab. Mission Control's per-project context-consumption roll-up was dropped; Atlas shows context per session instead.
- **Breaking: Loom no longer forwards `ANTHROPIC_*` variables from the daemon's own environment into
  Claude sessions.** `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and the rest (plus
  `AWS_BEARER_TOKEN_BEDROCK`) are now stripped, so an exported key can no longer silently switch your fleet
  from your subscription to per-token billing or reroute it to another endpoint. **Upgrade note:** if you
  relied on this, set `LOOM_PASS_ANTHROPIC_ENV=1` in the daemon's environment, or set the variable per
  project via `sessionEnv`. Loom logs the variable names (never values) whenever a session is launched with
  them.
- **Breaking: Loom no longer forwards `OPENAI_*`, `CODEX_API_KEY` or `CODEX_ACCESS_TOKEN` from the daemon's
  own environment into Codex sessions.** An exported `OPENAI_API_KEY` could silently move your Codex
  sessions from your ChatGPT login to per-token billing, and `OPENAI_BASE_URL` could reroute them. Claude
  sessions are unchanged, and `CODEX_HOME` (where your ChatGPT login lives) and every other `CODEX_*`
  variable still pass through, so the login is unaffected. **Upgrade note:** if you relied on this, set
  `LOOM_PASS_OPENAI_ENV=1` in the daemon's environment (separate from `LOOM_PASS_ANTHROPIC_ENV`), or set
  the variable per project via `sessionEnv`. Loom logs the variable names (never values).
- **Your "Platform" agent is now a full Platform Lead.** The standing "Platform" agent — who already
  creates and configures your projects, agents and profiles — now also spawns and oversees sessions and
  triages your board, cross-project: the same capability as the developer edition's Platform Lead, minus a
  couple of dev-only pieces (rebuilding and restarting the daemon from source, and writing to a bundled
  skill's canonical copy). It acts on its own for ordinary admin and is built to confirm first for
  anything irreversible or outward-facing, like pushing to a shared repo. An existing, never-customized
  install upgrades automatically on its next boot; if you've already customized your Platform agent's
  prompt, it keeps running exactly as you left it and instead gets a one-time board card offering the
  upgrade.
- **Loom-mounted stdio MCP servers now get a small, allowlisted environment instead of inheriting the
  daemon's full process environment.** Every MCP server Loom spawns over stdio for a session — Playwright,
  markitdown, the seeded GitHub binary, and any capability you add yourself — launches through a per-mount
  allowlist instead of inheriting everything the daemon process has, closing a gap where a token or
  credential meant for a different mount, or the daemon's own ambient environment, could reach one it
  wasn't meant for.
- **`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` and an environment-set `npm_config_registry` are no longer
  forwarded to most stdio MCP mounts.** Both used to ride the shared base environment unconditionally —
  including, for a proxy or registry URL with embedded `user:pass@host` credentials, to every mount
  regardless of whether it could even use them. They're now scoped: markitdown and the seeded GitHub
  capability still receive the proxy variables (both genuinely use them); nothing else does by default,
  and nothing receives `npm_config_registry` by default. **Upgrade note:** if you added your own
  capability that relies on an ambient `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, or on an
  environment-set `npm_config_registry`, list that variable in the capability's `passEnv` via
  `PATCH /api/capabilities/:id` (there's no Settings UI for this yet). A private registry configured in
  `~/.npmrc` or a project `.npmrc` is unaffected, since `HOME`/`USERPROFILE` are still forwarded — only a
  registry set via the environment is affected, and a `pnpm`-launched daemon always carried
  `npm_config_registry` in its env (pnpm injects it), so this can affect any pnpm-launched daemon, not
  just one with an explicit proxy configured.

### Fixed
- **`npm i -g loomctl` now succeeds on Windows.** The published package no longer uses `bundledDependencies`, which tripped an upstream npm bug on a transitive macOS-only dependency; release CI now runs a real global-install smoke on Windows and Linux.
- **Merge and recycle reliability.** A merge and a same-task spawn can no longer share one worktree, a merge whose worktree is gone refuses or finishes cleanly, union-merge refusals are no longer cached as rejections, a second live manager can't be minted by resume/fork, a halted predecessor stays resumable after its successor recycles, and a manager or Lead kickoff that exhausts its retries is recorded and the owner notified.
- **Skill safety.** Agent-written skills can no longer carry permission grants, unrecognized frontmatter fails closed, quarantined skills are bounded, and a modified or still-claimed skill copy is never overwritten or pruned.
- **SSH connection hardening.** Risky words inside arguments, option values, env assignments and slash-terminated paths are screened; duplicate names and pasted public keys are refused; and transformed echoes of a connection secret are redacted.
- **Companion.** Inbound messages are held during a recycle or upgrade, a failed replay tells the owner, `decision_get` returns the owner's answer, and escalation alerts name the right board.
- **Vault paths.** Network, device-form and drive-less vault paths are refused before any vault git call, and a vault's git root is matched by canonical path.
- **Web polish.** Many Atlas layout and copy fixes (narrow widths, light-theme contrast, keyboard focus, "saved" shown only after a real save, unsaved agent-prompt drafts kept), fleet-socket backoff and resync, and push-based updates in place of polling.
- **Loom sessions no longer offer Claude Code's "Teach auto mode about your environment?" setup.** Loom turns off `/auto-mode-setup` in each session's own settings, so that an unattended session isn't offered a scan of your project and history plus a write to your `~/.claude/settings.json`. Your personal Claude Code settings are untouched. If the offer still appears, choose "Don't show again".
- **Loom stops typing into a session that is showing a Claude Code consent prompt.** If a prompt such as "Teach auto mode about your environment?" appears in a live session, Loom holds its own writes to that session rather than pressing Enter into it, and alerts you if it is still up after a few minutes. Deliveries resume once you answer the prompt in the terminal and press **Resume deliveries** (or when Claude accepts a new prompt). A message typed in the web composer for a held session is refused with the reason, and your draft is kept. Detection is not instant, so an Enter already in flight before the prompt was recognized can still reach it.
- **The MCP activity panel fills its space.** A session's MCP activity log now fills its panel instead of stopping at a fixed height.
- **Dropping a file no longer navigates the Loom tab away.** Dropping a file onto a terminal or the composer is now ignored instead of opening the file in the tab.
- **Pasting an image into a terminal works.** Ctrl+V with only an image on the clipboard now sends Claude Code's image-paste key (Alt+V on Windows), so pasting a screenshot works when the browser and the daemon run on the same machine; a one-time hint notes that images are read from this computer's clipboard.
- **Platform-config updates keep sibling fields.** A `PATCH` that sets one field of an integration (for example `integrations.codescape.memoryCeilingMb`) no longer wipes that integration's other fields; `null` clears just that one field.
- **Installing the GitHub MCP server binary works when Loom was started from PowerShell 7.** On Windows, starting Loom from `pwsh` made the install fail at extraction, because the Windows PowerShell 5.1 that Loom launches to unpack the archive inherited PowerShell 7's module path and loaded an incompatible `Expand-Archive`. Loom now launches it with that module path removed.
- **Many smaller internal reliability fixes** across git, orchestration, pty and gateway are not listed individually.

## [0.31.0] — 2026-10-13

**A platform-hardening and cross-platform-reliability release.** Canonical git merges are now contained in a Windows job object and quarantine a repo instead of risking corruption when a kill can't be confirmed; agent-writable surfaces across profiles, platform, setup and companion routing were tightened to least privilege; the Telegram companion's chat-scope boundaries are enforced end to end; session and MCP tokens are compared and stored more defensively; and a long pass of POSIX process, path and test-harness fixes moves the daemon's own test suite — and the behavior it tests — toward parity on Linux, not just the Windows host it's usually developed on.

### Added
- **Windows Job Object containment for canonical git operations.** On Windows, every git call the merge path makes now runs inside a Windows Job Object via a small native launcher, so a kill reliably takes down the whole process tree instead of risking an orphaned child. Packaged (npm) Windows installs ship a prebuilt launcher; in a source checkout, a Windows `daemon_restart` deploy now rebuilds it automatically (a failed rebuild keeps the previous launcher and warns rather than blocking the deploy). When no launcher is present, merges fall back to the previous kill path. On Windows, those git calls — and the daemon's other git calls against a project's repo, including vault commits and decision-record lookups — now run git by an absolute path found on an absolute PATH entry, rather than a bare `git` lookup, whenever one can be resolved (otherwise they fall back to the previous behavior). This closes a path where a relative entry on `PATH` could make Loom run a `git.exe` planted inside a repo instead of the real git.
- **A configurable safety-net check for interval-ungated landings.** A project that lets some merges land without the full gate (`orchestration.mergeGateInterval`) can now set a human-only `ungatedLandingCheckCommand` that still runs before an otherwise-ungated landing; a red result refuses the landing without counting as a real gated pass, closing a window where an interval-skipped landing used to run no check at all.
- **More to see and do in the attention queue.** Nearly every attention item can now be dismissed (a merge-review card with an Approve button deliberately can't be); browser notifications can be muted per notification type; and a consolidated recycle lineage, a codex isolation-gap alert for a parentless session, and a boot-stuck session all now surface there until they resolve.
- **A halted manager or platform-lead recycle can recover on its own.** When both ends of a recycle handoff are confirmed dead, the lineage is now consolidated at boot and the owner is paged; a new `recycle_reattempt` tool lets a halted handoff be retried instead of staying stuck.
- **Profile and grant changes are now audited for reach.** Rebinding an agent to a profile that widens what it can do, changing a profile's role or `restrictedTools`, and granting a capability are all recorded against who or what they actually reach.
- **A `vaultWrite` toggle in the Profiles editor**, so the gated vault-write capability can be turned on for a profile from the UI instead of a raw config patch.
- **Stale worktrees are easier to find and clear.** A leftover worktree directory under a repo key that's no longer registered, or one renamed aside during cleanup, now surfaces for reclaim; a new human-only route clears an orphaned merge-quarantine latch (see Changed, below) by hand.
- **Small session diagnostics.** Each instruction file a session loads is now recorded as an event, a repeated manager submit give-up now alerts the owner, and wrap-excess decline reasons and wrap replays are now logged; and Loom now prunes `~/.claude.json` entries left behind by deleted worktrees and deleted Loom temp directories.
- **The boot-dialog-stuck detector now covers more sessions, earlier.** It catches managers and parentless sessions, not just workers, and now flags an unattended spawn stuck on a blocking CLI dialog even before `SessionStart` fires, instead of only after.
- **A landing-started event is recorded before each squash**, and a manager is now notified when a worker spawn it queued fails before the worker ever starts.
- **The merge-gate timeout ceiling was raised to two hours** (from one hour), for a project whose own test suite genuinely needs the room.
- **Telegram's command menu is now split by chat type** — a private chat and a group chat each see only the commands that apply to them.

### Changed
- **A git call whose kill can't be confirmed now quarantines the repo instead of risking a corrupted merge.** The merge path kills a hung git call on a timeout; if that kill itself can't be confirmed dead, the daemon used to retry against the same repo anyway. It now quarantines the repo — no further merges or vault commits run against it — until a human clears it or the stuck process is confirmed gone; the quarantine survives a daemon restart and tracks more than one independent cause at once without losing any of them. Fixed several cases where two quarantine entries landing on the same internal key could overwrite or drop each other's record when quarantines are reloaded at startup, or where clearing one entry could delete a file another entry still depended on. A few related edge cases — around a quarantined subfolder of a repo whose own folder has since been removed — remain open and are tracked.
- **Merges now pin against a recorded mainline branch instead of whatever happens to be checked out.** A worker's worktree shares the project's real `.git`, so a stray checkout could point a merge at the wrong branch. Solo and batched merges now verify the mainline branch against a stored watermark before and after landing (and scan from the mainline branch, not `HEAD`, when finding landed workers); a human-only route resets that watermark if it's ever wrong.
- **Merge-gate verdict correctness, continued.** A transient union-merge failure is no longer cached as a rejection; a merge no longer evicts a running self-check op it could instead attach to, and that supersede decision is now made at the right moment and scoped to the exact worker that owns it; a batch-landed tree is checked against a proper three-way merge of its reviewed tip; a merge-tree conflict inside a batch is now reported as a conflict instead of silently dropped; and a candidate whose rollback fails now aborts batch assembly instead of continuing partially applied.
- **Loom refuses to treat its own install directory as a project.** Starting a manager, cutting a worktree, merging, or running a git or vault write against a repo that resolves to Loom's own home directory (or an ancestor of it) is now refused outright.
- **Agent-facing config and profile surfaces are tightened to least privilege.** An agent can no longer set a project's permission mode to anything but `acceptEdits` (`startupModeCycles` is now settable, by a human only), assign a profile that carries `browserTesting`, `documentConversion`, `allowDelta`, a non-`claude` harness, connections, capabilities or `vaultWrite`, remove a deny-list entry, set an invalid pty geometry, spawn a session that directly carries profile grants, or change a human-only config key via an `unset`/`replace`; a run-role session can no longer reach the task MCP router at all; and `alertWebhook` URLs are now masked on every agent-facing read and write response, and no longer retained in cleartext in config history once rotated out.
- **Reserved Loom-owned projects (Platform, Setup) are harder to mutate by accident or escalation.** The Platform Lead and Setup Assistant surfaces now refuse renaming a reserved home, confine elevated profile binds to reserved projects, refuse a role change that would add human-set capabilities, resolve a reserved home by its stored id rather than its name, and guard every write path (including a second live Setup session or fork) consistently; a manager-role agent can no longer be minted into, forked into, or resumed in a reserved or manager-barred project, and resume/fork permission is now keyed off a session's own pinned role.
- **The Telegram companion enforces chat-scope boundaries end to end.** Owner-only commands and `/export` are refused on group chats; a DM-bind code can only be redeemed by the session and chat it was issued for; a binding flagged as a group or non-private chat no longer receives outbound pushes; and delivery to an unbound route, or to another session's route, is now refused rather than silently misrouted.
- **Control characters are rejected or stripped before they reach a guard, not after.** Task titles, project-memory writes, and the remaining agent-writable prompt stores now sanitize control bytes at write time instead of after the checks meant to catch them, closing a bypass; terminal input is likewise stripped of escape and C0 control characters at the point it's submitted.
- **Session and MCP tokens are handled more defensively.** MCP and hook tokens are now compared in constant time; a session's MCP token is blanked out of every non-HTTP MCP server's environment, removed from the on-disk config file on Windows, and its capability-secret MCP config file is deleted once it's no longer needed; an undefined token now fails closed instead of open; MCP routes authenticate with a token minted for that session instead of trusting whatever session id appears in the URL; and SQLite's `secure_delete` pragma is now enabled, so a row deleted from here on — including a revoked credential or a rotated-out secret — has its freed database pages overwritten rather than left readable.
- **The Platform Lead's own instruction-file reads, and codex's transcript protections, are tightened.** The Lead can no longer read `CLAUDE.local.md`, `.claude/rules` or `AGENTS.md` at its pinned instruction roots, or at any root a rebound home could leave it reading; a transcript-protected role is now kept off the Codex harness, and a Codex spawn that would otherwise drop a protection now says so loudly instead of silently running unprotected; and an unattended spawn now declines the external `CLAUDE.md` `@import` dialog at the repo level so it can't hang waiting for an answer nobody will give.
- **Message delivery reliability, continued.** A pasted-wrap late echo or late confirmation is now recognized for what it is instead of triggering a spurious retry; the bracket-paste writer and Enter-verify timers are now pinned to the right session generation so they can't act on a stale one; a kickoff now carries its own id and give-up-exhausted handling through the deferred-delivery path, and is held back while a boot dialog is on screen rather than racing it; mode cycles and kickoffs are bound to their own session generation; and the owner-text rank is now carried through every requeue and fails closed, rather than open, when it's missing.
- **Codex reliability, continued.** Codex's recent owner turns are now ordered newest-first like Claude's; a resume now restores the right archived rollout file first; engine-id rediscovery after a resume no longer picks up a sibling session's id; and the raced-owner-reply marker is only cleared for owner text actually captured after the race it guards against.
- **Vault writes and auto-commit stay out of places they shouldn't touch.** Auto-commit now refuses to run inside a worker's worktree, inside a registered code repo or a worktree of one, or inside `.git` itself; it pauses around a canonical merge or batch fast-forward instead of racing it; a stale `index.lock` is now surfaced as an alert instead of silently blocking commits; and a vault write now rejects a symlinked final target and a hard-linked overwrite target, and refuses to `git init` or commit an operational vault directory on the writer path too — a symlinked or hard-linked path can no longer be used to escape the vault or overwrite an unintended file.
- **A handful of web/gateway hardening fixes.** Vault PDFs now force-download instead of rendering inline; raw vault files are served behind a sandboxing content-security policy; a gateway token's open sockets are closed the moment it's revoked, paused, rotated or deleted; the loopback websocket secret now rides as a subprotocol instead of a URL query parameter; websocket payload size and per-socket fleet subscriptions are now bounded; and a malformed terminal websocket frame is type-checked instead of being able to crash the daemon.
- **Skills keep their provenance straight.** A skill written by an agent can no longer pass as a later bundled version, a locked role no longer picks up an agent-written user skill, and both skill injection and manifest pruning now refuse a path that resolves outside the working directory.
- **Linux and macOS compatibility, across the board.** A large pass of process-enumeration, path-resolution and test-harness fixes — bounding a hung `/proc` read instead of leaking a thread per enumeration, comparing process start times in one clock domain, scoping the orphan reaper and its tests to real pids, and fixing a long list of path-separator, line-ending and ambient-identity assumptions — moves the daemon's own test suite, and the behavior it tests, toward parity on Linux rather than only ever having been proven on Windows.
- **Web polish.** Chat, terminal and fleet sockets now recover after a reconnect or a dead token without a page reload; the composer draft is keyed by session id instead of bleeding across sessions; Settings, the Profile editor and the Agent editor no longer revert a concurrent agent write on save; several buttons' inline styles no longer shadow their own hover states; the vault editor gates editing on loaded content and shows a read error or a stale-while-loading state instead of a blank screen; a remote caller can now read a single task, and the board drawer shows an error state instead of hanging when a links read fails; a Request's answer dialog no longer discards a typed-but-unsent answer when a stray click lands on the backdrop or Escape is pressed — it keeps the draft for as long as the page is open and says so, and only the ✕ button (which still discards a credential secret, since that's never retained) closes it regardless; and attention items now survive a page reload and an archive instead of re-firing notifications or disappearing.
- **Recycle and crash recovery, continued.** Boot reconcile is guarded so one throw can't strand the whole fleet, and now protects every fleet-wide crash-recovery-eligible worktree at boot, not just the ones orphaned by that same boot's own crash; a manager-recycle handoff step is retried before the recycle is halted and the fleet is recovered if the successor then dies; a failed resume of a retired worker now leaves it retired, since the retirement is only lifted once the resumed spawn actually succeeds; and stopping a worker or using the kill switch no longer interferes with an in-flight merge gate.
- **Gate scheduling is a little fairer and a little more correct.** Queued gate waiters are woken when `maxConcurrentGates` is raised instead of waiting out their original poll; a merge confirm reuses an in-flight self-check instead of starting a redundant one; ownership is checked before attaching to an in-flight spawn or merge op; and a gate command with zero steps no longer counts as a pass.
- **Internal work.** 75 `test(...)` commits hardened daemon fixtures, guards and Linux-CI parity (including an automatic advisory test run after every ungated landing, scoped to Loom's own repo); 20 `docs(...)` commits extracted and corrected decision records; and 11 `perf(...)` plus 6 `refactor(...)` commits trimmed hot paths (bulk-loading boot-reconcile's per-session DB reads, making a couple of pty caches LRU, indexing an orchestration lookup) and removed dead code. Most of it changes tests, docs or internals with no user-visible behavior change.

### Fixed
- **The stored-credential env-var deny list closes more gaps, and a credential it silently de-provisions is now surfaced.** The deny list used by a credential's env-var name (both at ask time and as a resolve-time backstop) now also blocks TLS/CA/proxy-bypass names (`SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_USE_ENV_PROXY`, and the `NPM_CONFIG_`/`PIP_` prefixes) and a load-bearing-clobber class (`SHELL`, `COMSPEC`, `SYSTEMROOT`, `TEMP`/`TMP`/`TMPDIR`, `APPDATA`/`LOCALAPPDATA`). Widening the list can silently stop delivering an existing credential that was valid under the old rules — `GET /api/projects/:id/delivered-credentials` now marks such a row `deliverable:false, reason:"reserved-name"`, and the daemon files one durable audit event per row (never repeats on a later spawn). If one of your own credentials is affected, revoke it and re-ask under a project-specific name (e.g. `MYAPP_ANTHROPIC_KEY` in place of `ANTHROPIC_API_KEY`).
- **The stored-credential env-var deny list now also covers the Codex harness's own auth/config vectors, several package managers, and a shell/interpreter-injection class.** New prefixes: `CODEX_` (the Codex CLI's own `CODEX_HOME`/`CODEX_API_KEY`/`CODEX_ACCESS_TOKEN`/sandbox-override vectors — credentials are delivered to Codex spawns the same way they are to Claude), `OPENAI_`, `YARN_`, `UV_`, `BUN_CONFIG_`, `OPENSSL_`. New exact names: `SSLKEYLOGFILE`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `JDK_JAVA_OPTIONS`, `PERL5OPT`, `PERL5LIB`, `RUBYOPT`, `RUBYLIB`, `XDG_CONFIG_HOME`, `PATHEXT`, `WINDIR`, `CARGO_HTTP_CAINFO`, `BUNDLE_SSL_CA_CERT`, and `NODE_REPL_EXTERNAL_MODULE` (the existing `NODE_*` names stay exact, not a prefix — `NODE_AUTH_TOKEN` is a legitimate credential name a `NODE_` prefix would block). A small exact-name allow list is checked before each new prefix deny, for the one legitimate human-typed auth token each family has: `YARN_NPM_AUTH_TOKEN`, `UV_PUBLISH_TOKEN`, `UV_PUBLISH_PASSWORD`, `BUN_CONFIG_TOKEN`, `CODEX_GITHUB_PERSONAL_ACCESS_TOKEN` — a near-sibling redirect/config name in the same family (e.g. `UV_INDEX_URL`, `BUN_CONFIG_REGISTRY`, `CODEX_HOME`) still stays denied. As with every prior widening, a newly-denied name can de-provision an existing credential (`deliverable:false, reason:"reserved-name"`) — revoke and re-ask under a project-specific name. **The `OPENAI_` prefix is a deliberate, non-free tradeoff, same as `ANTHROPIC_` before it:** it also blocks a legitimate `OPENAI_API_KEY` you stored for your own app. If that's you, re-ask under a project-specific name (e.g. `MYAPP_OPENAI_KEY`).
- **Companion reliability, continued.** A hung voice, media or chat-reply send now times out and reports as unconfirmed instead of hanging; inbound messages are now serialized per binding; a git commit warning now surfaces in the companion the same way it already did on the web; the heartbeat prompt and the proactive-home field now show their real effective value on the masked config instead of a stale or inferred one; and a manager reporting its queue has drained no longer pushes a repeat chat alert each time it re-reports a drained queue — the alert now fires once until the manager reports being busy again.
- **Project and task correctness.** A repo key that collides with a task worktree directory — including a case-only collision on a case-folding filesystem — is now rejected at creation; a vault-only project is now recorded as an explicit fact instead of inferred from git state; a `vaultPath` that aliases a code repo or another project's repo is refused on every create and update path, not just some; and a released task deferral now returns the persisted row and keeps its cleared-edge overlay even if the write that triggered it fails.
- **Webhook delivery dedupes correctly.** Inbound GitHub and generic webhook deliveries are now deduped on a signed value, a cooldown-blocked replay now gets a `429` through the durable nudge path, and a delivery's dedupe row is only undone when that specific delivery's fire had no effect.
- **Outbound connection fetches are bounded and diagnosable.** Every connection fetch (SonarQube today, future connectors the same way) now goes through one helper that never follows a redirect, and a failed fetch's real underlying error code is now read correctly instead of being lost.
- **Daemon stability.** Secret-bearing fetches are bounded by timeout, size and redirect count; signal handlers and graceful shutdown are now registered before the boot sequence's own awaits, so an early boot failure can still shut down cleanly; a hung graceful shutdown is force-exited by a watchdog on a monotonic clock; and sessions are deleted atomically with every foreign-key child cascaded. Loom's own database layer now refuses to open the real `~/.loom/loom.db` from a test or ad-hoc script; only the daemon opens it by default.
- **The CLI is more careful about what it starts, stops and kills.** `loom stop` now verifies a recorded pid's command line before hard-killing it; detached starts are serialized with an OS-level lock; `LOOM_HOME` is carried into the Windows service task and systemd unit values are quoted; and `loom update` now stops a daemon with no PID file instead of hanging or failing silently.
- **Small MCP and skills fixes.** `skill_edit` no longer corrupts a `$`-containing replacement pattern; `question_resolve` no longer races an owner's terminal reply against an agent's own turn; and a tilde (`~`) in a repo path now expands consistently across the REST, Setup and Platform create/update paths.
- **Minor reliability fixes.** Codescape's supervised child process now has a bounded memory ceiling and its npm `cmd`-shim parser is hardened against malformed input; the shared Python venv now shares one in-flight create/install across every consumer instead of racing duplicate installs; and a stale cached executable path now re-resolves instead of sticking forever.

## [0.30.0] — 2026-09-28

**A Codex-harness, merge-integrity and decision-record release.** A profile can now run the Codex CLI instead of `claude` (experimental, off by default), the merge path was hardened so a gate pass is tied to the exact commit it ran on, decision records became a first-class part of the doctrine and tooling, and the board gained parent links and typed relations. Remote access grew a Tailscale Serve path, and project secrets are now masked in API and MCP responses.

### Added
- **A merge-gate interval for projects whose merge gate is switched off.** A human-only `orchestration.mergeGateInterval` (1–1000, next to the existing merge-gate switch) lets that many branches land ungated, then the landing that would exceed it runs the real gate command — fail-closed, and a pass resets the count. A red periodic gate owes the next landing a gate until one passes, and the failure records the range of unverified commits on main since the last pass. A batch counts each branch it lands, ungated landings are recorded as `skipReason:"gate-interval"` (never a pass), and `[loom:merge-done]` states "ungated X/N". Managers and workers can read the cadence and counter on `my_context` and `worker_merge` but can never set it — not even the Platform Lead; new human-only `GET /api/projects/:id/merge-gate/status` and `POST …/gate-next` ("gate the next merge") endpoints back the UI.
- **Tailscale Serve (and other same-host reverse proxies) are now supported as a read-and-steer cockpit — not yet verified against a live Tailscale node.** A human-only `remoteAccess.proxyPort` opens a third listener bound to `127.0.0.1` only, and a human-only `remoteAccess.trustedProxyOrigins` names the exact origins the proxy fronts. Every request on that port is remote-class whatever its `Host` — gateway token required, Tier-1 surface only, view-only terminals, `/internal/*` and the local access credential unreachable — because on the two extra listeners (this one and the remote one) the trust class follows the listener a request arrived on, decided in one place, rather than a peer address or a header a proxy may rewrite; on the daemon's own port it still follows the peer, so a proxy must never be pointed there. The cockpit's static files are served to that class without a token; the browser keeps the gateway token in its own per-origin key (`?gwtoken=`) with its own banner, separate from the loopback credential. Off by default; needs `remoteAccess.enabled`, a gateway token and a restart; a `Tailscale-Funnel-Request` is refused on every route of the proxy listener. The proxy must preserve the original `Host`. Tested only against a minimal in-test Node reverse proxy over plain HTTP. See the Remote access docs.
- **A default-harness setting for new workers.** A human-only `harness: {default, scope}` config key at the platform and project level fills a profile's unset `harness` for freshly spawned workers (profile > project > platform > claude). It never migrates a running session, and `scope: "fleet"` is rejected until codex is ready for non-worker roles.
- **An experimental Codex CLI harness.** Off by default: a profile's `harness` (now a first-class Profiles UI control) runs a session on the Codex CLI instead of `claude`, pinned on the session, so a worker's recycle, resume and fork keep it while a manager or platform-lead recycle re-resolves it. Workers get a condensed doctrine in their worktree's `AGENTS.md`; manager, platform, auditor and setup sessions get a pointer to their role's doctrine skill atop the kickoff, plus a note telling the session to read any by-name skill instruction from the skill store (the seeded "load your doctrine skill" clause is rewritten to match). Loom's own MCP servers are pre-approved, a profile's model pin is passed to Codex, and a worker's changes are committed onto its own branch when it reports done (Codex's sandbox cannot write `.git`). The fleet and terminal views tag Codex sessions (and claude sessions too when a view mixes harnesses). It is narrower than `claude`: no context or usage telemetry (a manager falls back to a turn-count recycle), no fork (forking a Codex session is refused with a 409), and `allowDelta` is ignored.
- **A drain view for a default-harness change.** The default applies to freshly spawned workers only. A human-only `GET /api/harness/drain` compares each live session's own resolved spawn harness with the one it is running and lists those that differ, a human-only `POST /api/harness/switch-now` nudges the idle managers and platform leads in that list to recycle (a nudge the manager then acts on), and Settings shows the default-harness panel plus a drain banner. A manager or platform-lead recycle now re-resolves its harness, while workers stay pinned; an agent that needs restricted tools, a browser, document conversion or capabilities stays on `claude` when the default is Codex, and `worker_spawn` says so.
- **Decision records are a first-class practice.** Load-bearing decisions live in `docs/decisions/<id>-slug.md` (or `docs/adr/`), and source points at them with a short `@decision <id>` anchor. Reading an anchored line injects that record's title and its "Do not" section — bounded, at most 10 records per read, each emitted once — instead of the whole narrative. Managers can look records up with `decisions_for`; an anchor lint flags orphaned, over-long and malformed anchors and unanchored long comment blocks (and, in a full CLI scan, colliding or oversized records), while a worker's report and merge review surface only newly added unanchored long blocks; `project_init` seeds the store for code and vault projects; note-only projects can anchor in Markdown; and the doctrine skills now teach writing one. A long extraction moved decision narrative out of source comments into records across the daemon and web.
- **Board cards can have a parent and typed relations.** A card can name a parent and declare `blocks`, `related` and `discovered-from` relations, same-project only, validated once against the combined graph and written atomically with the card (only the `blocks` cycle check also spans projects, for a relocated card); reads take a `ready` filter, and the board and card drawer show the parent, child progress and relations.
- **`worker_revive` — a merged worker can come back with its conversation to fix its own landed commit.** It forks the worker's engine conversation into a fresh worktree cut from current main, bound to a follow-up card you file first; it is refused for a live worker, an unmerged one, a Codex worker, or a rotated transcript.
- **A tripwire for main moving without a Loom landing.** A worker's worktree shares the canonical `.git`, so it could move the mainline ref past the merge gate. Loom now keeps a per-repo watermark of main and, on solo merges, `merge_batch` and at boot, raises a `[loom:mainline-moved]` alert to the manager plus a durable `mainline_moved_outside_loom` event when main moved without a Loom merge. It is a tripwire, not a sandbox or a refusal: every git read is bounded, an error skips the check, and only strong signals alert.
- **A per-project, human-only switch to turn the merge gate off, and a cadence view for it.** With the gate off, merges land ungated and are recorded as skipped rather than passed; Overview shows a cadence strip and Settings a cadence panel for the interval above.
- **A stored credential can be delivered into a project's session environment.** A secret the owner types into a credential request is encrypted at rest and injected as an environment variable into every new or resumed session of the project, with no re-typing. Names are validated and loader/injection variables (`PATH`, `NODE_OPTIONS`, `GIT_*`, `LOOM_*`, `LD_*`, …) are refused. A delivered credential can be revoked without deleting its session — that stops future delivery, not a session already running — and project Settings has a write-only `sessionEnv` editor.
- **A SonarQube connection preset.** Settings → Connections validates a SonarQube or SonarCloud host and token live before saving, so an agent granted it can read quality-gate status, issues and coverage without seeing the token (see `docs/connections/sonarqube.md`).
- **Reclaim `node_modules` from retained worktrees.** A Settings action frees the dependency directory of retained worker worktrees where every session that ever held the path is unresumable ("dead") and the worktree has been idle for at least `minAgeHours` (24 by default).
- **More to see about a worker and the board.** `worker_status` and `worker_list` carry pending-queue depth, context size and whether the worker's harness reports context telemetry; session reads expose `turnSeq` and `lastEngineOutputAt`; a manager with no context telemetry is recycled on a turn-count fallback; a schedule occurrence missed while the daemon was down is recorded; the board explains a quiet board's cause and its release set; a pending owner Request can be amended in place and flagged when stale, and its linked card lane can be snoozed; and a task's deferral can wait on an owner Request being answered.
- **Manager reads that fit the tool-output limit.** A project-scoped `events_search`, `schedule_list`/`schedule_get`, a `fields:[…]` projection on task, gate, request and event reads, `countsOnly` aggregates on `events_search` and `gate_history`, `tasks_get` body excerpts, and NDJSON spills for large event and batch reads.
- **Small remote-device and operator conveniences.** `loom open --print-url` prints a tokenized cockpit URL for a tunnelled device; the cockpit shows a "writes are locked" state when a browser has no local access credential and tells a remote terminal viewer its pane is view-only; the remote gateway-token 401 carries a machine-readable code and hint; and the daemon snapshots the resume doc at boot and reaps unresumable session scratch dirs.

### Changed
- **Sessions Loom spawns now bypass HTTP proxies for loopback.** `127.0.0.1`, `localhost` and `::1` are always appended to `NO_PROXY`/`no_proxy` in a spawned session's environment (your existing entries are kept, both spellings end up identical), so a local debugging or corporate proxy can no longer relay a session's MCP calls to the daemon and get them refused.
- **A request to the daemon's own port carrying proxy-style headers is now treated as remote even when proxy mode is off.** `X-Forwarded-*`, `Forwarded`, `Via`, `X-Real-IP` and `Tailscale-*` used to lower trust only while trusted-proxy mode was configured; now they always do. A tunnel such as ngrok or cloudflared pointed at the daemon port with no remote access configured typically adds such headers (vendor behaviour we haven't verified), so it now gets a `403` (body `code: "proxy-shaped-header"`, plus a header-name-only daemon log line) instead of full loopback trust. Point a reverse proxy at `remoteAccess.proxyPort`, and keep local HTTP proxies (`HTTP_PROXY`/`HTTPS_PROXY`) away from `127.0.0.1`/`localhost` with `NO_PROXY`. A proxy that rewrites `Host` and adds none of these headers is still indistinguishable from a local client.
- **Anything arriving on the remote listener is now remote-class, even from a loopback peer.** Before, a same-host connection to the remote port was trusted as loopback (no token, loopback-secret writes); it now needs a gateway token and reaches only the Tier-1 surface, like any remote caller. The daemon's own loopback port is unchanged.
- **README and landing-page copy refreshed** to describe the product as it stands at 0.30.0 — the previous full pass was at 0.23.0. A last pass before release brought the Codex harness (non-worker roles now get doctrine as a kickoff pointer), board relations, merge-gate switch and outbound-traffic descriptions, the landing pages' Tailscale Serve mentions, and the multi-harness parity matrix up to date. Two claims were not merely stale but wrong, and both faced the public: the skills section said Loom's project-local skills *shadow* your personal `~/.claude/skills` when Claude Code's precedence is the opposite (which is why Loom's skill names are chosen not to collide), and "Reach Loom from another device" said a first-class authenticated remote bind was "not offered today" when the machinery for one had already shipped (gateway tokens, a fail-closed per-route trust tier, mandatory TLS off a tailnet, remote rate limiting). Newly described: batched merges and reduced gates, the Gates page, multi-repo and reference repos, the local access credential, decision records, the opt-in Codex harness, the Elevated Operator, and the companion's git lever and lead mode.
- **The Remote access page now documents the local access credential.** Its tunnel instructions predated the loopback write guard, so following them from another device produced a cockpit that read fine and failed every write with a 401 — the token only ever arrives via a `?token=` query param and is stored per browser origin, which `loom open` hides on the host. The one-per-device step and the credential's location are now written down in both the page and the README.
- **A fact-check pass corrected the claims that refresh got wrong**, followed by an independent re-check that caught more. The remote-access story was the worst of it and is now described as it actually behaves: **Tailscale Serve was described as unsupported** (the CSRF guard refuses a `.ts.net` `Origin` before any other check, so writes and every WebSocket 403 through it) — superseded later in this same release by the trusted-proxy listener above, an SSH port-forward is the single recommended path with its one-time token step and what failure looks like before you do it, the direct bind is described as an authenticated **API rather than a cockpit** (the web app's own routes aren't remotely reachable) with its `bindHost: "0.0.0.0"` 403 and its effect on local `loom status/stop/open` spelled out, and every mutating `curl` on the page now carries the `Authorization: Bearer` header it has needed since 0.28.0. Elsewhere: the Gates page has no kill switch on a run; the Elevated Operator's "never a force-push" binds its MCP tool, not the session's own shell; revoking a delivered credential is de-provisioning, not containment, and doesn't reach a running session; the decision-record store is scaffolded only for a project Loom creates, not one you bind; the skills editor three-way-merges `SKILL.md` while other files get a per-file take-mine/take-shipped; the Codex harness is worker-shaped by doctrine rather than by enforcement; the Platform operator archives projects but not agents or profiles; enabling the scheduler needs a daemon restart; and the site quickstart's from-source line now builds before it runs the daemon.
- **The "nothing leaves your machine" claim is now an honest list.** The README and the site said Loom adds no cloud service of its own and left the reader to conclude nothing goes out by default — which was wrong in three ways: a plan-usage poll to `api.anthropic.com` every 60s carrying your Claude OAuth token, an update check against `registry.npmjs.org` every 6h on an npm-installed daemon, and the package-manager install that runs when a worker's worktree is created. All three are now named, with the off switch where one exists (`LOOM_SUPPRESS_USAGE_POLLER=1`) and the plain admission where none does. What Loom never does — upload your code, transcripts, or history, or run a service of its own — is stated as that, rather than as an absolute about all outbound traffic.
- **A project-config PATCH now deep-merges.** At 0.29.0 `PATCH /api/projects/:id/config` replaced the entire stored override; it now merges the submitted fields into it, deleting a path is explicit (`unset`), `replace: true` restores whole-override replacement, a PATCH that writes and unsets the same path is refused, and a platform-config PATCH deep-merges `remoteAccess` so setting one field can no longer wipe the rest of the block.
- **Gate defaults and ceilings moved.** The default `gateCommandTimeoutMs` is now 10 minutes (was 2) and its ceiling is 60 minutes; the project-memory `budgetTokens` ceiling is now 25,000. The deploy-command timeout default is unchanged.
- **Merges do less redundant work, and lose less.** A branch whose content already reached main now finishes as already merged without running the merge gate; a merged worktree that still holds uncommitted work is kept instead of force-removed; and a worker's own gate self-check now queues behind a same-repo merge gate rather than racing it, and, when more than one gate slot is configured, one project is held to at most half the slots (rounded up) while another project has an admissible gate waiting.
- **Card titles and squash subjects are checked.** On agent writes, a card title whose leading `type(scope):` prefix names a type outside the Conventional Commits set is rejected (a title with no type-shaped prefix is accepted and coerced at merge time, and `allowNonConventionalType` overrides the check), and a title containing an HTML entity (`&lt;`, `&gt;`, `&amp;`, `&quot;` or a numeric entity) is rejected (`allowHtmlEntities` overrides it). Human REST edits are not checked at write time; instead the merge refuses a squash subject carrying an entity. The title becomes the commit subject on main, so these catch a bad one before it lands.
- **Project memory is delivered more carefully.** A pinned note can be gated behind a touched-path glob, `memory_write` warns when a note is the next eviction candidate, an unchanged digest is no longer re-injected on every resume, and the kickoff reserves budget for pinned notes it cites by key.
- **Some engine tools are now denied to Loom-driven sessions.** Worker, setup, auditor, workspace-auditor, assistant and manager sessions have the engine's own self-scheduling tools removed (`wake_me` is the sanctioned wake). Assistant, auditor, workspace-auditor, manager, platform and setup sessions are denied the engine's transcript store (`~/.claude/projects/**`), and a worker is denied every other project's transcripts. The transcript deny is a best-effort deny-list over a database-derived set and fails open on anything not enumerated (for example a non-Loom `claude` session's transcripts elsewhere on the host); it is a permission deny on the engine's file-read tools, not on a shell command, and applies to `claude` spawns only — not a structural guarantee. Every session also gets `LOOM_SCRATCH_DIR` and UTF-8 Python I/O.
- **Internal work.** 127 `test(...)` commits hardened daemon fixtures and guards, and 15 `refactor(...)` commits tightened profile/config typing and moved decision prose. Most of it changes tests, types or comments; two test-typed commits also carry small changes — a merge-verdict cache fix (listed under Fixed) and a tool-description wording change.

### Fixed
- **A merge gate pass is now tied to the exact commit it ran on.** A pass is refused, and not cached, when the branch tip moved after the gate spawned, left and came back mid-gate, or the worktree was dirtied; a merge verdict is cached and stamped under the tip its final gate actually ran on; a cached rejection is re-gated once main has advanced; a squash-time refusal after a passing gate is no longer cached; and a failed gate keeps its slot and repo guard through its retry, with a settled red recorded whatever ended the retry chain. One limit: the round-trip detection reads the branch reflog, so a repo with `core.logAllRefUpdates=false` records none and a tip that leaves and comes back mid-gate is invisible there. A `merge_batch` re-verifies each candidate's tip against the reviewed tip at assembly, never deletes a commit that landed during its gate, releases the repo guard and reports per-candidate outcomes if a step after a passing gate throws, and no longer counts a batch cancelled while queued as a gate red.
- **The canonical merge path no longer runs worker-set merge drivers or honours replace refs.** A worker's worktree shares the `.git` the merge runs in, so a worker could set `merge.<name>.driver` in the shared config (or a `refs/replace/*` entry) and have the daemon's own merge run its command or stage swapped content. The canonical merge path now blanks merge drivers (a project's own custom driver now surfaces as a visible merge conflict rather than running), disables replace refs, strips `GIT_CONFIG` and other scrubbed environment keys case-insensitively on Windows, and reads Loom's merge trailers only from the message's final trailer block. This is not a sandbox: the wider shared-`.git` command-execution class (hooks, `filter.*`, `core.fsmonitor`, diff `textconv`/`external`, `gpg.program`, `core.sshCommand`) and a direct `git update-ref` of main are deliberately not hardened, because workers are trusted by design (owner decision); the new mainline tripwire above is the detector for the last one.
- **Two verified routes from worktree removal to a repo checkout are closed.** On Windows, a worker could plant `node_modules` as a junction to the primary repo and a recursive worktree removal would follow it and empty the repo. Removal now deletes the directory first with a delete that does not follow a link (POSIX behaviour was reasoned from git's source, not tested), and refuses any target outside the worktrees root or that is, or contains, a registered repo. This closes those two routes; it is not a blanket guarantee.
- **A batch-held branch that gets late commits is reviewed and landed as exactly those commits.** When `merge_batch` retains a branch because its worker committed during the gate, the manual merge used to diff against the branch's original fork point, so a late revert showed as nothing and could squash to empty and be silently lost; it is now reviewed and landed by its late-commit range, cherry-picked in order onto main (a merge commit carrying content of its own is refused). A retain hold is now scoped to its repo, so a retargeted task's merge in another repo cannot release it.
- **Project secrets are now masked in API and MCP responses.** A project's `sessionEnv` values were echoed by the projects listing, project reads and write responses, `project_configure`, `my_project` and other MCP project echoes, and retained in config history every time a secret was rotated. They are now masked at every one of those sites, a masked value is rejected on write, a new dot-bearing key or a `__proto__` key is refused (an already-stored dotted key can still be rotated), and pre-fix cleartext values in stored history were masked in place at boot (same-length filler, so a value's length stays visible; the database is not vacuumed).
- **Remote access hardening.** The remote rate limiter's key map is bounded under a many-address spray; one guesser can no longer lock out a whole shared IP; remote terminal sockets are read-only with host shells loopback-only, and repaint frames are rate-limited; a rejected WebSocket upgrade's socket is destroyed; a direct bind accepts `0.0.0.0` while loopback tooling keeps working; the Agent Runs API authenticates past the loopback write guard; and `loom open --print-url --host` accepts only the loopback names the daemon serves.
- **Large MCP reads spill instead of overflowing.** `board_list`, `board_get`, `decisions_list`, `memory_list`, `skill_list`, `list_all_projects`/`profiles`/`schedules`, `agent_get`, and `agent_update` (on the platform and setup surfaces; the manager surface still returns inline) and the companion's `memory_read`/`skill_read` now spill an oversized result rather than failing; transcript tools truncate an oversized turn inline; and `question_pull` is a bounded pull-and-consume.
- **Fewer false "message lost" alarms.** The prompt paste-wrap check now accepts the composer's trailing-whitespace trim and the CLI's own pasted-content wrap, classifies one- or two-character deviations as near-misses, catches a same-length content divergence, and no longer treats an unrecognised mismatch as a loss by default; a busy marker split across output chunks is no longer missed.
- **Recycle and crash recovery.** A manager or platform recycle whose successor dies before it is ready is recovered or unlinked, a recycle settle loop lost to a daemon restart is recovered, a retired successor is never auto-resumed, a failed recycle no longer marks its predecessor superseded, a worker row is marked exited when its spawn throws, wake-mode triggers, polls and webhook targets are carried across a manager recycle, and the worker cap counts an in-flight spawn once.
- **Codex reliability.** The trust dialog is detected whether or not Codex renders spaces as cursor-forward escapes, its startup update prompt is suppressed, submits wait for boot readiness and are confirmed or retried (and chunked against ConPTY truncation), the measured TUI character-drop class is ASCII-folded, a worker's final turn no longer renders twice, engine-id capture ignores a predecessor's rollout file, an MCP server Codex cannot mount is reported loudly, and a boot-stuck worker is named honestly on `worker_status`.
- **Daemon stability.** An EPIPE on stdout/stderr writes, and on the supervisor's own stdout, is swallowed instead of crashing the daemon, more than one `crash.log` generation is kept, and `daemon_restart` is refused when no live supervisor can be confirmed.
- **Board, profile and worker-status correctness.** Blocks cycles are checked across projects and `resolved` is computed from the blocker; a deferral reason can't be silently overwritten; a PUT to a bundled auditor profile no longer 400s and profile adopt/reset now include `harness` and reset omitted optional fields; a worker's git status reads non-ASCII and renamed paths losslessly; and the merge-gate failing-test scan strips ANSI codes, headlines a file's first failure with a count, and surfaces declared warnings on a passing gate.
- **Web polish.** The Skills page states the real personal-versus-project skill precedence, the terminal tile header no longer wraps with a harness badge, a pasted credential is proven with a guarded probe before the writes-locked state clears (and its 401 no longer also pops a blocking alert), and the drain banner no longer presents the scope default as every row's destination.

### Removed
- **`/graphify` bundled skill removed.** The opt-in graphify code-graph orientation skill is gone from Loom's built-in surface — Loom never validated or updated the doctrine against the underlying third-party tool after it was first added. graphify itself is unaffected; a user who installs it separately can still use it, just without Loom's own shipped doctrine for it.

## [0.29.0] — 2026-09-06

**A batched-merge and fleet-visibility release, with a follow-on trust-boundary pass.** The merge gate can now land a whole batch of ready branches in one run instead of one gate per branch, the web app moves from polling to a live fleet status feed, and Project Memory and manager reliability both pick up real observability. Three more loopback endpoints — left open by 0.28.0's first pass — now require the same access credential as every other write route.

### Added

- **Batched merges.** `merge_batch` gates a whole set of ready branches on one repo in a single run and lands each as its own squashed commit, instead of one gate per branch. A manager reviewing a batch can see each candidate's own real (uncoerced) tip-commit subject and any non-tip commits before committing to the batch, so a bad title is still caught pre-merge.
- **A live fleet status feed.** The web app now consumes an orchestration-status change-feed pushed over `/ws/fleet` instead of polling for gate/merge state; the Gates page attributes a batch-fallback merge back to its parent batch and always renders a real value instead of an em-dash.
- **Deeper gate observability.** A gate run's per-file test timings now survive a killed run instead of being lost; `gate_history` can answer whether a given test file has failed before; a passing gate now reports the same per-step breakdown a failing one already did.
- **Project Memory becomes more visible.** The Memory UI now shows a note's inbound backlinks; every note injected into a kickoff is stamped with its version and date plus a staleness warning; writing a pinned note now warns at write time if it will starve a lower-priority tier out of the kickoff budget, instead of the problem only surfacing later.
- **A Settings panel for a manager's resume-doc rotation policy** (its size markers and commitments floor), editable by hand instead of only via a raw config patch.
- **Full archived-session search.** Session search now covers the whole archived set, not just whatever page happened to be loaded.
- **An emergency context-window floor.** A manager now gets force-recycled at a configurable ~90% of its context window instead of running on until it silently degrades.
- **A long-unanswered owner Request now escalates** to a direct human alert instead of sitting in the decision inbox indefinitely.
- **Live worker capacity is surfaced to managers.** `worker_spawn` and every `worker_list` row now carry a `{cap, live, inFlight, free}` snapshot, so a manager no longer has to hand-transcribe its own concurrency budget or provoke a rejection just to learn it's full.
- **MCP tool calls are now logged** alongside pty writes and hooks, closing what had been the one structurally-unlogged inbound path.

### Changed

- **The remaining loopback trust-boundary gaps from 0.28.0 are closed.** `/internal/update` and `/internal/shutdown` (loomctl's own update/shutdown endpoints) and `/ws/companion`'s inbound path now require the same bearer credential as every other write route; the SessionStart hook relay now requires a per-session token minted at spawn instead of accepting any caller-supplied session id. **Honest scope:** under same-machine, same-user co-residency with no sandbox, a caller that deliberately reads the target session's own settings file can still recover its token — this closes the zero-effort guess-a-session-id path, not a determined one.
- **Same-sender messages now coalesce, not just Loom's own warnings.** A run of consecutive queued messages from the same sender — a manager's direction, a worker's report, a companion's inbound turn — now lands as one turn instead of one per message, while messages from different senders still drain separately, so two senders' distinct instructions can never be mashed together. Restorable to the old always-coalesce behavior via a daemon setting.
- **Gates run narrower and faster where it's safe to.** The reduced-gate classifier now covers `scripts/**`, root docs, and asset-only changes, and a qualifying batched merge reduces its own gate cost further.
- **A worktree that vanishes out from under a session is now reported** to both the worker and its manager instead of surfacing later as an unexplained failure.

### Fixed

- **Message delivery reliability, continued.** A give-up/retry sequence can no longer land a duplicate physical write or leave a give-up unconfirmed; a replay can no longer be reported as an established loss when it wasn't one; a coalesced turn's sender and owner text are now derived from one source so a multi-sender batch can't split them; and a prompt-mismatch notice now carries the fields needed to tell a benign offset from a real one.
- **Merge and git integrity, continued.** A batched landing now verifies its path-set the same way a solo merge does; an empty commit during a batch landing now fails closed instead of landing silently; a worktree recut now captures what a discarded dirty state actually contained; and a dirty or untracked canonical-branch collision is now caught and refused at merge admission instead of corrupting the merge.
- **Manager and worker lifecycle notices.** A manager stuck repeating one blind turn, or repeating an identical tool call within a turn, is now detected instead of running on unnoticed; a crash-resume no longer tells an already-blocked worker to just continue; and a batch-forfeit or restart notice now names what actually happened instead of overclaiming.
- **Board and task correctness.** `held`/`heldBy` are now returned by task list reads; a released deferral's reason is folded back into the card body instead of being lost; and a capped task-list read now signals truncation instead of silently reading as a complete answer.
- **Companion reliability.** A Companion that emits turns with zero chat replies is now detected; a Companion armed onto an already-live session now respawns correctly instead of colliding with it; and a truncated alert now flags that it was truncated.
- **Codescape (the optional code-graph MCP) reliability.** A live-but-slow-to-report code-graph server is no longer abandoned as dead; its port-detection race is closed; and its port-report timeout is raised to give real I/O contention enough headroom to report in.
- **Daemon shutdown/restart safety.** A restart now waits out an in-flight merge's danger window before exiting instead of racing it; shutdown now survives a destroyed stdout/stderr instead of throwing during teardown; and a rare node-pty ConPTY kill race can no longer crash the daemon outright.
- **Web UI polish.** The Settings project-link picker no longer overflows on a long name; `/settings` no longer overflows horizontally at narrow widths; the Gates page's long-run cue now scales to each row's own configured gate timeout instead of one fixed threshold; and a Companion's shared-viewer terminal now correctly renders read-only.

## [0.28.0] — 2026-08-07

**A trust-boundary release.** Loom's loopback gateway used to treat *any* process on the machine as if it were the human at the browser — which, on a workspace whose whole purpose is running coding agents with shell access, meant an agent could reach past every "human-only" guard by curling the local API. This release closes that for writes, and closes a second path by which agent-authored text could arrive in the owner's own role slot. Alongside it: a batch of merge-gate correctness fixes and another pass on message delivery.

### Added

- **A local access credential for the loopback API.** Every non-GET `/api/*` route and the `/ws/term` terminal socket now require a bearer secret (generated at boot, `0600`, under `LOOM_HOME`), even from `127.0.0.1`. `loom open` / `loom start` embed it in the browser URL, so the normal flow is unchanged; what stops working is an unauthenticated process on the same machine driving the API directly. **Honest scope:** this closes the incidental bypass, not a determined one — anything that can read your home directory can still read the key file. Real isolation for agent shells remains a separate, larger question.
- **A declared Windows floor.** Loom now documents (README) and enforces at install time (`install.ps1`) a minimum of Windows 10 build 18309+ (version 1903, May 2019, or later) or Windows 11 — the floor node-pty itself requires to use ConPTY instead of falling back to winpty. This isn't a claim that older builds are broken today; Loom has simply never tested or claimed support for that winpty fallback, and a future node-pty upgrade removes winpty entirely, so an unaddressed older host would eventually lose the ability to spawn `claude` at all rather than hit a documentation gap.
- **Disk I/O sampling in the gate's host-sample schema**, so the one resource that can discriminate a spawn-poll failure is no longer the one going unmeasured.
- **A diff-scoped presence gate for newly-added raw-sleep synchronisation probes**, plus a `sleepPast` helper — new fixed-wait races get caught as they're written rather than after they flake.

### Changed

- **A Companion can no longer be driven through a raw terminal.** Text written to a Companion session via `POST /api/sessions/:id/input` or a `/ws/term` stdin frame used to land as *owner-authored* input, indistinguishable from the human's own keystrokes — which meant an agent could compose words the Companion then acted on in the owner's name. Both routes now refuse a Companion outright; its own chat surface is unaffected.
- **A merge that can't safely skip the gate no longer skips it.** The inert-change classification is re-derived after the repo guard is held and re-checked against the branch as it stands at admission, so a commit landing during the wait can't ride a stale eligibility proof onto main ungated. The emit-compare gate also now fails closed when fixtures change.
- **A waiting inert merge lands instead of being rejected**, turning a guaranteed self-abort into a successful merge.
- **Clearer merge-gate outcomes.** A cancelled single-file retry now records a `gate_history` row instead of vanishing from the duration and rejection-rate series, and the transient-kill retry no longer books a cancelled-while-queued first attempt as a rejection.
- **`run_gate`'s idle watchdog stops crying wolf.** It called a gate "possibly wedged" from elapsed time alone; it now reads the same idle clock the gate's own auto-extend uses, so a long-but-productive gate is no longer reported as stuck.
- **`served_status` no longer says an assets-only merge needs no restart** — an `assets/skills/**` change leaves every agent on the old skill until one happens.
- **The dev-server and serve-static helpers now honour one contract**, recording both pid and the actual bound URL. A consumer no longer has to guess between `127.0.0.1` and `localhost` — a guess that fails against a perfectly healthy IPv6-only server.

### Fixed

- **A reduced merge gate could reject a correct change without running it.** For a test-only diff, the gate invoked each changed test file directly, without the fresh temporary `LOOM_HOME` the test harness normally provides — so any test with a "don't run against production state" guard refused to start, and the merge was rejected as a test failure that never actually ran. Changed test files now run through the harness.
- **Stale notices no longer redeliver byte-identically.** A prompt-mismatch notice could be delivered a second time, identical to the first, with nothing marking it as a repeat; repeats are now suppressed and the suppression is visible to the managing session. *(The re-mint path this guards is code-reachable but has no observed instance — both duplicates examined were delivery-layer, not re-mints. It closes a real gap; it is not a fix for the duplicates actually seen.)*
- **A recognized replay no longer suppresses the wrapper-deficit verdict**, which had the benign case reporting an established loss.
- **Same-millisecond ties no longer decide things arbitrarily** — event sweeps and directive ordering both break ties by position rather than raw timestamp, so a tie can't skip a genuine crash recovery or fire a superseded park notice.
- **The daemon test suite stopped leaking a temp `LOOM_HOME` per run.** 221,297 stray directories had accumulated, and enumerating that directory had grown to cost 6–13s on every operation touching it.
- **A wedged worktree removal is surfaced to the merging manager** instead of a warning nobody reads.
- **`list_all_tasks` no longer inlines a 56k single-line JSON blob** — it spills as NDJSON, and both board reads gained a counts-only mode.
- **Duplicate-card detection now requires a strong identifier.** Weak code-symbol evidence alone had produced five spurious refusals.
- **An IPv6 test control no longer passes a bracketed host to a socket connect.** It was tolerated on Windows and rejected on Linux, so the change passed every merge gate and failed CI.

## [0.27.0] — 2026-08-06

**A message-delivery and merge-gate reliability release.** A further hardening pass on the pty
message-delivery layer closes several ways a turn or a worker report could be silently lost, misrouted,
or misdiagnosed as stuck; the merge gate gains fairer admission and clearer, non-misleading outcomes; and
managers pick up a handful of small visibility and automation additions.

### Added
- **`peer_message_status`** lets a manager verify a peer message it sent actually landed.
- **Unresolved worker reports are now surfaced** to a manager instead of silently sitting unactioned.
- **`escalation_status` distinguishes triaged from resolved**, so a manager can tell whether the Platform
  Lead looked at an escalation versus closed it.
- **`rate_limit_bailed` is now event-trigger eligible**, so automation can react when a session bails out
  on a rate limit.
- **A skill-currency warning at merge time.** Merging a change to a bundled skill now tells the manager
  the live copy won't update until a restart or an explicit adopt.
- Codescape is now surfaced in manager and worker prompt blocks when the project has it configured.
- A passing merge gate now reports the same per-step breakdown (and gate-concurrency stamp) a failing
  one already did, instead of a bare pass.

### Changed
- **Docs-only diffs skip the merge gate.** A branch that only touches non-code files (docs, bundled
  skills) merges without waiting on a full build/test run.
- **A single flaky test file gets one in-gate retry** before the merge gate declares a rejection, cutting
  spurious failures from an isolated flake.

### Fixed
- **Message delivery reliability, continued.** A give-up escalation on a stranded paste now reaches an
  actual channel instead of firing into nothing; a stale placeholder render can no longer trip the
  paste-loss tripwire; a pre-existing turn's `Stop` no longer clears a human submit that's still pending;
  a human pressing Enter can no longer race the turn it just started; a benign whitespace re-render is no
  longer reported as lost content; the boot mode-cycle gets its own bounded readiness budget instead of
  racing startup; a mismatched submit is now surfaced to the session it actually happened in; a paste/turn
  fusion carrying content from an already-diverged prior generation is now detected (closing a real
  subclass of collapsed turns); a sender now gets a replay signal when an established content mismatch is
  lost, so it knows to resend; a confirmed turn's recorded content can no longer silently diverge from
  what was actually written to the pty; and a surrogate-pair character (an emoji or other astral
  codepoint) split across the paste-chunking boundary no longer corrupts.
- **Merge-gate correctness.** The gate-admission semaphore now checks its concurrency cap before
  admitting a waiter, and the per-repo merge guard now holds across the squash phase; a cancelled gate op
  is no longer reported as a rejection in `gate_history`; a restart-orphaned gate op is now tagged as
  orphaned rather than failed; `worker_list` can now tell a queued gate from a running one; a merge
  confirm that throws now recovers or reports `unknown` instead of losing the op; a cap-queued
  `worker_spawn` intent dropped by a daemon restart or its own TTL now notifies instead of silently
  discarding the work.
- **Memory reliability.** A pinned "never-drop" note is now capped at write time instead of only being
  caught (and possibly still dropped) later; the kickoff budget now reserves a share for whichever tier a
  note actually matched.
- **Worker-facing notices.** A false "worker may be broken" nudge is now held off for 60s after a spawn;
  worker nudges now report turnSeq/elapsed and a merge-in-flight caution instead of a bare claim; and the
  kickoff give-up notice and the never-drop memory alarm now report their underlying numbers instead of
  an unqualified assertion.
- **`/worker`/`/orchestrate` doctrine.** The stray-process-kill warning was mis-scoped — stale in the
  places Loom already pre-empts it (the gate, merge cleanup) and true-but-mistimed in a worker's own
  shell; corrected after 4 hand-rolled hazardous kills in 48 hours.

### Internal
- A continued suite de-flaking, test-injection audit, and doctrine-currency sweep (~30 test/docs/refactor
  commits): timing-guard hardening against fixed-wait races (including a flaky give-up test converted
  from a fixed sleep to an observed poll), per-op gate-mutation instrumentation, and doctrine corrections
  across the bundled `/worker`/`/orchestrate` and memory-authoring guidance.

## [0.26.0] — 2026-08-05

**A delivery-reliability and observability release.** The Windows **command-line ceiling** that could refuse a session spawn outright before the daemon ever produced a process is gone — no role puts its startup prompt on argv any more. Message delivery, merge/git integrity, and give-up/recovery handling all get a deep hardening pass; managers gain **per-step gate timings, idle-vs-elapsed wedge diagnostics, and deploy staleness**; and the board learns **data-driven un-defer conditions**, duplicate detection, and CAS-checked edits.

### Added
- **Git tab branch browser.** The web Git tab gains branch search/filter and folds worker (`loom/*`)
  branches; each is labeled with its originating card title and merged/unmerged state, backed by a
  per-card git ship-state (merged sha + repo, plus which check answered it) now persisted on the board.
- **`useConptyDll`, an opt-in per-session flag** that avoids node-pty's `kill()` fork path on Windows.
- **Gate and deploy observability deepen.** Deploy staleness (served dist build time vs. mainline HEAD,
  correctly following incremental builds and covering `packages/web`) is surfaced to managers; a gate run
  now exposes per-step durations, IDLE time (distinct from raw elapsed — the right number for judging a
  wedge), and a budget-proximity warning on a still-passing run, and its per-file test timings survive a
  SIGKILL instead of being lost; `gate_status`/`gate_history` can be looked up by opId, and a specific
  directive's delivery status by msgId.
- **Board quality-of-life.** A deferred card's un-defer condition is now data (it auto-clears when the
  named blocking card merges) instead of prose a human has to remember to re-check; suspected-duplicate
  cards sharing a rare identifier are flagged; a deferred DoD sub-item hand-off is structurally visible
  instead of buried in a comment.
- **Manager tools.** `worker_flush` presses Enter on a worker's stranded composer (writing nothing new)
  when a paste landed but its confirm never registered; a manager can now cancel or supersede a worker's
  own queued gate self-check instead of it silently colliding with a merge gate on the same worktree.

### Fixed
- **The Windows startup-prompt command-line ceiling is gone.** Every session role now boots with no
  prompt on argv; the kickoff/topic-start text is delivered once the session is ready, through the same
  turn-submission path every later message already uses, instead of riding positionally on the process
  command line — so a large kickoff (a sizeable project-memory digest, a verbose card body) can no longer
  blow through Windows's ~32K command-line limit and refuse the spawn outright before the daemon ever
  produced a process.
- **Merge/git integrity, continued.** `main` advancing during a multi-minute gate run no longer lets the
  eventual squash land on an un-gated tree; an already-landed branch no longer skips its own gate-base
  check while still gating; leftover `MERGE_HEAD` residue is now cleared before (not after) the
  dirty-tree refusal runs; a duplicate merge op can no longer be minted and left un-withdrawn; a
  cancelled, superseded, or tree-contaminated gate result can no longer be replayed as a false pass, and
  an accidental repeat `worker_merge_confirm` can no longer launder a rejected branch into a merge; the
  gate semaphore no longer admits two merge gates for the same repo at once, and worktree creation's own
  git sequence is now serialized per repo.
- **Windows process enumeration** (used by worktree-reap / orphan cleanup) now forces UTF-8 output and
  fails loudly with captured stderr on an empty result instead of silently under-counting, and no longer
  times out prematurely under load.
- **Message delivery reliability.** A stranded kickoff no longer re-pastes its full body on every
  re-drive (was an up to ~4x compounding runaway); a given-up `submit()` re-queues instead of dropping its
  text, and give-up recovery no longer clears prematurely or misattributes a held requeue across a
  restart; a collapsed or truncated turn is now detected and recovered for any long turn, not just
  pastes; a late engine confirmation is matched by content id so it can no longer duplicate or purge the
  wrong message; a redelivery/recovery notice can no longer falsely claim "you haven't seen this" for a
  message either side had already consumed and acted on.
- **Worker/session lifecycle.** `worker_list` no longer goes blank for a stopped worker with an unmerged
  branch; a crashed spawn no longer misroutes toward "respawn" behind a hardcoded false claim; the
  idle-worker nudge no longer fires for a session that's already been recycled or whose spawn is
  known-broken; a boot/resume redrive now announces and logs itself instead of happening silently.
- **Task board data integrity.** `tasks_update` now CAS-checks a card body against a read-first
  `baseVersion` instead of blind-replacing it, so two concurrent editors can no longer silently destroy
  each other's edits; a human save that would clobber an agent's in-flight task edit now warns instead of
  clobbering it.
- **Companion escalation reliability.** Re-escalation evidence is kept and linked to its retitled
  follow-up card instead of being lost; a capability upgrade no longer drops a companion's identity/age
  fields; a severity-escalated re-escalation is no longer swallowed by the in-progress dedup gate.
- **Memory-recall completeness.** A dropped-pinned-notes notice no longer truncates its own list of what
  was dropped; pinned notes now overflow by importance ordering rather than alphabetically; a partial
  related-notes drop is now reported as "N of M" instead of silently.
- **`loom stop`** no longer risks signaling a reused pid on its fallback ladder, which `taskkill /T` would
  otherwise amplify into killing an unrelated process tree.
- **Skill hygiene.** A skill that's since been retired from a user's roster (previously seeded, then
  de-listed) no longer leaves its orphaned store directory behind forever; a
  worktree's `.claude/settings.local.json` is now excluded from git so a worker's broad `git add` can't
  accidentally stage it.
- **Settings UI.** Timeout fields that take seconds no longer validate against a millisecond bound.
- **Deploy build.** A failed deploy rebuild now restores `web/dist` instead of leaving the previously
  served UI half-replaced.
- **`gate_status` no longer conflates a settled gate/merge op with one that never existed.** The durable
  op record (`pending_gate_ops`) is now written at OP CREATION — covering a fast op that settles inline,
  not just one that was surfaced pending — and is never pruned; a live-registry miss now falls back to
  that durable record, reporting a real terminal classification (`settled`, `evicted-dead-owner`, or
  `orphaned-by-restart`) instead of a bare `not_found` that used to mean "settled or never existed, can't
  tell". A genuinely bogus opId now reads `never_existed` (a positive assertion, not a shrug) from an
  unscoped manager query; the worker-scoped variant reads `unknown` instead for the same case — a scoped
  caller can never distinguish "never existed" from "exists, but isn't yours", so it gets an honest
  ambiguity sink rather than a false non-existence claim. The boot-time restart-orphan sweep no longer
  risks a false failure nudge for a fast op that already settled cleanly before a crash.
- **MCP tool-arg validation is now enforced fleet-wide** (`strictShape()` rolled out to every
  `registerTool` site), so an unknown argument hard-rejects consistently instead of only at some call
  sites.

### Internal
- A continued suite de-flaking and doctrine-currency sweep (~90 test/docs commits): timing-guard
  hardening against fixed-wait races, per-file gate telemetry, temp-dir/leak isolation across the daemon
  test suite, and doctrine corrections across the bundled `/worker` and `/orchestrate` skills.

## [0.25.0] — 2026-07-24

**A multi-repo, merge-integrity, and reliability release.** Projects can now register and route work across **multiple repositories**; a deep **git-integrity hardening pass** closes a class of concurrent-squash-merge corruption and a daemon-wide event-loop **freeze**; **permission-request scope/expiry** is persisted structurally; managers gain **gate-queue observability**; and the **vault-optional** onboarding story is completed end-to-end.

### Added
- **Multi-repo projects.** A project can register additional writable repositories and route each board card to a specific repo via `repoKey` — threaded through worktree creation, the merge gate, and per-repo ship-state, with a registry editor, a card repo-picker, a per-repo merged badge, and manager/worker prompt surfacing (phases 1–3). Live manager sessions are notified when a project's repo registry changes.
- **Gate-queue observability for managers.** A `gate_queue` read exposes the daemon-global concurrency cap plus every running/queued gate run (holder, depth, age); `gate_status` is exposed on the worker surface scoped to the caller's own ops; `run_gate` returns its real admitted duration; and the resolved gate cap is logged at boot and on change.
- **A discoverable "hold the worker" tool.** `worker_redirect` interrupts a worker's current turn and replaces its pending direction with one authoritative instruction — the escalation above the additive `worker_message`.
- **Platform + orchestration reads.** Batch board ops (multi-id move + batch body read) and config/events/prompt-search reads on the platform surface; an owner-facing non-manager (thought-partner) session gains a narrow `notify_lead` relay; a memory note annotates its linked-request live state at recall.
- **Skill per-file customization.** Bundled skills support a per-file diff and non-destructive resolve beyond `SKILL.md`, and fast-forward `reference/` files for pristine skills.

### Changed
- **Permission-request scope/expiry is persisted structurally** — the human's scope/expiry choice travels as structured `scope`/`expiresAt` fields to the answer route (and is surfaced) instead of being folded into a free-text note; the chat-composer answer path is aligned with the inbox path.
- **`memory_write` is a true PATCH** — an update targets an existing key with a read-first `baseVersion`, and recall injection is deduped per engine-session.
- **Manager/worker orchestration hardening** — the prospective squash-commit subject is surfaced (and coercion warned) at the merge review step; a gate-failed notification carries structured `gateDetail`; pending-op settle nudges route to the current lineage owner after recycle; a gate-parked worker is auto-classified from the pending-op registry.

### Fixed
- **Merge/git integrity.** Squash merges are serialized per-repo through a canonical-index lock and verify landed content; a merge is refused over staged canonical-index residue (never absorbing another card's work); `GitWriter` writes route through the same lock (closing a `createBranch`/`checkout` race that could divert a squash); merged `loom/*` branch refs are reclaimed on boot; `mergeBranch`'s git is bounded so a hung call can't wedge merges; the merged-state content check works even after a worker branch is deleted.
- **Daemon-wide freeze.** A crash-recovery watcher scanned every session's worker events on an unindexed full-scan every 60s, blocking the event loop; worker events are now indexed and only triggered sessions are scanned, and boot skips git for finalized workers. A manager's context counter no longer freezes (which had defeated the recycle nudge).
- **pty submit reliability.** A given-up `submit()` re-queues instead of dropping the text; give-up recovery is suppressed when the turn demonstrably started; upstream paste-collapse content loss is detected and recovered (any long turn, not just pastes); a late give-up confirmation can no longer purge the wrong requeued message across generations.
- **Vault is genuinely optional, end-to-end.** A vault can be unbound (`PATCH /api/projects/:id` accepts an empty `vaultPath`); vault-only detection no longer over-refuses unbind on legacy repo-bound projects; git-log endpoints no longer 500 on a commitless repo (the state `project_init` leaves a new user in).
- **The owner's `held` brake is protected from agent-side clearing.**
- **Companion delivery** — per-recipient alert-class filtering, re-delivery suppression, delta mode, and bounded proactive send.
- **Web.** `Panel` and its `components/ui` siblings forward unrecognized DOM props to their root node instead of silently dropping them.
- **Vault auto-committer** — an oversized-blob guard, push-failure surfacing, and a pause lease.
- **Linux/CI robustness.** Hermetic daemon tests and the e2e suite no longer hardcode Windows paths or depend on ambient host state; `worker_transcript`/`transcript_read` return grep-able multi-line JSON; a literal NUL in `service.ts` that truncated ripgrep is removed (with a gate lint).

### Internal
- A large test de-racing + doctrine-currency sweep across the daemon suite and bundled skills (question_resolve, retitle-before-merge, owner-gate memory voice, outward-action gate precedence); rarely-used operational recipes split out of the boot-injected `/orchestrate` + `/worker` skills into references.

## [0.24.0] — 2026-07-21

**A configurability, companion-reach, and onboarding release.** A sweep makes hardcoded operational limits **user-adjustable** end-to-end (schema → Settings UI); the Companion gains an owner-granted **git commit+push lever** and an all-project **lead mode**; a new **Gates** page and **schedule run-history** add fleet observability; and two **onboarding blockers** are fixed — a project can now be created **without a vault**, and user-supplied paths **expand a leading `~`**.

### Added
- **User-adjustable operational knobs.** A daemon audit made a class of hardcoded operational limits configurable end-to-end (config schema → Settings UI) with min/max bounds and defaults equal to the prior constants (zero change for existing installs): fleet-wide `maxConcurrentManagers` (platform-level, fixing the misleading per-project field), `maxConcurrentAuditors`, merge-gate retry policy (promoted from boot-bound to live-resolvable), daemon-global backup / usage-telemetry / update-check cadences, and `platform.watchers.pollMs`, plus a Settings form-completeness pass adding rows for schema-complete keys that had no UI.
- **Companion git commit+push lever.** An owner-granted, scoped, step-up-gated ACT lever lets a Companion `git_commit` (Tier A) / `git_push` (Tier X, always confirms) on the owner's behalf, targeting either the project's vault repo or its code repo — daemon-resolved target, never an agent-supplied path.
- **Companion lead mode.** An opt-in, full-capability, all-project control mode for a Companion (an alternative to per-capability grants), with an enable toggle + a blast-radius advisory + shadowed-grant display in the UI.
- **Gates page.** A god-eye view of the live GateSemaphore registry combined with the priority queue and a history table, filterable per project.
- **Schedule run-history.** A `GET /api/schedules/history` read + a lazy run-history section on the Schedules page.
- **Cap-queue auto-drain.** A `worker_spawn` deferred at the concurrency cap now auto-fires when a slot frees — on a worker exit/retire/merge, and when a manager's usage-limit clears.
- **Onboarding + memory quality-of-life.** Project-memory recall is injected on recycle/fork spawns; an owner chat reply can resolve a pending Request as answered; a card's merged/ship state is surfaced on task reads; a "no build gate by design" project flag suppresses the per-merge unverified-gate warning; pasted / multi-line Companion chat content expands into the turn body (with a tripwire on a bare pasted-text placeholder).

### Changed
- **Project-memory is now "Memory"** (the "Lore" branding was removed).
- **Workers default to `auto` permission mode** so an unattended worker doesn't wedge on a routine confirmation.
- **The daemon-resolved manager resume-doc path is the single source of truth** (injected path + mid-session watchdog can no longer diverge).
- **Bundled skills renamed to avoid colliding with a user's same-named personal skills** (`doc-hygiene`, `session-end`, `task-start`, `pickup`); orphaned store dirs from the rename are retired.
- **`list_all_*` reads return a cap/pagination envelope** across the setup + platform surfaces (`list_all_tasks`/`_agents`/`_sessions`); a companion board read can opt out of git ship-state enrichment for speed.
- **README + landing-page copy refreshed**, with a clean marketing hero + screenshots captured from a seeded demo daemon (no private-workspace exposure).
- Overview / Mission Control / sidebar cleanups: archived-fleet accordion cap, collapsed empty sections, wave-replay collapsed by default with project attribution, sidebar nav dedupe.

### Fixed
- **Onboarding — vault path is genuinely optional.** Project creation (`POST /api/projects` + both UI creators) no longer forces a vault; a project may bind a repo with no vault (or be vault-only), and vault-backed features degrade gracefully when none is bound.
- **Onboarding — a leading `~` in a user-supplied path expands to the home directory** (repo / vault / reference-repo paths + `obsidian.path` / `python.interpreterPath`), so a Linux/macOS user's `~/…` resolves instead of failing validation.
- **Gate reliability under fleet load.** A gate timeout-SIGKILL no longer leaks the spawned process **tree** (grandchild test runners that used to survive, accumulate, and saturate the host into a fleet-wide gate death spiral), backed by a circuit breaker; the 2-lane daemon gate no longer false-fails an all-PASS run that exceeds the timeout under load; a stale worktree base reused by `worker_spawn` is surfaced + auto-forwarded (with a merge-side backstop).
- **Scheduling.** A scheduled fire no longer defers invisibly and indefinitely when the standing fleet fills `maxConcurrentManagers`; a `schedule_update` cron change recomputes `next_fire_at` from now (not the stale previous fire), so earlier occurrences aren't silently skipped.
- **Linux/CI robustness.** The stale-base auto-forward merge now falls back to a generic Loom git identity when the host has none configured (a CI runner / fresh host), and the daemon test runner echoes a failed test's captured output so a Linux-only failure is debuggable from the CI log; `findLandedSquashCommit` guards a synchronous throw on a nonexistent repo path.
- **Web.** The attention-toast stack no longer covers page content; Playwright screenshot allowed-roots align with the harness scratchpad; several shared-daemon e2e flakes stabilized.

### Internal
- `serve-static.mjs` gains a tracked-pid `start`/`stop` lifecycle (mirroring `dev-server.mjs`), so a manager eyeballing a static artifact no longer has to hand-hunt `netstat`/`taskkill` for the listener PID.
- Bundled platform-audit doctrine sweep; worker-doctrine `awaiting:"background"` idle-nudge suppression when parked on a daemon-backgrounded `run_gate`.

## [0.23.0] — 2026-07-20

**A performance and cleanup release.** Session/fleet state now streams to the web UI over a WebSocket **delta-push** channel instead of universal HTTP polling; the Usage page surfaces **prompt-cache hit ratios**; a malformed-frame daemon crash is hardened across all three WebSocket routes; and the opt-in **Open Design** integration is removed.

### Added
- **Prompt-cache hit-ratio.** The Usage page shows the prompt-cache hit ratio — overall and broken down per session (a manager's cached-token efficiency) — read from the persisted `session_usage_samples` cache columns. Read-only, human-facing.

### Changed
- **Fleet state streams over WebSocket instead of polling.** A new versioned `/ws/fleet` channel seeds the session list once, then patches it with deltas as sessions change — so the web UI no longer polls `/api/sessions` on every page. Recurring session polling is eliminated (measured), with a disconnected-fallback poll retained for safety. Built on a versioned fleet WS delta protocol and a daemon-side session change-feed emitted from the session mutators.
- **Act on `main` CI failures.** The Windows self-host merge gate can't catch Linux/env-specific test failures, so a red Linux `ci.yml` run on `main` is now treated as actionable rather than passing unnoticed.

### Fixed
- **WebSocket crash hardening.** A malformed WebSocket text frame that parses to JSON `null` could null-deref and crash the whole daemon; the `/ws/fleet`, `/ws/term`, and `/ws/companion` message handlers now share a guard that rejects non-object frames.

### Removed
- **Open Design integration removed.** The opt-in Open Design (`openDesign`) capability — its per-session MCP-server injection, profile/session fields, capability-registry entry, integration detection, and Settings UI — is gone from Loom's built-in surface. The owner found it too limited for real use.

## [0.22.0] — 2026-07-18

**A reliability, legibility, and workflow release.** The header nav becomes a collapsible **sidebar (Instrument Rail)**; every Loom session gets a **legible name** in the resume picker; the worker **DoD gate is routed through the daemon's concurrency semaphore** so parallel workers are structurally safe; the **question/Requests lifecycle** gains cancel + supersede; the **merge-gate card** shows live status and outcome; the **Companion** gets a broad refinement pass; a **token-reduction sweep** trims the always-on tool/doctrine surface; and a deep **performance pass** kills N+1s and unbounded payloads across the gateway.

### Added
- **Sidebar navigation ("Instrument Rail").** The top header nav is replaced by a collapsible sidebar; the Loom logo centers in the collapsed rail.
- **Legible session names.** Every fresh `claude` session is named via `-n` (e.g. `loom-<project>-<agent>-<taskslug>`, `loom-<project>-mgr`, `loom-lead`) so Loom sessions are identifiable in the resume picker instead of an opaque `<hash>-XX`. Fresh spawns only; version-gated (Claude Code ≥ 2.1.196), fail-closed to byte-identical argv when unsupported.
- **Question/Requests lifecycle.** `question_cancel` (withdraw your own pending ask) + a human "dismiss" route for pending Requests; a `supersedes:<id>` param on `question_ask` that atomically cancels a named prior pending ask while filing the new one.
- **Richer merge-gate card.** Live gate status + an elapsed timer while a merge runs, and a briefly-retained merged / rejected / failed outcome distinction.
- **Safe parallel workers.** The worker DoD self-check is the `run_gate` tool, which runs the project gate in the worker's own worktree through the daemon's **GateSemaphore** (`maxConcurrentGates`) — so total concurrent test-lanes are bounded across the whole fleet instead of forcing the manager to hand-serialize workers; `run_gate` now runs 2 lanes to match the merge gate. `maxConcurrentGates` is surfaced on the Settings global-config page.
- **Analyst/Deep-Dive vault deliverables.** Analyst/Deep-Dive rigs can `vault_write` their note deliverable from an isolated worktree.
- **Supervisor `.env`.** A file-based `.env` is loaded in the self-host supervisor so feature flags survive a `daemon_restart`.
- **`finalMessageOnly` transcript mode** to avoid re-ingesting tool-result noise; a manager→Lead notify primitive; MCP arg-name aliases so an obvious wrong first call succeeds; a bulk `GET /api/agents` across all projects.

### Changed
- **Token-reduction sweep.** Trimmed the always-on manager tool descriptions and tightened conditional tool registration (e.g. `peer_*`/`deploy` register only when the project actually has links / a deploy command); trimmed `CLAUDE.md` + the orchestrate/worker doctrine skills to their load-bearing kernel.
- **Shared agent memory hardening.** `memory_write` gains a concurrency guard (read-first `baseVersion` compare-and-set) and a byte-cap; the resume-half memory injection is deduped (no verbatim re-inject with no change); curation / freshness / provenance doctrine added.
- **Companion refinements.** The heartbeat holds quietly instead of re-narrating an unchanged (`alreadySurfaced`) decision; propose responses carry `expiresAt` so the owner is told a proposal self-clears; escalation alerts are readable and no longer re-fire each cycle; a live capability upgrade no longer interrupts an in-flight turn.
- **Idle-watchdog** no longer re-nudges a manager/Lead correctly parked on an open owner `question_ask`; its per-tick full-board rescan is throttled.
- **Resume-doc size budget** enforced with a proactive auto-rotate nudge before the `Read` cap.

### Fixed
- **Daemon crash:** an `fs` error on a session-log write no longer takes down the whole daemon (an `error` listener on the log write stream).
- **Zombie / duplicate merge ops:** `worker_merge_confirm` is deduped within the retention window and no longer re-submits onto a running turn.
- **Gateway config:** platform-config groups deep-merge (an omitted nested key means "leave alone", not delete); clear-to-inherit works for top-level toggles.
- **pty resilience:** `resumeAfterRateLimit` is gated so a reset can't submit into a dying pty; post-restart tool calls are gated until the MCP router reconnects (no "not connected" hard-fail).
- **Companion:** removed the silent wrong-board card-create path; names the missing capability on a partial-grant deny; `connections`/`vaultWrite` apply via a row write on capability upgrade; defaults to relaying an unquotable ask to the manager.
- **Orchestration:** de-duped cross-project platform→manager directive delivery; clean-or-flag a dirty worktree reused after `worker_stop(hard)`; normalized projectId/taskId prefix resolution; resume-doc records the mainline squash-subject, not the ephemeral branch SHA.
- **Web:** archived managers older than the newest 300 stay reachable in the Run Replay picker; setup `project_configure` accepts an 8-char id-prefix.
- **Vault auto-commit:** falls back to a generic Loom git identity when the host has no global git identity configured, so vault auto-commits (and the `vault_write` tool) no longer fail silently on a machine with no `user.name`/`user.email` set.

### Performance
- Broad N+1 + payload-bounding pass across the gateway: paginated the archived-sessions endpoints and replaced the per-row `fs.existsSync` N+1 with one archive-dir scan; bounded the board REST payload (omit task body, cap done tasks); batched per-session-card queue/wakes polling into one bulk call; a bulk `GET /api/agents` kills the client-side N+1 in Schedules/Settings/EventTriggers; skip the `workerDiff` git subprocess when a branch is unchanged since the last poll.

### Internal / Docs
- Doctrine corrections: `worker_set_mode('plan')` is rejected for workers — the investigate-first gate is a kickoff instruction; `run_gate` is taught as THE worker DoD gate; irreversible owner decisions are filed by category, not repetition count; a Windows `/tmp` hazard note for workers.
- Removed the dead `TASK_TOOL_DESCRIPTORS` parallel descriptor list; derived platform-config patch schemas from `.shape` so per-field bounds can't drift; added coverage for the bulk queue/wakes endpoints and `vault_write` gaps.

## [0.21.1] — 2026-07-16

**Bind reference repos when creating a project from the setup wizard.** The "New project from Template" wizard's Project step now carries a reference-repos editor, so read-only sibling repos can be bound at creation time — previously `referenceRepos` (shipped in 0.21.0) could only be added afterwards from Project settings.

### Added
- **Reference repos in the setup wizard.** The wizard's Project step gains an optional reference-repos list editor — a field distinct from the primary repo path — wired through BOTH creation modes. `POST /api/setup/project-init` (the "Create new project" path) now accepts and `isGitRepo`-validates `referenceRepos` with the same validator as `POST /api/projects`, run before the directory bootstrap so a bad reference leaves no stray folder. A server validation error surfaces inline on the review screen. Additive and byte-identical when no reference repo is added.

### Fixed
- Setup-wizard e2e specs updated to real fixture git-repo paths — the `isGitRepo` validation added in 0.21.0 had left the old `/tmp`-path specs failing.

## [0.21.0] — 2026-07-16

**Reference repos, a per-project memory explorer, a navigation consolidation, and the credential/connections + inbound-webhook story — plus a WebSocket token-leak security fix.** A project can now bind read-only *reference repos* its manager and workers may read but never own; the new **Lore** page makes a project's shared agent memory legible; the top nav collapses into **Actors** / **Automation** / **Repository**; answered credentials auto-provision into project-scoped Connections with a review-and-grant binding UX; and an HMAC-verified inbound-webhook receiver can wake or spawn a session.

### Added
- **Reference repos (multi-repo, "Interpretation A").** A project can bind additional **`referenceRepos`** — absolute paths to sibling git repos its manager and workers may READ but never own (no worktree, branch, gate, or commit; the primary `repoPath` is unchanged). Human-only to set via `POST`/`PATCH /api/projects` with each entry `isGitRepo`-validated, and rejected on every agent config-write surface; injected read-only into manager and worker kickoffs; a Project-settings repo-list editor; and a read-only per-reference-repo git-log in the Repository page's Git tab (index-by-construction allowlist). Additive and byte-identical until a repo is bound.
- **Lore — the per-project memory explorer.** A read-only `/lore` page (a primary Project tab) that makes a project's shared agent memory (the `project_memory` store) legible: pinned "always in context" cards, an all-entries list sortable by recall / recent / title with a per-entry recall signal, a note-detail panel with markdown + `[[wikilink]]` rendering, and search — backed by a new human-only, project-scoped `GET /api/projects/:id/memory` read.
- **Navigation consolidation.** Profiles + Skills merge into **Actors**, Schedules + Event Triggers into **Automation**, and Vault + Git into **Repository** — each a single destination with a linkable segmented sub-tab (`?tab=`), with redirects from the old routes.
- **Credential auto-provisioning into Connections (v1).** An answered `type:"credential"` request provisions a Connection at the answer boundary (role-gated to managers/leads, create-only), with **project-scoped Connections** (`project_id` nullable = global) + a resolution scope-check + a Settings scope selector, and a **Pending-bindings queue** with a human "Review & grant" binding UX (Direction B).
- **Inbound webhook receiver (remote-access Tier-2 ingress).** An HMAC-verified inbound webhook endpoint (github / stripe / standard / generic schemes, per-scheme replay defense, DB-backed dedupe, per-endpoint spawn cap) that can wake or spawn a session — human-only endpoint management; ships inert (no endpoints by default).
- **Host-tool integrations, UI-configurable.** Optional host-tool paths (Open Design, Codescape, …) are DB-persisted and human-configurable in Settings instead of daemon launch-script env vars, with a live "resolved" badge; and Open Design's integration expresses its real desktop-app MCP invocation as a full stdio spec (command + args + env).
- **`/codescape` bundled skill.** Codescape orientation ships as a bundled Loom skill (mirroring `/graphify`), with a Codescape-first orientation + structural-fix audit lens in the shipped doctrine.

### Changed
- **"Workspace" → "Project"** in the new-project / setup wizard, aligning the user-facing terminology with the rest of the app.
- **codescape host-tool config is path-only.** `codescape.mcpConfig` is now REJECTED at validation (fail-closed) rather than silently accepted-and-ignored — codescape resolves via a bin path only; Open Design keeps the full stdio spec.
- **Remote-access hardening.** Token-rotation grace, an explicit `0.0.0.0` bind posture, and an Authorization / `Sec-WebSocket-Protocol` log-redaction seam.

### Fixed
- **WebSocket gateway-token leak (security).** The gateway token no longer echoes in the `101` `Sec-WebSocket-Protocol` response header — a double-subprotocol handshake keeps the token out of the reflected response. (Inert while remote access is off, but a must-fix before enabling it.)
- **`POST /api/projects` now `isGitRepo`-validates the primary `repoPath`** — closing a two-path asymmetry (the elevated MCP create and the PATCH rebind already validated it).
- **Zombie merge-op recovery.** A daemon restart — or a manager that dies / recycles — mid-merge no longer orphans the `pendingMerge` op forever; a fresh `worker_merge_confirm` no longer dedup-attaches to a dead op, with a settle-clobber identity guard.
- **Archive-page resume.** A failed resume from the Archive no longer drops the session out of the archive.
- **Untrusted-data envelope.** The poll-format and webhook untrusted-payload envelopes share one collision-proof helper hardened against code-fence breakout.

### Internal
- Test-fidelity: extracted `resolveScopedConnectionSecret` as the single tested owner of the P4 cross-project scope-guard.
- Doctrine: agents are taught to write durable learnings to project memory (`/worker`, `/orchestrate`).

## [0.20.0] — 2026-07-15

**Shared agent memory, an open-design capability, and a self-hosting host-load guard — plus manager board-column control, Platform/Lead idle coverage, and a broad orchestration/pty reliability pass.** Agents on the same project now accumulate and share durable notes across sessions via an FTS5-backed memory store injected into each kickoff; the removed Deja integration is replaced by an opt-in open-design MCP capability; and the daemon's merge/deploy gate path gains a concurrency guard so a heavy gate run can't starve a live sibling service on a self-hosting host.

### Added
- **Project-scoped shared agent memory.** A `project_memory` FTS5 store with `memory_write` (upsert) / `memory_forget` / `memory_list` / `memory_read` tools. Pinned-always plus top-K retrieval-relevant notes are injected into each session's kickoff under a token budget, with LRU-by-retrieval eviction — so agents working the same project build and share durable knowledge across sessions.
- **Open Design (`openDesign`) capability.** An opt-in, per-session stdio [open-design](https://github.com/nexu-io/open-design) MCP server for design/mockup rigs, gated on OD being installed on the host (`LOOM_OPEN_DESIGN_BIN`). Default-off, human-only grant, and public (not dev-gated) — the forward design capability that replaces the removed Deja integration.
- **Manager-driven board columns.** `board_column_create` / `board_column_rename` / `board_column_delete` let a manager restructure its own project board (an owner-gated capability-surface expansion), with a configurable **`mergeLanding`** column role so a merged card can land somewhere other than the terminal column (default terminal, byte-identical), and an **`excludeFromIdleWatchdog`** column flag so a parking lane needn't mark every card `deferred`.
- **Platform/Lead idle-watchdog coverage.** The idle watcher now covers `role=platform`, so a parked Platform/Lead session gets the same idle nudges and `idle_report('waiting'/'done')` affordance as a manager.
- **`skill_edit` (platform).** A patch/anchor skill edit, instead of requiring full-file reproduction for a one-line change.
- **Patch-style `tasks_update`.** A column/priority-only card move no longer requires re-sending the full card body.
- **Non-consuming `requests_list` for scheduled/autonomous agents** — list your own open requests without consuming them, so a scheduled agent doesn't re-file duplicates each cycle.
- **Un-pushed-commits signal (vault).** A visible "N commits un-pushed" indicator for a vault with a remote, plus a documented commit-only auto-commit contract.

### Changed
- **Host-load guard on the daemon gate path (self-hosting).** A new daemon-global `orchestration.maxConcurrentGates` (default 1) serializes daemon-executed merge-confirm and scoped-deploy gate runs so concurrent gates can't pile up unbounded host load; and the daemon test runner (`test-daemon.mjs`) now defaults to **2** parallel lanes when `LOOM_TEST_CONCURRENCY` is unset (dial-up still available via the env), so a bare gate run can't spike to full core count and starve a live sibling service.
- **`schedulerEnabled` is resolved daemon-global** — wired to the platform-global config so the owner's toggle actually enables scheduling (a stale per-project value is ignored).

### Fixed
- **Codescape MCP scope.** A per-session stdio `codescape mcp --graph <graph.json>` replaces the broken shared multiplexed serve, fixing a projectId scope mismatch (a 400/404 handshake failure that surfaced zero tools) so agents get the read tools.
- **Worker plan-mode trap (pty).** A Loom-driven worker put in plan mode could hang — it can't self-approve the permission prompt a `worker_report` triggers; plan mode is now rejected for Loom-driven roles and `worker_set_mode` lands reliably.
- **Auto-heal fresh/resume asymmetry (pty).** The permission-mode auto-heal drives a session to its own configured target instead of a hardcoded `auto`.
- **Spurious session auto-resume.** A cleanly-parked platform/manager session is no longer auto-resumed (holding its non-terminal cards) on every unrelated daemon restart; and a crash-recovered manager no longer gets an unconditional full re-orientation nudge (no-op wake classification added to the crash-boot / recovery paths).
- **Credential request provisioning.** A `type:"credential"` request's answer is now read by a consumer, so the promised env var is actually provisioned.
- **`worker_merge` pathGlob** no longer silently returns an empty diff when a bare `*` should cross a `/` boundary.
- **Idle/wake nudge accuracy.** `[loom:worker-idle]` no longer says a worker is "awaiting your reply" when it's parked on its own background gate; a finished taskless consultation worker no longer shows stale `busy:true`; and wake Paths B/C get Lead-appropriate nudge copy.

### Removed
- **Deja integration removed.** The opt-in Deja mockup-corpus capability (`dejaCorpus`) and the Deja capture PostToolUse hook (`dejaCapture`) are gone from Loom's built-in surface — dedicated modules, config/DB fields, MCP wiring, and web UI all removed. [open-design](https://github.com/nexu-io/open-design) was the forward design capability that replaced it at the time (itself since removed — see Unreleased). The Deja product itself is unaffected; only Loom's built-in integration is removed.

### Internal
- `pnpm build` (sync-claude-skills) no longer mutates tracked skill files with pure LF→CRLF churn.
- Shipped-skill / doctrine refresh (orchestrate, ideate, the platform-lead idle affordance, companion session-lifecycle).

## [0.19.0] — 2026-07-12

**Security hardening and reliability.** The opt-in browserTesting browser surface is locked down so an untrusted-chat Companion can't reach host-code-execution or host-file-read tools; the Companion's in-app delivery path gets several route-fallback fixes; and managers gain peer discovery, a board-wide Requests view, and delivery-channel introspection — plus orchestration observability, config-write resilience under load, and a flaky-test hardening pass.

### Added
- **`peer_list` (manager orchestration).** A non-mutating tool to discover your owner-linked peer projects (`{projectId, name}`) before messaging them — the read-only complement to `peer_message`, scoped server-side to your own project.
- **Board-wide manager `requests_list`.** A non-consuming, own-project-scoped view of a manager's Requests inbox (`{state?, type?, includeConsumed?}`) — see decisions/credentials/permissions/input across all your cards without consuming them.
- **Companion delivery introspection.** The Companion can answer "what did you send / on which channel / was it spoken" from real state — `my_context` now surfaces its bound channel(s), effective voice-reply mode, and last delivery (with the clip transcript when spoken).
- **`LOOM_SCRATCH_DIR`** exposed to browser-testing agents for staged uploads/screenshots.
- **Orchestration transport observability.** The `loom-orchestration` MCP router logs a warning on a failed/aborted request (the abort path previously had no server-side signal).

### Changed
- A `[loom:from-manager]` **peer inbound is stamped with the sender's `projectId`**, so the recipient manager can reply via `peer_message` without a human relay.

### Fixed
- **browserTesting host-escape hardening (security).** The opt-in Playwright surface allowlists the whole MCP server, which includes host-reaching tools. **`browser_run_code_unsafe`** (RCE-equivalent — it runs arbitrary code in the Playwright server process) is now disallowed for **every** role whenever the browser mounts; and the host-file-reading **`browser_file_upload`/`browser_drop`** (they read absolute host paths into a page — a secret-exfil primitive) are disallowed for the **untrusted Companion (`assistant`) role only**, so worker rigs keep them for legitimate upload/drag-drop testing.
- **Companion in-app delivery.** A route-less **reminder** for an in-app-only Companion no longer no-ops (the in-app home fallback now covers the reminder fire path); a proactive **decision-relay** `chat_reply` no longer fails no-target for an in-app Companion with a null home route; and heartbeat dedup no longer collides two home-less in-app companions onto the same key (suppressing one's heartbeat).
- **`writeJsonAtomic` under load.** The transient-EPERM rename-retry budget is now env-configurable (`LOOM_TRANSIENT_FS_RETRY_LIMIT`, mirroring `LOOM_TRUST_LOCK_MS`) so it can't exhaust and crash a config writer under extreme concurrent Windows FS contention; the default is unchanged.
- **Gateway config save.** `PATCH /api/platform/config` shallow-merges only the keys in the body, so one Settings save can no longer clobber a sibling toggle it didn't touch.
- **Idle-watchdog accuracy.** The idle-watcher no longer counts review-lane cards or cards gated on a pending owner Request as "actionable," ending misleading idle nudges.
- **agent write-tool id-prefixes.** `agent_update` (and its sibling agent write tools) resolve an 8-char id-prefix like `agent_get` does — fixing a read/write asymmetry that yielded a silent "agent not found."
- **Resumed-session paste.** A pasted-text attachment that can't be re-rendered into a resumed session after a restart now surfaces an explicit placeholder/raw text instead of a dangling "[Pasted text #N]" the agent can't read.

### Internal
- Flaky-test hardening (user-audit-surface, worker-spawn-taskless, dev-server-teardown, trust-lock) against timing flakes under the concurrent gate pool. Shipped-skill doctrine refinements: a bundled-skill-currency release check + wrong-tool-name lens for platform-audit, a token-inefficiency audit category for workspace-audit, `ideate` folded into the doctrine batch, and the `@playwright/mcp` download-capture recipe taught in browser-testing guidance.

## [0.18.0] — 2026-07-12

**The Companion becomes a full remote operator — plus remote access, guided onboarding, and a broad reliability pass.** Behind owner-granted, default-off levers, the in-app Companion can now be elevated toward Platform-Lead reach — read any session's transcript, read/author/relocate cards across projects, list and spawn sessions — under a redesigned session-scoped **trust window** (a confirm "warms" a short window instead of confirming every action) with per-capability risk tiers and grant-time risk advisories. Loom gains a **remote-access story** (per-route trust tiers, gateway token auth, TLS/wss bind, rate-limiting), a **guided onboarding wizard** with team-preset workflow templates, **OAuth2** connections, **event triggers**, and a generalized **Requests inbox** (decisions · credentials · permissions · input). Plus a large orchestration/merge-gate/worktree hardening pass — including a data-loss fix where a worker-merge cleanup could destroy an unpushed nested clone.

### Added
- **Companion → Platform-Lead capability elevation (default-OFF, owner-granted per capability × project).** A session-scoped **trust window** replaces per-action confirms as the default friction: a step-up confirm warms a short window (Tier A) within which same-scope acts flow without re-confirming; the highest-risk levers (Tier X) always step up; reads (Tier R) never touch the window. New levers: **transcript read** (a session's transcript, DM-only, per-project), **board_get** (cross-project card-body read), **stopped-session listing** (session-status state filter), **authored cross-project card text** (create/update a card with composed — not verbatim — text, Tier A), **board_relocate** (re-home a misfiled card to another project + its connected decision-inbox requests, Tier X), and **session-spawn** (spawn a manager|plain session — never a platform/auditor/worker one — Tier X). A cross-project **grants-by-project overview** in the companion panel; session-spawn surfaced there with an honest "confirms each use" label; and a **grant-time risk advisory** when co-granting the transcript-read + session-steer injection-launder pair, or multiple shared-window Tier-A levers (a warning, never a block).
- **Remote access (access-story P5b).** A per-route **trust-tier enforcement** seam + `remoteAccess` config; gateway **token** mint/rotate/revoke with Bearer + WebSocket-subprotocol auth; **TLS (wss)** bind-host + a rate-limiter + CSRF-Host reconciliation; and a "Remote access" docs page (Tailscale-Serve/SSH primary + direct-bind how-to). Ships inert until configured.
- **Guided onboarding.** A workflow-template model with canonical **team presets**; `template_list`/`template_apply` (setup MCP + human REST); a guided-onboarding **wizard** whose "Create new" initializes a real project dir; operator doctrine to offer + apply a template.
- **Requests inbox — generalized.** The manager→human decision inbox becomes a durable **typed Requests** object — **decision · credential · permission · input** — with a unified inbox, per-type attention labeling, a connected-requests view on a card (`tasks_get` + a non-consuming task-scoped read pair), a Request-detail modal everywhere, and an audit requests-read tool.
- **Event triggers.** An `event_triggers` table + Db CRUD + shared type, an EventTriggerService dispatcher (boot-wired) + human-only REST, and an Event Triggers management UI (PollService honors the global-pause kill switch).
- **Connections & capabilities.** OAuth2 authorization-code + PKCE + token-refresh in the credential store (loopback redirect, no ingress) + a turnkey Google Analytics connector preset; an **image-generation** catalog capability for the Web-Designer rig (BYO-key); the GitHub capability migrated to a Loom-managed `github-mcp-server` binary.
- **Orchestration.** A sanctioned manager↔manager **peer channel** (`peer_message`) over an owner-gated project link; a **scoped per-project deploy** capability for managers; a Platform-Lead resume-doc **Read-cap warning** + freshest-sibling handoff pointer on boot; and a visible marker when a `worker_spawn` is rejected by the concurrency cap (the intent no longer drops silently). A scoped, opt-in **elevated operator** surface for end-user installs (Bucket 2b).
- **Web.** The companion chat rebuilt as a real chat (not an endless message wall); a proper schedule-builder UI (frequency/time/day → cron); transcript view surfaces tool-result images + call/result pairing; in-app proactive frames (heartbeat/reminder/alert) render as the amber event line; a redesigned task-details modal with connected requests; the companion capability-grant panel.

### Changed
- Board task-card detail opens as a **modal everywhere** (not a side drawer), wider/taller on large windows.
- `applyWorkflowTemplate` is **atomic** — all agents pre-validated before any insert.
- Broad shipped-skill doctrine refresh (Requests inbox, deploy path, decision routing, Windows worktree hygiene); the `blocked_human` "Needs Human" alert retired (the Requests inbox supersedes it).

### Fixed
- **Worker-merge data loss (P0).** `worker_merge_confirm`'s worktree force-remove — and the boot-reconcile / wedge-sweep GC paths that share the same removal chokepoint — no longer delete a **gitignored nested git clone** holding unpushed work; a nested repo (or an inconclusive scan) retains the worktree and warns instead of destroying it.
- **Board reconciliation.** A reconnect/boot reconcile no longer replays merge-move events over a **manual** column move (which reset merged cards to the terminal column and then blocked re-dispatch).
- **Companion.** A revoked/downgraded grant now takes effect on the live companion (its trust window closes on any grant write); a Tier-X fail-safe guard is backfilled on `decision_resolve`; grant mode is validated against the capability's supported modes; a proactive decision-relay `chat_reply` is pre-warmed; proactive-frame tagging fixed.
- **pty.** A dropped bracketed-paste END marker no longer strands a worker report mid-paste; the resume-summary gate no longer force-compacts a manager on restart; a submit verify-retry give-up no longer strands composer text into the next turn.
- **Orchestration.** Decisions are scoped to the project/agent so a fresh (non-recycle) successor manager sees the prior manager's decisions; the idle-watcher no longer false-positives on a worker parked on a pending `wake_me`; a `peer_message` to a linked-but-archived peer no longer dead-letters.
- **browserTesting.** The per-session Playwright MCP no longer writes ARIA snapshot `.yml` files into the user's Obsidian vault (defaults to the session scratch dir).
- **Web.** Numerous board/transcript/e2e fixes — narrow-lane card wrapping, transcript tool-results mislabeled as "User", modal sizing, typed-Request labeling, and several red-on-main e2e specs.

### Internal
- Release CI pins **npm 11.18.0** (npm 12's provenance path broke publish — sigstore `MODULE_NOT_FOUND`). The daemon test runner is parallelized + reuses builds to cut merge-gate wall-clock; stale companion-respawn comments corrected (buildServer is stateless per MCP request → a grant revoke is live, no respawn); Codescape pre-dogfood hardening; and a broad sweep of doctrine + shipped-skill refinements.

## [0.17.0] — 2026-07-10

**The Companion becomes an operator, plus a broad orchestration-reliability pass.** Behind owner-granted, default-off permission levers, the in-app Companion can now *read* your fleet (session status, decisions, board, vault) and *act* on your behalf from chat — resolve a decision, file or move a board card, message/steer/stop/resume a session, or send you a screenshot/file — each gated by owner-only grants and injection-guard primitives. Managers gain a batch of orchestration tooling (intra-turn worker liveness, transcript pagination, a merge-confirm completion signal, taskless spike workers, escalation status), and the merge gate, crash recovery, and worktree lifecycle get a large hardening pass.

### Added
- **Companion permission levers — an owner-granted capability framework.** A per-companion, per-project grant model (a grants table + a single `resolveCompanionGrant` chokepoint + a capability registry + a **HUMAN-only** grants REST surface, never an agent tool) lets the owner selectively enable what a Companion may do. **Read levers:** live session status, a decisions relay (`decisions_list`), cross-project board reach (`board_list`), scoped vault lookup (secret-excluded), and a proactive attention-push that relays fleet alerts to chat. **Act levers** (owner-confirmed, injection-guarded via new A/B/C primitives): resolve a decision-inbox question, scoped board writes (create/move/priority/held), session control (message/steer/stop/resume), and media-out (send a screenshot/mockup/file to chat, incl. in-app rendering). All **default-OFF and inert until granted**; a running Companion picks up a newly-granted lever via a conversation-preserving respawn.
- **Companion `/refresh`** — live, non-destructive persona/memory reinject for a running Companion, decoupled from `/new`'s history reset.
- **Decision inbox: free-text answers** — answer a manager's decision with a note, without picking one of the offered options.
- **Manager orchestration tooling** — intra-turn worker liveness on `worker_list` (a busy worker in one long turn no longer looks wedged); `worker_transcript` pagination (no more whole-transcript dumps); a `worker_merge_confirm` completion signal (no more spin-polling a pending merge); taskless spike / no-commit workers (a research worker no longer has to hijack a real card); `escalation_status` (a manager sees whether the Platform Lead picked up an escalation it filed); and a shipped-card lifecycle link so a squash-merged card is closed, not re-dispatched.
- **GitHub MCP capability** — the first credential-tied catalog capability, an end-to-end proof of the connection-bind path (profile-gated, host-allowlisted, token-injected).
- **Overview attention list** is capped + collapsible so it can't grow unbounded; the **Profiles role picker** reads as a legible capability-"class" selector.
- **Platform (dev) tooling** — the Platform Lead gains a session-transcript read tool and its own decision inbox; the workspace auditor gains confined, read-only own-project source-read tools.

### Changed
- **Deja mockup capture is now gated behind `LOOM_DEV`** — public `loomctl` users never see or hit it.
- **Shipped skills refreshed** — the `setup-assistant` and `workspace-audit` skills generalized with operator/Lead and code-gap-hunt doctrine; broad `orchestrate`/`worker`/`platform-audit` doctrine refinements (report discipline, capability-vs-role UI verification, decision routing, Windows worktree hygiene).

### Fixed
- **Merge gate** — a rejection now carries a diagnostic payload (failing phase/test/stderr) instead of an opaque "build gate failed"; a build OOM/kill under concurrent worker load is classified and retried once instead of masquerading as a genuine failure; merge lifecycle signals carry an opId/worker correlation stamp so a manager can match a `[loom:merge-*]` to the confirm it issued; a rejected async confirm no longer double-notifies.
- **Crash & restart recovery** — a planned/supervised restart no longer resumes sessions with a false "the daemon crashed" note; boot-reconcile surfaces an orphaned live fleet (a user-interrupt that archived a manager while its workers stayed live) instead of stranding it; stale/duplicated idle- and decision-nudges are silenced (a blocked-and-parked worker, an already-answered question, a multi-answer batch).
- **Companion** — a guardrail stops it silently misfiling an owner's "put this on project X" card onto its own board; `chat_reply` is pre-warmed on the silent startup turn so the first reply isn't gated on a tool round-trip; the injected-message submit-strand (paste-without-submit) is fixed.
- **Platform** — `list_all_agents` / `list_all_schedules` / `list_all_sessions` resolve an 8-char projectId prefix (or error) instead of silently returning `[]`.
- **Orchestration robustness** — a manager no longer gets locked out of its own live fleet; a Playwright eyeball no longer leaves worktree dev servers holding the worktree open (a Windows merge-cleanup failure); recycle/wake/serve-static param + script mismatches that cost failed round-trips are reconciled; a fresh (non-recycle) orchestrator boot gets an accurate absolute-paths "Where things live" block; the per-session Playwright MCP can write to a vault root.

### Internal
- LOOM_DEV-gated Codescape fleet-daemon integration (serve supervision + loopback control client + per-agent MCP injection + worktree/merge lifecycle hooks); de-flaked timing assertions (user-audit ReDoS wall-clock, merge-confirm-nudge, merge-gate completion); and the `build_gate_retry` events surfaced in the audit-replay stream.

## [0.16.0] — 2026-07-08

**Voice, integrations, and a decision inbox** — the Companion gains voice (talk to it, it talks back), grows to a multi-companion cross-channel agent, and Loom gains the plumbing to *act* on the outside world: an encrypted credential store, an authenticated-request tool, scheduled triggers, and a data-described capability registry. Managers get a first-class way to ask *you* a durable, answerable question. Plus session self-stop, Deja mockup capture, a redesigned marketing site, and a large reliability pass on crash-recovery, worktree isolation, and the merge gate.

### Added
- **Companion voice.** Inbound speech-to-text (local faster-whisper) transcribes Telegram voice notes;
  outbound text-to-speech (local Kokoro) synthesizes voice replies; the companion decides text-vs-voice per reply; a web-chat mic captures browser audio; per-route `/lang` + `/voice` preferences via a slash-command router. Voice provisioning (faster-whisper ~500MB + kokoro-onnx ~197MB) is an explicit, **off-by-default** daemon-global opt-in (`companionVoiceEnabled`) — off, voice degrades cleanly to text.
- **Multi-companion + unified cross-channel chat.** Run more than one companion (each a distinct cloned
  agent); Telegram and web-chat share one conversation (Telegram messages, incl. voice, live-push into the open web chat with no reload); conversation-grouped history with a browser + transcript view, where `/new` archives (never deletes) the thread; a full slash-command surface (`/status`, `/start`, `/help`, `/new`, `/export`, `/whoami`, `/voice`, `/lang`); companion lifecycle — create, clone, delete/retire, editable given-name.
- **Agent tooling & integrations (EPIC).** An owner-controlled **encrypted credential store** (human-only
  REST + Settings UI); an **authenticated-request MCP tool** (profile-gated, host-allowlisted, credential-injected); **poller triggers** (scheduled local poll jobs that wake/spawn a session with the event as kickoff); a **capability registry** — owner-curated, data-described per-profile capabilities generalizing the hard-coded per-session MCPs — plus an arbitrary-command capability kind and a Capabilities catalog panel.
- **Manager→human decision inbox.** A manager can file a durable, answerable decision (`question_ask`,
  non-blocking) with options + a recommendation; you answer it in the UI (a cyan "DECISION NEEDED" attention item → `/question/:id` page → a global "waiting on me" inbox with a per-project facet); the answer pushes back into the asking session, which pulls it (`question_pull`). Survives daemon restart and manager recycle; an answered-but-unpulled decision re-nudges the manager.
- **Session self-stop.** An `end_me` primitive (terminal exit, no successor, gated on an empty inbound
  queue); auditors self-stop after completing a scan; an "End Session" button on non-worker terminal cards runs `/session-end` then stops.
- **Deja capture.** An opt-in PostToolUse relay auto-ingests agent mockups with their originating prompt;
  a per-profile `dejaCorpus` capability and a `dejaCapture` project toggle (parity with browserTesting/documentConversion).
- **Per-schedule prompt**, **composer presets** (a Spark popover, insert-to-edit), **batch/templated agent
  creation** across sibling projects, resolved **capability flags surfaced** on `agent_get`/`agent_list`, a **queued-messages "Ledger Bar"** across terminal cards, and a bundled **noCommit "Docs & Vault / Analysis" rig**.
- **Redesigned GitHub Pages landing site** with richer, accurate demo screenshots and a synced feature story.

### Changed
- **Workspace, Projects, and Overview reworks** — a redesigned project/agent management page, "New project"
  hoisted with roomier agent fields, and the header project dropdown sorted by active session (active pinned on top).
- **Board management moved into Settings** (column add/rename/delete off the board itself) plus a kanban
  responsiveness + polish pass.

### Fixed
- **Crash recovery** — boot-reconcile now recovers crash-orphaned in-flight workers (re-parents resumable
  workers to their live manager) instead of stranding them; a second crash no longer marks one project's sessions "dead" while another's auto-resume; non-JS/native daemon-death now leaves a persisted diagnostic signature.
- **Worker isolation & provisioning** — worker worktrees no longer nest inside the live `LOOM_HOME` git tree
  (a stray relative git op could corrupt cross-agent state); worktree dep-provisioning is more complete (sibling-dist build, base `node_modules` refreshed after a dep-adding merge).
- **Orchestration robustness** — merge-gate hardening (validates the post-merge union in the worktree, fixes
  a false "build gate failed" on a re-poll, worktree-scoped pre-gate cleanup, client-timeout-resilient spawn/merge), rate-limited sessions resume at the real usage-window reset (not a flat backoff), manager redirects reach in-flight workers mid-turn, watchdog false alarms (queued-report "didn't report", parked-orchestrator "stuck-busy") silenced, and `my_context` no longer returns a misleading 200k default before the first measured turn.
- **Companion** — a TTS-synth `EPIPE` no longer crashes the daemon (P0); heartbeat/reminder watchers are
  scoped per-session/per-home (no multi-companion cross-delivery); a live home-change reconciles the cache; `/new` re-injects the persona after clearing.
- **pty** — `withTrustLock` no longer drops the lock on a transient `EPERM` (a `~/.claude.json` clobber risk);
  the Deja-capture relay no longer silently no-ops on Windows (`execFile` of a node CLI threw `EFTYPE`).
- **Cost reporting** — run-cost price data added for current Anthropic models (claude-sonnet-5 et al.) — no more $0 runs.

### Internal
- A broad end-to-end (Playwright) test harness, legacy/upgraded-DB boot regression tests (with a guard
  against SCHEMA indexes referencing migration-added columns), fault-injection coverage for the trust-lock retry path, and a sweep of orchestration/worker/web-design doctrine + shipped-skill refinements.

## [0.15.0] — 2026-07-04

**Orchestration control, message clarity, and worktree robustness** — managers gain direct control over a worker's permission mode and the full agent/profile delete lifecycle; queued agent and human messages are delivered one-per-turn instead of concatenated into a wall of text; a unified terminal chrome across the cockpit; faster startup; and a hardened, Windows-safe worktree/session cleanup path.

### Added
- **`worker_set_mode`** — a manager can drive one of its workers' permission mode
  (`acceptEdits`/`auto`/`plan`) from the daemon side, for recovery or a mid-run override (a worker can't change its own mode). Rejects `bypassPermissions`; scoped to the manager's own workers.
- **`agent_delete` + `profile_delete`** — agents and profiles can now be permanently deleted from the
  management surfaces, so workspace cleanups complete end-to-end: cross-project for the Platform operator, own-project for a project manager (with a guard that refuses to delete a rig another project still depends on). Mirrors the human REST delete exactly.
- **Manager-settable `deferred` task state** — mark a card as intentionally sequenced behind other work; it
  is excluded from the idle-nag count but never blocks dispatch, distinct from the owner's `held` brake.
- **`/graphify`** — an opt-in code-graph orientation skill (a local tree-sitter code graph) for getting your
  bearings in an unfamiliar codebase.
- **Message Delivery setting (`coalesceAgentMessages`)** — restores the legacy full-coalesce of queued agent
  messages; off by default (see the delivery change below).

### Changed
- **Agent & human messages are delivered one-per-turn.** When a session is busy, queued messages authored by
  an agent or human (manager→worker direction, worker→manager reports, companion messages, your composer turns) now each land as their own turn instead of being concatenated into one; only Loom's own operational nudges (idle/context watchdogs, restart notes) still coalesce. Reversible via the new Message Delivery setting.
- **Unified terminal chrome** — the session, shell, companion, and platform terminal tiles now share one
  terminal-card frame with maximize, quick-command presets, and inline task panels; card height follows its content, removing the dead space below the composer.
- **Overview page reworked** — Fleet moves below the Board, Attention is promoted into its place, and
  pending-merge cards render as the same rich review cards Mission Control uses.
- **Faster startup** — the daemon no longer blocks boot on worktree cleanup; it binds its port promptly and
  reconciles + cleans up in the background.
- Inactive projects are labeled "inactive" (not "archived") on Mission Control; reserved system homes are
  hidden from the picker.

### Fixed
- **Reliable worker permission mode under load** — a dropped mode keystroke during a busy spawn could strand
  a worker in plan mode (unrecoverable); the spawn and the auto-heal now feedback-verify the landed mode.
- **Robust, Windows-safe worktree cleanup** — escaped build/dev-server processes (an `esbuild` service, a
  `vite` dev server) that held a worktree open (the root cause of worktrees that could not be removed) are now reaped before removal, and the removal runs in a killable child process so a wedged directory handle can never stall the daemon. A dir that still can't be removed is retried slowly and surfaced, never silently accumulated.
- **Crash-recovery coordination** — a false "won't come back" nudge no longer collides with auto-resume, and
  the companion/assistant recovers correctly after a restart.
- **Leaked dev servers** (`pnpm dev`) are torn down on session end/recycle — they had been exhausting the
  local port range.
- The **companion's given name** is now an editable field in Manage.
- **Terminal-card sizing** — no more resize oscillation on the Platform page, and the gap between the
  terminal and the composer is closed.
- **Cross-session message routing** — a message to a recycled session reaches its live successor, and a
  recycled successor can read its predecessor's worker transcripts.

### Internal
- A broad end-to-end (Playwright) test harness with page-level specs across the app, glob-based daemon test
  discovery, and a sweep of orchestration/worker doctrine + skill refinements.

## [0.14.0] — 2026-07-03

**The Companion** — a chat-native personal agent on the same durable, real-`claude` PTY runtime as your project fleet. Talk to it in the cockpit (in-app, the default) or over Telegram; it holds the thread across restarts, remembers what matters to you, sets its own reminders, writes its own skills, and can proactively check in — behind a fail-closed security model. Plus a broad cockpit-UX pass and a platform-quality batch.

### Added
- **The Companion — a chat-native personal agent.** A long-lived assistant you converse with directly,
  reachable from an **in-app cockpit chat** (the default, loopback-authenticated) and optionally over **Telegram**. One **Companion** page hosts it all: chat, plus a **Manage** tab for configuration, channels, memory, reminders, its editable persona, and a live-terminal view of the companion's own PTY.
- **Companion durable memory.** The companion curates its own memory store — facts about you and your
  ongoing relationship — and silently recalls it at the start of each conversation. View/prune it in Manage.
- **Companion reminders.** One-shot ("remind me in 20 minutes") and recurring (cron) reminders that fire
  back to the chat you set them from. View/prune in Manage.
- **Companion self-authored skills** — the companion writes and refines its own private, on-demand skills.
- **Companion proactive heartbeat** — an optional periodic check-in that speaks only when there's something
  genuinely worth surfacing.
- **Fail-closed companion security** — bot token encrypted at rest (AES-256-GCM), sender allowlists, one-time
  DM pairing codes (single-use / TTL / rate-limited), a restricted-tools profile, and human-only configuration so the chat-reachable agent can never reconfigure itself.
- **The companion learns its own given name**, and its base brief was strengthened (identity, an
  anti-fabrication rule, a declarative-not-imperative memory rule, and a hardened untrusted-input posture).

### Changed
- **The companion is managed as a companion, not a profile row** — its config, channels, memory, reminders,
  and persona live on the single Companion page (decoupled from Profiles), shown only when a companion is active.
- **Cockpit UX pass** — the Orchestration page folds into an expandable fleet-card drill-down; archived
  sessions render inside fleet cards; Usage session cost reframed as consumption wording (the $ estimate kept); clearer Overview stats; a disambiguated "run" vocabulary.
- **`held` is now the single human brake** — the `blocked` column is retired; a held card is the owner's
  don't-work / don't-nag flag in any column.

### Fixed
- A **platform + quality batch**: task-tool id resolution accepts unambiguous 8-char id prefixes (projects
  and tasks, on both the worker and platform surfaces); Board search matches by card id; the Platform Lead resume doc is lineage-scoped so concurrent Leads can't clobber it; a loopback `serve-static` helper replaces hand-rolled servers for eyeballing static HTML; the companion no longer burns a "standing by" turn on a fresh boot; and `worker_redirect` no longer fires a spurious idle nudge.
- **Sonnet-5 context window** sized to its real 1M window (was mis-sized).
- Companion unbind fully tears down per-channel bindings, allowed senders, and unconsumed pairing codes.

## [0.13.0] — 2026-07-01

**Session usage telemetry** — your real billed spend, over time, collected token-free — plus a **Vault document reader** upgrade (collapsible sections + in-doc find) and usage-sampler correctness/performance hardening.

### Added
- **Session usage telemetry — your real billed usage, over time, collected token-free.** The Usage page gains
  an **Interactive sessions** plane: a daemon-sampled time-series of every session's cumulative billed tokens
  + cost, charted by day and broken down by project and by agent, with page-local **Project** and **Window**
  scope controls. It reads the transcripts the engine already writes — **no agent tokens are spent** measuring usage — and stays deliberately distinct from live context-occupancy and the Agent Runs plane (the page never sums across the three). A one-time boot backfill seeds history from transcripts still on disk, so the page isn't empty on day one. The By-agent breakdown disambiguates same-named agents across projects.
- **Vault document reader — collapsible header sections.** Every markdown header in the Vault doc viewer gets a
  chevron to collapse/expand its section (down to the next same-or-higher header), so a long design note folds to a scannable outline. Keyboard-accessible.
- **Vault document reader — in-document find (Ctrl+F).** With focus in the doc view, Ctrl+F opens a scoped find
  bar — match highlighting, next/prev, a match count, and Esc to close — that leaves the browser's native find untouched everywhere else. A match inside a collapsed section auto-expands it.

### Changed
- **Runs moved into the More menu.** The top-level Runs nav item now lives under **More › Operate**, tidying the
  primary header.
- **Cleaner end-user skills.** The shipped skill set drops Loom's own self-hosting / dev-only content (kept in
  the repo for Loom's own development) and omits the install-specific research skill from the npm package, so an installed Loom's skills describe only what a user's workspace does.
- **The usage sampler reads transcripts incrementally, off the event loop.** At fleet scale the sampler no longer
  re-reads every live session's full transcript synchronously each tick — it parses only newly-appended bytes asynchronously (serialized against session-exit sampling), keeping the daemon responsive as fleets and transcripts grow. Accounting is unchanged and exact.

### Fixed
- **Usage samples no longer double-count across a daemon restart.** A resumed session's already-recorded usage is
  no longer re-counted on the first sampler tick after a restart — the first-sight baseline is now DB-aware, so totals stay exact across restarts. A one-shot corrective reset scrubs any historical inflation from before the fix.
- **The unpriced-model cost warning no longer spams.** A model with no recorded price logs its warning once, not
  once per session per sampler tick.

## [0.12.0] — 2026-06-29

A **session & run audit log** with a replayable, diffable timeline; the **review/merge gate** becomes the diff-triage centerpiece; **sessions auto-archive** into a project-scoped Archive with Run Replay; a **roomier composer**; and a broad **security + reliability hardening** pass (a CSRF/DNS-rebind backstop, capability-leak closures, and orchestration race fixes).

### Added
- **Session & run audit log — replay and diff any run.** Loom now records a durable, replayable timeline of
  what each session/run did, and Mission Control gains a **fleet-observability + audit-replay** view: scrub a run's events and transcript, and compare one run against another (or its predecessor). **Run Replay** can now focus a single agent — the previously-inert wave/session toggle works — and lists past runs, not just the live one.
- **The review/merge gate is the diff-triage centerpiece.** Reviewing a worker's branch is now a fast,
  per-file collapsible diff (risk-sorted, high/medium files open by default) with one-step **Approve & merge** / **Request changes** wired to the existing fail-closed build gate.
- **Sessions auto-archive on exit (and clear on resume).** Exited sessions move to a **project-scoped Archive
  page** with a manager→worker fold-out tree, instead of a manual archive action; pre-existing exited sessions are backfilled so your past runs appear. The redundant Workspace "Sessions" card and manual-archive UI are removed.
- **A roomier composer.** The message box is now **fixed-height** (it can no longer be dragged to eat the
  terminal pane) with an **expand-to-large-editor** overlay that round-trips your draft losslessly — voice dictation available in both the inline box and the overlay.
- **A diagnosable crash log.** A top-level fatal-exit handler writes a crash log (rotated at boot), so a
  daemon that dies leaves a diagnosable record even when run without the supervisor.

### Changed
- **Repositioned around the real-terminal, subscription-not-API value.** The README, landing site, npm
  description, and in-app copy now lead with what Loom actually is: orchestrate a fleet of **real Claude Code terminals on your Claude subscription**, local-first — not per-token API bills.
- **Platform page history sections are collapsible** (collapsed by default) so the Lead/Auditor view stays
  scannable.

### Fixed
- **Run Replay and Mission Control reflect archived runs.** After auto-archive, Run Replay now includes
  archived managers (not only live ones), and the Mission Control counts are labeled **"active"** so the number reads as correct-scope rather than broken. (Owner-reported regressions from the archive change.)
- **Merge-gate diffs render correctly.** Fixed a parser collision where a content line beginning with
  `+++`/`---` was mistaken for a file header, and its **renderer twin** where a deleted `---`/`--`-prefixed line painted **gray (as unchanged) instead of red** — so a reviewer can no longer overlook a removed line. The headline diffstat is now single-sourced from the backend so the summary and the chip can't disagree.
- **The bound-task bar shows on Overview terminal tiles** — the tile now owns its task lookup, so no caller
  can drop it.
- **Broad reliability hardening** across sessions, orchestration, git, runs, and pty: forked sessions keep
  their baseline + profile permissions; a run inherits its profile's pinned model + skills; concurrent worker spawns can't overshoot the configured concurrency cap; `resume()` can't orphan a live terminal; boot reconcile is bounded; the document-converter status can't be flipped stale by an in-flight install; and several boot-migration / index-rebuild edge cases were corrected.

### Security
- **Closed an auditor transcript path-traversal.** The archived-transcript read now confines caller-supplied
  ids to the archive root (rejecting `../`, absolute paths, and symlink escapes), so a prompt-injected auditor/workspace-auditor session can't read files outside the archive store.
- **Added a CSRF / DNS-rebind backstop on the loopback API.** A single request hook rejects cross-origin
  requests and non-loopback `Host` headers (while still allowing the CLI, Run-API clients, and the local UI), so a web page you visit can't drive your local daemon.
- **Closed agent config-override capability leaks.** The agent-facing config validator no longer accepts raw
  session env (which could smuggle a host-executable interpreter or launch path), and a custom permission allowlist no longer drops the load-bearing baseline.
- **Tightened least-privilege & lifecycle guards.** The Platform operator's profile-assign can no longer bind
  an agent to an elevated rig, a reserved project refuses a repo-path rebind, autonomous `run` sessions can no longer wedge on an interactive-prompt tool, a task can't be stranded on a non-existent board column, and a worker-spawn race that could double-create on one task was closed.

## [0.11.0] — 2026-06-27

**Maximize any terminal to a full-screen overlay**, get **context-overflow warnings** for long-running agents, and have **un-customized skill updates apply automatically** — plus reliability fixes across sessions, the board, skills, git, and orchestration.

### Added
- **Maximize any live terminal to a full-viewport overlay.** Click ⤢ on a session terminal — on the
  Terminals page, the project Overview, or the Platform page — to expand it to a large, dimmed-backdrop overlay you can keep working in, then press Esc or click outside to restore. The same interaction now works consistently everywhere instead of each page doing its own thing.
- **Context-overflow warnings for long-running agents.** Loom now tracks when a manager session nears its
  context limit, re-reminds on a steady cadence, and raises a clear alert if the reminders go unanswered — so a session that should hand off doesn't silently run past its window.
- **Skill updates you haven't customized apply automatically.** When Loom ships an updated built-in skill,
  any skill you've left unedited now fast-forwards to the new version on restart. Skills you've customized are never touched — they still wait for you to adopt the update yourself.

### Fixed
- **Cards can't land on a non-existent board column.** Creating or moving a task to an unknown column key
  is now rejected, so a typo can't hide a card off-board.
- **Usage / rate-limit status refreshes after you log in.** The usage poller now (re)starts on a post-boot
  login instead of staying blank until the next restart.
- **Sessions survive restarts and rate-limit pauses more reliably.** Queued messages persist across a
  recycle, a rate-limit "parked" resume prompt is no longer clobbered by the reconcile pass, and binding a project verifies a usable git commit identity up front.
- **Reliability hardening across skills, git, the scheduler, and orchestration.** Skill injection retries
  and surfaces failures (with an atomic manifest write), branch-merge cleanup problems are surfaced, scheduler spawn failures emit a durable event, and orchestration workers are reliably pointed at their own worktree for edits.

## [0.10.0] — 2026-06-26

Onboard from an **empty install** — the Platform operator can now create a brand-new project from scratch, with no existing repo — plus **automatic git history for your vault**, a tidier Platform home, and reliability fixes across sessions, skills, and the board.

### Added
- **Start from nothing.** The Platform operator can now **create a brand-new project** for you — a fresh
  directory it `git init`s under a sanctioned workspace folder, or a **notes-only vault project** with no repo at all — so a brand-new user with no code gets onboarded end to end. It also seeds a **getting-started checklist** on your Platform home.
- **Automatic version history for your vault.** Loom now **auto-commits your project's vault** as notes
  change, so documentation edits accrue real git history instead of silently overwriting. It commits at the vault's repo root (covering a one-vault-many-projects layout), isolates each project so one bad path can't stop the others, and deliberately skips Loom's own operational state.

### Changed
- **The Platform home lives on its own page, not the project picker.** The reserved "Platform" home no
  longer appears as a selectable project in the header picker; its board is now on the dedicated **Platform page** alongside the operator and Workspace Auditor — keeping the picker a clean list of your real work projects.

### Fixed
- **Adopting a skill update no longer leaves the served copy stale.** A line-ending/whitespace difference
  could make "adopt" advance the baseline while keeping the older content — so a skill read "customized" you never touched, and agents could run slightly outdated doctrine. Adopt now fast-forwards cleanly to the shipped version, and a new **"your copy differs from shipped → Sync"** control surfaces and recovers any lingering divergence.
- **Resumed, forked, and recycled sessions keep their profile's settings.** Re-spawn paths could drop a
  profile's model, permission tweaks, and role skill; they're now re-applied on every spawn path.
- **Board column edits can't strand cards.** Several setup/board config writes now route through the safe
  column updater, so changing a board's columns can't orphan tasks in a removed lane.
- **Tighter trust boundaries (security).** A manager's self-service writes are now scoped to its own
  project, an auditor hand-off path was corrected, and three bypassable spawn/config guards were closed.

## [0.9.0] — 2026-06-26

Your **Platform home** is visible and properly named, the **Platform operator** can now act on your behalf, the **Workspace Auditor** can hand its findings to an actor, and agents reliably get their instructions. Prompted by a real walkthrough of the operator/auditor experience.

### Added
- **The Platform home is visible and named "Platform."** The reserved home where the Workspace Auditor
  and Platform operator file cards is renamed from "Getting Started" to **Platform** and now appears in the project picker (pinned at the top with a ⌂), so you can finally see and act on its board. Existing installs are migrated automatically.
- **The Platform operator can act on your behalf — not just hand you text to paste.** It can now **edit an
  existing agent** (its instructions, name, or rig), read records directly, and configure board columns correctly — so "action these suggestions for me" actually happens. (It still can't elevate an agent to a privileged rig — that stays human-only.)
- **The Workspace Auditor can hand off its findings.** When it files an improvement suggestion it now
  **nudges your Platform operator** so the suggestion reaches someone who can apply it (instead of dead-ending on a board you couldn't see). It also reads the actual agent prompts/skills it critiques (no more guessing) and now covers worker sessions in its review.

### Fixed
- **Workers now receive their agent's base instructions.** A spawned worker's opening now includes its
  agent's base prompt (its role doctrine) ahead of the task — previously a manager-spawned worker got only the task and silently skipped its standing instructions. Applies to both fresh spawns and recycles.
- **Background agents can no longer block waiting on you.** Worker, operator, and auditor sessions are
  Loom-driven, so they can no longer pop an interactive question to the human and wedge waiting on input that never comes — the interactive-prompt tools are disabled for those roles at spawn.
- **The Platform operator stops inventing things when it hits the edge of its tools.** Corrected its
  guidance so it no longer fabricates a non-existent config "gate" (e.g. for document conversion), no longer misdirects you on where a setting lives, and never improvises a raw-database workaround — it tells you plainly when something is outside its scope. The Workspace Auditor's suggestions are sharper too (it distinguishes a model slip from a genuinely unclear instruction instead of just piling on rules).

## [0.8.2] — 2026-06-25

A **rebuilt Vault page** — browse your project's notes as a real folder tree and view images, graphics, and PDFs inline.

### Added
- **Vault folder tree.** The Vault browser now shows a proper **collapsible folder tree** (folders first,
  file-type icons, indentation, active-file highlight) instead of a flat list of full paths, with a **filter box** that auto-expands matching folders and a clickable **breadcrumb** of the open file's path.
- **View images, graphics, and PDFs in the Vault.** Files now open in a **type-aware viewer**: Markdown
  (now with **inline images** rendering, including Obsidian `![[image.png]]` embeds), images (PNG/JPG/GIF/ WebP/SVG/…), **PDFs** embedded inline, editable text/code, and a clean **download card** for other binaries — instead of dumping non-text files as garbled text. Backed by a new read-only, binary-safe, content-typed vault file endpoint (streamed, size-capped, path-traversal-guarded).

## [0.8.1] — 2026-06-25

Document conversion no longer fails **silently**: when the converter can't install, Loom now shows you **why** and lets you fix it — instead of the agent quietly lacking the tool.

### Fixed
- **Document-conversion (`documentConversion`) provisioning is now diagnostic and self-healing.** When Loom
  builds its shared Python venv for markitdown, it now **captures and classifies the real failure** (no base Python ≥3.10 / venv-create / pip / **timeout**) with the captured pip output — instead of one opaque "no Python, or venv/pip failed." The heavy `markitdown[all]` install timeout is **raised to ~15 minutes** (the old 3-minute bound killed legitimate first installs on slower/corporate networks and mislabeled them a failure), and a failed attempt **no longer permanently dead-ends** — it retries on the next session, on a profile re-save, or via an explicit retry, with no daemon restart needed.

### Added
- **See document-conversion status in the UI, and point Loom at your Python.** A profile with document
  conversion enabled now shows the shared converter's live state — **installing… / ready / failed (with the reason and the captured install log)** — with a **Retry install** button when it fails. Settings gains a **Python interpreter** field so you can point Loom at a specific base Python (≥3.10) when it isn't on PATH, instead of the converter silently never appearing.

## [0.8.0] — 2026-06-25

**Customize the bundled skills & profiles** with precise, update-safe tracking, opt-in **document-to-Markdown conversion**, and a batch of **manager→worker message-delivery** hardening.

### Added
- **Customize bundled skills and profiles — and adopt Loom's updates without losing your edits.** Edit a
  bundled skill or profile and Loom now tracks precisely what you changed against the shipped version: clear badges show whether an item is untouched, customized, or has an update available; a **"what changed"** diff shows your edits; and when Loom later ships a new version of a bundled item, an **update banner** offers a two-step adopt with a **field-level conflict resolver** — take the upstream change while keeping your own edits, line by line. Backed by a base-snapshot store and a 3-way merge engine (with `adopt` / `reset` / update-diff REST). New customizations work entirely off the server's notion of which items are bundled.
- **Opt-in document conversion (`documentConversion`).** A profile can enable a per-session **markitdown**
  MCP that converts PDFs, Office files, images, and HTML to Markdown — so a research/document rig can read documents cheaply in tokens. Default off and fully additive; **human-set only** (Profiles UI/REST), never an agent tool. Loom owns a shared Python venv for it and **pre-warms** it on profile-save and at boot, so the first document-conversion session usually finds the converter already ready.
- **Cross-project task-boarding for the Platform Lead.** The Platform operator can file a task directly onto
  another project's board (and link an escalation to the task it relates to).

### Changed
- **`project_configure` does a patch/merge instead of a clobber.** Changing a single config key no longer
  wipes your other per-project overrides.
- **Manager steering of workers is more authoritative.** A burst of manager→worker messages is now delivered
  as **one coalesced batch** (a single authoritative turn, not one injection per message), and a new **`worker_redirect`** lets a manager interrupt a worker's current turn, flush any now-superseded queued direction, and deliver one "do this now" instruction immediately.

### Fixed
- **A worker can no longer finish on a stale plan.** The daemon refuses a worker's completion report while it
  still has unconsumed manager direction queued, so a just-superseded plan can't be reported done.
- **`/session-end` stages only the files your session touched** in the shared vault (never a blanket
  `git add -A`), and drops an invalid merge flag — so wrapping up a session can't sweep in unrelated changes.
- **Orchestration tools resolve correctly in `/orchestrate`.** The lead doctrine now namespaces the
  `mcp__loom-orchestration__*` tools and preloads the lifecycle set, so a manager's first calls don't miss.
- **The skill "what changed" diff is line-ending tolerant** — it strips `\r` before comparing, so a CRLF
  edit no longer shows a whole file as changed.

## [0.7.0] — 2026-06-24

Board lanes you can **color, limit, and edit in place**, opt-in **Obsidian auto-start**, and a large batch of **multi-agent orchestration reliability** hardening.

### Added
- **Board column customization.** Give each lane an **accent color** and a soft **WIP limit** (with an
  unobtrusive over-limit indicator), apply a **column preset** at project creation (Agent Dev / Research / Ops / Simple) with a reset-to-preset action, and edit the board **in place** — rename, add, or remove columns directly on the board header with a live preview and role-coupling warnings. New columns are inserted before the terminal lane.
- **Opt-in Obsidian auto-start.** A new per-project setting (`obsidian.autoStart`, default **off**) that
  self-heals the vault tooling: when a skill needs the `obsidian` CLI and Obsidian isn't running, Loom launches it and waits until it's ready, then proceeds — falling back to direct filesystem access when it's disabled, headless, or not installed (never a hard error). Cross-platform, with an optional human-only launch-path override.
- **Repository-path editing.** Change a project's bound git repository from Settings (validated as a real
  repo; refused while a worktree session is live so an in-flight worker can't be rebound out from under).
- **Spawn a worker by agent name.** `worker_spawn` now accepts an agent's **name or slug** (not only its
  id), and a mistyped value returns a "did you mean …?" suggestion instead of a bare failure.
- **Editable agent prompts on the Platform page** and a `agent_update` patch surface.

### Changed
- **Manager sessions know where things live.** An orchestrator session now starts with its project's
  absolute repo and vault paths, so it reads its notes by path instead of a slow filesystem search.
- **Upward reports carry a delivery status.** A worker's report (and a platform escalation) now reports
  whether it was delivered live, queued, durably boarded, or dropped — and a **report wakes a parked manager**, so completed work is never left sitting unnoticed.
- **Bounded cross-project listings.** The platform/audit agent and session listings are capped to fit the
  context budget, so a large workspace can't overflow an operator.

### Fixed
- **`worker_spawn` validates its inputs up front** — a malformed or stale task id is rejected before any
  worktree or session is created, instead of binding a worker to a bogus task.
- **`worker_merge` won't silently pass an empty merge.** When a worker reported changes but its branch has
  nothing to merge (work was committed to the wrong place), the gate now hard-flags it for recovery instead of quietly marking the task done. The worker doctrine also now says, explicitly, never commit to `main`.
- **Usage-limit handling on spawn is self-healing.** A `worker_spawn` blocked by a usage limit now returns
  a retry-after deadline and the manager is auto-woken when the limit clears — no manual "retry" pokes.
- **Cleaner restart resumes.** After a daemon restart a session resumes as one coherent turn (the bare
  "Continue" no-op the engine emits is absorbed) and is told its file-read tracking was reset, so it re-reads before editing.
- **Vault-tooling correctness across the board** — unified board column coloring with AA-contrast-safe
  labels, Settings now preserves per-column accent/WIP on save, rate-limit holds clear cleanly across parked sessions, and several boot-migration and merge-recovery edge cases were hardened.

## [0.6.0] — 2026-06-23

A real board **column manager**, and a more robust + tunable worker-lifecycle watchdog.

### Added
- **Board column manager.** Settings → Board Columns replaces the old one-line-per-column textbox with a
  real editor: drag to reorder, rename inline, assign each lane a lifecycle role, see a live per-column card count, and add or remove columns. Removing or renaming a column **that still has cards is now safe** — its cards are atomically re-homed in one transaction (a removed lane's cards move to your default-landing column), so a card can never be orphaned onto a column that no longer exists. Columns are now identified by a stable lifecycle *role* internally, so renaming a lane no longer breaks delegation; existing boards are migrated automatically with no change to where your cards sit.
- **Adjustable worker-stuck threshold.** A new **"Worker stuck (min)"** field (Settings → Orchestration
  Caps) sets how long a worker may sit busy in a single turn before its manager is alerted. Set it to `0` to disable the stuck-worker watchdog for a project.

### Changed
- **Default worker-stuck threshold raised 20 → 30 minutes** — fewer false "stuck" alerts on a
  legitimately long single turn (a big build/test run). Override it per project in Settings.

### Fixed
- **Workers no longer wedge after committing.** A worker's shell could hang on a pager — e.g. a
  post-commit `git diff`/`git log` paging into `less` and blocking forever — which froze its turn and tripped a false "stuck" alert while its completion report sat undelivered. The worker environment now disables the git/terminal pager (`GIT_PAGER`/`PAGER`/`GIT_TERMINAL_PROMPT`) so a command can't block the turn.
- **Reviewer/operator sessions resume cleanly after a daemon restart.** When the daemon restarts, the
  Workspace Auditor, the dev Auditor, and the Platform operator are now nudged to continue (the way worker sessions already are) instead of sitting idle after their resume.
- **Captured transcripts keep tool-result bodies.** Saved session transcripts retain the bodies of tool
  results, so a later review or audit sees the full record rather than truncated tool output.
- **The Workspace Auditor's tooling is bounded and forgiving.** Its session listing is capped so a large
  workspace can't flood the auditor's context, and its transcript reads accept a session-id *prefix*, not only the full id.
- **Confirming a worker merge is idempotent.** A repeated merge-confirm (e.g. after a reconnect) is now a
  safe no-op instead of double-applying or erroring.
- **Queued messages survive a restart or the sender ending.** A message queued to a busy session is
  persisted, so it still arrives after a daemon restart or after the session that queued it exits — instead of being silently dropped.
- **A fast-exiting worker always reports back.** A worker that finishes or dies very quickly now always
  emits its terminal report to its lead, so the lead is never left waiting on a report that never comes.
- **Corrected the shipped Platform & Workspace Auditor prompts.** The seed prompts that ship to new
  installs dropped stale, Loom-internal wording (a leftover "auditor stand-down" note and dev-only framing) in favor of clean, user-facing text.

## [0.5.0] — 2026-06-23

The onboarding assistant grows into a standing **Platform** operator, and a new suggest-only **Workspace Auditor** reviews your own workspace and proposes improvements.

### Added
- **Workspace Auditor — a suggest-only review of your own workspace.** A new read-only reviewer scans
  your recent sessions for vague or ambiguous instructions in *your* own agent prompts and skills, and for prompts you type repeatedly that are worth saving as one-click presets. It files improvement suggestions as cards on your home board and proposes presets — it never changes anything itself, and it does not touch Loom's own internals. Run it on demand with **"Review my workspace"** on the Platform page, or put it on a cron schedule.
- **Archive a project from the Platform operator.** The operator can now soft-archive a project you're
  done with (reversible; it refuses your reserved home).
- **Voice dictation on board cards.** The card description field in the board drawer gains the same
  speech-to-text mic as the composer — dictate a card's description instead of typing it (the mic appears only in browsers that support speech recognition).

### Changed
- **The Setup Assistant is now your "Platform" operator.** What greeted you as the "Setup Assistant" is
  rebranded **"Platform"** — a standing, user-facing operator you return to whenever you want to create, configure, or archive your projects, agents, and profiles, not just a one-time onboarding helper. Existing installs are migrated automatically, and the Platform surface is now a single consolidated page (one tab per edition).

## [0.4.2] — 2026-06-17

### Fixed
- **Pasting into a terminal duplicated the text.** Ctrl/Cmd+V directly in a session's terminal pane
  pasted the clipboard contents twice. The terminal both pasted manually *and* let the browser's native paste run; it now lets the native paste happen exactly once (still swallowing the raw control byte and still honoring bracketed-paste mode for the agent's TUI).

## [0.4.1] — 2026-06-17

### Fixed
- **`loom` did nothing under fnm / nvm / volta (any symlinked global install).** Every command
  (`loom`, `loom start`, `loom status`, …) exited silently with no output when Loom was installed under a Node version manager that symlinks the global package directory. The CLI's entry-point check compared the launcher's path against the module's own URL; those diverge when the global dir is a symlink (Node resolves the real path while the launcher passes the symlinked one — plus Windows path-casing differences), so the CLI body never ran. The check now realpath-normalizes both sides. Update with `npm i -g loomctl@latest`.

## [0.4.0] — 2026-06-17

Onboarding gains in-chat skill editing, the install instructions become accurate, and a round of input/terminal reliability fixes lands.

### Added
- **In-chat skill editing for the Setup Assistant.** The assistant can now read and edit your skills
  directly in the conversation — new `skill_list` / `skill_write` tools on the curated `loom-setup` surface — instead of sending you to the Skills UI. Writes are bounded strictly to *your* skill store (it can never modify Loom's bundled skills) and are **confirm-first**: it shows you the skill name and full content and gets your go-ahead before writing.
- **Hosted landing page.** A GitHub Pages workflow publishes the `site/` landing page.

### Fixed
- **Accurate one-line install.** The README and `install.sh` / `install.ps1` pointed at a placeholder
  `loom.example` domain that didn't resolve. They now use the real raw-GitHub script URLs, so
  `curl … | sh` and `irm … | iex` work exactly as written.
- **Composer draft survives maximize/minimize.** Typing a message into a session's composer and then
  maximizing or minimizing that terminal no longer discards your unsent draft — it's preserved per session across the layout change.
- **No garbled turns when typing in the raw terminal.** A message delivered to a session (e.g. an
  automated status report) is no longer appended onto text you've half-typed directly in the terminal pane. Delivery now waits until you submit or clear your line — including multi-line pastes — and never alters your text.

## [0.3.0] — 2026-06-16

End-user onboarding and the full Phase-2 distribution layer: a friendly Setup Assistant that gets a new user from an empty install to a working setup, and a real management CLI + cross-OS autostart + `loom update` + one-line installers + package-manager manifests.

### Added
- **Setup Assistant — guided onboarding.** A standing, user-facing assistant (auto-launched on a fresh
  install, always reachable from the new **Set up Loom** page) that creates and configures your first projects, agents and profiles and picks default skills — acting on your behalf, confirming big or irreversible actions first. It runs on a new `setup` session role over a curated, fail-closed `loom-setup` MCP surface (project/agent/profile create+configure, manager/plain session spawn only) — no elevated or outward capability (no git/vault writers, no `gateCommand`, no cross-project messaging). Ships ungated to every user as the lower-privilege cousin of the dev-only Platform Lead. Seeds a reserved "Getting Started" home; the daemon auto-launches the assistant once on a brand-new install.
- **Management CLI.** `loom` gains subcommands: `start` (with `--detach`), `stop`, `status`, `restart`,
  `open`, alongside the bare `loom` (start + open browser). `stop`/`restart` use a graceful loopback shutdown hook so a backgrounded daemon snapshots live transcripts before exiting (cross-platform — Windows has no SIGTERM). State (PID file) lives under `LOOM_HOME`.
- **Cross-OS autostart.** `loom service install | uninstall | status` registers Loom to start on
  login/boot — a systemd `--user` unit (Linux), a launchd LaunchAgent (macOS), or a Task Scheduler logon task (Windows).
- **`loom update` + release channels.** `loom update [--channel stable|beta]` upgrades in place
  (`npm i -g loomctl@<dist-tag>`) and restarts; the channel is persisted under `LOOM_HOME`. Plus an unobtrusive in-app **"update available"** banner with an "Update & restart" button (a human-only, loopback, packaged-install-only control — never an agent surface).
- **One-line install scripts.** `install.sh` (`curl … | sh`, macOS/Linux/WSL) and `install.ps1`
  (`irm … | iex`, Windows): detect Node 22+, install `loomctl`, optionally register autostart, and launch. Plus Homebrew / Scoop / winget manifests + a submission runbook (`docs/packaging-submission.md`).
- **Prominent global-install docs.** The README now leads with `npm i -g loomctl` → `loom`.

### Fixed
- **Reserved-project home resolution.** Introducing the second reserved home (the Setup "Getting
  Started" project) is now name-scoped everywhere, so `/api/platform/home`, manager escalations, and auditor findings always resolve the correct home instead of "whichever reserved project sorts first."

### Security
- **Least-privilege profiles.** The setup surface can no longer mint `platform`/`auditor` profiles, and
  a default session spawn no longer lets a profile silently confer an elevated role — those roles come only from their explicit human spawn paths.

## [0.2.0] — 2026-06-16

The first publicly published Loom: the installable npm package goes live, joined by voice input, preset prompts, composer queue management, per-profile model selection, board search, and a round of reliability + stability hardening since `0.1.0`.

### Added
- **`loomctl` npm package + `loom` CLI.** `bin/loom.mjs` boots the single-process daemon, waits for the
  gateway, prints the local URL, and opens the browser — so `npx loomctl` / `npm i -g loomctl` runs the whole app (the installed command stays `loom`). Flags: `--port`, `--no-open`, `--version`, `--help`. Built by `pnpm pack:npm` (`scripts/build-npm-package.mjs`) into a self-contained tarball: the daemon dist (copied, not bundled), the prebuilt web at `dist/web`, the daemon `assets/`, and the private `@loom/shared` bundled via `bundledDependencies`; native deps stay real `dependencies` so a plain install fetches their prebuilt binaries. Build + local-install + publish runbook in [`docs/releasing.md`](docs/releasing.md).
- **Voice input in the cockpit.** A mic button in the composer — under every terminal (Overview grid,
  Terminals, Workspace) — uses the browser Web Speech API to dictate into the prompt box; the transcript is appended for review, never auto-sent. Includes a speech-recognition **language selector**. The mic appears only in browsers that support speech recognition.
- **Preset Prompts.** A global, editable store of reusable prompts, surfaced as a popover under each
  terminal's action buttons — one click sends a saved prompt to the session.
- **Board search + filter bar** on the task board.
- **Composer queued-message management.** Messages you queue while a session is busy are shown under
  every terminal and are now editable, reorderable, and deletable; messages queued programmatically (e.g. an agent's report to its manager) appear read-only so they can't be altered out from under it.
- **Per-profile model.** A Profile can pin a model that is applied at spawn (`--model`); leaving it
  blank uses the engine default, unchanged.

### Changed
- **Worker merges are now a single squashed commit** per task (one clean commit per branch).
- **Worktree dep-provisioning** covers npm and yarn projects, not just pnpm (picks the package manager
  by the worktree's lockfile marker).
- The optional dev-only **Platform layer is gated behind `LOOM_DEV`** and excluded from the published
  package — core orchestration (lead + workers) always ships.
- **Live-terminal grids order managers first** (the orchestrator sits leftmost, its workers to the
  right), then newest-first within each group.

### Fixed
- **Reliability:** a crash-recovery watchdog bounded-auto-resumes a session whose process died while
  the daemon stays healthy; workers no longer intermittently hang at startup on the plugin-MCP enable prompt; boot reconciliation no longer leaks orphaned worktree directories; `worker_report(done)` now refuses on uncommitted changes so completed work can't be silently dropped.
- **UI:** terminal scroll behavior; unreadable preset/button text on the default light background; a
  composer/terminal layout regression when toggling Voice; the task board now auto-refreshes on changes made by another process (no manual reload).
- **Stability:** a transient `~/.claude/projects` file-watcher error (e.g. a short-lived temp run
  directory vanishing mid-stat on Windows) no longer crashes the daemon.

## [0.1.0] — 2026-06-09

The first versioned Loom — sets the version backbone the install/update story builds on.

### Added
- **Versioning backbone.** The root `loom` package is the single source of truth for the
  user-facing version (now `0.1.0`); internal `@loom/*` packages stay private `0.0.0`.
- **`GET /api/version`** — a read-only daemon endpoint returning `{ version }`, read from the
  package version at runtime (never a hardcoded copy). The version also appears in the daemon's boot log line.
- **Version in the web UI** — a quiet `vX.Y.Z` chip in the header, fetched from `/api/version`.
- **Release process** — this `CHANGELOG.md` and [`docs/releasing.md`](docs/releasing.md) (version
  scheme, `npm version` → git tag → GitHub Release → `npm publish` + stable/beta channels).
- **Single-process viewport** — the daemon serves the prebuilt web UI from its own loopback origin,
  the prerequisite for an `npx loomctl` package.
