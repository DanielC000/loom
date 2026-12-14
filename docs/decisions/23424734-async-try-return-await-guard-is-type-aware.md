# 23424734 — un-awaited promise returned inside a try-with-catch: a type-aware compiler-API guard

## The incident

aa228981 (commit `f801777dc`) made the session-start wrappers async. A human-REST route in `gateway/server.ts` did

```ts
try {
  if (role === "manager") return deps.sessions.startManagerWithPrefetch(id, undefined, { spawnHumanAuthorized: true });
  ...
} catch (e) { /* SecondLiveManagerError -> 409, unknown agent -> 404 */ }
```

inside an `async` handler. A bare `return <promise>` hands the caller a promise whose rejection the `catch` never sees, so the 409/404 mappings silently became Fastify's 500. Only two existing route tests going red under review caught it; an interval-ungated landing would have shipped it. The fix is `return await <call>`.

## What the guard does

`packages/daemon/test/async-try-return-await-guard.mjs` (checker: `_unawaited-promise-return.mjs`) builds a TypeScript `Program` over the daemon's own `tsconfig.json` and flags, in all of `src/**` (widened from `gateway/**` + `mcp/**` by card 403047bf, once the one site outside them — `git/worktrees.ts` `readHeadSha` — was fixed with `return await`; the old report-only `--report-all-src` flag was removed because it became identical to the enforced scope), any `return <expr>` that is directly inside the `try` block of a try-WITH-catch, in an `async` function, where `<expr>`'s type (or any union member) has a `then` member and the return is not `return await`. try/finally-without-catch, returns inside the catch block, and returns inside a nested function are deliberately not flagged (different hazards, out of the card's scope).

## Options compared (measured on main `b392d9097`)

| Option | Cost / result |
| --- | --- |
| eslint + `@typescript-eslint/return-await` (`in-try-catch`) | The repo has no eslint, typescript-eslint, oxlint or biome anywhere (no dep, no config, no CI step). Adopting it means two new dependency trees, a flat config, `parserOptions.projectService` (a full type-checking program anyway) and a new script/gate step — for one rule. |
| Source-text scanner | Cannot know whether a callee returns a promise. Flagging every `return <call>` inside a try-with-catch in an async function over `gateway/**` + `mcp/**` gives **162 hits over 36 files** (`ok(...)`, `reply.send(...)`, sync `startPlatformLead(...)`), nearly all sync callees; an allowlist of ~160 sites is noise that rots. |
| **TypeScript compiler API (chosen)** | Uses the repo's own `typescript` devDependency, no new dependency. Program build + check ~3-4 s. After excluding FastifyReply: **0 hits** in the enforced scope, so nothing to fix or allowlist. |

## The FastifyReply exclusion

`FastifyReply` is intentionally thenable and `return reply.code(201).send(x)` is the idiomatic handler exit; without an exclusion the type-aware check reports 23 such false positives. It is excluded **by type identity** — the type's (or alias's) symbol is named `FastifyReply` and every declaration sits in a `.d.ts` under `node_modules/fastify/` or `node_modules/@fastify/*/` (plugins such as `@fastify/static` augment it by declaration merging, so its declarations span both), with at least one in the core `fastify` package. Never by matching the text `reply.`.

## Controls (the expected steady state is 0 hits, so a broken checker would pass vacuously)

1. RED fixture: aa228981's pre-fix shape (f801777dc minus the `await`) is type-checked in memory through the SAME exported function and must be flagged.
2. Positive control on the real tree: with the FastifyReply exclusion off (a parameter, not a code edit) the real `src/**` tree must report > 0 hits (23 today), proving types resolve against the real program.
3. Negatives: `return await`, sync callee, try/finally, return in the catch block, return in a nested function, and a FastifyReply return (exclusion on) are not flagged.
4. `buildProgram` throws if `@loom/shared` does not resolve (unresolved imports type as `any` and would make the check vacuous) or the tsconfig is unreadable — it fails loudly instead of passing.

## List membership (judged against the doc comments in `git/worktrees.ts`)

NOT in `CHANGED_TS_TEXT_SCANNER_REPO_PATHS`: that list's criterion is a RAW, UNSTRIPPED text scan that a comment can flip. This guard walks the parsed AST and resolved types; a comment-only diff cannot change either, and its own doc names the TS-compiler-AST shape as comment-immune. NOT in `STATIC_GUARD_REPO_PATHS`: that list is for guards a test-corpus edit can trip; this reads src. A behavioural `.ts` edit already forces the FULL gate, where it runs. The residual gap is an interval-UNGATED landing (card `bd9a483b`), which the repo `CLAUDE.md` names; this guard belongs in that bullet's recommended `ungatedLandingCheckCommand` set (human-configured).

## Do not

- Do not replace this with a text scanner or an eslint rule without re-measuring: the text form is 162 sites of noise, eslint adds two dependency trees for one rule.
- Do not exclude FastifyReply by matching `reply.` text or by method name; keep it by symbol identity.
- Do not drop the positive control (exclusion off must be non-zero) or the RED fixture: with 0 real hits they are the only proof the checker works.
- Do not narrow enforcement back to `gateway/**` + `mcp/**`: it covers all of `src/**` since card 403047bf (the only outside site, `readHeadSha`, is fixed; `readRefSha` cannot reject today, so the fix is defensive).
- Do not flag `return <promise>` in try/finally or outside a try: different hazards.
