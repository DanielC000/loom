// Mutants for the REST/WS/CLI/hook B1 mapping, round 16 (scenarios/b1-rest-r16-*.mjs), ids m8055-m8084 and, from the fix round, m8210-m8229 (m8218 and m8219 added in the second fix round). Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure.
const RL_F = "rest-remote-listener-is-a-separate-tls-server";
const RC_F = "rest-remote-listener-stays-closed-when-a-precondition-fails";
const UC_F = "rest-update-status-follows-the-registry-dist-tag";
const UC_S = "rest-update-status-of-a-from-source-daemon";
const LG_F = "rest-a-session-whose-log-cannot-be-opened";
const LS_F = "rest-a-host-shell-whose-log-cannot-be-opened";
const CX_F = "rest-a-terminal-stop-on-a-codex-agent-session";
const US_F = "rest-usage-limits-poll-refuses-a-redirect";
const BF_FILE = "connections/boundedFetch.js";

export default [
  { id: "m8055-control-identity-rest-r16-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [RL_F, RC_F, UC_F, UC_S, LG_F].join(","), what: "no change; the round 16 scenarios must stay green" },
  { id: "m8061-source-daemon-asks-the-registry", file: "update/check.js", filter: UC_S, find: "if (!packaged) {", replace: "if (false) {", what: "a from-source daemon fetches the registry dist-tags like a packaged one" },
  { id: "m8062-update-check-ignores-the-channel", file: "update/check.js", filter: UC_F, find: "tags?.[DIST_TAGS[channel]]", replace: "tags?.latest", what: "the beta channel reads the stable tag" },
  { id: "m8063-update-available-whenever-a-tag-exists", file: "update/check.js", filter: UC_F, find: "updateAvailable: !!latest && isNewer(latest, installed),", replace: "updateAvailable: !!latest,", what: "an update is offered even when the tag equals the installed version" },
  { id: "m8064-registry-error-status-is-taken-as-tags", file: "update/check.js", filter: UC_F, find: "if (!res.ok)", replace: "if (false)", what: "a failing registry's body is read as tags and stamps a check time" },
  { id: "m8065-session-log-error-has-no-listener", file: "pty/host.js", filter: LG_F, find: "live.logStream.on(\"error\", (err) => {", replace: "live.logStream.on(\"close\", (err) => {", what: "a session log stream that fails to open throws out of emit and takes the daemon down" },
  { id: "m8056-remote-listener-speaks-plain-http", file: "gateway/remote-listener.js", filter: RL_F, find: "server = https.createServer({ ...tlsOptions, connectionsCheckingInterval: to.connectionsCheckingInterval }, handler);", replace: "server = http.createServer({ connectionsCheckingInterval: to.connectionsCheckingInterval }, handler);", what: "a remote listener that loaded its TLS pair serves plain HTTP" },
  { id: "m8057-remote-listener-requests-are-not-marked-remote", file: "gateway/remote-listener.js", filter: RL_F, find: "const handler = (req, res) => { markRemoteListenerRequest(req); app.routing(req, res); };", replace: "const handler = (req, res) => { app.routing(req, res); };", what: "a loopback peer on the remote port is classed by its peer address and so wall-exempt" },
  { id: "m8058-remote-listener-drops-websocket-upgrades", file: "gateway/remote-listener.js", filter: RL_F, find: "listening.on(\"upgrade\", forwardUpgrade);", replace: "void 0;", what: "a WebSocket upgrade on the remote port is never forwarded to the app" },
  { id: "m8059-remote-listener-opens-without-a-gateway-token", file: "gateway/trust-tier.js", filter: RC_F, find: "reasons.push(\"no gateway token exists yet\");\n    if (!tlsRequirementSatisfied(", replace: "void 0;\n    if (!tlsRequirementSatisfied(", what: "the remote listener opens although no gateway token exists" },
  { id: "m8060-wildcard-bind-needs-no-allowed-hosts", file: "gateway/trust-tier.js", filter: RC_F, find: "if (isAllInterfacesBindHost(remoteAccess.bindHost) && remoteHostAllowlist(remoteAccess).length === 0) {", replace: "if (false) {", what: "a wildcard bind opens the remote listener with no allowedHosts" },
  { id: "m8210-control-identity-rest-r16-fix-round-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [RL_F, LS_F, CX_F, US_F].join(","), what: "no change; the round 16 fix-round scenarios must stay green" },
  { id: "m8211-remote-listener-honours-the-loopback-secret", file: "gateway/server.js", filter: RL_F, find: "if (cls.kind === \"loopback\")", replace: "if (cls.kind === \"loopback\" || req.headers.authorization === `Bearer ${deps.loopbackSecret}`)", what: "the loopback secret passes the tier wall on the remote listener" },
  { id: "m8212-shell-terminal-log-stream-has-no-error-listener", file: "pty/host.js", filter: LS_F, find: "// Shell onData is minimal: NO boot-prompt", replace: "live.logStream.removeAllListeners(\"error\"); // Shell onData is minimal: NO boot-prompt", what: "a host shell's log stream has no error listener, so its open failure is thrown out of emit" },
  { id: "m8213-terminal-stop-runs-after-the-codex-dispatch", file: "pty/host.js", filter: CX_F, find: "if (opts?.shell === true)", replace: "if (false)", what: "the shell-claim refusal never runs, so a terminal-route stop hard-kills a codex agent session" },
  { id: "m8214-usage-poll-follows-redirects", file: BF_FILE, filter: US_F, find: "redirect: \"manual\",", replace: "redirect: \"follow\",", what: "the bounded fetch auto-follows a 3xx and would carry the bearer token to its target" },
  { id: "m8215-usage-poll-has-no-timeout", file: BF_FILE, filter: US_F, find: "setTimeout(() => controller.abort(), opts.timeoutMs)", replace: "setTimeout(() => controller.abort(), 2147483647)", what: "the bounded fetch never gives up on a hung endpoint" },
  { id: "m8216-usage-poll-has-no-size-cap", file: BF_FILE, filter: US_F, find: "if (total > maxBytes) {", replace: "if (false) {", what: "the bounded fetch reads an oversized body whole" },
  { id: "m8217-usage-poll-takes-a-redirect-as-a-response", file: BF_FILE, filter: US_F, find: "if (treatRedirectAsError && response.status >= 300", replace: "if (false && response.status >= 300", what: "a 3xx is returned as an ordinary response, not refused as a redirect" },
  { id: "m8218-codex-session-stop-is-always-refused", file: "pty/host.js", filter: CX_F, find: "this.stopCodex(sessionId, liveCodexEntry, mode);", replace: "return false;", what: "the codex branch of stop refuses every stop, so the ordinary stop of a codex session never ends it" },
  { id: "m8219-usage-poll-gives-up-after-one-second", file: BF_FILE, filter: US_F, find: "setTimeout(() => controller.abort(), opts.timeoutMs)", replace: "setTimeout(() => controller.abort(), 1000)", what: "the bounded fetch gives up after one second instead of its own timeout" },
];
