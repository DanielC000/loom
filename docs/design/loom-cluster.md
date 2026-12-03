# Loom cluster: several Loom daemons working as one fleet (design spike, card 595b56d6)

Status: DESIGN ONLY, nothing built. Every file:line below was read in this tree on 2026-12-02 at the branch tip. Line numbers drift; grep the symbol if one is off. Nothing here was run against any host.

## Recommendation (read this first)

Build toward a cluster, but ship an SSH compute target first, because the two share one runner model and the SSH one needs no second Loom install. A cluster is a richer kind of compute target, not the other way round: SSH offload is NOT a degenerate case of the cluster, because it works on a box that has no Loom, no claude login and no daemon, and it must keep working for the many users who will never run two daemons.

The centre of gravity is the cluster, so every v1 choice is made so it does not have to be redone: a single "target" abstraction (an ssh host today, a paired node later), one lane/admission model per target, one verdict record that always names where it ran, and executor-side authority (the machine that runs the work decides what it accepts).

The one rule that makes the cluster tractable: every repo has exactly ONE home node. The home node owns the canonical checkout, the merge gate, the mainline watermark and the trust records. Other nodes only ever run work on a committed sha and hand back a branch as a git bundle. No node ever merges into another node's repo, and nothing ever goes through GitHub.

v1 scope (smallest valuable slice, shippable without any new network listener):
- Hosts: a human-only registry of ssh compute hosts (Settings → Hosts), reusing ssh Connections for key and host-key pinning, with a "host doctor".
- Use case (a): a project's own gateCommand run on a host as an extra leg ("also on Linux"), and (b) `run_gate` self-checks run on a host to free the local machine.
- Use case (c): a worker tool that runs a human-defined NAMED job on a host (never free-form exec), lane-locked, bounded, logs returned scrubbed.
- Out of v1: remote worker sessions (d), scheduled jobs (e), any peer daemon traffic.

Then the cluster in order: pairing and a read-only cluster view, peer-run gate/test jobs, and only then remote worker sessions (the hard one). Each step is useful on its own and none requires the next.

## 1. What Loom already has (read from the code)

### Connections and ssh (the existing exec trust model)
- ssh Connections are a first-class connection kind: `createSshConnection` (`connections/store.ts:434`), updated through `updateSshConnection` (`:665`), host key pinned and re-pinnable by a human (`repinSshHostKey`, `:775`). The private key is only readable through the dedicated seam `getSshPrivateKeyForUse` (`:471`), never through metadata, and is stored under the secret envelope (`keys/envelope.ts`, key-file based).
- Which sessions may use which connection is a grant resolved server-side: `isConnectionUsableByProject` (`:217`), `resolveUsableSshConnections` (`:967`). The agent never passes a project id; it passes a connection id from its own grant.
- `ssh_exec` is an agent MCP tool (`mcp/server.ts:916`, next to `authenticated_request` at `:884`), core in `connections/sshExec.ts` and the ssh2 runner `runSshExecCommand` (`connections/ssh.ts:195`, 10 minute cap at `:29`).
- Its policy (`connections/sshPolicy.ts`, header lines 1-25) is explicitly defense-in-depth, NOT the boundary: shell syntax refused on every command before any rule, a risky-pattern word screen that decides when to ASK the owner, and a closed read-only verb list. The real boundary is the dedicated least-privileged remote user. A held command files an owner Request (`connections/sshApproval.ts:104`, action text built by `sshApprovalAction` at `:23`, pending cap `:17`).
- Audit: two `ssh_command_run` event rows per call (attempt first, outcome after), command text only in events (`sshExec.ts` header).
- Consequence for this design: `ssh_exec` is an AGENT-driven, per-command, approval-gated channel. A gate leg is a DAEMON-driven channel running a human-authored command. Do not route the second through the first; reuse the key, host-key pin and grant plumbing, not the tool.

### Gates, the semaphore, the worktree
- `gateCommand` is a human-only config string (`packages/shared/src/config.ts:566`, `orchestration.gateCommand`); the agent-facing validator rejects it (same class as `obsidian.path`, config.ts ~`:126-143`). It is split on top-level `&&` and run as separate child processes by `runGateSequential` (`orchestration/gate-runner.ts:1022`); an empty split is refused rather than treated as a pass (`gate-runner.ts` ~`:1037`).
- Admission is one daemon-global `GateSemaphore` (`orchestration/gate-semaphore.ts:405`) capped by `orchestration.maxConcurrentGates`, shared by the merge gate, deploy gate, `run_gate` self-check (MCP tool `run_gate`, `mcp/orchestration.ts:2361`) and the ungated-landing check. The cap is an owner decision, never changed silently.
- Worker isolation is a git worktree per task: `createWorktree` (`git/worktrees.ts:1322`), merge into the canonical checkout through `mergeBranch` (`git/worktrees.ts:10630`) and the canonical-git helpers (every git call on the merge path goes through `canonicalGit`, `git/bounded.ts`). Landings stamp a Loom-owned ledger, `mainline_landed_commits` (`db.ts:1762`), which the trust record keys on; a Loom trailer in a commit is unauthenticated text and is never trusted.
- Manager surface that a cluster must extend: `worker_spawn` (`mcp/orchestration.ts:3907`), `worker_list` (`:3530`), `worker_message` (`:4361`), `worker_merge_confirm` (`:5060`), `merge_batch` (`:5159`), and `peer_message` (`:6747`).

### The network surface today (what a cluster has to extend)
- The daemon is loopback-only by default. Opt-in remote access lives in `RemoteAccessConfig` (`shared/src/config.ts:1408`): a SEPARATE remote listener (`gateway/remote-listener.ts`, decision 23496950: never fold TLS into the loopback server), refused unless a gateway token exists, TLS is loaded and a wildcard bind carries an allowed-host list (`gateway/trust-tier.ts:517 remoteListenerRefusalReasons`, `:536 canOpenRemoteListener`). Slow-loris limits are explicit on it (`remote-listener.ts` `REMOTE_SERVER_TIMEOUTS`).
- A second, trusted-proxy listener exists for a reverse proxy in front (`trust-tier.ts:494 proxyListenerRefusalReasons`, `trustedProxyOrigins` at config.ts `:1453`).
- Every route has an explicit trust tier, fail-closed Tier 0 (loopback only) by default (`trust-tier.ts:203 routeTier`, allowlist `TIER_1_ROUTES`). Tier 1 is reads plus human answer/steer surfaces and three WebSockets (`/ws/term`, `/ws/companion`, `/ws/fleet`); `/ws/term` refuses host shells for a remote peer (decision 710a34fa). Tier 2 is public, signature-gated webhooks. All human writers (config, gateCommand, connections, git/vault writers, spawn) are Tier 0.
- `/internal/*` is default-deny with a loopback secret; only `/internal/hook` is exempt and carries its own per-session token (`gateway/server.ts:182-184`).
- An agent's MCP endpoint is session-scoped by URL, `/mcp/:sessionId` and siblings, on the loopback listener of the daemon that owns the session; the project is derived server-side (CLAUDE.md invariants; route prefixes at `gateway/server.ts:345`).

### Prior art for talking between things
- Project links and `peer_message` (`projects/links.ts`, `sessions/peer-message-guard.ts`): a HUMAN-only symmetric link is the sole gate for manager-to-manager messages across projects, rate limited (`PEER_MESSAGE_RATE_MAX`, 20 per window), no MCP path to create a link. The cluster's trust shape should be the same: a human-declared pair is the only way a remote capability exists.
- Companion pairing (`companion/pairing.ts`): owner-minted, single-use, short-TTL code; the bound identity always comes from the authenticated inbound metadata; every failure is the same silent reject (no oracle); lockout per sender. This is the right enrolment pattern for node pairing.
- `/ws/fleet` (`gateway/fleet-hub.ts`): a push feed of session upserts and orchestration events with per-socket buffered-byte ceiling and a connection cap. It is the natural carrier for a read-only cluster view. It is a browser feed, not a peer protocol: it takes no credential on loopback and it must not be reused as a node-to-node trust channel.

## 2. Worked example: the hand-built laptop lane (rust-port repo)

Read read-only from the rust-port branch: `docs/design/remote-judge-runs.md`, `judge/ci/ssh-run.mjs`, `judge/ci/box-run.mjs`. The lane lock card (7fbceb0e) is in flight and being added there; this doc does not depend on its details.

What the script does and what it proves is needed:
- Transfer is `git archive <commit>` streamed over ssh into `$HOME/<dir>/<tree sha>` on the box: no `.git`, never a push, dir keyed by TREE sha so a re-run of identical content is the same dir. Arguments are validated by strict regex before any reaches the remote shell (host `[\w.@-]`, commit `[0-9a-f]{40}`, small integers).
- Build and run happen on the box (`pnpm install --frozen-lockfile && pnpm build && <job>`), ssh with `BatchMode=yes`.
- Concurrency on the box is lane-shaped: each lane is its own copy of the built tree, jobs dealt round-robin; a RAM floor (the local gate waits for a minimum free memory) protects a RAM-starved host. Lanes are RAM-bound, not CPU-bound (measured: 2-3 lanes on a 16 GB machine).
- Logs are scrubbed ON the box where the box's own user and home are known, then sealed; a seal that cannot prove the scrub refuses (fail-closed), and the local side refuses a log with no exit marker.
- Fail-closed exit: if the logs were not fetched the script exits 2 regardless of the job's status.
- Why it exists (measured by the owner's runs): the host is RAM-starved (0.6-2.5 GB free often), the full judge takes about 4 h on Windows, and a second OS is needed: the merge gate runs only on Windows today (card 4e762baf), so Linux-only failures are structurally invisible to the gate.

Lessons the product must keep: validated arguments only; tree-sha keyed transfer; scrub where the host's identity is known; a verdict is only trusted with an exit marker; a lost log or lost host is never a green; RAM admission is a first-class gate, not a tuning knob.

What the script does not solve (and a product must): host registration and trust, who may use it, doctor/prereq checks, cancellation that kills the remote process, recording where a verdict came from, and UI.

## 3. Use cases, ranked by value

| # | Use case | Value | Needs a second Loom? | v1? |
|---|---|---|---|---|
| a | Run a project's gateCommand on a host as an extra OS leg ("also gate on Linux") | Highest: closes the real "green on Windows only" blind spot | No (ssh) | Yes |
| b | `run_gate` self-checks on a host, freeing the local RAM | High: the full Loom gate is 95-107 min and RAM-bound | No (ssh) | Yes |
| c | A worker tool: run a NAMED long test/job on a host, lane-locked, logs back | High, and it is what the hand-built script is | No (ssh) | Yes |
| f | Place gate/test loads on a paired Loom node (cluster) | High where a second Loom exists; same as a-c plus node-side admission | Yes | Phase 3 |
| d | Remote worker SESSIONS (a claude PTY on the other node) | Highest ceiling (double the worker capacity), highest cost and risk | Yes | Phase 4 |
| e | Scheduled/background jobs on a host | Medium; reuse the scheduler on top of c later | No | No |

Feasibility of (d) over plain SSH: a claude PTY on a bare box would need claude installed and logged in, an MCP endpoint reachable from the box back to the manager's daemon (today loopback-only, session-scoped), the worker's transcript, hooks and engine session-id capture (the SessionStart hook posts to `/internal/hook` on the LOCAL daemon), and worktree lifecycle all remote. That reimplements the daemon over ssh. It is feasible only as a cluster feature, where the other node already runs a daemon that owns those pieces. So (d) is a cluster feature, not an ssh feature.

## 4. Mechanism: the compute target (v1)

### Host registration
- A `host` record: name, kind `ssh`, the Connection it uses (key, host key pin, user), OS family (`linux`/`macos` in v1), declared lanes, RAM floor, optional work dir and PATH prefix (the human-defined named jobs are card 2, not card 1). Stored by the daemon in `compute_hosts` / `project_host_settings` (never in project config), written through the human REST surface (Tier 0) and the Platform Lead's `loom-platform` host tools, which call the SAME `hosts/store.ts` functions (see §5 for the owner's amendment). No manager, worker, auditor or setup role has any host tool. No host-shaped key exists in project config, so the agent-facing validator and the Lead's elevated `project_configure` reject (or strip) every one (`test/hosts-trust-boundary.mjs`). A host ALWAYS gets its own dedicated ssh Connection, created by the daemon; an existing Connection is never adopted, because one an agent can reach through `ssh_exec` would give that agent a free-form shell on the compute host (the doctor WARNs if the dedicated connection is ever granted to an agent).
- Per project, a human enables hosts and chooses the role of each: `extra-leg` (runs after or beside the local gate), `offload` (replaces the local run for `run_gate` self-checks only), and `jobs` (named jobs for workers). Defaults all off. The merge gate's own verdict stays local-authoritative; an extra leg is advisory unless a human sets it `required`.
- The ssh Connection remains the owner of the secret. A host record holds a connection id and never key material. Reusing the connection's project/grant model keeps one place where "which project may reach which machine" is decided.

### Transfer
- The daemon runs `git archive <sha>` of a COMMITTED sha into a tar stream written to the host's work dir keyed by tree sha (the proven approach). No `.git` and no push, so the host can never write back into the repo, and `git archive` only carries tracked files (gitignored secrets such as `.env` never leave).
- The archive goes through the daemon's own bounded ssh2 channel, not a shell pipeline with interpolated arguments. All values (sha, dir, lane number, run id) are generated or validated by the daemon; nothing agent-supplied is ever concatenated into a remote command except by name lookup in the human-defined job table.
- Dependency install on the host runs the project's own install/build steps as part of the human-set gate command (or a human-set `hostSetupCommand`), under the same timeouts as local.

### Host doctor
- A human-readable check, run from the UI and automatically before the first run: reachable and host key matches the pin; shell is POSIX; `tar`, `git` (report the version; some git features need >= 2.38), `node` (version), `pnpm` (or the project's package manager), free disk and free RAM in the work dir, `flock` present, work dir writable, clock skew. Each check prints PASS/WARN/FAIL with a one-line reason and the exact fix. A FAIL blocks the host from running; a WARN does not.

### Lane lock and admission on the host
- Two layers. LOCAL: one `GateSemaphore` instance per host (cap = the host's declared lanes), separate from the local `maxConcurrentGates` cap so remote work neither consumes nor hides behind the local budget, and so the fleet-wide bound the CLAUDE.md memory warns about stays structural (`gate-semaphore.ts:405` is the model to reuse, not a second queue implementation).
- REMOTE: a `flock` lane lock on the host (a lock file per lane under the work dir) so two DIFFERENT clients, or a human running the same hand script, cannot oversubscribe the machine. The lock is taken by the remote runner, released on exit, and a lock holder that died frees itself because flock is released with its process.
- A RAM floor check on the host before start (free memory at least the project-configured floor), polled for a bounded time, then a clean `host-busy` result. Never start under the floor.

### Run execution, timeouts, cancellation
- The daemon uploads a small fixed Loom-authored runner script (not agent text) that: takes the lane lock, checks the RAM floor, makes a fresh lane dir, runs the command in its own session/process group (`setsid`), writes `pid` and a `run-id` marker file, writes `exit` with a status and the tree sha on completion, and tees output to a log.
- Timeouts are enforced at both ends: the job runs under a remote `timeout`, and the daemon holds its own deadline (same `gateCommandTimeoutMs` semantics as the local gate).
- Cancellation (manager `gate_cancel`, supersession, daemon shutdown, a lost link): the daemon connects over a FRESH session and kills ONLY the recorded process group, after verifying the pid still carries this run's id in its environment. A dropped link is not a cancel by itself: sshd sends no SIGHUP to a no-pty exec session, so the runner also detects the loss itself (a stderr heartbeat that raises SIGPIPE on a dead pipe, and a parent-pid poll) and kills its own group. Never `pkill` by name or port (a by-name kill once took down the self-hosting daemon; this is a standing rule).
- Cleanup: the lane dir and archive are removed on completion (a `--keep` debug flag is human-only), and a periodic host GC removes work dirs older than a TTL that no live run id references, with a refusal if the work dir resolves outside its configured root.

### Offline mid-run and partition (fail-closed)
- If the ssh channel drops, the run's state is `host-lost`, not a result. It is recorded as a failed, non-passing verdict with the reason, and it can never satisfy a gate. A late reconnect may READ the `exit` marker only to annotate the record; it never upgrades `host-lost` to a pass in v1 (re-run instead). This removes the "false green after a flaky link" class entirely.
- A lost log or an `exit` marker without the expected run id or tree sha is a refusal, mirroring the sealing behaviour in the worked example.

### Logs and scrubbing
- Output is bounded and scrubbed in two places: on the host by the runner (home path, user name, hostname, and any env values for names the project marks secret, replaced before the tar leaves), and again in the daemon on receipt. A scrub that cannot be proven refuses and stores only the refusal line, never the raw log.
- The host's env is never forwarded: the runner starts with a minimal env (PATH, a fresh HOME inside the lane dir, `CI=1`, plus project-declared non-secret variables). Project `sessionEnv` is for claude sessions and is NOT copied to a host.

### Windows and Linux
- Windows daemon to Linux/macOS host: `git archive` is tar, so transfer works; line endings come from git's own export rules, so check `.gitattributes` eol pins (the repo already pins some paths to `eol=lf`). Windows daemon to Windows host is out of v1 (no flock, different kill model).
- Linux daemon to Linux host is the same path and the easier case.
- An extra leg is only meaningful if the host's OS differs or the local machine is the constrained one; the UI says which.

### How a verdict is recorded
- Every verdict row (the `gate_history`/`gate_status` family) gains a host identity: `where: local | host:<id> | node:<id>`, plus host-lost and host-busy as distinct non-pass outcomes. A merge-gate pass that includes a required remote leg records each leg separately; a remote pass is NEVER shown or counted as a local pass, and the existing "gate-skipped is never a pass" language extends to "host-lost is never a pass". This is a schema addition to verify in phase 1 (this doc did not read the gate history schema in detail and assumes no host field exists today).

## 5. Security and trust boundaries (SSH track)

| Question | Answer |
|---|---|
| Who can add a host | A human, through the UI/REST (Tier 0), or the Platform Lead (the `platform` role on `loom-platform`, human-driven and above all projects), which registers, edits and removes hosts, runs the doctor and sets per-project extra-leg/offload settings through the same code paths. **Owner amendment, 2026-12-02** (replaces "a human only"): Loom is agent-powered, so the Lead may set a host up for the user. Confirm-first (`question_ask` permission, in the Lead's doctrine) applies to enabling a host for a project's gate, because that sends the project's tracked source to that machine and spends its compute. No project manager, worker, auditor or setup role gets any host tool. **Key material never enters any agent's context:** the daemon generates the keypair and shows only the PUBLIC key; a private key the user already has comes only through the Settings UI. The host tools accept no key or passphrase argument at all. |
| Which roles can use it | Daemon-side: the gate path (merge/run_gate) and the named-job tool for `worker` role only. Managers get the status/read tools. No role gets a free-form remote shell from this feature. |
| Command allow-listing vs arbitrary exec | The command run is the human-set gateCommand or a name in the human-defined job table. Workers pass a job NAME and bounded integer args, never text. This is stricter than `ssh_exec` (where text is screened) and needs no approval prompt per run, because nothing agent-authored runs. |
| Exfiltration surface | The committed tree of the sha leaves the machine (tracked files only) and scrubbed logs come back. Mitigations: per-project opt-in per host, tracked-files-only archive, host is a human-registered machine the owner controls, a host record shows "this project's source is sent here". The doc for end users must say so plainly. |
| Host as lateral-movement target | The host runs the project's own build/test code, as in CI. Require a dedicated least-privileged user (same advice as `ssh_exec`: the server-side user is the boundary), no agent forwarding, no inbound path from host to the daemon, and a fresh lane dir per run. The host holds no Loom credentials and no claude login. |
| Key handling | The key stays in the connection envelope; read only by the daemon through `getSshPrivateKeyForUse`; never in an agent's context, tool result, event row or log. |
| Audit | Each run files an attempt event before anything throws and an outcome event after (the `ssh_command_run` two-row protocol), naming host id, project, run id, sha, tree sha and verdict, and never the command text (card 2 adds the job name once named jobs exist). Card 1 records this as a `worker_gate` row (offload; `where` + `hostOutcome` in its detail) or a `host_gate` row (extra leg). `host_gate` is deliberately NOT a `gate_history` kind: a remote verdict is never listed beside, or counted as, a local one. |

## 6. The cluster

### What changes when the other machine runs Loom too
The remote side stops being a dumb shell and becomes a daemon with its own DB, caps, claude login, sessions, worktrees and semaphore. That buys: real remote worker sessions, node-side admission under node-side caps, live status instead of polled marker files. It costs: a new network trust surface, two durable stores that must agree about shared facts, and failure modes across two daemons.

### Topology and ownership (the rules)
- N nodes, symmetric software, each a full daemon with its own `LOOM_HOME`. Pairing is explicit and pairwise (a small mesh by human-declared pairs, no discovery, no gossip, no auto-join).
- Every repo has ONE home node. A project may have its home on node A and workers placed on B; a repo is never edited in two canonical checkouts.
- The home node owns: the canonical checkout, the merge gate, the mainline watermark, the trust records and landed-commit ledger (`mainline_landed_commits`), the board, the project memory, and the manager session. A remote node owns: its worktree for the task, the worker PTY, the transcript, the engine session id, the worker's MCP endpoint, and its own caps and semaphore.
- Each node's identity is a stable node id plus a keypair generated at first boot. Nothing about one node's state is copied wholesale to another; only the explicit records below cross.

### Pairing and identity
- Pairing mirrors the companion DM-pairing pattern (`companion/pairing.ts`): a human on node A mints a single-use short-TTL code in the UI; a human on node B enters it with A's address; both ends exchange public keys, each pins the other's key fingerprint, and each side's human confirms the fingerprint in a UI step (the host-key-approval idea from `sshApproval.ts`, applied to node keys). Failures are one silent reject (no oracle), lockout on repeated attempts.
- After pairing, every peer request is authenticated per request with a signature over method, path, body hash, timestamp and a nonce (replay-bounded), not a bearer token. A leaked bearer token of the human gateway (`remoteAccess` token) must NOT authorize a peer call, and a peer credential must NOT authorize a human route.
- A pair record carries explicit capability grants set by the human on the EXECUTING side: `read` (status/load), `gate` (accept gate/test jobs), `workers` (accept worker sessions). Default is `read` only. Removing a pair severs it immediately and revokes in-flight work as `cancelled`.

### The new network surface
- Today nothing but a human gateway token reaches a non-loopback port, and it only reaches Tier 1 routes (`trust-tier.ts:203`). A peer needs a NEW tier (call it Tier 3), served on its own listener or a clearly separate route prefix, with its own allowlist file in the same fail-closed style as `TIER_1_ROUTES`: a route is not peer-reachable unless explicitly listed. The peer routes are few and narrow (below), never the existing human writers.
- Network scope: LAN or a private overlay (tailnet-like) only. The existing remote listener already refuses wildcard binds without an allowed-host list and requires TLS; a peer listener should require TLS with the pinned node key as the trust anchor (no CA assumption, no public internet in v1).
- Reuse the hardening already proven on the remote listener: explicit slow-loris limits, per-credential rate limit, connection cap (as in `fleet-hub.ts`), refuse-and-explain boot reasons (`remoteListenerRefusalReasons` shape).
- Peer routes (sketch): `GET /peer/status` (caps, load, version), `POST /peer/jobs` (run a gate/test job on a given tree), `GET/DELETE /peer/jobs/:id`, `POST /peer/workers` (spawn a worker session), `POST /peer/workers/:id/message|stop`, `GET /peer/workers/:id/events` (long-poll or WS), `GET /peer/branches/:id/bundle` (git bundle). Nothing here takes a prompt text that becomes a system prompt, a gateCommand, a sessionEnv, a path or a profile body.

### Code transfer: getting a branch from node B to the canonical repo on node A
- Down (A to B): the home node sends the base as a `git archive` or `git bundle` of a committed sha. B creates a worktree on a fresh local branch from it. B never receives the home node's `.git` or other branches, and no remote is configured.
- Up (B to A): when the worker reports done, B produces `git bundle create <branch> ^<base>` (only the new commits). A fetches the bundle over the peer channel, verifies it contains exactly the claimed base as prerequisite, and imports it into a private ref namespace (`refs/loom-remote/<node>/<branch>`) in the canonical repo. From there the existing `worker_merge` / `worker_merge_confirm` review and merge flow runs against that ref exactly as it does for a local worker branch.
- That makes a remote branch no more trusted than a local worker's branch (already untrusted content that passes the gate and review). It must NEVER be treated as a trust-record input: trust keys on the home node's own durable ledger, and an imported ref earns trust only by landing through the home node's own merge path (see decision 2a6a292a, `git/worktrees.ts` `mergeBranch` `:10630`).
- No GitHub in the loop. The bundle is size-capped, hash-checked against the manifest the worker reported, and scanned by the existing merge-time refusals (conflicts, dirty tree, squash checks).

### State: where each thing lives and how a manager sees it
- The manager session and its MCP endpoint stay on the home node. A remote worker's MCP endpoint is on ITS node (`/mcp/:sessionId` is per-daemon and loopback; the worker's hooks post to its own local `/internal/hook`). The remote worker's `worker_report`, `wake_me`, `memory_*`, task and board calls need to reach the home node's board and memory.
- Approach (recommended): a proxy-session model. On the home node the remote worker has a REAL session row of kind `remote` carrying node id and remote session id (so `worker_list`, `worker_message`, `worker_merge_confirm` and the card link keep working on a normal-looking row). On the executing node, the worker's MCP router for board/memory/report calls forwards those calls over the peer channel to the home node, which applies them as that session. The worker's `[loom:from-manager]` messages travel the other way through `/peer/workers/:id/message`.
- The alternative (a worker keeps a local mirror board and syncs) is rejected: two writable copies of a board is the exact divergence this design is trying to avoid.
- `worker_list` shows `node` per worker, and its transcript, status, context pct and busy flag are served from the executing node on demand and cached with an "as of" stamp. Anything stale says so; nothing is silently assumed live.
- Wakes stay with the owner of the session that scheduled them: `wake_me` from a remote worker is forwarded and fires on the home node, then arrives as a normal message down the channel.

### Placement, scheduling and caps
- v1 cluster placement is MANAGER-EXPLICIT and static: `worker_spawn` and `run_gate` take an optional `node`/`host`; a project may set a human-only default placement (`local`, `prefer:<node>`, `only:<node>`). No auto-balancer in the first cut.
- Caps and semaphores are per node and decided by the executing node's human: node B's `maxConcurrentGates`, its manager/worker caps, and its RAM floor apply to remote jobs exactly as to its own. The home node does not override them; a remote refusal comes back as `node-busy` and is surfaced, never queued forever.
- The cluster adds ONE new local piece: a per-peer admission counter on the home node, so a manager cannot fan out more than that peer's advertised capacity at once.
- Placement follows data, not guesswork: gate legs run where the OS is wanted; workers run where there is RAM; the status feed (`/peer/status`) reports free RAM and queue depth so a human or later a policy can choose.

### Failure modes (fail-closed table)
| Event | Behaviour |
|---|---|
| Node B offline at spawn | `worker_spawn` fails with `node-unreachable`; nothing is created on A except a refused event. |
| B goes offline mid-turn | The worker keeps running on B (sessions outlive viewers). A marks the proxy row `node-unreachable` after a heartbeat window; manager actions that need B fail with that reason. Nothing is auto-reassigned, because the worker's context lives on B. |
| Partition heals | A reconciles by listing B's workers for A's proxy rows, adopting status; a report sent during the partition is re-delivered by B from its durable outbox (idempotent by report id). |
| B daemon restarts | B's own boot-reconcile resumes its sessions (existing behaviour); A re-reads state on the next heartbeat. A worker that exited and cannot resume is reported `lost`. |
| A daemon restarts | A's boot-reconcile rebuilds proxy rows from the DB and re-attaches; the `daemon_restart` resume nudge covers the manager as today, now also naming remote workers to check. |
| Duplicate or replayed request | Signed nonce + idempotency key per job/spawn; a repeat is a no-op returning the original result. |
| Bundle never arrives or hash mismatches | The task cannot be merged; it stays reportable as `branch-not-transferred`, never merged from partial data. |
| Remote verdict lost | `host-lost`/`node-lost` is a non-pass, same as section 4. |
| Clock skew | The nonce window rejects far-skewed requests with a clear "check clocks" message in the UI. |

### Security: the cluster-specific risks
- A paired node can spawn real claude sessions on the other node, spending that node owner's subscription and running agent code with that node's filesystem access. The grant is therefore per pair and per capability, set by the executing side's human, default `read` only. A request can name only: a project that node B has enabled for remote work, a repo mirror B created from the bundle, and a profile id from B's OWN profile list that B has marked remote-eligible. It cannot ship a prompt, a profile body, a gateCommand, a sessionEnv, an MCP config, a path or a role.
- Role limits: only the `worker` role is spawnable remotely in v1 of that phase. Never manager, platform lead, or auditor: those are the human-driven, trust-bearing roles (roles are the security spine, not toggles).
- Secrets: each node keeps its own claude login, Connections, keys, `sessionEnv`, vault and `.env`. None cross a pair, including project `sessionEnv` and connection secrets. A project that needs a secret on the remote node must have the human configure it on that node.
- Blast radius if node B is compromised: it can read what A sent it (the tracked tree of enabled projects), impersonate its own workers' reports (they are untrusted content anyway, merged only through A's gate and review), return a hostile bundle (reviewed and gated on A like any branch), spam peer calls (rate limited, per-pair revocable), and refuse service. It cannot write A's config, call A's human routes, read A's DB, vault, keys or Connections, merge, or mint trust records. If node A is compromised B is exposed to the grants A's pair record holds, hence default `read`.
- Audit: every peer request and its outcome is an event row on BOTH nodes (`peer_*` kinds, attempt-then-outcome as in `ssh_command_run`), with node id, pair id, capability used and request id. Rejects for bad signature/replay are counted and shown, never silent.
- The peer tier is never reachable by the human gateway token and the human tiers are never reachable by a peer credential. A test must assert the route-tier map has no overlap, as `TIER_1_ROUTES` is guarded today.

### Prior art mapping
| Existing piece | Reused for | Not reusable as-is |
|---|---|---|
| Project links + `peer_message` | The "human declares the pair, no MCP path to create it" rule; rate limit shape | It is same-daemon cross-project, not cross-node transport |
| Companion pairing | Single-use code enrolment, no-oracle reject, lockout | Binds a chat sender, not a node key |
| Remote listener + trust tiers | TLS listener skeleton, refusal reasons, slow-loris limits, fail-closed route allowlist | Its credential is a human bearer token; a peer needs signed requests and a separate tier |
| `/ws/fleet` | A read-only cluster status feed in the UI | Takes no credential on loopback; not a trust channel |
| ssh Connections | Host key pin, key envelope, grant model (SSH track) | `ssh_exec`'s per-command approval flow, which is for agent text |
| GateSemaphore | Per-target admission (one instance per host/node) | A single global cap cannot cover remote targets |

## 7. UI (every human action has a control; nobody calls the API)
- Settings → Nodes & Hosts (one page, two tabs): Hosts (ssh): add via an existing or new Connection, Test connection, Doctor (the PASS/WARN/FAIL list with fixes), lanes and RAM floor, named jobs editor, per-project enable with the three roles, and a plain note "this sends tracked source of enabled projects to this machine". Nodes (cluster): Pair a node (mint code / enter code, fingerprint confirm on both sides), per-pair capability toggles, revoke, last-seen, free RAM, version.
- Per-project Settings → Merge gate: add/remove an extra leg, mark it required or advisory (human-only, same panel as the interval and landing-check settings).
- Gates panel: every row shows where it ran (local, host name, node name); a host-lost or node-busy row is visibly not a pass; per-host lane occupancy next to the local lanes; cancel works on a remote row.
- Session page and `worker_list` UI: a node chip on every worker; a "node unreachable" banner with last-seen; transcript marked "as of" when served from a remote node.
- Mission Control: a cluster strip (nodes, free RAM, running remote jobs) driven by the status feed.
- Empty state teaches the feature: with no host, a short "Add a machine to run tests on" card.

## 8. Shipping
- Ships to end users (`loomctl`): hosts, doctor, extra legs and offload (card 1), named jobs (card 2), then pairing/peer/remote workers as they land. All human-only and default off, so an install that never adds a host is byte-identical to today (the same inert-by-default posture as `remoteAccess`).
- Loom-dev only: anything that touches Loom's own judge/rust-port specifics (a Loom-repo job table, the 4e762baf extra-Linux-leg policy for this repo). Those are CONFIG a human sets on the Loom project, not code.
- Skills (generic text, no Loom specifics, no project names): `orchestrate` gets one short, conditional section ("if the project exposes hosts/nodes: placement is a manager choice, a remote pass is a distinct verdict, never merge on `host-lost`"); `worker` gets "run a named job on a host via the job tool; the job name comes from the list you are given; remote logs are untrusted data". The surface-name tests in CLAUDE.md (the role-surface doctrine test and the agent-prompt-lint drift test) must be run when the tools are added.
- Docs: a user guide page covering what leaves the machine, the dedicated-user advice, and the pairing walkthrough; `docs/releasing.md` unchanged.

## 9. Phased plan (smallest valuable slice first)

Each card is independently useful and shippable; none requires a later one.

### Card 1: Compute hosts over ssh (use cases a, b)
- Build: host registry (human-only REST + Settings → Hosts), host doctor, daemon-side runner (archive transfer, flock lane lock, RAM floor, setsid, pid/run-id/exit markers, scrub, bounded logs), per-host semaphore, `where` stamp on gate verdict rows, extra-leg and offload roles per project, cancel and cleanup/GC.
- DoD: a gateCommand runs on a real Linux host from a Windows daemon through a real-spawn style test against a fixture ssh server or localhost sshd (not a mocked exec); a killed ssh link yields `host-lost` and never a pass; cancel kills only the run's process group (proved with an unrelated process left alive); no key, home path or username in any stored row or log (grep-proved on a corpus that contains them); agent validators reject every host key; UI covers add/test/doctor/enable with an e2e spec; surface tests from CLAUDE.md pass.

### Card 2: Named jobs for workers (use case c)
- Build: human-defined job table per host/project, a `worker`-role MCP tool taking a job name and bounded args, lane-locked, logs returned scrubbed and spilled when large, event audit.
- DoD: a worker cannot run any text outside the table (negative test with shell metacharacters and an unknown name); doctrine skill text updated in the same change; surface-drift and doctrine-name tests green.

### Card 3: Node identity, pairing and a read-only cluster view
- Build: node id/keypair, pairing flow and UI, the new peer tier with its own allowlist and signed-request verification, `/peer/status`, heartbeats, cluster strip in the UI, per-pair capability grants (read only active).
- DoD: tier-map test proves peer routes and human routes are disjoint; a human gateway token is refused on a peer route and a peer signature is refused on a human route; replay, skew and unknown-key requests rejected with audit rows; no execution path exists yet; pairing e2e in the UI on two throwaway daemons (own `LOOM_HOME` and ports).

### Card 4: Place gate and test jobs on a paired node
- Build: `POST /peer/jobs`, executor-side admission under the node's own semaphore and RAM floor, the same archive transfer and verdict stamping as card 1 with `node:<id>`, `node` param on `run_gate`, the extra-leg role for nodes.
- DoD: a remote gate result lands with its node recorded and is never counted as local; node-busy and node-lost are non-passes; revoking the pair cancels in-flight jobs; the executing node's caps are provably respected (a flooding test).

### Card 5: Remote worker sessions (use case d)
- Build: `worker_spawn node=`, proxy session rows, forwarded board/report/memory/wake calls, message/stop/transcript over the peer channel, bundle return and import into a private ref namespace, heartbeat/reconcile after partition and restart on both ends, `node` chip everywhere.
- DoD: a worker on node B completes a task and the branch merges through A's normal `worker_merge_confirm` with A's gate and trust records untouched by B; killing B mid-turn then restarting resumes with correct state and no duplicate report; a hostile bundle (wrong prerequisite, oversized, tampered hash) is refused; no secret from A is present anywhere on B (grep-proved).

Not carded: auto-placement/balancing (needs real usage data first), Windows hosts, scheduled remote jobs, multi-home repos.

## 10. Do-nots
- Do not make a host or node registrable by any manager, worker, auditor or setup agent, or by any MCP surface other than `loom-platform`. Hosts are written through the human REST/UI paths and the Platform Lead's tools only (owner amendment, 2026-12-02). Confirm-first applies to enabling a host for a project's gate, completing a pairing and any grant beyond read-only. Never give any agent a tool argument that carries a private key or passphrase: the daemon generates the key and shows only the public half.
- Do not adopt an existing Connection as a host's connection; always create a dedicated one. Do not let a remote self-check result be reused to skip the local merge gate (`worker_merge_confirm` refuses any last self-check whose `where` is not local; `test/hosts-gate-integration.mjs` proves it, RED against the guard removed).
- Do not route daemon gate legs through `ssh_exec`, and do not give any agent a free-form remote shell from this feature.
- Do not interpolate agent-supplied text into a remote command; names and bounded integers only.
- Do not push, and do not send `.git` or untracked files to a host or node. Tracked files of a committed sha only.
- Do not treat `host-lost`, `node-lost`, `node-busy` or an unparsed/unsealed log as a pass, and never merge a remote branch whose bundle was not fully verified.
- Do not let a remote pass be displayed or counted as a local pass.
- Do not pkill by image name or port, ever; kill the recorded process group after verifying its run id.
- Do not reuse the human gateway token as a peer credential, and do not reuse `/ws/fleet` as a trust channel.
- Do not copy `sessionEnv`, Connection secrets, the claude login, `.env` or vault content across a pair.
- Do not let a node change another node's caps, config or semaphore; the executing node's human decides.
- Do not allow two canonical checkouts of one repo, and do not let a node write another node's mainline watermark or trust record.
- Do not spawn manager, platform or auditor roles remotely.
- Do not build an auto-join, discovery or internet-relay mode in v1.

## 11. Owner-level decisions
1. Order of work. Options: (A) SSH hosts first, cluster after; (B) cluster first, skip SSH; (C) SSH hosts only. Recommend A: it delivers the Linux-leg and RAM relief in one card with no new network surface, and gives users without a second Loom the feature; the cluster reuses its runner, verdict and admission model.
2. What a paired node may do. Options: full peer (spawn anything), capability grants per pair, read-only forever. Recommend per-pair capability grants set by the EXECUTING side, default read only, workers an explicit opt-in per pair. This is the decision that governs spend and blast radius.
3. Network exposure. Options: LAN/private overlay only with TLS and pinned node keys; allow public internet via a proxy; a relay service. Recommend LAN/private overlay only in this design; anything beyond is its own security review.
4. Repo ownership. Options: one home node per repo (recommended), or symmetric peers that sync a repo. Recommend home node: it keeps one merge gate and one trust ledger and avoids a distributed-merge problem Loom does not need.
5. Is a remote Linux leg blocking? Options: advisory by default with a per-project required flag (recommended), always blocking, never blocking. Recommend advisory default, because a flaky link must not wedge landings, but required is available for projects that want the Linux guarantee the Windows-only gate cannot give.
6. Subscription use on the second machine. Each node signs in to claude itself and its work counts against that login's usage. Confirm this is acceptable and that no node ever borrows another's credentials (recommended: yes, never share).
7. UI placement. One Settings page "Nodes & Hosts" plus per-project merge-leg settings, a node chip on gates and sessions, and a cluster strip in Mission Control (recommended), versus separate pages per concept.

## 12. Unverified in this spike
- The gate history schema (whether a host field exists) and the exact `run_gate` result shape were not read in depth; card 1 must verify and extend them.
- Nothing was run against a real host, and nothing was run on a second daemon. All timings quoted come from the rust-port design doc, not from this work.
- Whether the peer tier should be a second listener or a route prefix on the remote listener is left to card 3's own design; the doc only requires disjoint tiers and a separate credential.
- The in-flight lane-lock card (7fbceb0e) was not read; the lane lock described here is this doc's own proposal and should be reconciled with it.
