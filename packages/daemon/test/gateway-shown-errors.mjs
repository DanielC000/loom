// Card 0b2e8ad2: credentials out of every HTTP error answer (gateway/shown-errors.ts). Every row compares a bare
// app with the hooks against one without: an answer without a credential is byte-identical. Secrets are made up.
// Run after build: node test/gateway-shown-errors.mjs
import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { requireHermeticEnv } from "./_guard.mjs";
import { finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-gse-home-");
requireHermeticEnv();

const { maskErrorAnswers } = await import("../dist/gateway/shown-errors.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { Db } = await import("../dist/db.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const SECRET = "PLUMSECRET";
const URL_ = `https://bot:${SECRET}@example.invalid/x`;
const MASKED = "https://***@example.invalid/x";
/** Everything the hooks must not touch in a text without a credential. */
const PLAIN = "see `loom open`\r\n[loom:from-manager] 1b775f632 ?tokens=3  \r\n\t ";

class Refusal extends Error {
  constructor(message) { super(message); this.statusCode = 418; this.code = "E_REFUSED"; }
}

/** The routes, each answering with `text`. */
function routes(app) {
  const text = (req) => req.query.t === "plain" ? PLAIN : `said ${URL_}`;
  app.get("/throw", async (req) => { throw new Error(text(req)); });
  app.get("/throw-status", async (req) => { throw new Refusal(text(req)); });
  app.get("/throw-reply", async (req, reply) => { reply.code(409).header("x-kept", "1"); throw new Error(text(req)); });
  app.get("/throw-headers", async (req) => { throw Object.assign(new Error(text(req)), { statusCode: 429, headers: { "retry-after": "7" } }); });
  app.get("/throw-string", async (req) => { throw text(req); });
  app.get("/throw-object", async (req) => { throw { error: text(req), extra: 1 }; });
  app.get("/sent", async (req, reply) => reply.code(409).send({ error: text(req), holderSessionId: "s1" }));
  app.get("/fields", async (req, reply) => reply.code(500).send({ ok: false, reason: text(req), detail: text(req), message: text(req), warning: text(req), rows: 2 }));
  app.get("/ok", async () => ({ error: `said ${URL_}` }));
  app.get("/no-string", async () => { throw Object.assign(new Error("x"), { message: { a: 1 } }); });
  app.get("/array", async () => { throw Object.assign(new Error("x"), { message: [`said ${URL_}`, "and more"] }); });
  app.get("/huge", async () => { throw new Error(`${"a line\n".repeat(20_000)}rejected by ${URL_}`); });
  app.post("/schema", { schema: { body: { type: "object", required: ["a"], properties: { a: { type: "string" } } } } }, async () => ({}));
}

const bare = Fastify({ logger: false });
routes(bare);
const hooked = Fastify({ logger: false });
maskErrorAnswers(hooked);
routes(hooked);

const answer = async (app, request) => {
  const r = await app.inject(typeof request === "string" ? { method: "GET", url: request } : request);
  const headers = { ...r.headers };
  delete headers.date;
  return { status: r.statusCode, headers, body: r.body };
};
const both = async (request) => [await answer(bare, request), await answer(hooked, request)];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** `b` is `a` but for the credential, and for the length that follows from it. */
const onlyMasked = (a, b) => {
  const headers = (h) => ({ ...h, "content-length": undefined });
  return a.status === b.status && same(headers(a.headers), headers(b.headers)) && b.body === a.body.split(URL_).join(MASKED) && a.body.includes(SECRET);
};

for (const [row, path, status] of [
  ["G1 a thrown error", "/throw", 500],
  ["G1 an error with its own status and code", "/throw-status", 418],
  ["G1 a status set on the reply before the throw", "/throw-reply", 409],
  ["G1 an error with headers", "/throw-headers", 429],
  ["G1 a thrown string", "/throw-string", 500],
  ["G1 a thrown object", "/throw-object", 500],
  ["G2 an answer the route sends", "/sent", 409],
  ["G2 the other fields of words", "/fields", 500],
]) {
  const [a, b] = await both(path);
  check(`(${row}) status kept, only the credential gone (${b.status} ${b.body.slice(0, 90)})`, b.status === status && onlyMasked(a, b));
  const [c, d] = await both(`${path}?t=plain`);
  check(`(G3 ${path}) without a credential the answer is byte-identical`, same(c, d) && c.status === status);
}
{
  const [a, b] = await both({ method: "POST", url: "/schema", payload: {} });
  check("(G1) a validation error is Fastify's own", a.status === 400 && same(a, b));
  const [c, d] = await both({ method: "POST", url: "/schema", payload: "{", headers: { "content-type": "application/json" } });
  check("(G1) a body that is no JSON too", c.status === 400 && same(c, d));
  const [e, f] = await both("/ok");
  check("(G4) an answer that is no error is left alone", f.status === 200 && same(e, f));
  const [g, h] = await both("/no-string");
  check(`(G3) an error whose message is no string is left alone (${h.body})`, h.status === 500 && same(g, h));
  const [i, j] = await both("/array");
  check(`(G8) a message that is an array shows no credential (bare ${i.body}, hooked ${j.body})`, j.status === 500 && !j.body.includes(SECRET));
}
{
  const r = await answer(hooked, "/huge");
  const message = JSON.parse(r.body).message;
  check("(G5) a long message keeps its end, bounded and masked", message.length < 66_000 && message.endsWith(`rejected by ${MASKED}`) && message.startsWith("("));
}
{
  // (G6) the daemon's own server has the hooks: a route that sends the message of a thrown error itself.
  fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
  const db = new Db(path.join(process.env.LOOM_HOME, "gse.db"));
  const stub = {};
  const sessions = {
    confirmWorkerMergeUntilSettled: async () => { throw new Error(`merge said ${URL_}`); },
    mergeGateStatus: () => { throw new Error(`status said ${URL_}`); },
  };
  const app = await buildServer({ db, pty: stub, sessions, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, control: stub, usageStatus: stub });
  db.getSession = () => ({ id: "w", parentSessionId: "m" });
  const r = await app.inject({ method: "POST", url: "/api/sessions/w/merge" });
  check(`(G6) the gateway masks a route's own catch-all (${r.statusCode} ${r.body})`, r.statusCode === 400 && JSON.parse(r.body).error === `merge said ${MASKED}`);
  // (G7) a route that catches nothing: the error handler of the real server, not only of a bare app.
  const u = await app.inject({ method: "GET", url: "/api/projects/p/merge-gate/status" });
  check(`(G7) the gateway masks an uncaught throw (${u.statusCode} ${u.body})`, u.statusCode === 500 && JSON.parse(u.body).message === `status said ${MASKED}`);
  await app.close();
}

await finishAndExit(failures === 0 ? 0 : 1);
