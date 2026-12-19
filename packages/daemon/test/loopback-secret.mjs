import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 9ccedbee (Code Review follow-up) — unit coverage for gateway/loopback-secret.ts itself, which had
// ZERO dedicated coverage at first review (the gateway-level test only ever injected a literal string).
// HERMETIC + NETWORK-FREE: pure fs against a scratch dir, no server, no DB. Covers:
//   (A) fresh create: mints a 64-hex-char (256-bit) secret, persists it, a second call re-reads the SAME
//       value (no silent rotation on every boot).
//   (B) MAJOR 1 FIX: an EMPTY file at secretPath (the exact one-command DoS — `: > path` / `touch path`)
//       is detected as corrupt and REGENERATED, not thrown — the daemon must never refuse to boot because
//       a trivially-creatable empty file exists (card 1c50ea7d: regenerated via an atomic temp+rename).
//   (C) two back-to-back calls against the same secretPath resolve to the SAME secret: the second reads
//       the first's valid key back (there is no EEXIST race branch any more; the home lock excludes a
//       second writer).
//   (E) card 1c50ea7d: strict shape, no link following, atomic write, win32 transient-rename retry.
//   (D) verifyLoopbackSecret: rejects undefined, "", a wrong-length value, and a right-length-but-wrong
//       value — accepts only the exact match — all constant-time-shaped (Buffer.from + timingSafeEqual,
//       confirmed structurally).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

const TMP = mkdtempManaged("loom-loopback-secret-");
process.env.LOOM_HOME = TMP;
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
requireHermeticEnv();

const { getOrCreateLoopbackSecret, verifyLoopbackSecret, __setRenameSyncForTest } = await import("../dist/gateway/loopback-secret.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// ===================== (A) fresh create + stable re-read =====================
const pathA = path.join(TMP, "a", "gateway-loopback.key");
const secretA1 = getOrCreateLoopbackSecret(pathA);
check("(A) fresh secret is 64 hex chars (256-bit)", /^[0-9a-f]{64}$/.test(secretA1));
check("(A) the file was actually written", fs.existsSync(pathA));
check("(A) file content matches the returned secret", fs.readFileSync(pathA, "utf8").trim() === secretA1);
const secretA2 = getOrCreateLoopbackSecret(pathA);
check("(A) a second call re-reads the SAME secret (no silent rotation)", secretA2 === secretA1);

// ===================== (B) MAJOR 1 FIX: empty file is corrupt, not fatal =====================
const pathB = path.join(TMP, "b", "gateway-loopback.key");
fs.mkdirSync(path.dirname(pathB), { recursive: true });
fs.writeFileSync(pathB, ""); // the exact `: > path` / `touch path` DoS shape
let threwOnEmpty = false;
let secretB;
try {
  secretB = getOrCreateLoopbackSecret(pathB);
} catch {
  threwOnEmpty = true;
}
check("(B) an EMPTY pre-existing file does NOT throw (pre-fix: EEXIST propagated out of main(), a boot-blocking DoS)", !threwOnEmpty);
check("(B) a valid secret was generated to REPLACE the empty file", typeof secretB === "string" && /^[0-9a-f]{64}$/.test(secretB));
check("(B) the file on disk now holds that same regenerated secret (not still empty)", fs.readFileSync(pathB, "utf8").trim() === secretB);
// A SECOND call after regeneration must be stable too (the healed file behaves like a normal one).
const secretB2 = getOrCreateLoopbackSecret(pathB);
check("(B) post-regeneration, a second call re-reads the SAME (now valid) secret", secretB2 === secretB);

// Whitespace-only is the same corruption class as empty (it fails the strict 64-lowercase-hex shape).
const pathB3 = path.join(TMP, "b3", "gateway-loopback.key");
fs.mkdirSync(path.dirname(pathB3), { recursive: true });
fs.writeFileSync(pathB3, "   \n");
let threwOnWhitespace = false;
try { getOrCreateLoopbackSecret(pathB3); } catch { threwOnWhitespace = true; }
check("(B) a whitespace-only file is ALSO treated as corrupt, not fatal", !threwOnWhitespace);

// ===================== (C) "concurrent" calls agree (the legitimate-race path) =====================
const pathC = path.join(TMP, "c", "gateway-loopback.key");
const secretC1 = getOrCreateLoopbackSecret(pathC); // first call creates it
const secretC2 = getOrCreateLoopbackSecret(pathC); // "second racer" — file already exists, legitimately
check("(C) two calls against the same secretPath agree on ONE secret (never two different ones)", secretC1 === secretC2);
check("(C) the on-disk file matches both", fs.readFileSync(pathC, "utf8").trim() === secretC1);

// ===================== (D) verifyLoopbackSecret edge cases =====================
const real = "a".repeat(64);
check("(D) rejects undefined", verifyLoopbackSecret(undefined, real) === false);
check("(D) rejects empty string", verifyLoopbackSecret("", real) === false);
check("(D) rejects a wrong-length value (shorter)", verifyLoopbackSecret("a".repeat(10), real) === false);
check("(D) rejects a wrong-length value (longer)", verifyLoopbackSecret("a".repeat(100), real) === false);
check("(D) rejects a right-length-but-wrong value", verifyLoopbackSecret("b".repeat(64), real) === false);
check("(D) accepts the exact match", verifyLoopbackSecret(real, real) === true);
{
  // Structural constant-time proof (mirrors gateway-token.mjs's own (B) pattern): the compiled
  // verifyLoopbackSecret body compares via Buffer + timingSafeEqual, never a raw `===` string compare.
  const secretPath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "dist", "gateway", "loopback-secret.js");
  const src = fs.readFileSync(secretPath, "utf8");
  check("(D) verifyLoopbackSecret uses timingSafeEqual (constant-time), not a raw string compare", /timingSafeEqual\(/.test(src));
}

// ===================== (E) card 1c50ea7d: atomic write, no link follow, strict shape =====================
const HEX64 = /^[0-9a-f]{64}$/;
const tmpLeft = (dir) => fs.readdirSync(dir).filter((n) => n.includes(".tmp-"));
const warns = [];
const origWarn = console.warn;
const quietly = (fn) => { warns.length = 0; console.warn = (...a) => warns.push(a.join(" ")); try { return fn(); } finally { console.warn = origWarn; } };
const mkcase = (name) => { const d = path.join(TMP, "e-" + name); fs.mkdirSync(d, { recursive: true }); return { d, key: path.join(d, "gateway-loopback.key") }; };
// Link creation may need a privilege on win32: skip ONLY when that privilege is missing.
const tryLink = (target, linkPath, type) => {
  try { fs.symlinkSync(target, linkPath, type); return true; }
  catch (e) { if (process.platform === "win32" && e.code === "EPERM") { console.log(`SKIP  link case (${type}) — no symlink privilege (${e.code})`); return false; } throw e; }
};

// (E1) malformed shapes are regenerated, never thrown, with a content-free warning
const BAD = {
  short: "abc123",
  trunc63: "a".repeat(63),
  long65: "a".repeat(65),
  upper: "A".repeat(64),
  nonhex: "g".repeat(64),
  oversized: "a".repeat(5000),
  validThenPaddedPastBound: "0123456789abcdef".repeat(4) + " ".repeat(300), // a valid key + trailing whitespace beyond the read bound is NOT adopted
  whitespaceOnly: "  \n",
  midWhitespace: "a".repeat(32) + "\n" + "a".repeat(32),
};
for (const [name, content] of Object.entries(BAD)) {
  const c = mkcase("bad-" + name);
  fs.writeFileSync(c.key, content);
  let got; let threw = false;
  try { got = quietly(() => getOrCreateLoopbackSecret(c.key)); } catch { threw = true; }
  check(`(E1:${name}) regenerated, not thrown`, !threw && HEX64.test(got ?? ""));
  check(`(E1:${name}) file now holds the new secret, regular file`, fs.readFileSync(c.key, "utf8") === got && fs.lstatSync(c.key).isFile());
  check(`(E1:${name}) one content-free warning`, warns.length === 1 && !warns.join("").includes(content.trim() || "\u0000") && !warns.join("").includes(got));
  check(`(E1:${name}) no temp left`, tmpLeft(c.d).length === 0);
}

// (E2) a valid key is untouched and byte-identical (incl. CRLF/LF trailing whitespace), no warning
for (const [name, tail] of [["plain", ""], ["lf", "\n"], ["crlf", "\r\n"]]) {
  const c = mkcase("ok-" + name);
  const k = "0123456789abcdef".repeat(4);
  fs.writeFileSync(c.key, k + tail);
  const before = fs.readFileSync(c.key);
  const mtimeBefore = fs.statSync(c.key).mtimeMs;
  const got = quietly(() => getOrCreateLoopbackSecret(c.key));
  check(`(E2:${name}) valid key returned`, got === k);
  check(`(E2:${name}) bytes identical, mtime unchanged, no warning, no temp`, Buffer.compare(before, fs.readFileSync(c.key)) === 0 && fs.statSync(c.key).mtimeMs === mtimeBefore && warns.length === 0 && tmpLeft(c.d).length === 0);
}

// (E3) fresh create: no warning, no temp, mode 0600 on POSIX
{
  const c = mkcase("fresh");
  const got = quietly(() => getOrCreateLoopbackSecret(c.key));
  check("(E3) fresh create: valid, no warning, no temp", HEX64.test(got) && warns.length === 0 && tmpLeft(c.d).length === 0);
  if (process.platform !== "win32") check("(E3) mode 0600 (POSIX)", (fs.statSync(c.key).mode & 0o777) === 0o600);
  else console.log("SKIP  (E3) mode 0600 — POSIX only");
  // a regenerated (replaced) key is 0600 too
  if (process.platform !== "win32") {
    const r = mkcase("regen-mode");
    fs.writeFileSync(r.key, "bad", { mode: 0o644 });
    quietly(() => getOrCreateLoopbackSecret(r.key));
    check("(E3) regenerated key is 0600 (POSIX)", (fs.statSync(r.key).mode & 0o777) === 0o600);
  }
}

// (E4) a link to an EMPTY file outside: the outside file is NOT written through; link replaced by a regular key
{
  const c = mkcase("link-empty");
  const outside = path.join(c.d, "outside.txt");
  fs.writeFileSync(outside, "");
  if (tryLink(outside, c.key, "file")) {
    const got = quietly(() => getOrCreateLoopbackSecret(c.key));
    check("(E4) outside target NOT written through (still empty)", fs.readFileSync(outside, "utf8") === "");
    check("(E4) key path is now a regular file holding the secret", fs.lstatSync(c.key).isFile() && !fs.lstatSync(c.key).isSymbolicLink() && fs.readFileSync(c.key, "utf8") === got && HEX64.test(got));
    check("(E4) warned once as (link), no temp", warns.length === 1 && warns[0].includes("(link)") && tmpLeft(c.d).length === 0);
  }
}

// (E5) a link to a VALID-looking key is not adopted
{
  const c = mkcase("link-valid");
  const outside = path.join(c.d, "outside.key");
  const planted = "ab".repeat(32);
  fs.writeFileSync(outside, planted);
  if (tryLink(outside, c.key, "file")) {
    const got = quietly(() => getOrCreateLoopbackSecret(c.key));
    check("(E5) planted key behind a link NOT adopted", got !== planted && HEX64.test(got));
    check("(E5) planted target untouched, warned as (link)", fs.readFileSync(outside, "utf8") === planted && warns.length === 1 && warns[0].includes("(link)"));
    check("(E5) key path now a regular file with the new secret", fs.lstatSync(c.key).isFile() && fs.readFileSync(c.key, "utf8") === got);
  }
}

// (E6) a dangling link is replaced too
{
  const c = mkcase("link-dangling");
  if (tryLink(path.join(c.d, "nowhere"), c.key, "file")) {
    const got = quietly(() => getOrCreateLoopbackSecret(c.key));
    check("(E6) dangling link replaced by a regular key, warned as (link)", HEX64.test(got) && fs.lstatSync(c.key).isFile() && warns.length === 1 && warns[0].includes("(link)"));
  }
}

// (E7) a junction (win32) / directory symlink at the key path: the LINK is removed, its target dir is not
{
  const c = mkcase("link-dir");
  const targetDir = path.join(c.d, "target-dir");
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, "keep.txt"), "keep");
  if (tryLink(targetDir, c.key, process.platform === "win32" ? "junction" : "dir")) {
    let got; let threw7 = null;
    try { got = quietly(() => getOrCreateLoopbackSecret(c.key)); } catch (e) { threw7 = e.code ?? String(e); }
    check(`(E7) dir link does not make boot throw (${threw7 ?? "ok"})`, threw7 === null);
    check("(E7) dir link replaced by a regular key file", HEX64.test(got ?? "") && fs.lstatSync(c.key).isFile());
    check("(E7) the link's target dir and its contents survive", fs.readFileSync(path.join(targetDir, "keep.txt"), "utf8") === "keep");
    check("(E7) no temp, warned as (link)", tmpLeft(c.d).length === 0 && warns.length === 1 && warns[0].includes("(link)"));
  }
}

// (E10) win32 transient rename: injected EPERM x N then success heals the key; persistent EPERM throws
// after the bound; the temp is cleaned up in both.
{
  const failN = (n, code) => { let calls = 0; return { fn: (a, b) => { calls++; if (calls <= n) { const e = new Error(code); e.code = code; throw e; } return fs.renameSync(a, b); }, calls: () => calls }; };
  const c = mkcase("transient-heal");
  fs.writeFileSync(c.key, "bad");
  const inj = failN(3, "EPERM");
  __setRenameSyncForTest(inj.fn);
  let got; let threw = null;
  try { got = quietly(() => getOrCreateLoopbackSecret(c.key)); } catch (e) { threw = e.code ?? String(e); } finally { __setRenameSyncForTest(); }
  check(`(E10) EPERM x3 then success heals the key (${threw ?? "ok"})`, threw === null && HEX64.test(got ?? "") && fs.readFileSync(c.key, "utf8") === got);
  check("(E10) it retried (4 rename attempts) and left no temp", inj.calls() === 4 && tmpLeft(c.d).length === 0);

  const p = mkcase("transient-persistent");
  fs.writeFileSync(p.key, "bad");
  const prev = process.env.LOOM_TRANSIENT_FS_RETRY_LIMIT;
  process.env.LOOM_TRANSIENT_FS_RETRY_LIMIT = "3";
  const inj2 = failN(1e9, "EPERM");
  __setRenameSyncForTest(inj2.fn);
  let threw2 = null;
  try { quietly(() => getOrCreateLoopbackSecret(p.key)); } catch (e) { threw2 = e.code ?? String(e); } finally { __setRenameSyncForTest(); if (prev === undefined) delete process.env.LOOM_TRANSIENT_FS_RETRY_LIMIT; else process.env.LOOM_TRANSIENT_FS_RETRY_LIMIT = prev; }
  check("(E10) a persistent EPERM throws after the bound (limit 3 => 4 attempts)", threw2 === "EPERM" && inj2.calls() === 4);
  check("(E10) the persistent failure leaves no temp and the old file untouched", tmpLeft(p.d).length === 0 && fs.readFileSync(p.key, "utf8") === "bad");

  const n = mkcase("nontransient");
  fs.writeFileSync(n.key, "bad");
  const inj3 = failN(1e9, "ENOSPC");
  __setRenameSyncForTest(inj3.fn);
  let threw3 = null;
  try { quietly(() => getOrCreateLoopbackSecret(n.key)); } catch (e) { threw3 = e.code ?? String(e); } finally { __setRenameSyncForTest(); }
  check("(E10) a non-transient error throws immediately (1 attempt)", threw3 === "ENOSPC" && inj3.calls() === 1 && tmpLeft(n.d).length === 0);
}

// (E8) THE one deliberate refusal: a REAL directory at the key path throws, and nothing is deleted
{
  const c = mkcase("real-dir");
  fs.mkdirSync(c.key);
  fs.writeFileSync(path.join(c.key, "precious.txt"), "precious");
  let threw = false;
  try { quietly(() => getOrCreateLoopbackSecret(c.key)); } catch { threw = true; }
  check("(E8) a real directory at the key path THROWS (the one deliberate refusal)", threw);
  check("(E8) the directory and its contents are untouched", fs.readFileSync(path.join(c.key, "precious.txt"), "utf8") === "precious");
  check("(E8) no temp left after the failed rename", tmpLeft(c.d).length === 0);
}

// (E9) a key that is regenerated at boot-after-boot is then stable
{
  const c = mkcase("stable");
  fs.writeFileSync(c.key, "NOT-A-KEY");
  const a = quietly(() => getOrCreateLoopbackSecret(c.key));
  const b = quietly(() => getOrCreateLoopbackSecret(c.key));
  check("(E9) after healing, the next boot reads the same key silently", a === b && warns.length === 0);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — getOrCreateLoopbackSecret mints a stable 256-bit secret, SELF-HEALS an empty/whitespace/malformed file or a link instead of throwing (the Major 1 boot-DoS fix) via an atomic temp+rename that never follows a link and retries a transient win32 rename (E cases), agrees with itself across repeated calls, and verifyLoopbackSecret constant-time-rejects undefined/empty/wrong-length/wrong-value while accepting only the exact match."
  : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
