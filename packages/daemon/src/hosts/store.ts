/**
 * Compute-host registry service (card 0e742b2a). The ONLY writer of `compute_hosts` / `project_host_settings`;
 * called by the human REST routes and the Platform Lead's tools (same code path, so the rules cannot diverge).
 *
 * Rules enforced here, not in the callers:
 *  - A host ALWAYS gets its own dedicated ssh Connection, created here (daemon-generated keypair, or a private key
 *    handed in by the REST/UI path only). An existing Connection is never adopted: one that an agent can reach
 *    through `ssh_exec` would hand that agent a free-form shell on the compute host.
 *  - The private key is never returned. Only the public line is.
 *  - Removing a host deletes its dedicated Connection and every project enablement.
 */
import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import { createSshConnection, deleteConnection, getConnectionMetadata, SSH_DEFAULT_PORT } from "../connections/store.js";
import { generateHostKey } from "./keygen.js";
import { resolveRepoByKey } from "../projects/resolve-repo.js";
import { HOST_LANES_MAX, HOST_NAME_MAX, HOST_RAM_FLOOR_MAX_MB, type ComputeHostRow, type HostRole, type ProjectHostSettingRow } from "./types.js";

export class HostInputError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); this.name = "HostInputError"; }
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
/** Remote paths: absolute or `~/`-relative, no `..`, no shell metacharacters or whitespace. */
const REMOTE_PATH_RE = /^(~\/)?[A-Za-z0-9_./-]+$/;
const PATH_PREFIX_RE = /^[A-Za-z0-9_./~:-]+$/;

export interface HostInput {
  name?: unknown; osFamily?: unknown; lanes?: unknown; ramFloorMb?: unknown; workDir?: unknown; pathPrefix?: unknown;
}

function validateCommon(i: HostInput, base?: ComputeHostRow): Pick<ComputeHostRow, "name" | "osFamily" | "lanes" | "ramFloorMb" | "workDir" | "pathPrefix"> {
  const name = i.name === undefined ? base?.name : i.name;
  if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > HOST_NAME_MAX || !NAME_RE.test(name.trim())) {
    throw new HostInputError(`name must be 1-${HOST_NAME_MAX} characters: letters, digits, space, _ . -`);
  }
  const osFamily = i.osFamily === undefined ? (base?.osFamily ?? "linux") : i.osFamily;
  if (osFamily !== "linux" && osFamily !== "macos") throw new HostInputError('osFamily must be "linux" or "macos" (Windows hosts are not supported)');
  const lanes = i.lanes === undefined ? (base?.lanes ?? 1) : i.lanes;
  if (typeof lanes !== "number" || !Number.isInteger(lanes) || lanes < 1 || lanes > HOST_LANES_MAX) throw new HostInputError(`lanes must be an integer 1-${HOST_LANES_MAX}`);
  const ram = i.ramFloorMb === undefined ? (base?.ramFloorMb ?? 2048) : i.ramFloorMb;
  if (typeof ram !== "number" || !Number.isInteger(ram) || ram < 0 || ram > HOST_RAM_FLOOR_MAX_MB) throw new HostInputError("ramFloorMb must be a non-negative integer (MB)");
  const wd = i.workDir === undefined ? base?.workDir ?? null : i.workDir;
  if (wd !== null && (typeof wd !== "string" || wd.length > 200 || !REMOTE_PATH_RE.test(wd) || wd.includes(".."))) {
    throw new HostInputError("workDir must be an absolute or ~/-relative path without spaces, shell characters or ..");
  }
  const pp = i.pathPrefix === undefined ? base?.pathPrefix ?? null : i.pathPrefix;
  if (pp !== null && (typeof pp !== "string" || pp.length > 400 || !PATH_PREFIX_RE.test(pp) || pp.includes(".."))) {
    throw new HostInputError("pathPrefix must be colon-separated absolute or ~/ paths without spaces or shell characters");
  }
  return { name: name.trim(), osFamily, lanes, ramFloorMb: ram, workDir: wd === "" ? null : wd, pathPrefix: pp === "" ? null : pp };
}

export interface HostView extends Omit<ComputeHostRow, "connectionId"> {
  connectionId: string;
  address: string; port: number; user: string; hostKeyFingerprint: string;
}

export function toHostView(db: Db, h: ComputeHostRow): HostView {
  const c = getConnectionMetadata(db, h.connectionId);
  return { ...h, address: c?.host ?? "", port: c?.port ?? SSH_DEFAULT_PORT, user: c?.user ?? "", hostKeyFingerprint: c?.hostKeyFingerprint ?? "" };
}

export function listHosts(db: Db): HostView[] { return db.listComputeHosts().map((h) => toHostView(db, h)); }

export function getHost(db: Db, id: string): ComputeHostRow | undefined { return db.getComputeHost(id); }

export interface CreateHostInput extends HostInput {
  address?: unknown; port?: unknown; user?: unknown; hostKeyFingerprint?: unknown;
  /** REST/UI only: an existing private key the human supplies. The Platform Lead path NEVER passes this. */
  privateKey?: unknown; passphrase?: unknown;
}

export interface CreateHostResult { host: HostView; publicKey: string | null }

/**
 * Create a host + its dedicated Connection. With no `privateKey` the daemon generates the keypair and returns the
 * PUBLIC line (to be appended to the remote user's authorized_keys). `keyPath` is the envelope-key test seam.
 */
export function createHost(db: Db, input: CreateHostInput, keyPath?: string): CreateHostResult {
  const common = validateCommon(input);
  if (db.getComputeHostByName(common.name)) throw new HostInputError(`a host named "${common.name}" already exists`, 409);
  const hasKey = input.privateKey !== undefined;
  let privateKey: string; let publicKey: string | null = null;
  if (hasKey) {
    if (typeof input.privateKey !== "string") throw new HostInputError("privateKey must be a string");
    privateKey = input.privateKey;
  } else {
    const k = generateHostKey(`loom-host-${common.name}`);
    privateKey = k.privateKeyPem; publicKey = k.publicKeyLine;
  }
  let conn;
  try {
    conn = createSshConnection(db, {
      name: `host:${common.name}`, host: input.address as string, port: input.port as number | undefined, user: input.user as string,
      privateKey, ...(typeof input.passphrase === "string" ? { passphrase: input.passphrase } : {}),
      hostKeyFingerprint: input.hostKeyFingerprint as string, readOnly: true,
    }, keyPath);
  } catch (e) {
    throw new HostInputError((e as Error).message);
  }
  const now = new Date().toISOString();
  const row: ComputeHostRow = { id: randomUUID(), kind: "ssh", connectionId: conn.id, createdAt: now, updatedAt: now, ...common };
  try { db.insertComputeHost(row); } catch (e) { deleteConnection(db, conn.id); throw e; }
  return { host: toHostView(db, row), publicKey };
}

export function updateHost(db: Db, id: string, input: HostInput): HostView {
  const cur = db.getComputeHost(id);
  if (!cur) throw new HostInputError("unknown host", 404);
  const next = validateCommon(input, cur);
  const clash = db.getComputeHostByName(next.name);
  if (clash && clash.id !== id) throw new HostInputError(`a host named "${next.name}" already exists`, 409);
  db.updateComputeHost(id, { ...next, updatedAt: new Date().toISOString() });
  return toHostView(db, db.getComputeHost(id)!);
}

export function removeHost(db: Db, id: string): void {
  const cur = db.getComputeHost(id);
  if (!cur) throw new HostInputError("unknown host", 404);
  db.deleteComputeHost(id);
  deleteConnection(db, cur.connectionId);
}

export function setProjectHost(db: Db, projectId: string, hostId: string, role: HostRole, enabled: boolean, required = false): ProjectHostSettingRow[] {
  if (!db.getComputeHost(hostId)) throw new HostInputError("unknown host", 404);
  if (!db.getProject(projectId)) throw new HostInputError("unknown project", 404);
  if (role !== "extra-leg" && role !== "offload" && role !== "jobs") throw new HostInputError('role must be "extra-leg", "offload" or "jobs"');
  if (required && role !== "extra-leg") throw new HostInputError("only an extra-leg can be required");
  // A required leg runs the TARGET repo's gateCommand (the landing refuses fail-closed when that repo has none), so EVERY registered repo must have one:
  // refuse the setting rather than let a later landing in the one gateless repo be refused forever.
  if (enabled && required) {
    const proj = db.getProject(projectId)!;
    const lacking = ["primary", ...proj.repos.map((r) => r.key)].filter((k, i, a) => a.indexOf(k) === i && !resolveRepoByKey(proj, k).gateCommand);
    if (lacking.length > 0) throw new HostInputError(`a required leg runs the target repo's gateCommand, and ${lacking.length === 1 ? "this repo has" : "these repos have"} none configured: ${lacking.join(", ")}. Set a gateCommand on ${lacking.length === 1 ? "it" : "each"} first`);
  }
  if (enabled) db.putProjectHostSetting({ projectId, hostId, role, required, updatedAt: new Date().toISOString() });
  else db.deleteProjectHostSetting(projectId, hostId, role);
  return db.listProjectHostSettings(projectId);
}

/** Every NON-ARCHIVED session (live or exited) whose spawn-time PINNED `connections` hold this host's connection, as `<id8> (<role>, <state>)`. `ssh_exec` authority is
 *  the session's pinned list, not the agent's current grants, and the pin survives stop/exit: resume, recycle and fork copy it back, so an exited-but-resumable
 *  holder regains `ssh_exec` on its next resume. Only a human re-pin (`POST /api/sessions/:id/repin-grants`) or archiving the session removes it. */
export function sessionsPinnedToConnection(db: Db, connectionId: string): string[] {
  return db.listAllSessions().filter((x) => x.connections?.includes(connectionId)).map((x) => `${x.id.slice(0, 8)} (${x.role ?? "plain"}, ${x.processState})`);
}

/** Agents granted this host's dedicated connection, if any (doctor WARN: that grant hands them ssh_exec on the box). */
export function agentsGrantedConnection(db: Db, connectionId: string): string[] {
  return db.listAllAgents().filter((a) => a.connections?.includes(connectionId)).map((a) => `${a.projectName}/${a.name}`);
}
