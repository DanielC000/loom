/**
 * Credentials out of every HTTP error answer, in one place. The routes send `e.message` themselves and an uncaught
 * throw is echoed by Fastify, so git's, a hook's or a remote's words reach the answer either way.
 *
 * These answers go to a page and to people, not into a prompt: they are MASKED only. An answer without a credential
 * is byte-identical, its status code, headers and shape with it.
 *
 * @decision 9a7fe016 — only mask here: neutralising or rewriting line breaks would change answers the page reads.
 */
import type { FastifyInstance } from "fastify";
import { maskedTail } from "../git/shown-text.js";

/** The fields of an error answer that hold words. Every other field is left as it is. */
const FIELDS = ["error", "message", "reason", "detail", "warning"] as const;

/** `body` itself when nothing in it is to be masked. */
function maskedFields(body: Record<string, unknown>): Record<string, unknown> {
  let copy: Record<string, unknown> | undefined;
  for (const field of FIELDS) {
    const value = body[field];
    if (typeof value !== "string") continue;
    const masked = maskedTail(value);
    if (masked !== value) (copy ??= { ...body })[field] = masked;
  }
  return copy ?? body;
}

/** `error` itself, or a copy of the same class and properties with its message masked. A message that is no string
 *  is judged as the text it is shown as, and replaced only when that holds a credential. */
function maskedError(error: Error): Error {
  const shown = String(error.message);
  const message = maskedTail(shown);
  if (message === shown) return error;
  const copy = Object.create(Object.getPrototypeOf(error), Object.getOwnPropertyDescriptors(error)) as Error;
  Object.defineProperty(copy, "message", { value: message, writable: true, configurable: true, enumerable: false });
  return copy;
}

const isBody = (payload: unknown): payload is Record<string, unknown> =>
  typeof payload === "object" && payload !== null && (Object.getPrototypeOf(payload) === Object.prototype || Object.getPrototypeOf(payload) === null);

/** Call before any route is registered: a route takes the handler and the hooks that stand when it is added. */
export function maskErrorAnswers(app: FastifyInstance): void {
  app.setErrorHandler((error: unknown, _request, reply) => {
    // Sent from inside the handler, an Error goes on to Fastify's own: status, headers, shape and log line are its.
    if (error instanceof Error) {
      reply.send(maskedError(error));
      return;
    }
    // Anything else would be sent as an ordinary answer with status 200: do here what Fastify's handler does.
    const thrown = (error ?? {}) as { status?: number; statusCode?: number; headers?: Record<string, string> };
    if (thrown.headers !== undefined) reply.headers(thrown.headers);
    const status = [thrown.status, thrown.statusCode, reply.statusCode].find((code) => code !== undefined && code >= 400);
    reply.code(status ?? 500).send(typeof error === "string" ? maskedTail(error) : error);
  });
  // The answers a route sends itself, and a thrown plain object, which only this masks. An Error sent by the handler
  // above does not pass here.
  app.addHook("preSerialization", (_request, reply, payload, done) => {
    done(null, reply.statusCode >= 400 && isBody(payload) ? maskedFields(payload) : payload);
  });
}
