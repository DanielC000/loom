/**
 * The ONE repo-relative path-glob matcher (`*` / `**` / `?`, anchored full-string match), in LINEAR time.
 *
 * It replaced two copies of a backtracking RegExp translation (git/worktrees.ts `pathGlobToRegExp` and the
 * project-memory trigger matcher), which blew up on many-`*` globs over long paths (~44 s for 8 `a*`
 * pieces over 60 chars) and ran synchronously on the daemon event loop. Callers: merge-review deny globs
 * and the `pathGlob` diff filter (git/worktrees.ts), the taskless-landing path guard (sessions/service.ts,
 * case-insensitive), and project-memory trigger globs (sessions/project-memory-recall.ts).
 *
 * @decision 91d847db — a bare leading `*` with no `/` anywhere (e.g. `*service.ts`) is auto-prefixed with
 *  a leading `**` + `/` before translation — `*` alone stays within one segment and would silently match 0
 *  files, indistinguishable from "no changes"; never widen this to a pattern already containing `/` or `**`.
 */

type GlobPiece =
  | { k: "lit"; ch: string }
  | { k: "q" }      // `?`   — one char, not `/`
  | { k: "star" }   // `*`   — any run of non-`/`
  | { k: "dstar" }  // `**`  — any run of non-line-terminators (what a regex `.*` matched; `/` allowed)
  | { k: "dirs" };  // `**/` at a segment start — optional (any non-line-terminator run + `/`)

/** Translates a glob into pieces with the exact semantics the former regex translation had (`^...$`, code-unit
 *  based, `.` = any char except the four line terminators LF, CR, U+2028, U+2029; `[^/]` = any char but `/`). */
function globToPieces(rawGlob: string): GlobPiece[] {
  const glob = rawGlob.startsWith("*") && !rawGlob.startsWith("**") && !rawGlob.includes("/")
    ? `**/${rawGlob}`
    : rawGlob;
  const pieces: GlobPiece[] = [];
  let i = 0;
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      const slashBefore = i === 0 || glob[i - 1] === "/";
      const j = i + 2;
      const slashAfter = glob[j] === "/";
      if (slashBefore && slashAfter) { pieces.push({ k: "dirs" }); i = j + 1; continue; }
      pieces.push({ k: "dstar" }); i = j; continue;
    }
    if (c === "*") { pieces.push({ k: "star" }); i++; continue; }
    if (c === "?") { pieces.push({ k: "q" }); i++; continue; }
    pieces.push({ k: "lit", ch: c }); i++;
  }
  return pieces;
}

// Compared by code unit (10, 13, 0x2028, 0x2029) so no raw line-separator character ever sits in this source.
const isLineTerminator = (c: string): boolean => {
  const u = c.charCodeAt(0);
  return u === 10 || u === 13 || u === 0x2028 || u === 0x2029;
};

/** ECMAScript `Canonicalize` for a non-unicode `/i` RegExp (what `new RegExp(src, "i")` compared literals
 *  with): upper-case simple fold, kept as-is when it expands or maps a non-ASCII char into ASCII. */
function canonicalize(ch: string): string {
  const up = ch.toUpperCase();
  if (up.length !== 1) return ch;
  if (ch.charCodeAt(0) >= 128 && up.charCodeAt(0) < 128) return ch;
  return up;
}

export interface GlobMatchOptions {
  /** Literal characters compare case-insensitively (same as the former `new RegExp(source, "i")`). */
  ignoreCase?: boolean;
}

/** Compiles a glob once; the returned matcher is a bottom-up DP over (piece, position), O(pieces x token
 *  length) always — never the exponential/polynomial blow-up a backtracking regex has on many `*` over a
 *  long token. `stats.steps` (optional) receives the number of DP cells evaluated, a timing-free
 *  complexity witness. */
export function compileGlob(rawGlob: string, opts: GlobMatchOptions = {}): (token: string, stats?: { steps: number }) => boolean {
  const ic = opts.ignoreCase === true;
  const pieces = globToPieces(rawGlob).map((p): GlobPiece => (ic && p.k === "lit" ? { k: "lit", ch: canonicalize(p.ch) } : p));
  return (token, stats) => {
    const n = token.length;
    // next[j] = pieces[i+1..] match token[j..] entirely; starts as the base row for i = pieces.length.
    let next = new Uint8Array(n + 2);
    next[n] = 1;
    let steps = 0;
    for (let i = pieces.length - 1; i >= 0; i--) {
      const p = pieces[i]!;
      const cur = new Uint8Array(n + 2);
      // g[j] for "dirs": some k >= j with token[j..k) free of line terminators, token[k]=="/" and next[k+1].
      let g = 0;
      for (let j = n; j >= 0; j--) {
        steps++;
        const ch = j < n ? token[j]! : "";
        switch (p.k) {
          case "lit": cur[j] = j < n && (ic ? canonicalize(ch) : ch) === p.ch && next[j + 1] ? 1 : 0; break;
          case "q": cur[j] = j < n && ch !== "/" && next[j + 1] ? 1 : 0; break;
          case "star": cur[j] = next[j] || (j < n && ch !== "/" && cur[j + 1]) ? 1 : 0; break;
          case "dstar": cur[j] = next[j] || (j < n && !isLineTerminator(ch) && cur[j + 1]) ? 1 : 0; break;
          case "dirs": {
            g = j < n && ((ch === "/" && next[j + 1]) || (!isLineTerminator(ch) && g)) ? 1 : 0;
            cur[j] = next[j] || g ? 1 : 0;
            break;
          }
        }
      }
      next = cur;
    }
    if (stats) stats.steps = steps;
    return next[0] === 1;
  };
}

/** One-shot convenience over {@link compileGlob}. */
export function globMatches(rawGlob: string, token: string, opts: GlobMatchOptions & { stats?: { steps: number } } = {}): boolean {
  return compileGlob(rawGlob, opts)(token, opts.stats);
}
