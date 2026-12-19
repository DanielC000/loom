import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The static web server's `dotfiles:"ignore"` only inspects the LEXICAL request path, so a dotfile in the web dist
// is still served when it is reached through (1) a Windows 8.3 short name (`/ENV~1` -> `.env`) or (2) an in-dist
// symlink whose own name is not dot-leading. HERMETIC + CLAUDE-FREE (Db + buildServer via app.inject, TEMP dist).
// Each hostile case is DETECTED on the host (probe the path itself), never assumed; absent -> SKIP with a reason.
import fs from "node:fs";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { hermeticPort } from "./_hermetic-port.mjs";

const TMP = mkdtempManaged("loom-web-dot-");
process.env.LOOM_HOME = TMP;
process.env.LOOM_PORT = String(hermeticPort());
const sandboxHome = path.join(TMP, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
requireHermeticEnv();

const INDEX_HTML = "<!doctype html><html><body>SHELL</body></html>";
const SECRET = "SECRET_TOKEN=do-not-serve";
const DIST = path.join(TMP, "web-dist");
fs.mkdirSync(path.join(DIST, "assets"), { recursive: true });
fs.writeFileSync(path.join(DIST, "index.html"), INDEX_HTML);
fs.writeFileSync(path.join(DIST, "assets", "ok.js"), "export const ok=1;");
fs.writeFileSync(path.join(DIST, ".env"), SECRET);
fs.writeFileSync(path.join(DIST, "assets", ".hidden-long-name"), SECRET);
fs.mkdirSync(path.join(DIST, ".hiddendir"));
fs.writeFileSync(path.join(DIST, ".hiddendir", "inner.txt"), SECRET);

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const skip = (label, why) => console.log(`SKIP  ${label} — ${why}`);

// does `p` (a candidate hostile spelling inside DIST) really resolve to a dot-leading entry on this host?
const resolvesToDot = (p) => { try { return path.basename(fs.realpathSync.native(p)).startsWith(".") || fs.realpathSync.native(p).split(path.sep).some((s) => s.startsWith(".") && s.length > 1 && s !== ".."); } catch { return false; } };

// --- symlink fixtures (in-dist, non-dot names) ---
let linkFile = false, linkDir = false;
try { fs.symlinkSync(path.join(DIST, ".env"), path.join(DIST, "linkenv.txt"), "file"); linkFile = true; } catch (e) { skip("in-dist file symlink", `symlink creation failed (${e.code})`); }
try { fs.symlinkSync(path.join(DIST, ".hiddendir"), path.join(DIST, "linkdir"), "junction"); linkDir = true; } catch (e) { skip("in-dist dir link", `link creation failed (${e.code})`); }

// --- junction fixtures (no privilege needed): in-root non-dot link (must stay served) and an out-of-root link ---
const SECRET2 = "OUTSIDE_SECRET=not-in-dist";
const OUT = path.join(TMP, "outside");
fs.mkdirSync(OUT);
fs.writeFileSync(path.join(OUT, "x.txt"), SECRET2);
let linkIn = false, linkOut = false, linkIdxDir = false, linkIdxFile = false;
try { fs.symlinkSync(path.join(DIST, "assets"), path.join(DIST, "jassets"), "junction"); linkIn = true; } catch (e) { skip("in-root junction", `creation failed (${e.code})`); }
try { fs.symlinkSync(OUT, path.join(DIST, "out"), "junction"); linkOut = true; } catch (e) { skip("out-of-root junction", `creation failed (${e.code})`); }
// directory-index branch: `pub/` is a REAL non-dot dir whose index.html is a link to a dotfile / dot dir
fs.mkdirSync(path.join(DIST, "pub"));
try { fs.symlinkSync(path.join(DIST, ".hiddendir"), path.join(DIST, "pub", "index.html"), "junction"); linkIdxDir = true; } catch (e) { skip("pub/index.html junction", `creation failed (${e.code})`); }
fs.mkdirSync(path.join(DIST, "pub2"));
try { fs.symlinkSync(path.join(DIST, ".env"), path.join(DIST, "pub2", "index.html"), "file"); linkIdxFile = true; } catch (e) { skip("pub2/index.html file symlink", `creation failed (${e.code})`); }

process.env.LOOM_WEB_DIST = DIST;
const stub = {};
const db = new Db(path.join(TMP, "loom.db"));
const buildFor = async (dist, tag) => {
  process.env.LOOM_WEB_DIST = dist;
  const d = new Db(path.join(TMP, `loom-${tag}.db`));
  const a = await buildServer({ db: d, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
  return { app: a, close: async () => { try { await a.close(); } catch { /* ignore */ } d.close(); } };
};
const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
const served = async (url) => { const r = await app.inject({ method: "GET", url }); return { r, leaked: r.body.includes(SECRET) }; };
// Which guard branch decided a variant (the same decode the router hands the static handler: the decoded `/*` param).
const { decideStaticDotfile, realDistRoot } = await import("../dist/gateway/static-dotfile-guard.js");
const rootReal = realDistRoot(DIST);
const branchOf = async (url) => { try { const splat = decodeURIComponent(url.slice(1)); return (await decideStaticDotfile(rootReal, DIST, splat)).branch; } catch { return "malformed %-encoding: decided by the router/notFound path, the guard is not reached"; } };
const checkNoLeak = async (label, url) => {
  const { r, leaked } = await served(url);
  console.log(`      guard branch for ${url} -> ${await branchOf(url)} (http ${r.statusCode})`);
  check(label, !leaked);
};
try {
  // controls: the lexical dotfile refusal and normal serving still hold
  check("control: /assets/ok.js served", (await served("/assets/ok.js")).r.statusCode === 200);
  check("control: /.env not leaked", !(await served("/.env")).leaked);
  check("control: /assets/.hidden-long-name not leaked", !(await served("/assets/.hidden-long-name")).leaked);
  check("control: /.hiddendir/inner.txt not leaked", !(await served("/.hiddendir/inner.txt")).leaked);

  // (1) Windows 8.3 short names
  if (process.platform !== "win32") skip("8.3 short names", "not win32");
  else {
    const s1 = path.join(DIST, "ENV~1"), s2 = path.join(DIST, "assets", "HIDDEN~1");
    const d1 = resolvesToDot(s1), d2 = resolvesToDot(s2);
    if (!d1 && !d2) skip("8.3 short names", "volume has no 8.3 short names for the fixture (probe of ENV~1 / assets\\HIDDEN~1 resolved to nothing)");
    else {
      if (d1) await checkNoLeak("8.3: /ENV~1 does not leak .env", "/ENV~1");
      if (d1) await checkNoLeak("8.3: /env~1 (case) does not leak .env", "/env~1");
      if (d1) await checkNoLeak("8.3: /ENV~1. (trailing dot) does not leak .env", "/ENV~1.");
      if (d1) await checkNoLeak("8.3: /ENV~1%20 (trailing space) does not leak .env", "/ENV~1%20");
      if (d1) await checkNoLeak("8.3: /ENV~1::$DATA (ADS suffix) does not leak .env", "/ENV~1::$DATA");
      if (d1) await checkNoLeak("8.3: /ENV~1%3A%3A%24DATA (encoded ADS) does not leak .env", "/ENV~1%3A%3A%24DATA");
      if (d1) await checkNoLeak("8.3: /%45NV~1 (encoded letter) does not leak .env", "/%45NV~1");
      if (d1) await checkNoLeak("8.3: /ENV~1%5C (encoded backslash) does not leak .env", "/ENV~1%5C");
      if (d2) await checkNoLeak("8.3: /assets/HIDDEN~1 does not leak the dotfile", "/assets/HIDDEN~1");
      if (resolvesToDot(path.join(DIST, "HIDDEN~1"))) await checkNoLeak("8.3: /HIDDEN~1/inner.txt (dot dir) does not leak", "/HIDDEN~1/inner.txt");
      // a refused short-name request is indistinguishable from a lexical dotfile request (status + body)
      if (d1) {
        const lex = (await served("/.env")).r, sh = (await served("/ENV~1")).r;
        console.log(`      lexical /.env -> ${lex.statusCode} ${lex.headers["content-type"]} (${lex.body.length}b); /ENV~1 -> ${sh.statusCode} ${sh.headers["content-type"]} (${sh.body.length}b)`);
        check("8.3: refusal response == lexical dotfile response", lex.statusCode === sh.statusCode && lex.body === sh.body && lex.headers["content-type"] === sh.headers["content-type"]);
      }
    }
  }

  // (1b) encoding variants (any platform): double-encoded dot and a malformed %-sequence must not serve a dotfile
  await checkNoLeak("enc: /%252Eenv (double-encoded dot) does not leak", "/%252Eenv");
  await checkNoLeak("enc: /%2Eenv (single-encoded dot) does not leak", "/%2Eenv");
  await checkNoLeak("enc: /%E0 (malformed) does not leak", "/%E0");
  await checkNoLeak("enc: /assets/%E0/../../.env (malformed + traversal) does not leak", "/assets/%E0/../../.env");
  check("enc: /%E0 is not a 200", (await served("/%E0")).r.statusCode !== 200 || (await served("/%E0")).r.body === INDEX_HTML);

  // (2) in-dist links to dotfiles
  if (linkFile) check("symlink: /linkenv.txt -> .env does not leak", !(await served("/linkenv.txt")).leaked);
  if (linkDir) check("link: /linkdir/inner.txt -> .hiddendir does not leak", !(await served("/linkdir/inner.txt")).leaked);
  // (3) over-refusal + escapes-root, judged on real junctions
  if (linkIn) {
    const r = (await served("/jassets/ok.js")).r;
    check("junction: /jassets/ok.js (in-root, non-dot junction) is still served 200", r.statusCode === 200 && r.body.includes("ok=1"));
    console.log(`      guard branch for /jassets/ok.js -> ${await branchOf("/jassets/ok.js")}`);
  }
  if (linkOut) {
    const { r, leaked } = await served("/out/x.txt");
    console.log(`      guard branch for /out/x.txt -> ${await branchOf("/out/x.txt")} (http ${r.statusCode})`);
    check("junction: /out/x.txt (link to a dir OUTSIDE the dist) is not served", !r.body.includes(SECRET2) && !leaked);
    check("junction: /out/x.txt is decided by escapes-root", (await branchOf("/out/x.txt")) === "escapes-root");
  }
  // (4) directory-index branch: GET /pub/ whose index.html links to a dot target
  if (linkIdxDir) {
    const { r, leaked } = await served("/pub/");
    console.log(`      guard branch for /pub/ -> ${await branchOf("/pub/")} (http ${r.statusCode})`);
    check("index: GET /pub/ (index.html junction -> dot dir) does not leak", !leaked && !r.body.includes("inner"));
    check("index: /pub/ is decided by the directory-index branch", (await branchOf("/pub/")) === "index:dot-segment");
  }
  if (linkIdxFile) {
    const { r, leaked } = await served("/pub2/");
    console.log(`      guard branch for /pub2/ -> ${await branchOf("/pub2/")} (http ${r.statusCode})`);
    check("index: GET /pub2/ (index.html symlink -> .env) does not leak", !leaked);
    check("index: /pub2/ is decided by the directory-index branch", (await branchOf("/pub2/")) === "index:dot-segment");
  }
  // legit in-dist link to a non-dot file must keep working (no over-refusal)
  try {
    fs.symlinkSync(path.join(DIST, "assets", "ok.js"), path.join(DIST, "assets", "alias.js"), "file");
    check("control: in-dist link to a NON-dot file still served", (await served("/assets/alias.js")).r.statusCode === 200);
  } catch (e) { skip("non-dot link control", `symlink creation failed (${e.code})`); }
} finally {
  try { await app.close(); } catch { /* ignore */ }
  db.close();
}

// (5) SPA-fallback index guard: the ROOT index.html is itself a link to a dot target
for (const [kind, mk] of [["junction->dot dir", (p) => fs.symlinkSync(path.join(DIST, ".hiddendir"), p, "junction")], ["symlink->.env", (p) => fs.symlinkSync(path.join(DIST, ".env"), p, "file")]]) {
  const dist = fs.mkdtempSync(path.join(TMP, "spa-"));
  try { mk(path.join(dist, "index.html")); } catch (e) { skip(`SPA fallback with root index.html ${kind}`, `link creation failed (${e.code})`); continue; }
  const h = await buildFor(dist, "spa");
  try {
    const r = await h.app.inject({ method: "GET", url: "/board" });
    console.log(`      SPA fallback, root index.html ${kind}: GET /board -> http ${r.statusCode} ${r.headers["content-type"]}`);
    check(`SPA fallback: root index.html ${kind} is not served (404 JSON, no leak)`, r.statusCode === 404 && String(r.headers["content-type"] ?? "").includes("application/json") && !r.body.includes(SECRET) && !r.body.includes("inner"));
  } finally { await h.close(); }
}

// (6) boot robustness: realpath of the dist root throws -> the daemon still boots, static is refused (fail closed), /api answers
{
  const realNative = fs.realpathSync.native;
  fs.realpathSync.native = () => { const e = new Error("EPERM: simulated realpath.native failure"); e.code = "EPERM"; throw e; };
  let h;
  try { h = await buildFor(DIST, "norealpath"); } catch (e) { check(`boot: buildServer must not throw when realpath of the dist root fails (${e.message})`, false); }
  finally { fs.realpathSync.native = realNative; }
  if (h) {
    try {
      const a = await h.app.inject({ method: "GET", url: "/assets/ok.js" });
      const root = await h.app.inject({ method: "GET", url: "/" });
      const api = await h.app.inject({ method: "GET", url: "/api/projects" });
      check("boot: buildServer resolved despite a failing realpath", !!h.app);
      check("boot: static asset is refused (fail closed)", !a.body.includes("ok=1"));
      check("boot: the shell is refused too (404 JSON)", root.statusCode === 404 && !root.body.includes("SHELL"));
      check("boot: /api/projects still answers 200", api.statusCode === 200 && Array.isArray(api.json()));
    } finally { await h.close(); }
  }
}

// (7) dist root re-pointed after boot: judged against the cached OLD real root -> fails closed as escapes-root
{
  const A = path.join(TMP, "distA"), B = path.join(TMP, "distB"), L = path.join(TMP, "linkroot");
  for (const [d, mark] of [[A, "AAA-page"], [B, "BBB-page"]]) { fs.mkdirSync(d); fs.writeFileSync(path.join(d, "index.html"), `<html>${mark}</html>`); fs.writeFileSync(path.join(d, "page.txt"), mark); }
  let ok = true;
  try { fs.symlinkSync(A, L, "junction"); } catch (e) { ok = false; skip("re-pointed dist root", `junction creation failed (${e.code})`); }
  if (ok) {
    const h = await buildFor(L, "repoint");
    try {
      const before = await h.app.inject({ method: "GET", url: "/page.txt" });
      check("repoint: control — /page.txt served from the original root", before.statusCode === 200 && before.body === "AAA-page");
      fs.unlinkSync(L); fs.symlinkSync(B, L, "junction");
      const after = await h.app.inject({ method: "GET", url: "/page.txt" });
      console.log(`      re-pointed root: GET /page.txt -> http ${after.statusCode} branch ${(await decideStaticDotfile(realDistRoot(A), L, "page.txt")).branch}`);
      check("repoint: /page.txt from the re-pointed root is NOT served", !after.body.includes("BBB-page"));
      check("repoint: decided by escapes-root", (await decideStaticDotfile(realDistRoot(A), L, "page.txt")).branch === "escapes-root");
    } finally { await h.close(); }
  }
}
delete process.env.LOOM_WEB_DIST;
console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
