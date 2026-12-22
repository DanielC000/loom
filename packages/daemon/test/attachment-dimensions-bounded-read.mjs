import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2da42e7f (site 6) — mcp/attachments.ts `cheapImageDimensions` opened the STORED attachment copy
// (`<LOOM_HOME>/attachments/<questionId>/<n>-<name>`, a file Loom just copied — not an asker-supplied path) with a
// bare `fs.openSync(path, "r")`: a FIFO planted/swapped at that path blocks the sync open (and so the event loop)
// forever. Now one non-blocking (O_NONBLOCK), non-following (O_NOFOLLOW), regular-only open on the vetted fd.
// Failure policy, kept: ANY refusal -> null (dimensions unknown; the attachment is still stored). The positive
// controls (a real PNG and JPEG header still yield dimensions, a >64 KiB PNG-headed file too) run on every OS; the
// FIFO scenarios (static, and a swap where the lstat is patched to report a regular file) run in a CHILD under a
// hard parent timeout with a main-thread ticker window around the call, POSIX-only (declared SKIP on win32).
// Run after build: node test/attachment-dimensions-bounded-read.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const MOD = pathToFileURL(path.resolve(path.dirname(HERE), "../dist/mcp/attachments.js")).href;
const POSIX = process.platform !== "win32";

function png(w, h, size = 33) {
  const b = Buffer.alloc(size);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  Buffer.from("IHDR", "ascii").copy(b, 12);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

if (process.argv[2] === "child") {
  const [, , , mode, root] = process.argv;
  const { cheapImageDimensions } = await import(MOD);
  const fifo = path.join(root, "a.png");
  execFileSync("mkfifo", [fifo]);
  if (mode === "swap") {
    fs.writeFileSync(path.join(root, "decoy.png"), png(8, 4));
    const realLstat = fs.lstatSync; // regular at lstat time; the FIFO is what the open actually meets
    fs.lstatSync = (p, ...rest) => (p === fifo ? realLstat(path.join(root, "decoy.png"), ...rest) : realLstat(p, ...rest));
  }
  const ticks = [performance.now()];
  const iv = setInterval(() => ticks.push(performance.now()), 5);
  const r = cheapImageDimensions(fifo, "image");
  await new Promise((res) => setTimeout(res, 40));
  clearInterval(iv);
  let gap = 0; for (let i = 1; i < ticks.length; i++) gap = Math.max(gap, ticks[i] - ticks[i - 1]);
  console.log(`RESULT ${JSON.stringify({ r, gap: Math.round(gap) })}`);
  process.exit(0);
}

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-adb-");
process.env.LOOM_HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();
const { cheapImageDimensions } = await import(MOD);

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  (${JSON.stringify(detail)})` : ""}`); if (!cond) failures++; };
const f = (n) => path.join(TMP, n);

// ---- controls: the probe still works (a check that cannot fail proves nothing) ----
fs.writeFileSync(f("ok.png"), png(8, 4));
check("control: a PNG's width/height still come from its header", JSON.stringify(cheapImageDimensions(f("ok.png"), "image")) === JSON.stringify({ width: 8, height: 4 }));
fs.writeFileSync(f("big.png"), png(1920, 1080, 200 * 1024));
check("control: a PNG-headed file larger than the 64 KiB probe still reads its dimensions (only the probe is read)", JSON.stringify(cheapImageDimensions(f("big.png"), "image")) === JSON.stringify({ width: 1920, height: 1080 }));
fs.writeFileSync(f("ok.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x06, 0x00, 0x09, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]));
check("control: a JPEG's dimensions still read", JSON.stringify(cheapImageDimensions(f("ok.jpg"), "image")) === JSON.stringify({ width: 9, height: 6 }));
check("a non-image kind -> null without opening anything", cheapImageDimensions(f("ok.png"), "text") === null);
check("absent -> null (the attachment is still stored)", cheapImageDimensions(f("nope.png"), "image") === null);
fs.mkdirSync(f("adir.png"));
check("a directory -> null", cheapImageDimensions(f("adir.png"), "image") === null);
let linkMade = true;
try { fs.symlinkSync(f("ok.png"), f("link.png"), "file"); } catch { linkMade = false; }
if (linkMade) check("a symlink is refused (never followed) -> null", cheapImageDimensions(f("link.png"), "image") === null);
else console.log("SKIP  symlink case: cannot create a file symlink here (an OS-privilege property)");

// ---- FIFO (POSIX only), in a child under a hard timeout ----
if (POSIX) {
  for (const mode of ["static", "swap"]) {
    const root = path.join(TMP, `child-${mode}`);
    fs.mkdirSync(root, { recursive: true });
    const r = spawnSync(process.execPath, [HERE, "child", mode, root], { encoding: "utf8", timeout: 30000, env: { ...process.env } });
    const res = /RESULT (.*)/.exec(r.stdout ?? "");
    const o = res ? JSON.parse(res[1]) : {};
    check(`FIFO (${mode}): the call RETURNS (pre-fix a bare openSync on a FIFO blocks forever and the child is killed)`, r.error === undefined && r.signal === null && r.status === 0, { signal: r.signal, status: r.status });
    check(`FIFO (${mode}): refused -> null`, o.r === null, o);
    check(`FIFO (${mode}): the call held the main thread for at most ${o.gap}ms`, typeof o.gap === "number" && o.gap < 3000);
  }
} else console.log("SKIP  FIFO cases: need mkfifo (POSIX only)");

finishAndExit(failures);
