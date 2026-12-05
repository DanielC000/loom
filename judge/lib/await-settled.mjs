const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

/** Read-only `gate_status(opId)` until the op settles; the answer must be for that op. Never starts anything. */
export async function awaitSettled(orch, opId, { timeoutMs = 120000, pollMs = 500, sleep = sleepFor, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const st = (await orch.call("gate_status", { opId })).data;
    if (st == null || typeof st !== "object") throw new Error(`gate_status(${opId}) answered nothing usable: ${JSON.stringify(st)}`);
    if (st.opId !== undefined && st.opId !== opId) throw new Error(`gate_status(${opId}) answered for op ${st.opId}`);
    if (st.state === "settled") return st;
    if (!["queued", "running", "pending"].includes(st.state)) throw new Error(`op ${opId} is "${st.state}", not settled: ${JSON.stringify(st).slice(0, 300)}`);
    if (now() > deadline) throw new Error(`op ${opId} still "${st.state}" after ${timeoutMs}ms`);
    await sleep(pollMs);
  }
}
