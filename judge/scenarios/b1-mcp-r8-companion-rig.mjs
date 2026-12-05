// B1 MCP round 8: the companion rig reads its own engine's tool results when a second companion calls the same tool meanwhile (negative control for lib/companion.mjs's per-boot pid filter).
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("mcp-companion-rig-reads-each-companions-own-tool-result-while-another-companion-answers-the-same-tool-first", "two companions on one daemon each ask for their own my_context in the same period while the first one's engine is held in a long turn: the second one's answer lands first and names the second one, the first one's later answer names the first one, and the rig never hands one companion the other's result", ["my_context"], async (c) => {
    const A = await rig(c);
    const B = await rig(c);
    try {
      c.check("(setup) the two companions are different sessions on different engines", A.sid !== B.sid && c.bootOf(A.sid)?.pid !== c.bootOf(B.sid)?.pid, JSON.stringify([A.sid, B.sid]));
      A.say("FAKE:SLEEP 7000");
      await waitFor(() => c.eventsOfBoot(c.bootOf(A.sid)).some((e) => e.ev === "sleep-start"), { what: "the first companion's engine in its long turn" });
      const first = A.turn("my_context", {});
      const second = await B.turn("my_context", {});
      c.eq("(1) the second companion's answer names the second companion", second?.loomSessionId, B.sid);
      const firstAnswer = await first;
      c.eq("(2) the first companion's later answer names the first companion, not the one that answered before it", firstAnswer?.loomSessionId, A.sid);
      const resultAt = (R) => c.eventsOfBoot(c.bootOf(R.sid)).find((e) => e.ev === "mcp-result" && e.tool === "my_context")?.t;
      c.check("(3) the first companion's own engine produced its result after the second's", typeof resultAt(A) === "number" && typeof resultAt(B) === "number" && resultAt(A) > resultAt(B), JSON.stringify([resultAt(A), resultAt(B)]));
    } finally { await A.close(); await B.close(); }
  }),
];
