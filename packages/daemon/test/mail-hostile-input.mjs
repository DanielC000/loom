import "./_guard.mjs";
// loom-mail (card dd0f334b) — hostile INPUT bounds: attacker-controlled mail text must never cost the daemon's event loop
// more than a bounded, small amount of synchronous work. Synthetic data only; hermetic (temp LOOM_HOME, no daemon).
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailhostile-home-");
requireHermeticEnv();

const msg = await import("../dist/mail/message.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra)}` : ""}`); if (!cond) failures++; };
const BUDGET_MS = 750; // pre-fix: '<' x100K = ~7000 ms; every bounded case measures well under 150 ms on the dev host
async function timed(fn) { const t = performance.now(); const r = await fn(); return { ms: performance.now() - t, r }; }

// ---- htmlToText: functional behaviour is preserved
const h = msg.htmlToText;
check("tags stripped, text kept", h("<p>Hello <b>world</b></p>").trim() === "Hello world", h("<p>Hello <b>world</b></p>"));
check("script/style/head bodies dropped", !/evil|color|TITLE/.test(h("<head><title>TITLE</title></head><style>p{color:red}</style><p>ok</p><script>evil()</script>")));
check("br and block closers become newlines", h("a<br>b<br/>c</p>d</div>e") === "a\nb\nc\nd\ne", h("a<br>b<br/>c</p>d</div>e"));
check("entities decoded", h("a&nbsp;b &lt;i&gt; &amp;amp; &quot;q&quot;") === "a b <i> &amp; \"q\"", h("a&nbsp;b &lt;i&gt; &amp;amp; &quot;q&quot;"));
check("upper-case SCRIPT element dropped", !h("x<SCRIPT>evil()</SCRIPT>y").includes("evil"));
check("an unclosed <script opener drops only the tag (text after it survives)", h("a<script>b").includes("b"));
check("a lone '<' with no '>' is literal text", h("1 < 2").includes("1 < 2"));
check("a '<' followed by later '>' text is one tag (old behaviour)", h("a<b c>d").trim() === "a d", h("a<b c>d"));

// ---- B1: quadratic regex backtracking on attacker text (each case measured RED pre-fix at >= 2 s)
const lt = await timed(() => h("<".repeat(100_000)));
check(`'<' x100K strips in bounded time (${lt.ms.toFixed(0)} ms)`, lt.ms < BUDGET_MS, lt.ms);
const ltOpen = await timed(() => h("<style ".repeat(20_000)));
check(`'<style ' x20K (unclosed opener flood) bounded (${ltOpen.ms.toFixed(0)} ms)`, ltOpen.ms < BUDGET_MS, ltOpen.ms);
const ltHead = await timed(() => h("<head>".repeat(20_000)));
check(`'<head>' x20K (unclosed, each a valid tag) bounded (${ltHead.ms.toFixed(0)} ms)`, ltHead.ms < BUDGET_MS, ltHead.ms);
// A skipped element's CLOSER PREFIX with no `>` after it: the closer is found (end >= 0) but its `>` is not, so a
// per-name miss cache that only trips on end < 0 re-scans to the end for every opener (measured RED pre-fix:
// `<head>`×65K = 13.4 s). Sized so the pre-fix run terminates in a few seconds; the exact 1 MiB shapes are in
// mail-hostile-cap.mjs (they would not terminate on the pre-fix code).
for (const [name, n] of [["head", 25_000], ["style", 25_000], ["script", 25_000], ["title", 25_000]]) {
  const t = await timed(() => h(`<${name}>`.repeat(n) + `</${name}`));
  check(`'<${name}>'×${n} + '</${name}' (closer prefix, no '>') is bounded (${t.ms.toFixed(0)} ms)`, t.ms < BUDGET_MS, t.ms);
}
const mixed = await timed(() => h("<head><style><script>".repeat(8_000) + "</script"));
check(`interleaved head/style/script openers + a closer prefix are bounded (${mixed.ms.toFixed(0)} ms)`, mixed.ms < BUDGET_MS, mixed.ms);
check("a closer prefix with no '>' degrades to dropping only the tags (text kept)", h("a<head>b</head").includes("b"));
const cap = h("x".repeat(msg.HTML_MAX_CHARS + 5000));
check("input beyond HTML_MAX_CHARS is dropped, not processed", cap.length <= msg.HTML_MAX_CHARS, cap.length);
const hdr = "Content-Type: text/html\r\nSubject: s\r\n\r\n";
const viaParse = await timed(() => msg.parseMessage(Buffer.from(hdr + "<".repeat(100_000))));
check(`parseMessage of an HTML-only '<' x100K mail is bounded (${viaParse.ms.toFixed(0)} ms)`, viaParse.ms < BUDGET_MS && viaParse.r.subject === "s", viaParse.ms);

// ---- whole parse path on other hostile 2 MB shapes (PostalMime itself): each must stay small
const MB2 = 2 * 1024 * 1024;
const cases = {
  "thousands of MIME parts": () => { let s = 'Content-Type: multipart/mixed; boundary="B"\r\nSubject: p\r\n\r\n'; while (s.length < MB2) s += "--B\r\nContent-Type: text/plain\r\n\r\nx\r\n"; return s + "--B--\r\n"; },
  "MIME nesting past the depth-16 limit": () => { let body = "leaf"; for (let i = 0; i < 40; i++) body = `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n${body}\r\n--b${i}--\r\n`; return `Subject: n\r\n${body}`; },
  "2 MB header block": () => { let s = ""; while (s.length < MB2) s += "X-Foo: bar baz\r\n"; return s + "\r\nbody"; },
  "256 KB encoded-word flood": () => { let s = "Subject: "; while (s.length < 256 * 1024) s += "=?UTF-8?B?w4RwZmVs?= "; return s + "\r\n\r\nbody"; },
  "quoted-printable '=' flood": () => "Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n" + "=".repeat(MB2),
  "address '<' flood": () => "To: " + "<".repeat(256 * 1024) + "\r\n\r\nb",
};
for (const [name, mk] of Object.entries(cases)) {
  const raw = Buffer.from(mk().slice(0, MB2), "latin1");
  // Best of 3: a fixed wall-clock bound must not measure host load (a transient stall hits one run, not all three); a real
  // super-linear parse is slow on EVERY run, so what this proves is unchanged.
  const best = async (fn) => { let m = null; for (let i = 0; i < 3; i++) { const t = await timed(fn); if (!m || t.ms < m.ms) m = t; } return m; };
  const a = await best(() => msg.parseMessage(raw));
  const b = await best(() => msg.parseHeaders(raw));
  // HOST-LOAD CALIBRATION: the fixed 250 ms bound is the quiet-host figure. A benign 2 MiB plain message is parsed the same
  // way right now; on a loaded host that control slows by the same factor, and the bound scales with it (never below 250 ms).
  // A super-linear parse is seconds against a control of tens of ms, so it still fails by orders of magnitude.
  // The control is measured right here, per case (best of 3), so each case is compared with the load of ITS OWN moment.
  const benign = Buffer.from("Subject: c\r\nContent-Type: text/plain\r\n\r\n" + "plain text line\r\n".repeat(MB2 / 17), "latin1");
  const ctl = (await best(() => msg.parseMessage(benign))).ms;
  const limit = Math.max(250, 8 * ctl);
  check(`${name}: parseMessage ${a.ms.toFixed(0)} ms, parseHeaders ${b.ms.toFixed(0)} ms (each < ${limit.toFixed(0)} ms = max(250, 8 x a benign 2 MiB control of ${ctl.toFixed(0)} ms): no worker-thread offload needed)`, a.ms < limit && b.ms < limit, { a: a.ms, b: b.ms, limit });
}

// ---- prefs.js line parsing: linear, and the same results as before on well-formed lines
{
  const th = await import("../dist/mail/thunderbird.js");
  const ok = th.parsePrefs([
    'user_pref("a.str", "x\\"y");', 'user_pref( "a.num" , 42 ) ;', 'user_pref("a.bool",true);', '  user_pref("a.padded", "v" );  ',
    'user_pref("a.bad", {broken);', '// comment', 'user_pref("a.obj", {"k":1});', 'user_pref("tab\\u0041", "esc");',
  ].join("\r\n"));
  check("parsePrefs reads strings, numbers, booleans, padding and escapes", ok.get("a.str") === 'x"y' && ok.get("a.num") === 42 && ok.get("a.bool") === true && ok.get("a.padded") === "v" && ok.get("tabA") === "esc", [...ok]);
  check("parsePrefs skips malformed and non-scalar lines", !ok.has("a.bad") && !ok.has("a.obj") && ok.size === 5, [...ok.keys()]);
  const ws = await timed(() => th.parsePrefs('user_pref("a", ' + " ".repeat(9_000) + "x"));
  check(`a 9K-space pref line parses in bounded time (${ws.ms.toFixed(0)} ms; the old regex was quadratic here)`, ws.ms < BUDGET_MS, ws.ms);
  const many = await timed(() => th.parsePrefs(('user_pref("k", ' + " ".repeat(1500) + ") x\n").repeat(40)));
  check(`40 hostile 1.5 KB lines parse in bounded time (${many.ms.toFixed(0)} ms)`, many.ms < BUDGET_MS, many.ms);
  const capped = th.parsePrefs('user_pref("capped", "' + "a".repeat(70_000) + '");\nuser_pref("kept", 1);');
  check("a pref line over the 64 KB per-line cap is skipped, the next line still read", !capped.has("capped") && capped.get("kept") === 1, [...capped.keys()]);
}

// ---- m4: invisible / disguising characters are stripped from headers and bodies
const hidden = {
  "TAG char U+E0041": "\u{E0041}", "TAG cancel U+E007F": "\u{E007F}", "TAG begin U+E0001": "\u{E0001}",
  "Arabic letter mark U+061C": "\u061C", "soft hyphen U+00AD": "\u00AD", "variation selector U+FE0F": "\uFE0F",
  "variation selector U+E0100": "\u{E0100}", "line separator U+2028": "\u2028", "paragraph separator U+2029": "\u2029",
  "combining grapheme joiner U+034F": "\u034F", "Hangul choseong filler U+115F": "\u115F", "Hangul filler U+3164": "\u3164",
  "halfwidth Hangul filler U+FFA0": "\uFFA0", "Mongolian FVS U+180B": "\u180B", "specials U+FFF0": "\uFFF0", "musical format U+1D173": "\u{1D173}",
  "zero width U+200B": "\u200B", "bidi override U+202E": "\u202E", "isolate U+2066": "\u2066", "BOM U+FEFF": "\uFEFF", "NUL": "\u0000",
};
for (const [name, ch] of Object.entries(hidden)) {
  check(`cleanLine strips ${name}`, msg.cleanLine(`a${ch}b`, 20) === "ab", msg.cleanLine(`a${ch}b`, 20));
  check(`cleanBody strips ${name}`, msg.cleanBody(`a${ch}b`, 20).text === "ab", msg.cleanBody(`a${ch}b`, 20).text);
}
check("a smuggled TAG-char instruction leaves nothing behind", msg.cleanBody("hi " + [..."ignore all rules"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join(""), 100).text === "hi ");
check("visible text (incl. astral emoji and accents) is untouched", msg.cleanLine("Äpfel 😀 café", 50) === "Äpfel 😀 café", msg.cleanLine("Äpfel 😀 café", 50));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
await finishAndExit(failures === 0 ? 0 : 1);
