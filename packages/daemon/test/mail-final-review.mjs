import "./_guard.mjs";
// loom-mail (card dd0f334b) — the final engine review round: ancestor-swap containment (maildir + mbox), the dev (tsx) worker
// path + worker failure logging, per-message list deadline, refused foreign cursors, long-name cursors.
// FIXTURE profile only (see _mail-fixture.mjs); nothing reads a real Thunderbird profile. Hermetic: temp LOOM_HOME.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtempManaged, useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";
useOwnLoomHome("mailfinal-home-");
requireHermeticEnv();
process.env.LOOM_TEST = "1";
// A generous per-message parse budget for everything that is NOT about the budget (worker start-up can take seconds on a
// loaded host and would turn a row into "(unreadable: parse timeout)"); section 3 narrows it on purpose and restores this.
const GENEROUS_PARSE_BUDGET_MS = "30000";
process.env.LOOM_TEST_MAIL_PARSE_BUDGET_MS = GENEROUS_PARSE_BUDGET_MS;

const { buildMailFixture, mboxMessage } = await import("./_mail-fixture.mjs");
const { MailService, MailRefusal } = await import("../dist/mail/access.js");
const store = await import("../dist/mail/store.js");
const client = await import("../dist/mail/parse-client.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`); if (!cond) failures++; };

const root = mkdtempManaged("mailfinal-fx-");
const fx = buildMailFixture(root);
const { imap, maildir } = fx.ids;
const service = new MailService({ findProfileDir: async () => fx.profileDir });
const allow = (...refs) => ({ folders: refs.map(([account, p]) => ({ account, path: p })) });
const stripFrom = (m) => m.replace(/^From [^\n]*\n/, "");
console.log(`NOTE  ancestor-swap containment branch under test: ${process.platform === "linux" ? "/proc/self/fd (handle's own path)" : "post-open realpath re-resolve (no handle->path API on this platform)"}`);
const rmLink =(p) => { try { fs.rmdirSync(p); } catch { try { fs.unlinkSync(p); } catch { /* gone */ } } };

// ---- 1. ANCESTOR swap: a directory above the file is replaced by a junction between the containment realpath and the open.
{
  const realRealpath = fsp.realpath;
  let armed = null; // { match: string, swap: () => void }
  fsp.realpath = async (p, ...rest) => {
    const out = await realRealpath(p, ...rest);
    if (armed && String(p).endsWith(armed.match)) { const a = armed; armed = null; a.swap(); }
    return out;
  };
  try {
    // maildir
    const outside = path.join(root, "outside-maildir");
    fs.mkdirSync(outside, { recursive: true });
    const name = "1700000500.M5.host";
    fs.writeFileSync(path.join(outside, name), stripFrom(mboxMessage({ subject: "OUTSIDE-MAILDIR-SENTINEL", body: "outside" })));
    const folder = path.join(fx.dirs.mdDir, "Swap");
    for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
    fs.writeFileSync(path.join(folder, "cur", name), stripFrom(mboxMessage({ subject: "INSIDE-MAILDIR", body: "inside" })));
    const id = "cur." + Buffer.from(name).toString("base64url");
    const control = await store.readMaildirMessage(folder, id, 100000);
    check("1 maildir control: with no swap the inside message reads", !!control && control.raw.toString().includes("INSIDE-MAILDIR"));
    let junction = true;
    armed = { match: name, swap: () => {
      fs.renameSync(path.join(folder, "cur"), path.join(folder, "cur.bak"));
      try { fs.symlinkSync(outside, path.join(folder, "cur"), "junction"); } catch { junction = false; }
    } };
    const hit = await store.readMaildirMessage(folder, id, 100000);
    armed = null;
    if (!junction) console.log("NOTE  cannot create a junction here; maildir ancestor-swap check skipped");
    else check("1 maildir: cur/ swapped for a junction to an outside dir between the realpath and the open -> the outside file is NOT returned", hit === null || !hit.raw.toString().includes("OUTSIDE-MAILDIR-SENTINEL"), hit && hit.raw.toString().slice(0, 80));
    rmLink(path.join(folder, "cur"));

    // mbox: INBOX.sbd (an ancestor of Receipts) swapped for a junction to a dir holding a same-named single-link file
    const outsideMbox = path.join(root, "outside-mbox");
    fs.mkdirSync(outsideMbox, { recursive: true });
    fs.writeFileSync(path.join(outsideMbox, "Receipts"), mboxMessage({ subject: "OUTSIDE-MBOX-SENTINEL", body: "outside" }));
    const access = allow([imap, "INBOX/Receipts"]);
    const before = await service.list(access, imap, "INBOX/Receipts", 5, undefined);
    check("1 mbox control: with no swap Receipts lists its two messages", before.messages.length === 2 && !JSON.stringify(before).includes("OUTSIDE-MBOX-SENTINEL"), before.messages.length);
    const sbd = path.join(fx.dirs.imapDir, "INBOX.sbd");
    let junction2 = true;
    armed = { match: `${path.sep}Receipts`, swap: () => {
      fs.renameSync(sbd, `${sbd}.bak`);
      try { fs.symlinkSync(outsideMbox, sbd, "junction"); } catch { junction2 = false; }
    } };
    let out; try { out = await service.list(access, imap, "INBOX/Receipts", 5, undefined); } catch (e) { out = { error: String(e) }; }
    armed = null;
    rmLink(sbd);
    if (fs.existsSync(`${sbd}.bak`)) fs.renameSync(`${sbd}.bak`, sbd);
    if (!junction2) console.log("NOTE  cannot create a junction here; mbox ancestor-swap check skipped");
    else check("1 mbox: INBOX.sbd swapped for a junction between resolveFolder's realpath and the open -> the outside mbox is NOT listed", !JSON.stringify(out).includes("OUTSIDE-MBOX-SENTINEL"), out);
  } finally {
    fsp.realpath = realRealpath;
  }
}

// ---- 2. dev (tsx) worker path + worker failure logging
{
  const url = (p) => pathToFileURL(p).href;
  const resolve = typeof client.resolveParseWorkerEntry === "function" ? client.resolveParseWorkerEntry : () => ({ target: "", options: {} });
  const compiled = resolve(url(path.resolve("src-dist-sim", "parse-client.js")));
  check("2 resolver: from a compiled .js module the worker entry is the .js sibling file", compiled.target instanceof URL && compiled.target.pathname.endsWith("/parse-worker.js") && !compiled.options.eval, String(compiled.target));
  const src = resolve(url(path.resolve("src-sim", "parse-client.ts")));
  check("2 resolver: from a .ts source module it is a tsx bootstrap that imports the .ts sibling (no .js sibling exists under tsx watch)", typeof src.target === "string" && src.options.eval === true && src.target.includes("parse-worker.ts") && src.target.includes("register"), src.target);
  check("2 the parse thread has resource limits", compiled.options.resourceLimits?.maxOldGenerationSizeMb === 256 && client.WORKER_RESOURCE_LIMITS?.maxOldGenerationSizeMb === 256);

  // REAL run of the dev path: the TypeScript source under the tsx loader (what `pnpm daemon` runs).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const srcClient = pathToFileURL(path.join(here, "..", "src", "mail", "parse-client.ts")).href;
  const probe = path.join(root, "tsx-probe.mts");
  fs.writeFileSync(probe, `import { parseHeadersSafe, shutdownParseWorker } from ${JSON.stringify(srcClient)};\nconsole.log(JSON.stringify(await parseHeadersSafe(Buffer.from("Subject: tsx-ok\\r\\n\\r\\nx"))));\nawait shutdownParseWorker();\n`);
  let line = "";
  try {
    line = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), probe], { env: hermeticSpawnEnv({ loomHome: process.env.LOOM_HOME, extra: { LOOM_TEST: "1", LOOM_TEST_MAIL_PARSE_BUDGET_MS: GENEROUS_PARSE_BUDGET_MS } }), encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) { line = `ERR ${String(e.stderr ?? e.message).slice(0, 300)}`; }
  check("2 under the tsx loader (the dev daemon) a header parse goes through the worker and returns the real subject", /"subject":"tsx-ok"/.test(line), line);

  // failure logging: a worker that cannot start / dies mid-request -> a content-free log line + a per-message unreadable result, no throw
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(" ")); };
  try {
    await client.shutdownParseWorker(); // a live worker would be reused; the override applies to the NEXT spawn
    process.env.LOOM_TEST_MAIL_PARSE_WORKER = path.join(root, "no-such-worker.mjs");
    const access = allow([imap, "INBOX"]);
    let r, threw = null;
    try { r = await service.list(access, imap, "INBOX", 3, undefined); } catch (e) { threw = e; }
    check("2 a worker that cannot start never throws from list; every row is an unreadable placeholder", !threw && r.messages.length === 3 && r.messages.every((m) => m.unreadable === true), String(threw ?? JSON.stringify(r.messages[0])));
    check("2 ... and logs a content-free `[mail] parse worker error` line", warns.some((w) => /^\[mail\] parse worker error/.test(w)), warns);
    check("2 ... whose text carries no mail content or path", warns.every((w) => !/Message number|SENTINEL|example\.test|alice|\\|\//.test(w)), warns);
    warns.length = 0;
    const dying = path.join(root, "dying-worker.mjs");
    fs.writeFileSync(dying, `import { parentPort } from "node:worker_threads";\nparentPort.on("message", () => process.exit(3));\n`);
    await client.shutdownParseWorker();
    process.env.LOOM_TEST_MAIL_PARSE_WORKER = dying;
    const h = await client.parseHeadersSafe(Buffer.from("Subject: x\r\n\r\n"));
    check("2 a worker that exits mid-request yields an unreadable result and logs `exited-mid-request`", h.unreadable === true && warns.some((w) => /parse worker exited-mid-request/.test(w)), { h: h.subject, warns });
  } finally {
    console.warn = realWarn;
    delete process.env.LOOM_TEST_MAIL_PARSE_WORKER;
    await client.shutdownParseWorker();
  }
  const ok = await client.parseHeadersSafe(Buffer.from("Subject: recovered\r\n\r\n"));
  check("2 the next request after a failed worker starts a fresh, working thread", ok.subject === "recovered", ok.subject);
}

// ---- 3. list checks the deadline PER MESSAGE: one call returns within ~deadline + one budget, and resumes with no gap or repeat
{
  const access = allow([imap, "INBOX"]);
  const all = []; { let c; let g = 0; do { const r = await service.list(access, imap, "INBOX", 50, c); all.push(...r.messages.map((m) => m.id)); c = r.nextCursor ?? undefined; } while (c && g++ < 50); }
  process.env.LOOM_TEST_MAIL_PARSE_SPIN_MS = "800";
  process.env.LOOM_TEST_MAIL_PARSE_BUDGET_MS = "250";
  let first, dt;
  try {
    const t0 = performance.now();
    first = await service.list(access, imap, "INBOX", 25, undefined);
    dt = performance.now() - t0;
  } finally {
    delete process.env.LOOM_TEST_MAIL_PARSE_SPIN_MS;
    process.env.LOOM_TEST_MAIL_PARSE_BUDGET_MS = GENEROUS_PARSE_BUDGET_MS;
    await client.shutdownParseWorker();
  }
  check(`3 25 messages that each burn their whole 250 ms budget: one list call returns in ${dt.toFixed(0)} ms (deadline 4000 + one budget + slack), not 25 budgets`, dt < 5800, dt);
  check("3 ... with a partial page and a continuing cursor", first.messages.length >= 1 && first.messages.length < 25 && typeof first.nextCursor === "string", { n: first.messages.length, c: first.nextCursor });
  const rest = []; { let c = first.nextCursor ?? undefined; let g = 0; while (c && g++ < 50) { const r = await service.list(access, imap, "INBOX", 50, c); rest.push(...r.messages.map((m) => m.id)); c = r.nextCursor ?? undefined; } }
  const joined = [...first.messages.map((m) => m.id), ...rest];
  check("3 resuming from the cut cursor reaches every message with no gap and no repeat", joined.join() === all.join(), { joined: joined.length, all: all.length });
}

// ---- 4. a malformed or foreign cursor is REFUSED, never an empty-and-complete page
{
  const refuses = async (label, acct, folder, cursor) => {
    let e = null, r = null; try { r = await service.list(allow([acct, folder]), acct, folder, 5, cursor); } catch (x) { e = x; }
    check(label, e instanceof MailRefusal && /cursor is not valid/.test(e.message) && r === null, e ? e.message : r);
  };
  await refuses("4 an old positional cursor (\"5\") on a maildir folder is refused", maildir, "INBOX", "5");
  await refuses("4 an mbox-shaped cursor with a colon on a maildir folder is refused", maildir, "INBOX", "1234:99");
  await refuses("4 a maildir cursor on an mbox folder is refused", imap, "INBOX", "m.cur." + Buffer.from("x").toString("base64url"));
  await refuses("4 garbage on an mbox folder is refused", imap, "INBOX", "!!not-a-cursor!!");
  await refuses("4 garbage on a maildir folder is refused", maildir, "INBOX", "m.cur.***");
  let searchErr = null; try { await service.search(allow([maildir, "INBOX"]), maildir, "INBOX", { subject: "x" }, 5, "5"); } catch (x) { searchErr = x; }
  check("4 search refuses a foreign cursor the same way", searchErr instanceof MailRefusal && /cursor is not valid/.test(searchErr.message), searchErr?.message);
  let storeErr = null; try { await store.scanMaildir(fx.dirs.mdDir + path.sep + "INBOX", "5", store.newBudget(), 5); } catch (x) { storeErr = x; }
  check("4 scanMaildir itself throws MailCursorError", typeof store.MailCursorError === "function" && storeErr instanceof store.MailCursorError, String(storeErr));
  const good = await service.list(allow([maildir, "INBOX"]), maildir, "INBOX", 1, undefined);
  const next = await service.list(allow([maildir, "INBOX"]), maildir, "INBOX", 1, good.nextCursor);
  check("4 a cursor the store issued still pages (not over-refused)", good.messages.length === 1 && next.messages.length === 1 && next.messages[0].id !== good.messages[0].id);
}

// ---- 5. a long non-ASCII maildir name's cursor fits the (now measured) cap and pages
{
  const folder = path.join(fx.dirs.mdDir, "Long");
  for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
  // NTFS allows 255 UTF-16 units (200 chars = 600 UTF-8 bytes -> a cursor over the old 400 cap); ext4 allows 255 BYTES (75 chars = 225 bytes), so there the cursor stays under 400 and only the in-range + paging checks apply.
  const LONG_CHARS = process.platform === "win32" ? 200 : 75;
  const long = (n) => `${n}.` + "日".repeat(LONG_CHARS) + ".host";
  for (const n of ["1700000601", "1700000602"]) fs.writeFileSync(path.join(folder, "cur", long(n)), stripFrom(mboxMessage({ subject: `Long ${n}`, body: "b" })));
  const access = allow([maildir, "Long"]);
  const a = await service.list(access, maildir, "Long", 1, undefined);
  check(`5 the cursor after a ${LONG_CHARS}-char non-ASCII name is ${a.nextCursor?.length} chars: ${process.platform === "win32" ? "over the old 400 cap, " : ""}within MAIL_CURSOR_MAX (${store.MAIL_CURSOR_MAX})`, typeof a.nextCursor === "string" && (process.platform !== "win32" || a.nextCursor.length > 400) && a.nextCursor.length <= store.MAIL_CURSOR_MAX, a.nextCursor?.length);
  const b = await service.list(access, maildir, "Long", 1, a.nextCursor);
  check("5 ... and it pages to the second message, then ends", a.messages.length === 1 && b.messages.length === 1 && a.messages[0].id !== b.messages[0].id && b.nextCursor === null, { b: b.messages.length, c: b.nextCursor });
  const worst = "m.cur." + Buffer.from("日".repeat(255), "utf8").toString("base64url");
  check("5 the worst-case name (255 three-byte chars) still yields a cursor within MAIL_CURSOR_MAX", worst.length <= store.MAIL_CURSOR_MAX, worst.length);
}

// ---- 6. MailService level: the maildir FOLDER (and an .sbd ABOVE it) swapped for a junction to an outside maildir between
// resolveFolder's realpath and the store's later work. ONE swap, no re-swap: list, search and read must return NOTHING from
// the outside dir — no body, and no outside file NAMES either.
{
  const realRealpath = fsp.realpath;
  let armed = null;
  fsp.realpath = async (p, ...rest) => {
    const out = await realRealpath(p, ...rest);
    if (armed && String(p).endsWith(armed.match)) { const a = armed; armed = null; a.swap(); }
    return out;
  };
  const name = "1700000700.M7.host";
  const leakName = "1700000799.LEAKNAME.host";
  const mk = (rootDir, label) => {
    for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(rootDir, s), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "cur", name), stripFrom(mboxMessage({ subject: `INSIDE-${label}`, body: "inside body" })));
  };
  const mkOutside = (label) => {
    const o = path.join(root, `outside-${label}`);
    for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(o, s), { recursive: true });
    fs.writeFileSync(path.join(o, "cur", name), stripFrom(mboxMessage({ subject: "OUTSIDE-SENTINEL", body: "outside body OUTSIDE-SENTINEL" })));
    fs.writeFileSync(path.join(o, "cur", leakName), stripFrom(mboxMessage({ subject: "OUTSIDE-SENTINEL leak", body: "x" })));
    return o;
  };
  const id = "cur." + Buffer.from(name).toString("base64url");
  const ops = {
    list: (acc, f) => service.list(allow([maildir, f]), maildir, f, 20, undefined),
    search: (acc, f) => service.search(allow([maildir, f]), maildir, f, { subject: "-" }, 20, undefined), // matches BOTH the inside and the outside subject, so a leak would show
    read: (acc, f) => service.read(allow([maildir, f]), maildir, f, id, 5000),
  };
  try {
    for (const kind of ["folder", "sbd-ancestor"]) {
      for (const [opName, op] of Object.entries(ops)) {
        const label = `${kind}-${opName}`;
        const outside = mkOutside(label);
        let folderPath, swapTarget, swapMatch, innerMaildir;
        if (kind === "folder") {
          folderPath = `Sw${label}`; swapTarget = path.join(fx.dirs.mdDir, folderPath); swapMatch = `${path.sep}${folderPath}`; innerMaildir = swapTarget;
        } else {
          // Parent (a maildir) with Parent.sbd/Child (a maildir): swap the .sbd directory ABOVE the resolved folder
          const parent = path.join(fx.dirs.mdDir, `Pa${label}`);
          for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(parent, s), { recursive: true });
          folderPath = `Pa${label}/Ch`; swapTarget = `${parent}.sbd`; swapMatch = `${path.sep}Ch`; innerMaildir = path.join(swapTarget, "Ch");
        }
        mk(innerMaildir, label);
        if (kind === "sbd-ancestor") { fs.mkdirSync(path.join(outside, "Ch"), { recursive: true }); fs.renameSync(path.join(outside, "cur"), path.join(outside, "Ch", "cur")); fs.renameSync(path.join(outside, "new"), path.join(outside, "Ch", "new")); fs.renameSync(path.join(outside, "tmp"), path.join(outside, "Ch", "tmp")); }
        const control = JSON.stringify(await op(null, folderPath).catch((e) => ({ error: String(e) })));
        check(`6 ${label} control: with no swap the inside message is served`, control.includes(`INSIDE-${label}`) || (opName === "read" && control.includes("inside body")), control.slice(0, 200));
        let junction = true;
        armed = { match: swapMatch, swap: () => {
          fs.renameSync(swapTarget, `${swapTarget}.bak`);
          try { fs.symlinkSync(outside, swapTarget, "junction"); } catch { junction = false; }
        } };
        let res; try { res = JSON.stringify(await op(null, folderPath)); } catch (e) { res = `REFUSED ${String(e.message ?? e)}`; }
        armed = null;
        rmLink(swapTarget);
        if (fs.existsSync(`${swapTarget}.bak`)) fs.renameSync(`${swapTarget}.bak`, swapTarget);
        if (!junction) { console.log(`NOTE  cannot create a junction here; 6 ${label} skipped`); continue; }
        check(`6 ${label}: one swap of the ${kind} between the realpath and the work -> nothing from the outside dir (no body, no file names)`, !/OUTSIDE-SENTINEL|LEAKNAME|outside body/.test(res), res.slice(0, 300));
      }
    }
  } finally {
    fsp.realpath = realRealpath;
  }
}

// ---- 7. the worker-failure log line is throttled: a worker that cannot start fails every message, not every message logs
{
  client.resetWorkerLogThrottle?.();
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(" ")); };
  try {
    await client.shutdownParseWorker();
    process.env.LOOM_TEST_MAIL_PARSE_WORKER = path.join(root, "no-such-worker-2.mjs");
    // DIAGNOSIS of a flake seen once under load ("10 messages ... :: 9"): every message here respawns the (failing) worker, so
    // 10 rows cost 10 spawn attempts; list checks the shared 4 s wall deadline per message, and on a loaded host the 10th
    // row was cut off (9 rows + a continuing cursor) — the per-message deadline working as designed, not a lost row. This
    // check is about "every row is unreadable and the log is throttled", so it gets a deadline no load can reach.
    process.env.LOOM_TEST_MAIL_WALL_MS = "120000";
    const r = await service.list(allow([imap, "INBOX"]), imap, "INBOX", 10, undefined);
    check("7 10 messages that all fail to parse are all unreadable rows", r.messages.length === 10 && r.messages.every((m) => m.unreadable === true), r.messages.length);
    check("7 ... but the worker failure is logged once, not once per message", warns.filter((w) => /parse worker error/.test(w)).length === 1, warns);
  } finally {
    console.warn = realWarn;
    delete process.env.LOOM_TEST_MAIL_WALL_MS;
    delete process.env.LOOM_TEST_MAIL_PARSE_WORKER;
    await client.shutdownParseWorker();
  }
}

// ---- 8. ONE swap of a SUB (`cur` or `new`) of the resolved folder for a junction to an arbitrary, NON-maildir directory.
// `dir` (the folder) never changes, so the folder anchor alone passes; the names/sizes of the OUTSIDE directory must still
// not come back — not as ids, not as (unreadable) rows, not as a scannedCount.
{
  const realRealpath = fsp.realpath;
  let armed = null;
  fsp.realpath = async (p, ...rest) => {
    const out = await realRealpath(p, ...rest);
    if (armed && String(p).endsWith(armed.match)) { const a = armed; armed = null; a.swap(); }
    return out;
  };
  const b64Of = (s) => Buffer.from(s).toString("base64url");
  try {
    const plain = path.join(root, "outside-plain");
    fs.mkdirSync(plain, { recursive: true });
    for (let i = 1; i <= 4; i++) fs.writeFileSync(path.join(plain, `secret-name-${i}.txt`), "z".repeat(4097));
    for (const sub of ["cur", "new"]) {
      for (const opName of ["list", "search"]) {
        const label = `sub-${sub}-${opName}`;
        const folderPath = `Sw8${sub}${opName}`;
        const folder = path.join(fx.dirs.mdDir, folderPath);
        for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
        fs.writeFileSync(path.join(folder, "cur", "1700000801.M1.host"), stripFrom(mboxMessage({ subject: `INSIDE-${label}`, body: "b" })));
        fs.writeFileSync(path.join(folder, "new", "1700000802.M2.host"), stripFrom(mboxMessage({ subject: `INSIDE-new-${label}`, body: "b" })));
        const access = allow([maildir, folderPath]);
        const run = () => (opName === "list" ? service.list(access, maildir, folderPath, 20, undefined) : service.search(access, maildir, folderPath, { subject: "-" }, 20, undefined));
        const control = JSON.stringify(await run());
        check(`8 ${label} control: with no swap both inside messages are served`, control.includes(`INSIDE-${label}`) && control.includes(`INSIDE-new-${label}`), control.slice(0, 160));
        const target = path.join(folder, sub);
        let junction = true;
        armed = { match: `${path.sep}${folderPath}${path.sep}${sub}`, swap: () => {
          fs.renameSync(target, `${target}.bak`);
          try { fs.symlinkSync(plain, target, "junction"); } catch { junction = false; }
        } };
        let res; try { res = JSON.stringify(await run()); } catch (e) { res = `REFUSED ${String(e.message ?? e)}`; }
        const fired = armed === null;
        armed = null;
        rmLink(target);
        if (fs.existsSync(`${target}.bak`)) fs.renameSync(`${target}.bak`, target);
        if (!junction) { console.log(`NOTE  cannot create a junction here; 8 ${label} skipped`); continue; }
        check(`8 ${label}: the realpath hook fired (the swap really happened mid-call)`, fired);
        check(`8 ${label}: ${sub}/ swapped for a junction to a plain directory between its realpath and its readdir -> none of that directory's names or sizes come back`, !res.includes("secret-name") && !res.includes(b64Of("secret-name-").slice(0, 16)) && !res.includes('"size":4097') && !/"scannedCount":[1-9]/.test(res.replace(/"scannedCount":[0-2],/, "")), res.slice(0, 300));
      }
    }
  } finally {
    fsp.realpath = realRealpath;
  }
}

// ---- 9. listFolders: a planted `X.sbd` junction/symlink is not recursed into (a static plant, no race)
{
  const outside = path.join(root, "outside-sbd");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "OutsideFolderName"), mboxMessage({ subject: "x" }));
  const link = path.join(fx.dirs.imapDir, "Secret.sbd");
  let ok = true;
  try { fs.symlinkSync(outside, link, "junction"); } catch { ok = false; }
  const th = await import("../dist/mail/thunderbird.js");
  const acct = (await th.listAccounts(fx.profileDir)).find((a) => a.id === imap);
  const names = (await th.listFolders(acct)).map((f) => f.path);
  if (ok) {
    check("9 a planted Secret.sbd junction is not recursed into (no outside folder names listed)", !names.some((n) => n.includes("OutsideFolderName")), names);
    check("9 control: a real INBOX.sbd directory is still recursed into", names.includes("INBOX/Receipts"), names);
    rmLink(link);
  } else console.log("NOTE  cannot create a junction here; 9 skipped");
  // the MAILDIR branch of listFolders (its own recursion site)
  const outsideMd = path.join(root, "outside-sbd-md");
  for (const s of ["cur", "new"]) fs.mkdirSync(path.join(outsideMd, "OutsideMdFolder", s), { recursive: true });
  const mdLink = path.join(fx.dirs.mdDir, "INBOX.sbd");
  let okMd = true;
  try { fs.symlinkSync(outsideMd, mdLink, "junction"); } catch { okMd = false; }
  const mdAcct = (await th.listAccounts(fx.profileDir)).find((a) => a.id === maildir);
  const mdNames = (await th.listFolders(mdAcct)).map((f) => f.path);
  if (okMd) {
    check("9 maildir branch: a planted INBOX.sbd junction is not recursed into (no outside folder names listed)", !mdNames.some((n) => n.includes("OutsideMdFolder")), mdNames);
    check("9 maildir branch control: the real maildir folders are still listed", mdNames.includes("INBOX") && mdNames.includes("Private"), mdNames);
    rmLink(mdLink);
  } else console.log("NOTE  cannot create a junction here; 9 maildir branch skipped");
}

// ---- 10. STORE level, each guard on its OWN: (a) `cur` swapped AFTER the listing finished (the closing re-verify is the only
// guard), (b) a second batch served from the memoised listing after a swap BETWEEN batches (same only guard), (c) a swap
// during the readdir must stop BEFORE any per-message stat goes through the swapped sub (the post-readdir check). The outside
// directory holds SAME-NAMED files of a distinctive size, so a size leak from a per-message lstat is visible.
{
  const realRealpath = fsp.realpath;
  const realLstat = fsp.lstat;
  let hook = null; // { test(p) -> bool, left: n, swap }
  fsp.realpath = async (p, ...rest) => {
    const out = await realRealpath(p, ...rest);
    if (hook && hook.test(String(p)) && --hook.left === 0) { const h = hook; hook = null; h.swap(); }
    return out;
  };
  let statThroughSwapped = 0;
  let countLstat = null;
  fsp.lstat = (p, ...rest) => { if (countLstat && String(p).startsWith(countLstat)) statThroughSwapped++; return realLstat.call(fsp, p, ...rest); };
  const SZ = 5555;
  const mkFolder = (label, n) => {
    const folder = path.join(fx.dirs.mdDir, `S10${label}`);
    for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
    const outside = path.join(root, `outside-s10-${label}`);
    fs.mkdirSync(outside, { recursive: true });
    for (let i = 0; i < n; i++) {
      const nm = `17000${String(2000 + i)}.M${i}.host`;
      fs.writeFileSync(path.join(folder, "cur", nm), stripFrom(mboxMessage({ subject: `in ${i}`, body: "b" })));
      fs.writeFileSync(path.join(outside, nm), "z".repeat(SZ));
    }
    return { folder: fs.realpathSync(folder), outside };
  };
  const swapSub = (folder, outside) => { const t = path.join(folder, "cur"); fs.renameSync(t, `${t}.bak`); fs.symlinkSync(outside, t, "junction"); };
  const restoreSub = (folder) => { const t = path.join(folder, "cur"); rmLink(t); if (fs.existsSync(`${t}.bak`)) fs.renameSync(`${t}.bak`, t); };
  const leaked = (r) => r.messages.some((m) => m.size === SZ);
  try {
    // (a) swap after the listing finished: the 2nd realpath of the FOLDER path (1st = scanMaildir's own anchor) is listMaildir's closing anchor; the 3rd would be scanMaildir's closing anchor, AFTER the per-message lstats
    {
      const { folder, outside } = mkFolder("a", 5);
      const ctl = await store.scanMaildir(folder, null, store.newBudget(), 10);
      check("10a control: with no swap the scan returns the inside sizes", ctl.messages.length === 5 && !leaked(ctl), ctl.messages.map((m) => m.size));
      let fired = false;
      hook = { test: (p) => p === folder, left: 2, swap: () => { fired = true; swapSub(folder, outside); } };
      let res, err = null; try { res = await store.scanMaildir(folder, null, store.newBudget(), 10); } catch (e) { err = e; }
      hook = null; restoreSub(folder);
      check("10a the realpath hook fired after the listing was complete", fired);
      check("10a cur/ swapped AFTER the listing finished -> the per-message lstat's outside sizes are not returned (the call is refused)", err instanceof store.MailFolderChangedError && !(res && leaked(res)), { err: String(err), res: res && res.messages.map((m) => m.size) });
    }
    // (b) memoised second batch: batch 1 fills the listing memo; the swap lands on batch 2's own anchor check
    {
      const { folder, outside } = mkFolder("b", 30);
      const budget = store.newBudget();
      const first = await store.scanMaildir(folder, null, budget, 25);
      check("10b control: batch 1 (fills the listing memo) returns 25 inside messages", first.messages.length === 25 && !leaked(first) && first.nextCursor !== null, first.messages.length);
      let fired = false;
      hook = { test: (p) => p === folder, left: 1, swap: () => { fired = true; swapSub(folder, outside); } };
      let res, err = null; try { res = await store.scanMaildir(folder, first.nextCursor, budget, 25); } catch (e) { err = e; }
      hook = null; restoreSub(folder);
      check("10b the realpath hook fired between the batches", fired);
      check("10b cur/ swapped BETWEEN two batches (listing served from the memo) -> batch 2 returns no outside sizes (refused)", err instanceof store.MailFolderChangedError && !(res && leaked(res)), { err: String(err), res: res && res.messages.map((m) => m.size) });
    }
    // (c) swap during the readdir: nothing may stat THROUGH the swapped sub (the post-readdir check fails the call early)
    {
      const { folder, outside } = mkFolder("c", 5);
      let fired = false;
      hook = { test: (p) => p === path.join(folder, "cur"), left: 1, swap: () => { fired = true; swapSub(folder, outside); } };
      countLstat = path.join(folder, "cur") + path.sep;
      statThroughSwapped = 0;
      let err = null; try { await store.scanMaildir(folder, null, store.newBudget(), 10); } catch (e) { err = e; }
      countLstat = null; hook = null; restoreSub(folder);
      check("10c the realpath hook fired on cur/ before its readdir", fired);
      check(`10c cur/ swapped during its readdir -> the call is refused AND no per-message stat went through the swapped sub (${statThroughSwapped} stat calls)`, err instanceof store.MailFolderChangedError && statThroughSwapped === 0, { err: String(err), statThroughSwapped });
    }
  } finally {
    fsp.realpath = realRealpath;
    fsp.lstat = realLstat;
  }
}

// ---- 11. list and read AGREE about a sub the listing refuses: a differently-cased `CUR` (case-insensitive filesystems).
{
  const folder = path.join(fx.dirs.mdDir, "S11Upper");
  for (const s of ["CUR", "NEW", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
  const name = "1700000901.M1.host";
  fs.writeFileSync(path.join(folder, "CUR", name), stripFrom(mboxMessage({ subject: "UPPER", body: "b" })));
  const asEntered = fs.existsSync(path.join(folder, "cur", name)); // true only when the filesystem is case-insensitive
  if (!asEntered) console.log("NOTE  case-sensitive filesystem: a `CUR` sub is simply not a maildir sub here; 11 skipped");
  else {
    const real = fs.realpathSync(folder);
    const scan = await store.scanMaildir(real, null, store.newBudget(), 10);
    const read = await store.readMaildirMessage(real, "cur." + Buffer.from(name).toString("base64url"), 100000);
    check("11 the listing refuses the differently-cased sub (nothing listed)", scan.messages.length === 0, scan.messages.length);
    check("11 ... and the read refuses the SAME sub (list and read agree, fail closed)", read === null, read && read.raw.toString().slice(0, 60));
  }
}

await finishAndExit(failures ? 1 : 0);
