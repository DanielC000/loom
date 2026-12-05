/**
 * SSH compute hosts (card 0e742b2a, design docs/design/loom-cluster.md §4). A host is a machine the daemon runs a
 * project's gate on over ssh — as an extra OS leg, or as the target of `run_gate` self-checks. The host row names a
 * dedicated ssh Connection (key, host-key pin, user); it never carries key material.
 */

/** Where a verdict ran. `local` is the only value an existing row can mean; `host:<id>` is a compute host. */
export type GateWhere = "local" | `host:${string}`;

export type HostRole = "extra-leg" | "offload" | "jobs";

/** One declared integer argument of a named job. The ONLY thing a worker can vary; its value is checked against these bounds before anything is built. */
export interface JobArgSpec {
  /** `[a-z][a-z0-9_]{0,23}`; the command reads it as `$LOOM_ARG_<NAME upper-cased>`. */
  name: string;
  min: number;
  max: number;
  /** Used when the worker omits the arg; null = the arg is required. */
  default: number | null;
}

/** A human/Platform-Lead-defined named job on a host. `command` is the ONLY command text that ever runs for it. */
export interface HostJobRow {
  id: string;
  hostId: string;
  name: string;
  description: string;
  command: string;
  args: JobArgSpec[];
  timeoutSec: number;
  createdAt: string;
  updatedAt: string;
}

export const JOB_NAME_MAX = 48;
export const JOB_COMMAND_MAX = 8000;
export const JOB_ARGS_MAX = 8;
export const JOB_TIMEOUT_MAX_SEC = 4 * 3600;
/** Integer args are bounded to a range the shell and any common tool parse without surprise. */
export const JOB_INT_LIMIT = 2_147_483_647;

export interface ComputeHostRow {
  id: string;
  name: string;
  kind: "ssh";
  connectionId: string;
  osFamily: "linux" | "macos";
  /** Concurrent runs the host accepts (the per-host lane cap; local `maxConcurrentGates` is NOT consumed). */
  lanes: number;
  /** Minimum free RAM (MB) the host must show before a run starts. */
  ramFloorMb: number;
  /** Work dir on the host; null = `.loom-hosts` under the remote home. Relative paths are home-relative. */
  workDir: string | null;
  /** Extra PATH entries (colon separated, absolute or home-relative) put in front of the run's PATH; null = none. */
  pathPrefix: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectHostSettingRow {
  projectId: string;
  hostId: string;
  role: HostRole;
  /** extra-leg only: a failing remote leg refuses the landing. Default false = advisory. */
  required: boolean;
  updatedAt: string;
}

/** Every distinct way a remote run can end. Only `pass` is a pass; every other value is a NON-pass. `timeout` (the gate ran past its
 *  time bound, including a half-open link that stalled) is INFRA like busy/lost: never a verdict about the branch, so never cached
 *  as a required-leg fail and never a red in the self-check rule. Only `fail` (the command exited non-zero) is a verdict. */
export type HostOutcome = "pass" | "fail" | "timeout" | "host-lost" | "host-busy" | "unverified" | "cancelled" | "refused";

export const HOST_LANES_MAX = 16;
export const HOST_RAM_FLOOR_MAX_MB = 1024 * 1024;
export const HOST_NAME_MAX = 64;
