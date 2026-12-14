// Type-aware checker behind async-try-return-await-guard.mjs (card 23424734, from aa228981's Code Review).
//
// FINDS: `return <expr>` inside the `try` block of a try-WITH-catch, in an `async` function, where <expr>'s
// TYPE is thenable (Promise / PromiseLike / any type with a `then` member, or a union containing one) and the
// return is NOT `return await ...`. Such a return hands the caller a promise whose rejection escapes the
// catch, so a handler's error mapping (409/404 ...) silently becomes a 500.
//
// It uses the TypeScript compiler API directly (the repo's own `typescript` devDependency) — no eslint.
// @decision 23424734 — keep this a type-aware compiler-API check: never a text scanner (162 noisy hits) or eslint.
//
// FastifyReply is EXCLUDED BY TYPE IDENTITY (symbol name `FastifyReply` declared in the fastify package's own
// declaration files), never by matching the text `reply.`: it is intentionally thenable, and `return
// reply.code(201).send(x)` is the idiomatic handler exit. The exclusion is a parameter so a test can turn it
// off and prove the checker really resolves types against the real program.
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DAEMON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const norm = (p) => p.replace(/\\/g, "/");

/** Build a type-checked Program over the daemon's own tsconfig. `virtualFiles` ({absPath: text}) are overlaid
 *  in memory (never written) and added as roots. Fails LOUDLY (throws) if the config can't be read or `@loom/shared`
 *  (whose types the gateway/mcp code leans on) does not resolve — an unresolved import silently types as `any`,
 *  which would make this checker pass vacuously. */
export function buildProgram(virtualFiles = {}) {
  const cfgPath = path.join(DAEMON_DIR, "tsconfig.json");
  const cfg = ts.getParsedCommandLineOfConfigFile(cfgPath, { noEmit: true }, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error("tsconfig unreadable: " + ts.flattenDiagnosticMessageText(d.messageText, "\n")); },
  });
  if (!cfg || cfg.fileNames.length === 0) throw new Error("tsconfig produced no source files");
  const host = ts.createCompilerHost(cfg.options);
  const virt = new Map(Object.entries(virtualFiles).map(([p, t]) => [norm(path.resolve(p)), t]));
  const origGet = host.getSourceFile.bind(host);
  const origExists = host.fileExists.bind(host);
  const origRead = host.readFile.bind(host);
  host.fileExists = (f) => virt.has(norm(path.resolve(f))) || origExists(f);
  host.readFile = (f) => virt.get(norm(path.resolve(f))) ?? origRead(f);
  host.getSourceFile = (f, lv, ...rest) => {
    const t = virt.get(norm(path.resolve(f)));
    return t !== undefined ? ts.createSourceFile(f, t, lv, true) : origGet(f, lv, ...rest);
  };
  const program = ts.createProgram({ rootNames: [...cfg.fileNames, ...virt.keys()], options: cfg.options, host });
  const resolved = ts.resolveModuleName("@loom/shared", path.join(DAEMON_DIR, "src", "index.ts"), cfg.options, host).resolvedModule;
  if (!resolved) throw new Error("`@loom/shared` does not resolve — build it first (`pnpm build`); without it types degrade to `any` and this check would pass vacuously");
  return program;
}

/** FastifyReply, by identity: the type's (or its alias's) symbol is named FastifyReply and EVERY declaration of
 *  it sits in a `.d.ts` inside a `fastify` package directory. */
export function isFastifyReplyType(type) {
  const sym = type.aliasSymbol ?? type.getSymbol?.();
  if (!sym || sym.getName() !== "FastifyReply") return false;
  const decls = sym.declarations ?? [];
  // Plugins (`@fastify/static`, ...) augment FastifyReply by declaration merging, so its declarations span the
  // fastify core package AND `@fastify/*` packages: require ALL in that family and at least one in core.
  const files = decls.map((d) => norm(d.getSourceFile().fileName));
  const family = /\/node_modules\/(?:fastify|@fastify\/[^/]+)\//;
  return files.length > 0 && files.every((f) => f.endsWith(".d.ts") && family.test(f)) && files.some((f) => /\/node_modules\/fastify\//.test(f));
}

function isThenable(checker, type, excludeFastifyReply) {
  const parts = type.isUnion() ? type.types : [type];
  return parts.some((p) => {
    if (excludeFastifyReply && isFastifyReplyType(p)) return false;
    return !!checker.getPropertyOfType(p, "then");
  });
}

const isAsync = (fn) => !!fn?.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);

/** @returns {{file:string,line:number,text:string}[]} hits in files whose daemon-relative path satisfies `inScope`. */
export function findUnawaitedPromiseReturns(program, { inScope, excludeFastifyReply = true }) {
  const checker = program.getTypeChecker();
  const hits = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const rel = norm(path.relative(DAEMON_DIR, sf.fileName));
    if (rel.startsWith("..") || !inScope(rel)) continue;
    // `inCatchTry`: directly inside the tryBlock of a try that HAS a catch, in the current function. A nested
    // function resets it (its own returns are its own business). The catch/finally blocks do NOT inherit it.
    const visit = (n, fn, inCatchTry) => {
      if (ts.isFunctionLike(n)) { fn = n; inCatchTry = false; }
      if (ts.isTryStatement(n)) {
        visit(n.tryBlock, fn, !!n.catchClause);
        if (n.catchClause) visit(n.catchClause, fn, false);
        if (n.finallyBlock) visit(n.finallyBlock, fn, false);
        return;
      }
      if (ts.isReturnStatement(n) && inCatchTry && n.expression && isAsync(fn)) {
        let e = n.expression;
        while (ts.isParenthesizedExpression(e)) e = e.expression;
        if (!ts.isAwaitExpression(e) && isThenable(checker, checker.getTypeAtLocation(e), excludeFastifyReply)) {
          hits.push({ file: rel, line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, text: n.getText().replace(/\s+/g, " ").slice(0, 120) });
        }
      }
      ts.forEachChild(n, (c) => visit(c, fn, inCatchTry));
    };
    visit(sf, null, false);
  }
  return hits;
}

export const ENFORCED_SCOPE = (rel) => /^src\/(?:gateway|mcp)\//.test(rel);
export const ALL_SRC_SCOPE = (rel) => rel.startsWith("src/");
