/**
 * Worker-thread entry: parses ONE attacker-controlled raw message per request, off the daemon's event loop. All
 * the parsing (postal-mime, the HTML stripper, header decoding) happens here so that no input, however hostile, can
 * stop the main thread; the client (parse-client.ts) enforces a wall-clock budget per message and terminates this
 * thread if it is exceeded.
 */
import { parentPort } from "node:worker_threads";
import { parseHeaders, parseMessage } from "./message.js";

if (!parentPort) throw new Error("parse-worker must be started as a worker thread");
const port = parentPort;

interface ParseRequest { id: number; op: "message" | "headers"; raw: Uint8Array; spinMs?: number }

port.on("message", async (req: ParseRequest) => {
  try {
    // Test seam ONLY (the test harness sets LOOM_TEST=1): burn CPU on this thread so a test can prove the budget
    // fires and that the main thread keeps running. Production never sends spinMs.
    if (typeof req.spinMs === "number" && process.env.LOOM_TEST === "1") {
      const end = Date.now() + req.spinMs;
      while (Date.now() < end) { /* busy */ }
    }
    const raw = Buffer.from(req.raw.buffer, req.raw.byteOffset, req.raw.byteLength);
    const result = req.op === "headers" ? await parseHeaders(raw) : await parseMessage(raw);
    port.postMessage({ id: req.id, ok: true, result });
  } catch {
    port.postMessage({ id: req.id, ok: false });
  }
});
