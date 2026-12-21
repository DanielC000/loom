import "./_guard.mjs";
// loom-mail (card dd0f334b) — attacker mail is parsed OFF the event loop with a per-message wall-clock budget: a parse that
// runs too long is terminated and returned as "(unreadable: parse timeout)" (per MESSAGE, never per call), the main thread
// keeps ticking the whole time, and the next message gets a fresh thread. A test seam busy-loops INSIDE the worker.
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailparseworker-home-");
requireHermeticEnv();

const client = await import("../dist/mail/parse-client.js");
const msg = await import("../dist/mail/message.js");
const { MailService } = await import("../dist/mail/access.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const raw = Buffer.from("From: Carol <carol@sender.example.test>\r\nTo: a@b.test\r\nSubject: hello worker\r\nX-Mozilla-Status: 0009\r\nContent-Type: text/plain\r\n\r\nplain body\r\n");

// ---- results match the in-process parser (the worker is transparent)
const direct = await msg.parseMessage(raw);
const viaWorker = await client.parseMessageSafe(raw);
check("parseMessageSafe returns exactly what parseMessage returns", JSON.stringify(viaWorker) === JSON.stringify(direct), viaWorker);
const hdrDirect = await msg.parseHeaders(raw);
const hdrWorker = await client.parseHeadersSafe(raw);
check("parseHeadersSafe returns exactly what parseHeaders returns (deleted flag included)", JSON.stringify(hdrWorker) === JSON.stringify(hdrDirect) && hdrWorker.deleted === true, hdrWorker);

// ---- a slow parse times out, the main thread keeps ticking, the failure is per message
let ticks = 0;
const iv = setInterval(() => { ticks++; }, 10);
const t0 = performance.now();
const slow = await client.parseMessageSafe(raw, { budgetMs: 300, spinMs: 5000 });
const dt = performance.now() - t0;
clearInterval(iv);
check(`a parse that spins for 5 s is cut at its 300 ms budget (returned in ${dt.toFixed(0)} ms)`, dt >= 250 && dt < 2000, dt);
check(`the MAIN thread kept running during the slow parse (${ticks} timer ticks at 10 ms; a blocked loop gives 0-1; >= 5 so a loaded host's coarse Windows timer does not fail it)`, ticks >= 5, ticks);
check("the timed-out message comes back as (unreadable: parse timeout), not an exception", slow.unreadable === true && slow.subject === "(unreadable: parse timeout)" && slow.bodyText === "" && slow.attachments.length === 0, slow);
check("a timed-out header parse is likewise unreadable", (await client.parseHeadersSafe(raw, { budgetMs: 300, spinMs: 5000 })).subject === "(unreadable: parse timeout)");

// ---- the failure was per message: the next message parses normally on a fresh thread
const after = await client.parseMessageSafe(raw);
check("the NEXT message parses fine after a timeout (fresh worker)", after.subject === "hello worker" && !after.unreadable, after.subject);

// ---- requests are serialised on ONE thread: two slow ones take two budgets, a good one queued behind them still succeeds
const t1 = performance.now();
const [a, b, c] = await Promise.all([
  client.parseMessageSafe(raw, { budgetMs: 250, spinMs: 5000 }),
  client.parseMessageSafe(raw, { budgetMs: 250, spinMs: 5000 }),
  client.parseMessageSafe(raw),
]);
check(`two concurrent slow parses each time out and a good one queued behind them still parses (${(performance.now() - t1).toFixed(0)} ms)`, a.unreadable && b.unreadable && c.subject === "hello worker", [a.subject, b.subject, c.subject]);

// ---- source pin: the service reaches the parsers ONLY through the worker client (a direct import would put them back on the main thread)
{
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/mail/access.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const fromMessage = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/message\.js"/g)].map((m) => m[1]).join(",");
  check("access.ts imports no raw parser from message.js", !/\bparseMessage\b|\bparseHeaders\b/.test(fromMessage), fromMessage);
  check("access.ts imports the worker client's safe parsers", /parseHeadersSafe[\s\S]*parseMessageSafe[\s\S]*from\s*"\.\/parse-client\.js"/.test(src));
  void MailService;
}

await client.shutdownParseWorker();
await finishAndExit(failures === 0 ? 0 : 1);
