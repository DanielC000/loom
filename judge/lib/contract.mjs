// Helpers for the contract-golden scenarios: call a tool and pin its whole response, dropping only the keys the call site names.
import { scrub } from "./golden.mjs";

/** Contract goldens of JSON responses keep values under token/version/pid-named keys (a task's `version` is contract); epoch numbers are still folded. */
export const RESPONSE = { volatileKeys: false };

/** Host-locale renderings of ISO timestamps that are pinned beside them; their text depends on the host's timezone and locale, so every pinned call drops them. */
export const LOCAL_TIME = ["nowLocal", "wakeAtLocal", "nextFireAtLocal"];

/** A list tool answers one JSON object per line as a single string; parse it into an array so numbers and ids inside it are normalised like any other value. */
const ndjson = (data) => {
  if (typeof data !== "string" || !data.includes("\n")) return data;
  const rows = data.split("\n").filter(Boolean);
  try { return rows.map((l) => JSON.parse(l)); } catch { return data; }
};

/** Call `tool` and pin `{ isError, data }` under `label`; returns the parsed data for the next step. */
export async function pinCall(c, mcp, label, tool, args = {}, { drop = [], settled = false } = {}) {
  const r = settled ? await mcp.callSettled(tool, args) : await mcp.call(tool, args);
  c.golden(label, scrub({ isError: r.isError, data: ndjson(r.data) }, [...LOCAL_TIME, ...drop]), RESPONSE);
  return r.data;
}

/** GET a REST route and pin `{ status, body }` under `label`. */
export async function pinGet(c, label, url, { drop = [] } = {}) {
  const r = await c.api.get(url);
  c.golden(label, scrub({ status: r.status, body: r.json ?? r.text }, [...LOCAL_TIME, ...drop]), RESPONSE);
  return r.json;
}

/** Send a REST request with any method and pin `{ status, body }` under `label`. */
export async function pinRoute(c, label, method, url, body, { auth = true, drop = [] } = {}) {
  const r = await c.api.req(method, url, body, { auth, headers: method === "GET" && auth ? { authorization: `Bearer ${c.daemon.token}` } : {} });
  c.golden(label, scrub({ status: r.status, body: r.json ?? r.text }, [...LOCAL_TIME, ...drop]), RESPONSE);
  return r.json;
}

/** On every platform: each named key is present on the value (or on every row of an array) with one of the kinds listed for it (`null`, `number`, `string`, `boolean`, `object`, `array`, joined by `|`). */
export function expectKeys(c, label, value, spec) {
  const kind = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  const bad = [];
  (Array.isArray(value) ? value : [value]).forEach((row, i) => {
    for (const [key, kinds] of Object.entries(spec)) {
      if (!row || typeof row !== "object" || !(key in row) || !kinds.split("|").includes(kind(row[key]))) bad.push(`row ${i} ${key}=${JSON.stringify(row?.[key])}`);
    }
  });
  c.check(`${label}: ${Object.keys(spec).join(", ")} present with the kinds ${Object.values(spec).join(", ")}`, bad.length === 0, bad.join("; "));
}
