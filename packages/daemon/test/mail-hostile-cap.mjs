import "./_guard.mjs";
// loom-mail (card dd0f334b) — the hostile HTML shapes at EXACTLY the 1 MiB cap, through htmlToText and through the whole
// parse path. Split out of mail-hostile-input.mjs because on the pre-fix code each of these runs for tens of seconds to
// minutes (parseMessage of a 1 MiB closer-prefix mail measured 84 s with zero event-loop ticks), so it cannot be part of a
// negative-control RED run. Synthetic data only; hermetic.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailhostilecap-home-");
requireHermeticEnv();

const msg = await import("../dist/mail/message.js");
const client = await import("../dist/mail/parse-client.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };
const MIB = 1024 * 1024;
const BUDGET_MS = 750;
async function timed(fn) { const t = performance.now(); const r = await fn(); return { ms: performance.now() - t, r }; }
const fill = (unit, tail) => unit.repeat(Math.floor((MIB - tail.length) / unit.length)) + tail;
const hdr = "Content-Type: text/html\r\nSubject: s\r\n\r\n";

const shapes = {
  "<head>×N + </head": fill("<head>", "</head"),
  "<style>×N + </style": fill("<style>", "</style"),
  "<script>×N + </script": fill("<script>", "</script"),
  "<title>×N + </title": fill("<title>", "</title"),
  "'<' flood": "<".repeat(MIB),
  "'<style ' flood (no '>')": fill("<style ", ""),
  "<head><style><script> interleaved + </script": fill("<head><style><script>", "</script"),
  "plain text": "x".repeat(MIB),
};
for (const [name, html] of Object.entries(shapes)) {
  check(`fixture '${name}' is exactly the 1 MiB cap (${html.length})`, html.length <= MIB && html.length > MIB - 64, html.length);
  const a = await timed(() => msg.htmlToText(html));
  check(`htmlToText(${name}) ${a.ms.toFixed(0)} ms`, a.ms < BUDGET_MS, a.ms);
  const raw = Buffer.from(hdr + html, "latin1");
  const b = await timed(() => msg.parseMessage(raw));
  check(`parseMessage(${name}) ${b.ms.toFixed(0)} ms`, b.ms < BUDGET_MS && b.r.subject === "s", b.ms);
  // the same through the worker-thread path every tool call uses, with the main thread kept ticking
  let ticks = 0; const iv = setInterval(() => { ticks++; }, 5);
  const c = await timed(() => client.parseMessageSafe(raw));
  clearInterval(iv);
  check(`parseMessageSafe(${name}) ${c.ms.toFixed(0)} ms, ${ticks} main-thread ticks, not flagged unreadable`, c.ms < BUDGET_MS * 2 && c.r.subject === "s" && !c.r.unreadable, { ms: c.ms, subj: c.r.subject });
}

await client.shutdownParseWorker();
await finishAndExit(failures === 0 ? 0 : 1);
