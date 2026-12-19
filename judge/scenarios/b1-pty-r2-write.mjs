// B1 pty round 2: what the daemon writes into an engine's terminal (TS tests pty-submit-esc-c0-strip, pty-write-chunk-surrogate-boundary).
// The fake engine logs the prompt it parsed from the bracketed paste, so a leaked paste terminator or a split surrogate pair shows up as a different prompt.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const ESC = "\x1b";
const FULL_CHUNK = 1024;
const malicious = (tag) => `A${tag}${ESC}[201~ESCAPED\x07B\x00C\x0bD\x0cE\x1fF\u0080G\u009fH\tI`;
const clean = (tag) => `A${tag}[201~ESCAPEDBCDEFGH\tI`;
const RAW_CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

async function typed(c, id, text, needle = text.slice(0, 12)) {
  c.status("(setup) the text is typed into the session", await c.api.post(`/api/sessions/${id}/input`, { text }), 200);
  return waitFor(() => c.promptsOf(id).find((p) => p.includes(needle)), { what: "the typed text reached the engine as a turn", timeoutMs: 40000 });
}

export default [
  S("pty-text-reaches-the-engine-without-escape-and-control-bytes", "escape, other C0 and the C1 control characters are stripped from what the daemon types into an engine while tab survives, whether it comes from a human typing into the session, from a worker's report to its manager, or from an agent's startup prompt, so a paste terminator in the text arrives as plain text and ends nothing", ["POST /api/sessions/:id/input", "worker_report", "POST /api/agents/:id"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const human = await typed(c, sess.id, malicious("human"), "Ahuman");
    c.eq("a human's text arrives as one turn with the control characters gone and the tab kept", human, clean("human"));

    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const w = await c.worker(mgr);
    const wm = await w.mcp();
    c.eq("(setup) the worker reports blocked with a malicious needs text", (await wm.call("worker_report", { status: "blocked", summary: "blocked on a decision", needs: malicious("needs") })).data.reported, true);
    const report = await waitFor(() => c.promptsOf(mgr.sess.id).find((t) => t.includes("blocked on a decision")), { what: "the report reached the manager", timeoutMs: 40000 });
    c.check("the manager's report turn carries the needs text stripped, and the report's own tail follows it", report.includes(`needs: ${clean("needs")} | ctx:`), report.slice(-160));

    const agent = await c.agent(p.id);
    c.status("(setup) an agent whose startup prompt is malicious", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: malicious("kickoff") }), 200);
    const kicked = await c.session(agent.id);
    const kickoff = await waitFor(() => c.promptsOf(kicked.id)[0], { what: "the kickoff turn", timeoutMs: 40000 });
    c.eq("the kickoff turn is the startup prompt stripped the same way", kickoff, clean("kickoff"));
    c.eq("no turn the engine parsed holds an escape, C0 or C1 byte", [human, report, kickoff].map((t) => RAW_CONTROL.test(t.replace(/[\t\n\r]/g, ""))), [false, false, false]);
  }, { own: true }),

  S("pty-long-text-with-astral-characters-reaches-the-engine-intact-across-write-chunks", "text longer than one write chunk reaches the engine unchanged when an emoji, a surrogate pair, straddles a chunk boundary at the first, the eighth and the sixteenth boundary, when emoji are scattered across several boundaries, when the whole text is emoji, and when a joined emoji sequence is split between its code points, with no replacement character anywhere", ["POST /api/sessions/:id/input"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const EMOJI = "😀";
    const cases = {
      "off the boundary": `${"x".repeat(100)}${EMOJI}${"y".repeat(1500)}`,
      "at the first boundary": `${"a".repeat(FULL_CHUNK - 1)}${EMOJI}${"b".repeat(500)}`,
      "at the eighth boundary": `${"c".repeat(8 * FULL_CHUNK - 1)}${EMOJI}${"d".repeat(300)}`,
      "at the sixteenth boundary": `${"e".repeat(16 * FULL_CHUNK - 1)}${EMOJI}${"f".repeat(300)}`,
      "scattered over three boundaries": `${"g".repeat(FULL_CHUNK - 1)}${EMOJI}${"h".repeat(FULL_CHUNK - 3)}${EMOJI}${"i".repeat(FULL_CHUNK - 3)}${EMOJI}tail`,
      "all emoji behind one filler character, so every chunk boundary falls inside a pair": `z${EMOJI.repeat(1300)}`,
      "a joined sequence split between its code points": `${"j".repeat(FULL_CHUNK - 2)}👨\u200d👩\u200d👧${"k".repeat(200)}`,
    };
    for (const [name, text] of Object.entries(cases)) {
      const got = await typed(c, sess.id, text);
      c.check(`${name}: the turn is the text, with the same length and no replacement character`, got === text && !got.includes("\ufffd"), `${got.length} vs ${text.length}, U+FFFD at ${got.indexOf("\ufffd")}`);
    }
  }, { own: true }),
];
