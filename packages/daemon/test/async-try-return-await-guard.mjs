import "./_guard.mjs"; // prod-guard: arms the Db backstop (LOOM_TEST=1) — compile-only check, no Db/daemon used
// STANDING GUARD (card 23424734, from aa228981's Code Review): in src/gateway/** and src/mcp/**, an `async`
// function must not `return <promise>` (without `await`) inside the `try` of a try-WITH-catch — the rejection
// escapes the catch and a 409/404 mapping silently becomes a 500. Type-aware (TypeScript compiler API); the
// checker lives in _unawaited-promise-return.mjs. It reads real src TYPES, so it needs `@loom/shared` built.
//
// 0 real hits is the steady state, so a broken checker would pass vacuously. Controls (all must hold):
//   (1) RED: aa228981's pre-fix shape (f801777dc minus the `await`) is flagged, through the SAME function;
//   (2) POSITIVE on the real tree: with the FastifyReply exclusion OFF (a parameter) the real gateway/mcp tree
//       reports > 0 hits (every `return reply.send(..)`), proving types resolve against the real program;
//   (3) NEGATIVES: `return await`, a sync callee, try/finally-without-catch, a return inside the catch block and
//       a return inside a nested function are NOT flagged; FastifyReply is excluded by type identity.
// Run: node packages/daemon/test/async-try-return-await-guard.mjs (no dist needed; `@loom/shared` must be built)
import path from "node:path";
import { buildProgram, findUnawaitedPromiseReturns, ENFORCED_SCOPE, ALL_SRC_SCOPE, DAEMON_DIR } from "./_unawaited-promise-return.mjs";

let fails = 0;
const ok = (c, m) => { if (c) console.log("  ok  " + m); else { fails++; console.error("  FAIL " + m); } };

const FIXTURE_REL = "src/gateway/__fixture-unawaited.ts";
const fixtureAbs = path.join(DAEMON_DIR, FIXTURE_REL);
const FIXTURE = `
import type { FastifyReply } from "fastify";
declare const sessions: {
  startManagerWithPrefetch(id: string, o?: object): Promise<{ id: string }>;
  startPlatformLead(id: string): { id: string };
};
declare const reply: FastifyReply;
export async function preFix(id: string) {
  try {
    if (id === "m") return sessions.startManagerWithPrefetch(id, { spawnHumanAuthorized: true });
    return sessions.startPlatformLead(id);
  } catch (e) {
    return reply.code(409).send({ error: String(e) });
  }
}
export async function awaited(id: string) {
  try {
    return await sessions.startManagerWithPrefetch(id);
  } catch (e) {
    return reply.code(409).send({ error: String(e) });
  }
}
export async function syncCallee(id: string) {
  try { return sessions.startPlatformLead(id); } catch { return null; }
}
export async function noCatch(id: string) {
  try { return sessions.startManagerWithPrefetch(id); } finally { void 0; }
}
export async function inCatchBlock(id: string) {
  try { return await sessions.startPlatformLead(id); } catch { return sessions.startManagerWithPrefetch(id); }
}
export async function nestedFn(id: string) {
  try {
    const f = () => sessions.startManagerWithPrefetch(id);
    return f;
  } catch { return null; }
}
export async function replyExit() {
  try { return reply.code(201).send({}); } catch { return reply.code(500).send({}); }
}
`;

const t0 = Date.now();
const program = buildProgram({ [fixtureAbs]: FIXTURE });
console.log(`program built in ${Date.now() - t0}ms`);

const only = (hits) => hits.filter((h) => h.file === FIXTURE_REL);
const fixtureScope = (rel) => rel === FIXTURE_REL;

console.log("(1) RED — aa228981 pre-fix shape");
const red = only(findUnawaitedPromiseReturns(program, { inScope: fixtureScope }));
ok(red.length === 1, `exactly one fixture hit (got ${red.length}: ${red.map((h) => h.line + " " + h.text).join(" | ")})`);
ok(red[0] && /startManagerWithPrefetch/.test(red[0].text), "the hit is the un-awaited startManagerWithPrefetch return");

console.log("(3) NEGATIVES");
const lines = FIXTURE.split("\n");
for (const fn of ["awaited", "syncCallee", "noCatch", "inCatchBlock", "nestedFn", "replyExit"]) {
  const start = lines.findIndex((l) => l.startsWith(`export async function ${fn}(`)) + 1;
  const end = lines.findIndex((l, i) => i >= start && l === "}") + 1;
  ok(!red.some((h) => h.line >= start && h.line <= end), `${fn}: not flagged`);
}
const noExcl = only(findUnawaitedPromiseReturns(program, { inScope: fixtureScope, excludeFastifyReply: false }));
ok(noExcl.some((h) => /reply\.code\(201\)/.test(h.text)), "with the FastifyReply exclusion off, the fixture's `return reply…send()` IS flagged (exclusion is by type, and it bites)");
ok(!red.some((h) => /reply\.code\(201\)/.test(h.text)), "with it on, it is not");

console.log("(2) POSITIVE control on the real tree");
const real = findUnawaitedPromiseReturns(program, { inScope: (r) => ENFORCED_SCOPE(r) && r !== FIXTURE_REL, excludeFastifyReply: false });
ok(real.length > 0 && real.every((h) => /reply/.test(h.text)), `FastifyReply exclusion off: ${real.length} real-tree hits, all \`reply\` returns (non-zero proves types resolve)`);

console.log("ENFORCED — real src/gateway/** + src/mcp/**");
const enforced = findUnawaitedPromiseReturns(program, { inScope: (r) => ENFORCED_SCOPE(r) && r !== FIXTURE_REL });
for (const h of enforced) console.error(`  HIT ${h.file}:${h.line}: ${h.text}`);
ok(enforced.length === 0, `no un-awaited promise returned inside a try-with-catch in an async function (got ${enforced.length}); fix: \`return await <call>\``);

if (process.argv.includes("--report-all-src")) {
  const all = findUnawaitedPromiseReturns(program, { inScope: (r) => ALL_SRC_SCOPE(r) && r !== FIXTURE_REL });
  console.log(`REPORT-ONLY all of src/** (FastifyReply excluded): ${all.length} hit(s)`);
  for (const h of all) console.log(`  ${h.file}:${h.line}: ${h.text}`);
}

if (fails) { console.error(`\n${fails} FAILED`); process.exit(1); }
console.log("\nall ok");
