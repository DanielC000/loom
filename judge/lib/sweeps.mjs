// The five inventory sweeps and what each selects. The classifier (traceability/scenario-step.mjs) reads the same filters, so a sweep scenario and its step cannot drift apart.
// A selected route owned by a port-later or dropped row is pruned only if docs/port-order.md section 7 ("Sweep prune") lists it for that scenario; the pruned rows are reported, never silent.
import fs from "node:fs";
import path from "node:path";
import { inventory } from "./inventory.mjs";
import { parseOwnership } from "../traceability/ownership.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const TEST_SEAM = (p) => p.startsWith("/internal/test/");
const WS = new Set(["/ws/term/:sessionId", "/ws/fleet", "/ws/companion/:sessionId"]);
const PUBLIC = new Set(["/internal/hook", "/hooks/:endpointPath"]);

export const SWEEPS = {
  "rest-parameterless-reads-answer": ([m, p]) => m === "GET" && !p.includes(":") && !WS.has(p) && !TEST_SEAM(p) && p !== "/oauth/callback",
  "internal-routes-need-loopback-secret": ([, p]) => p.startsWith("/internal/") && p !== "/internal/hook" && !TEST_SEAM(p),
  "rest-write-tier-sweep": ([m, p]) => ["POST", "PUT", "PATCH", "DELETE"].includes(m) && !PUBLIC.has(p) && !TEST_SEAM(p),
  "rest-remote-tier-wall-classifies-every-route": ([, p]) => !p.startsWith("/ws/") && !TEST_SEAM(p),
  "mcp-mounts-follow-session-role": ([m, p]) => m === "ALL" && p.startsWith("/mcp"),
};

export const selectedRoutes = (id, routes = inventory("routes.tsv")) => routes.filter(SWEEPS[id]);

// The reference's Tier-1 allowlist (trust-tier.mjs EXPECTED_TIER_1): every GET/POST a remote token holder may reach. Everything else is Tier 0.
export const TIER_1 = new Set([
  "GET /api/projects", "GET /api/sessions", "GET /api/sessions/:id/transcript", "GET /api/sessions/:id/diff",
  "GET /api/projects/:id/board", "GET /api/projects/:id/tasks", "GET /api/tasks/:id", "GET /api/projects/:id/agents",
  "GET /api/tasks/:id/policy", "GET /api/projects/:id/card-policy-status",
  "GET /api/agents/:id/sessions", "GET /api/sessions/:id/queue", "GET /api/sessions/:id/wakes",
  "GET /api/audit/session/:id", "GET /api/audit/wave/:managerId", "GET /api/audit/diff",
  "GET /api/gates/active", "GET /api/gates/history",
  "GET /api/usage/limits", "GET /api/usage/history", "GET /api/usage/sessions/history",
  "GET /api/projects/:id/vault", "GET /api/projects/:id/vault/file", "GET /api/projects/:id/vault/raw",
  "GET /api/questions", "GET /api/questions/:id",
  "GET /api/questions/:id/attachments/:attachmentId", "POST /api/questions/:id/attachments/:attachmentId/opened",
  "POST /api/questions/:id/answer", "POST /api/questions/:id/dismiss", "POST /api/questions/:id/clear-ssh-approval", "POST /api/sessions/:id/input", "POST /api/sessions/:id/end",
  "POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume", "POST /api/sessions/:id/rate-limit/clear",
  "GET /ws/term/:sessionId", "GET /ws/companion/:sessionId", "GET /ws/fleet",
  "GET /api/version", "GET /api/update-status", "GET /api/orchestration/status", "GET /api/orchestration/events",
  "GET /api/web-bundle",
  "GET /api/schedules/history",
  "GET /api/projects/:id/git/log", "GET /api/projects/:id/git/branches", "GET /api/projects/:id/mainline-trust",
  "GET /api/projects/:id/git/reference-repos/:index/log",
  "GET /api/projects/:id/git/repos/:index/log",
  "GET /api/profiles", "GET /api/profiles/:id", "GET /api/skills", "GET /api/skills/:name",
  "GET /api/archived-sessions", "GET /api/archived-sessions/:id", "GET /api/projects/:id/archive", "GET /api/projects/archived",
  "GET /api/companion/:sessionId/grants", "GET /api/companion/allowed-senders", "GET /api/companion/bindings",
  "GET /api/companion/config", "GET /api/companion/config/:sessionId",
  "GET /api/companion/conversations/:sessionId", "GET /api/companion/conversations/:sessionId/:seq",
  "GET /api/companion/home", "GET /api/companion/:sessionId/lead-mode",
  "GET /api/companion/memory/:sessionId", "GET /api/companion/memory/:sessionId/:name",
  "GET /api/companion/messages/:sessionId", "GET /api/companion/prompt/:sessionId",
  "GET /api/companion/reminders/:sessionId", "GET /api/companion/restricted-tools/:sessionId",
  "GET /api/companion/skills/:sessionId", "GET /api/companion/skills/:sessionId/:name",
  "GET /api/companion/voice-prefs/:sessionId",
  "GET /api/projects/:id/memory", "GET /api/companion/status", "GET /api/companion/status/:sessionId",
]);

const wallMethod = (m) => (m === "ALL" ? "POST" : m);

/**
 * Selected routes whose scenario assertion an ABSENT route also satisfies, so a port-later or dropped one needs no prune row. A non-GET Tier-0 route is 403 whether or not it exists
 * (the scenario pins an unmatched write at 403); a GET is not (an unmatched read is the JSON 404), and a Tier-1 route must be past the wall. A mount the session roles never own is
 * "not its router -> 404 or 403", which an absent mount gives.
 */
export const ABSENT_OK = {
  "rest-remote-tier-wall-classifies-every-route": ([m, p]) => m !== "GET" && !TIER_1.has(`${wallMethod(m)} ${p}`),
  "mcp-mounts-follow-session-role": () => true,
};

/** True only when the daemon under test is the Rust port (`JUDGE_TARGET=rust`); the TS reference, mutants and every unset run sweep every route. */
export const isRustTarget = (env = process.env) => env.JUDGE_TARGET === "rust";

const key = ([m, p]) => `${m} ${p}`;

/**
 * The routes a sweep walks: `{ kept, pruned, rows }`, each route `[method, path]` (`pruned` also carries the scope mark as a third element). On the TS reference nothing is pruned.
 * On the Rust target the routes docs/port-order.md section 7 ("Sweep prune") lists for this sweep are skipped, because the port does not serve them yet or ever.
 */
export function sweepRoutes(id, { rust = isRustTarget(), md = fs.readFileSync(path.join(REPO, "docs/port-order.md"), "utf8") } = {}) {
  const rows = parseOwnership(md).prunes.filter((r) => r.scenario === id);
  const selected = selectedRoutes(id);
  const prune = new Map(rust ? rows.map((r) => [r.route, r.scope]) : []);
  const kept = selected.filter((r) => !prune.has(key(r)));
  const pruned = selected.filter((r) => prune.has(key(r))).map(([m, p]) => [m, p, prune.get(`${m} ${p}`)]);
  console.log(`[sweep-prune] ${id} (${rust ? "rust" : "reference"} target): ${kept.length} swept, ${pruned.length} pruned${pruned.length ? `: ${pruned.map(([m, p, s]) => `${m} ${p} (${s})`).join("; ")}` : ""}`);
  return { kept, pruned, rows };
}

/** `sweepRoutes` plus the check that the pruned set is exactly what the target allows: none on the reference, the section 7 rows for this sweep on Rust. Returns the routes to walk. */
export function sweepRoutesChecked(c, id, opts = {}) {
  const rust = opts.rust ?? isRustTarget();
  const { kept, pruned, rows } = sweepRoutes(id, { ...opts, rust });
  c.eq(`the sweep prunes ${rust ? "exactly the section 7 prune rows of this sweep" : "nothing on the reference target"}`, pruned.map(key).sort(), (rust ? rows.map((r) => r.route) : []).sort());
  return kept;
}
