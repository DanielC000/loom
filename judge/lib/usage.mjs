import fs from "node:fs";
import path from "node:path";
import { waitFor } from "./client.mjs";

// The fake engine keeps its transcript under the daemon's sandbox home; the daemon reads it at every Stop to measure a session's context. A scenario writes
// the measurement itself: an assistant line carrying `usage` and a model, then types a marker so the engine's next turn ends and the daemon reads it.
const transcriptOf = (c, engineSessionId) => {
  const root = path.join(c.daemon.sandboxHome, ".claude", "projects");
  for (const dir of fs.readdirSync(root)) {
    const file = path.join(root, dir, `${engineSessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return null;
};

/** Makes the daemon measure `inputTokens` of context on a model for a live session; resolves with the session row once the daemon reports exactly those tokens.
 *  `midTurn` types no marker: the busy session is measured by the daemon's own sampler while its turn runs. */
export async function setContext(c, id, { inputTokens, model, midTurn = false }) {
  const row = await c.sessionRow(id);
  const file = transcriptOf(c, row.engineSessionId);
  if (!file) throw new Error(`no transcript of session ${id}`);
  const line = { type: "assistant", uuid: c.uniq("usage"), timestamp: new Date().toISOString(), sessionId: row.engineSessionId, message: { role: "assistant", model, content: [{ type: "text", text: "judge usage" }], usage: { input_tokens: inputTokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } };
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  if (!midTurn) c.status("(setup) a marker is typed so the engine's turn ends and the daemon reads the transcript", await c.api.post(`/api/sessions/${id}/input`, { text: c.uniq("USAGE").toUpperCase() }), 200);
  return waitFor(async () => { const r = await c.sessionRow(id); return r?.ctxInputTokens === inputTokens && r.model === model && r.busy === midTurn ? r : null; }, { what: `the daemon measuring ${inputTokens} tokens on ${id}`, timeoutMs: 40000 });
}

/** PLANTED: appends an assistant reply with `text` and a `usage` block to a live session's transcript, the last text the daemon reads at the engine's next Stop (no route writes the engine's reply). */
export function appendAssistantReply(c, id, engineSessionId, text) {
  const file = transcriptOf(c, engineSessionId);
  if (!file) throw new Error(`no transcript of session ${id}`);
  const line = { type: "assistant", uuid: c.uniq("reply"), timestamp: new Date().toISOString(), sessionId: engineSessionId, message: { role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 100, output_tokens: 10 } } };
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
}

/** Appends the engine's own "prompt is too long" rejection (a synthetic API-error assistant record) to a live session's transcript, stamped now: the shape the daemon's context watcher marks a busy session exhausted on. */
export function appendPromptTooLong(c, id, engineSessionId) {
  const file = transcriptOf(c, engineSessionId);
  if (!file) throw new Error(`no transcript of session ${id}`);
  const line = { type: "assistant", uuid: c.uniq("toolong"), timestamp: new Date().toISOString(), sessionId: engineSessionId, isApiErrorMessage: true, error: "invalid_request", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Prompt is too long" }] } };
  fs.appendFileSync(file, `${JSON.stringify(line)}
`);
}
