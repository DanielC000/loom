const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;
const SHA = /\b[0-9a-f]{40}\b/g;
const PORT = /127\.0\.0\.1:\d+/g;
const BACKSLASH = /\\+/g;
const BRANCH = /loom\/[0-9a-f]{12}/g;
const WORKTREE = /(worktrees\/<id:\d+>\/)[0-9a-f]{12}/g;
const VOLATILE_KEYS = new Set(["version", "token", "mcpToken", "hookToken", "secret", "pid"]);

/**
 * Options (all default to the lenient behaviour the older goldens use):
 * `volatileKeys: false` keeps values under token/secret/pid/version-named keys (a task's `version` is contract, not noise);
 * `epochs: false` keeps epoch-sized numbers (tool schemas, texts); `keepBackslashes: true` turns off path-separator folding, so a `\d` in a tool
 * description survives. Whatever the options, ids, ISO timestamps, shas, ports, the harness's temp paths and 12-hex branch/worktree ids are rewritten.
 * Object key order is always kept: it is contract (the order a model reads a card in), and no judged response has an order the reference leaves unfixed.
 */
export function makeNormalizer({ paths = {}, volatileKeys = true, epochs = true, keepBackslashes = false } = {}) {
  const ids = new Map();
  const idOf = (u) => {
    const k = u.toLowerCase();
    if (!ids.has(k)) ids.set(k, `<id:${ids.size + 1}>`);
    return ids.get(k);
  };
  const pathEntries = Object.entries(paths).map(([label, p]) => [label, String(p), String(p).replace(BACKSLASH, "/")]);
  function str(s) {
    let out = s;
    for (const [label, raw, fwd] of pathEntries) out = out.split(raw).join(`<${label}>`).split(fwd).join(`<${label}>`);
    out = out.replace(ISO, "<ts>").replace(UUID, idOf).replace(SHA, "<sha>").replace(PORT, "127.0.0.1:<port>");
    if (!keepBackslashes) out = out.replace(BACKSLASH, "/"); // path separators, Windows vs POSIX
    return out.replace(BRANCH, "loom/<branch>").replace(WORKTREE, "$1<branch>");
  }
  function walk(v, key) {
    if (v === null || v === undefined) return v;
    if (typeof v === "string") return volatileKeys && VOLATILE_KEYS.has(key) ? "<volatile>" : str(v);
    if (typeof v === "number") {
      if (epochs && v > 1.4e12 && v < 4e12) return "<epoch>";
      return volatileKeys && VOLATILE_KEYS.has(key) ? "<volatile>" : v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v)) out[k] = walk(v[k], k);
      return out;
    }
    return v;
  }
  return { normalize: (v) => walk(v), str };
}

/** Project a value down to a set of keys (so goldens pin contract fields, not noise). */
export function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && k in obj) out[k] = obj[k];
  return out;
}
