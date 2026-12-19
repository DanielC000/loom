import fs from "node:fs";
import path from "node:path";

/**
 * Realpath dotfile guard for the static web server. `@fastify/static`'s `dotfiles:"ignore"` only inspects the
 * LEXICAL request path, so a dotfile in the web dist stays servable when reached through a Windows 8.3 short
 * name (`ENV~1` -> `.env`) or an in-dist link whose own name is not dot-leading. This resolves the served file's
 * real path and refuses any dot-leading component relative to the real dist root.
 *
 * It judges the SAME string the static handler serves: the wildcard param `/*` (already decoded once by the router;
 * `@fastify/static` re-encodes it with encodeURI and `send` decodes it back, an identity), so no second
 * interpretation of the %-encoding exists to diverge from.
 *
 * Fail-closed: only a missing path (ENOENT/ENOTDIR) falls through to the static handler (which then 404s itself);
 * any other realpath error refuses.
 */
export interface StaticDotfileDecision {
  refuse: boolean;
  /** Which branch of the guard decided it (for tests/logs). */
  branch: string;
}

const refuse = (branch: string): StaticDotfileDecision => ({ refuse: true, branch });
const allow = (branch: string): StaticDotfileDecision => ({ refuse: false, branch });

const hasDotSegment = (rel: string): boolean => rel.split(/[\\/]/).some((s) => s.startsWith("."));

async function judgeReal(rootReal: string, target: string): Promise<StaticDotfileDecision> {
  let real: string;
  try {
    real = await realpathNative(target); // the NATIVE realpath: expands 8.3 short names + case on Windows
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return allow("missing");
    return refuse(`realpath-error:${code ?? "unknown"}`);
  }
  const rel = path.relative(rootReal, real);
  if (rel === "") return allow("root");
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return refuse("escapes-root");
  if (hasDotSegment(rel)) return refuse("dot-segment");
  return allow("ok");
}

// fs.promises.realpath is the JS implementation (does NOT expand 8.3 names); the native one does.
function realpathNative(target: string): Promise<string> {
  return new Promise((resolve, reject) => fs.realpath.native(target, (e, p) => (e ? reject(e) : resolve(p))));
}

export function realDistRoot(webDist: string): string {
  return fs.realpathSync.native(webDist);
}

/** Resolve the real dist root once at boot; a failure (e.g. realpath.native on some virtual volumes) yields `null`,
 *  which makes `decideStaticDotfile` refuse every request (fail closed) instead of crashing the boot. */
export function tryRealDistRoot(webDist: string): string | null {
  try {
    return realDistRoot(webDist);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[gateway] cannot resolve the real path of the web dist ${webDist} (${(err as NodeJS.ErrnoException).code ?? err}) — REFUSING all static web requests (fail closed)`);
    return null;
  }
}

/**
 * `splat` is the decoded wildcard param (without the leading slash). `rootReal` is the real dist root cached at boot
 * (the comparison base); the candidate is built from `webDist` — what `send` actually serves from — and realpath'd per
 * request, so a dist root re-pointed after boot fails closed as `escapes-root`.
 */
export async function decideStaticDotfile(rootReal: string | null, webDist: string, splat: string): Promise<StaticDotfileDecision> {
  if (rootReal === null) return refuse("no-real-root");
  if (splat.includes("\0")) return refuse("nul");
  if (process.platform === "win32" && splat.split(/[\\/]/).some((s) => s.includes(":"))) return refuse("win32-colon");
  const candidate = path.normalize(path.join(webDist, path.normalize("." + path.sep + splat)));
  const lexRel = path.relative(path.normalize(webDist), candidate);
  if (path.isAbsolute(lexRel) || lexRel === ".." || lexRel.startsWith(".." + path.sep)) return refuse("lexical-escape");
  const d = await judgeReal(rootReal, candidate);
  if (d.refuse || d.branch === "missing") return d;
  // A directory is served through its index file: judge that one too.
  try {
    const st = await fs.promises.stat(candidate);
    if (st.isDirectory()) {
      const idx = await judgeReal(rootReal, path.join(candidate, "index.html"));
      return idx.refuse ? { refuse: true, branch: `index:${idx.branch}` } : d;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return refuse(`stat-error:${code ?? "unknown"}`);
  }
  return d;
}
