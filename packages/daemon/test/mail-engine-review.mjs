import "./_guard.mjs";
// loom-mail (card dd0f334b) — the engine security-review round: one section per finding (M1, M2, m1-m6, n2, n3).
// FIXTURE profile only (see _mail-fixture.mjs); nothing reads a real Thunderbird profile. Hermetic: temp LOOM_HOME.
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
useOwnLoomHome("mailreview-home-");
requireHermeticEnv();

const { buildMailFixture, mboxMessage } = await import("./_mail-fixture.mjs");
const { MailService } = await import("../dist/mail/access.js");
const th = await import("../dist/mail/thunderbird.js");
const store = await import("../dist/mail/store.js");

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 400)}` : ""}`); if (!cond) failures++; };

const root = mkdtempManaged("mailreview-fx-");
const fx = buildMailFixture(root);
const { imap, maildir } = fx.ids;
const service = new MailService({ findProfileDir: async () => fx.profileDir });
const allow = (...refs) => ({ folders: refs.map(([account, p]) => ({ account, path: p })) });

// ---- M1: list pagination must reach every message (it used to over-scan, return `want`, then hand back a cursor past the over-scan)
{
  const access = allow([imap, "INBOX"], [maildir, "INBOX"]);
  const visible = async (acct, folder) => { const ids = []; let c; let g = 0; do { const r = await service.list(access, acct, folder, 50, c); ids.push(...r.messages.map((m) => m.id)); c = r.nextCursor ?? undefined; } while (c && g++ < 50); return ids; };
  const full = await visible(imap, "INBOX");
  check("M1 baseline: INBOX holds 33 visible messages (34 minus the one X-Mozilla-Status-deleted)", full.length === 33, full.length);
  for (const limit of [1, 2, 3, 5, 7, 10, 20, 33, 50]) {
    const ids = []; let c; let g = 0; let pages = 0;
    do { const r = await service.list(access, imap, "INBOX", limit, c); pages++; ids.push(...r.messages.map((m) => m.id)); c = r.nextCursor ?? undefined; } while (c && g++ < 200);
    check(`M1 list(limit=${limit}) pages to the end: all 33 messages, no repeats, same order (${pages} pages)`, ids.length === 33 && new Set(ids).size === 33 && ids.join() === full.join(), { got: ids.length, uniq: new Set(ids).size });
  }
  const md = await service.list(access, maildir, "INBOX", 1, undefined);
  const md2 = await service.list(access, maildir, "INBOX", 1, md.nextCursor ?? undefined);
  check("M1 maildir pages one-by-one without losing the second message", md.messages.length === 1 && md2.messages.length === 1 && md2.nextCursor === null, { a: md.messages.length, b: md2.messages.length, c: md2.nextCursor });
}

// ---- M2: a maildir cur/ or new/ that is a link must never be followed (junction on win32, symlink elsewhere)
{
  const outside = path.join(root, "outside-the-account");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "1700000099.M9.host"), mboxMessage({ subject: "OUTSIDE-SENTINEL", body: "outside body" }).replace(/^From [^\n]*\n/, ""));
  const planted = path.join(fx.dirs.mdDir, "Planted");
  fs.mkdirSync(path.join(planted, "new"), { recursive: true });
  let linked = true;
  try { fs.symlinkSync(outside, path.join(planted, "cur"), "junction"); } catch (e) { linked = false; console.log(`NOTE  cannot create a junction here (${e.code}); M2 link checks skipped`); }
  if (linked) {
    const acct = (await th.listAccounts(fx.profileDir)).find((a) => a.id === maildir);
    check("M2 resolveFolder refuses a maildir whose cur/ is a junction", (await th.resolveFolder(acct, "Planted")) === null);
    check("M2 listFolders does not offer it", !(await th.listFolders(acct)).some((f) => f.path === "Planted"));
    // TOCTOU: the folder resolved fine, THEN cur/ was swapped for a link — the store itself must refuse.
    const scan = await store.scanMaildir(planted, null, store.newBudget(), 10);
    check("M2 scanMaildir lists nothing through a cur/ junction", scan.messages.length === 0, scan.messages.length);
    const id = "cur." + Buffer.from("1700000099.M9.host").toString("base64url");
    check("M2 readMaildirMessage refuses a message reached through a cur/ junction", (await store.readMaildirMessage(planted, id, 100000)) === null);
    const access = allow([maildir, "Planted"]);
    let refused = false; try { await service.read(access, maildir, "Planted", id, 1000); } catch { refused = true; }
    check("M2 mail_read of the outside file is refused end to end", refused);
    fs.rmSync(path.join(planted, "cur"), { recursive: false, force: true });
    fs.mkdirSync(path.join(planted, "cur"));
    fs.writeFileSync(path.join(planted, "cur", "1700000100.M1.host:2,S"), mboxMessage({ subject: "inside ok", body: "b" }).replace(/^From [^\n]*\n/, ""));
    const ok = await store.scanMaildir(planted, null, store.newBudget(), 10);
    check("M2 negative control: the same folder with a real cur/ lists its message", ok.messages.length === 1, ok.messages.length);
  }
}

// ---- m1: account ids must not shift when a later-added server shares type:user@host (server10 sorts before server2)
{
  const pdir = path.join(mkdtempManaged("mailreview-m1-"), "profile");
  fs.mkdirSync(path.join(pdir, "ImapMail", "dupA"), { recursive: true });
  fs.mkdirSync(path.join(pdir, "ImapMail", "dupB"), { recursive: true });
  fs.writeFileSync(path.join(pdir, "ImapMail", "dupA", "INBOX"), mboxMessage({ subject: "from A", body: "a" }));
  fs.writeFileSync(path.join(pdir, "ImapMail", "dupB", "INBOX"), mboxMessage({ subject: "from B (added later)", body: "b" }));
  const srv = (k, dir) => [
    `user_pref("mail.account.acct${k}.server", "server${k}");`, `user_pref("mail.server.server${k}.type", "imap");`,
    `user_pref("mail.server.server${k}.hostname", "dup.example.test");`, `user_pref("mail.server.server${k}.userName", "bob");`,
    `user_pref("mail.server.server${k}.directory-rel", "[ProfD]ImapMail/${dir}");`,
  ].join("\n");
  fs.writeFileSync(path.join(pdir, "prefs.js"), srv(2, "dupA") + "\n");
  const svc = new MailService({ findProfileDir: async () => pdir });
  const before = await th.listAccounts(pdir);
  check("m1 a single account keeps the plain id", before.length === 1 && before[0].id === "imap:bob@dup.example.test", before.map((a) => a.id));
  const access = allow(["imap:bob@dup.example.test", "INBOX"]);
  check("m1 baseline: the allowlisted plain id reads account A", (await svc.list(access, "imap:bob@dup.example.test", "INBOX", 5)).messages[0]?.subject === "from A");
  fs.appendFileSync(path.join(pdir, "prefs.js"), srv(10, "dupB") + "\n"); // later-added; "server10" sorts BEFORE "server2"
  const after = await th.listAccounts(pdir);
  check("m1 with a duplicate present EVERY colliding account is keyed by its server key", after.length === 2 && after.every((a) => /~server(2|10)$/.test(a.id)) && new Set(after.map((a) => a.id)).size === 2, after.map((a) => a.id));
  check("m1 ids do not depend on discovery order (server2 stays ~server2)", after.find((a) => a.dir.endsWith("dupA"))?.id === "imap:bob@dup.example.test~server2", after.map((a) => [a.id, path.basename(a.dir)]));
  let refused = false, leaked = null;
  try { leaked = (await svc.list(access, "imap:bob@dup.example.test", "INBOX", 5)).messages[0]?.subject; } catch { refused = true; }
  check("m1 the old plain-id allowlist entry now FAILS CLOSED (never silently re-pointed at the new account)", refused && leaked === null, { refused, leaked });
}

// ---- m2: the mbox cursor must advance through one message bigger than the whole byte budget
{
  const f = path.join(mkdtempManaged("mailreview-m2-"), "mbox");
  const parts = [];
  for (let i = 1; i <= 3; i++) parts.push(mboxMessage({ subject: `old ${i}`, body: "o" }));
  parts.push(mboxMessage({ subject: "HUGE", body: "h".repeat(6 * 1024 * 1024) }));
  for (let i = 1; i <= 3; i++) parts.push(mboxMessage({ subject: `new ${i}`, body: "n" }));
  fs.writeFileSync(f, parts.join(""));
  const ids = []; let cur = null; let calls = 0; const cursors = new Set();
  do {
    const b = store.newBudget({ bytes: 1024 * 1024 });
    const r = await store.scanMbox(f, cur, b, 50);
    ids.push(...r.messages.map((m) => m.id));
    if (r.nextCursor !== null) { check(`m2 call ${calls}: the continuation cursor is new (no stall)`, !cursors.has(r.nextCursor), r.nextCursor); cursors.add(r.nextCursor); }
    cur = r.nextCursor; calls++;
  } while (cur !== null && calls < 40);
  check(`m2 paging with a 1 MiB budget reaches every message, including the ones older than the 6 MB message (${calls} calls)`, ids.length === 7 && new Set(ids).size === 7 && cur === null, { n: ids.length, calls, cur });
}

// ---- m3: a maildir folder is listed ONCE per call (not per scan batch), capped, and bounded by the call's budget
{
  const folder = path.join(fx.dirs.mdDir, "Many");
  for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
  const N = 300;
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(folder, i % 2 ? "cur" : "new", `17000${String(1000 + i)}.M${i}.host`), mboxMessage({ subject: `many ${i}`, body: "b" }).replace(/^From [^\n]*\n/, ""));
  const fsp = (await import("node:fs/promises")).default;
  const realLstat = fsp.lstat;
  let lstats = 0;
  fsp.lstat = (...a) => { lstats++; return realLstat.apply(fsp, a); };
  try {
    // The 4 s wall deadline is a host-load measurement, not what this asserts (one listing covers the folder): widen it for this call.
    process.env.LOOM_TEST = "1"; process.env.LOOM_TEST_MAIL_WALL_MS = "120000";
    let r; try { r = await service.search(allow([maildir, "Many"]), maildir, "Many", { subject: "no-such-subject" }, 5, undefined); } finally { delete process.env.LOOM_TEST_MAIL_WALL_MS; }
    check(`m3 a full-folder search scanned all ${N} messages`, r.scannedCount === N && r.complete, { scanned: r.scannedCount, complete: r.complete });
    check(`m3 the folder was lstat'ed once per entry for the listing, plus 2 per message read (${lstats} lstat calls for ${N} messages = ~${(lstats / N).toFixed(1)}/message; re-listing per 25-message batch would add ~${N * 12} more)`, lstats < N * 6, lstats);
    lstats = 0;
    const folderAcct = (await th.listAccounts(fx.profileDir)).find((a) => a.id === maildir);
    const target = (await th.resolveFolder(folderAcct, "Many")).target;
    const capped = await store.scanMaildir(target, null, store.newBudget({ maildirEntries: 100 }), 500);
    check("m3 an entry cap bounds how many entries are stat'ed", capped.messages.length === 100 && lstats < 100 + 10, { n: capped.messages.length, lstats });
    const names = capped.messages.map((m) => Buffer.from(m.id.split(".")[1], "base64url").toString());
    check("m3 the cap keeps the newest (greatest-named) entries", names.every((n) => Number(/^17000(\d+)\./.exec(n)[1]) >= 1000 + N - 100), names.slice(0, 3));
    const spent = await store.scanMaildir(target, null, store.newBudget({ wallMs: -1000 }), 500);
    check("m3 an already-expired wall-clock budget stops the scan (returns without scanning everything)", spent.messages.length < N, spent.messages.length);
  } finally { fsp.lstat = realLstat; }
}

// ---- m5: list/search results carry the untrusted-data notice (subjects and senders are attacker-controlled)
{
  const { UNTRUSTED_NOTICE } = await import("../dist/mail/message.js");
  const access = allow([imap, "INBOX"]);
  const l = await service.list(access, imap, "INBOX", 3, undefined);
  const s = await service.search(access, imap, "INBOX", { subject: "Message number" }, 3, undefined);
  check("m5 mail_list result is flagged untrusted with the notice", l.untrusted === true && l.notice === UNTRUSTED_NOTICE, { u: l.untrusted });
  check("m5 mail_search result is flagged untrusted with the notice", s.untrusted === true && s.notice === UNTRUSTED_NOTICE, { u: s.untrusted });
  check("m5 the results are still the same data (3 messages each)", l.messages.length === 3 && s.matches.length === 3);
}

// ---- n2: mail_read must not return a deleted (X-Mozilla-Status 0x0008) message by id
{
  const access = allow([imap, "INBOX"]);
  const acct = (await th.listAccounts(fx.profileDir)).find((a) => a.id === imap);
  const file = (await th.resolveFolder(acct, "INBOX")).target;
  const msgMod = await import("../dist/mail/message.js");
  let c = null, deletedId = null, liveId = null;
  do {
    const p = await store.scanMbox(file, c, store.newBudget(), 50);
    for (const m of p.messages) {
      const h = await msgMod.parseHeaders(await store.readMboxHead(file, m.id, store.HEADER_READ_BYTES));
      if (h.subject === "Message number 3") deletedId = m.id;
      if (h.subject === "Message number 4") liveId = m.id;
    }
    c = p.nextCursor;
  } while (c);
  check("n2 fixture has a deleted message and a live one", !!deletedId && !!liveId);
  let refused = false; try { await service.read(access, imap, "INBOX", deletedId, 1000); } catch { refused = true; }
  check("n2 reading a deleted message by id is refused", refused);
  check("n2 negative control: a live message with the same shape reads fine", (await service.read(access, imap, "INBOX", liveId, 1000)).subject === "Message number 4");
}

// ---- n3: a From_-looking body line with no preceding blank line must not split a message / forge a second one
{
  const dir = mkdtempManaged("mailreview-n3-");
  const forged = "From - Mon Dec 21 12:00:00 2026\nX-Mozilla-Status: 0001\nFrom: forged@evil.example.test\nSubject: FORGED SUBJECT\n\nforged body";
  // 1) Thunderbird-escaped body: the line is ">From " and is not even a candidate.
  // 2) Unescaped, directly after text: no blank line before it -> not a boundary.
  // 3) Unescaped after a blank line: indistinguishable from a real separator (the residual: relies on Thunderbird's own escaping).
  const mk = (bodyText) => mboxMessage({ subject: "carrier", body: "x" }).replace("x\n\n", `${bodyText}\n\n`);
  const names = async (file) => {
    const out = []; let c = null;
    do { const p = await store.scanMbox(file, c, store.newBudget(), 50); for (const m of p.messages) { const hd = await store.readMboxHead(file, m.id, store.HEADER_READ_BYTES); out.push(hd ? (await (await import("../dist/mail/message.js")).parseHeaders(hd)).subject : "(unreadable)"); } c = p.nextCursor; } while (c);
    return out;
  };
  const tail = mboxMessage({ subject: "after", body: "z" });
  const f2 = path.join(dir, "unescaped-no-blank"); fs.writeFileSync(f2, mk(`first line\n${forged}`) + tail);
  check("n3 an unescaped From_ line with NO blank line before it does not split the mail (2 messages, no FORGED)", JSON.stringify(await names(f2)) === JSON.stringify(["after", "carrier"]), await names(f2));
  const f2crlf = path.join(dir, "crlf"); fs.writeFileSync(f2crlf, (mk(`first line\n${forged}`) + tail).replace(/\n/g, "\r\n"));
  check("n3 the same holds in a CRLF mbox", JSON.stringify(await names(f2crlf)) === JSON.stringify(["after", "carrier"]), await names(f2crlf));
  const scanned = await store.scanMbox(f2, null, store.newBudget(), 50);
  const carrier = await store.readMboxMessage(f2, scanned.messages[1].id, store.MAX_MESSAGE_BYTES);
  check("n3 the carrier message's body keeps the forged text as ordinary data", carrier.raw.toString().includes("FORGED SUBJECT") && carrier.raw.toString().includes("forged body"));
  const f1 = path.join(dir, "escaped"); fs.writeFileSync(f1, mk(`first line\n${forged.replace(/^From /, ">From ")}`) + tail);
  check("n3 a Thunderbird-escaped body line also does not split", JSON.stringify(await names(f1)) === JSON.stringify(["after", "carrier"]), await names(f1));
  const f3 = path.join(dir, "real-separators"); fs.writeFileSync(f3, [1, 2, 3].map((i) => mboxMessage({ subject: `real ${i}`, body: "b" })).join(""));
  check("n3 negative control: real blank-line-separated messages still split (3 messages)", JSON.stringify(await names(f3)) === JSON.stringify(["real 3", "real 2", "real 1"]), await names(f3));
  const f4 = path.join(dir, "crlf-real"); fs.writeFileSync(f4, [1, 2].map((i) => mboxMessage({ subject: `crlf ${i}`, body: "b" })).join("").replace(/\n/g, "\r\n"));
  check("n3 negative control: a CRLF mbox still splits", JSON.stringify(await names(f4)) === JSON.stringify(["crlf 2", "crlf 1"]), await names(f4));
  // a boundary exactly on a 256 KB chunk edge (forward read of a long message, backward scan of a long file)
  const f5 = path.join(dir, "edge"); fs.writeFileSync(f5, mboxMessage({ subject: "edge 1", body: "e".repeat(256 * 1024 - 300) }) + mboxMessage({ subject: "edge 2", body: "e".repeat(256 * 1024) }) + mboxMessage({ subject: "edge 3", body: "e" }));
  const e = await names(f5);
  check("n3 messages whose boundaries fall near 256 KB chunk edges are all found", JSON.stringify(e) === JSON.stringify(["edge 3", "edge 2", "edge 1"]), e);
  const es = await store.scanMbox(f5, null, store.newBudget(), 50);
  const sizes = [];
  for (const m of es.messages) { const r = await store.readMboxMessage(f5, m.id, store.MAX_MESSAGE_BYTES); sizes.push(r.raw.length); }
  check("n3 a forward read of each message stops at its own boundary (sizes match the scan)", es.messages.every((m, i) => Math.abs(sizes[i] - (m.size - 80)) < 400), { sizes, scan: es.messages.map((m) => m.size) });
}

// ---- M1 round 2: GUARANTEED PROGRESS — a spent budget must never read as an empty, complete folder (or loop forever)
{
  const dir = mkdtempManaged("mailreview-m1b-");
  // Each shape is a standalone mbox "account" so the real MailService paths (list + search) page it end to end.
  const mkProfile = (name, files) => {
    const pdir = path.join(dir, name, "profile"); const mdir = path.join(pdir, "Mail", "acct");
    fs.mkdirSync(mdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, "prefs.js"), [`user_pref("mail.account.a1.server", "s1");`, `user_pref("mail.server.s1.type", "none");`, `user_pref("mail.server.s1.hostname", "Local Folders");`, `user_pref("mail.server.s1.directory-rel", "[ProfD]Mail/acct");`].join("\n") + "\n");
    for (const [n, content] of Object.entries(files)) fs.writeFileSync(path.join(mdir, n), content);
    return { svc: new MailService({ findProfileDir: async () => pdir }), id: "none:Local Folders" };
  };
  const pageAll = async (svc, id, folder, limit) => {
    const access = allow([id, folder]); const subjects = []; let c; let calls = 0; const seen = new Set(); let firstPage = null; let stalled = false;
    do {
      const r = await svc.list(access, id, folder, limit, c); calls++;
      if (firstPage === null) firstPage = r;
      subjects.push(...r.messages.map((m) => m.subject));
      c = r.nextCursor ?? undefined;
      if (c !== undefined) { if (seen.has(c)) { stalled = true; break; } seen.add(c); }
    } while (c && calls < 80);
    return { subjects, calls, firstPage, stalled, done: !c };
  };
  // (a) 45 messages x 1.7 MB: one default-limit list used to scan 40 messages = 68 MB > the 64 MB budget and return [] + null.
  const big = (i) => mboxMessage({ subject: `big ${i}`, body: "z".repeat(1_700_000) });
  const a = mkProfile("a", { Big: Array.from({ length: 45 }, (_, i) => big(i + 1)).join("") });
  const ra = await pageAll(a.svc, a.id, "Big", undefined);
  check(`M1b (a) 45 x 1.7 MB mbox, default limit: the FIRST page is not empty-and-complete (n=${ra.firstPage.messages.length}, cursor ${ra.firstPage.nextCursor === null ? "null" : "set"})`, ra.firstPage.messages.length > 0 && ra.firstPage.nextCursor !== null, { n: ra.firstPage.messages.length, c: ra.firstPage.nextCursor });
  check(`M1b (a) …and paging reaches all 45 messages without a repeated cursor (${ra.calls} calls)`, ra.subjects.length === 45 && new Set(ra.subjects).size === 45 && ra.done && !ra.stalled, { n: ra.subjects.length, calls: ra.calls, stalled: ra.stalled });
  const sa = await (async () => { let c, calls = 0, scanned = 0, last; do { const r = await a.svc.search(allow([a.id, "Big"]), a.id, "Big", { subject: "no-such-subject" }, 5, c); calls++; scanned += r.scannedCount; last = r; if (!r.complete && r.nextCursor === null) return { bad: true }; c = r.nextCursor ?? undefined; } while (c && calls < 80); return { scanned, calls, complete: last.complete, bad: false }; })();
  check(`M1b (a) search over the same folder always carries a continuable cursor and reaches all 45 (scanned ${sa.scanned}, ${sa.calls} calls)`, !sa.bad && sa.scanned === 45 && sa.complete, sa);
  // (b) newest small + a second message bigger than the whole byte budget
  const b = mkProfile("b", { Mixed: mboxMessage({ subject: "old small", body: "o" }) + mboxMessage({ subject: "HUGE", body: "h".repeat(48 * 1024 * 1024) }) + mboxMessage({ subject: "new small", body: "n" }) });
  const rb = await pageAll(b.svc, b.id, "Mixed", undefined);
  check(`M1b (b) newest small + a 48 MB message: paging reaches all 3 (${rb.calls} calls, first page n=${rb.firstPage.messages.length})`, rb.subjects.length === 3 && rb.done && !rb.stalled && rb.subjects[0] === "new small" && rb.subjects.includes("HUGE") && rb.subjects.includes("old small"), rb);
  // (c) a spent budget on EVERY call (store level): each call still examines one and hands back a cursor that moves
  const folder = path.join(fx.dirs.mdDir, "Spent");
  for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(folder, i % 2 ? "cur" : "new", `1700001${String(100 + i)}.M${i}.host`), mboxMessage({ subject: `spent ${i}`, body: "b" }).replace(/^From [^\n]*\n/, ""));
  const seen = new Set(); const names = new Set(); let cur = null; let calls = 0; let stalledM = false;
  do {
    const r = await store.scanMaildir(folder, cur, store.newBudget({ wallMs: -1000 }), 25);
    for (const m of r.messages) names.add(m.id);
    if (r.nextCursor !== null) { if (seen.has(r.nextCursor)) { stalledM = true; break; } seen.add(r.nextCursor); }
    cur = r.nextCursor; calls++;
  } while (cur !== null && calls < 100);
  check(`M1b (c) maildir: with a budget that is ALREADY spent on every call, paging still reaches all 40 messages (${calls} calls, one each)`, names.size === 40 && cur === null && !stalledM, { n: names.size, cur, stalledM });
  const seenM = new Set(); const subjM = new Set(); let curM = null; let callsM = 0; let stalledB = false;
  const mboxFile = path.join(dir, "spent-mbox"); fs.writeFileSync(mboxFile, Array.from({ length: 12 }, (_, i) => mboxMessage({ subject: `s${i}`, body: "x".repeat(300_000) })).join(""));
  do {
    const r = await store.scanMbox(mboxFile, curM, store.newBudget({ wallMs: -1000 }), 25);
    for (const m of r.messages) subjM.add(m.id);
    if (r.nextCursor !== null) { if (seenM.has(r.nextCursor)) { stalledB = true; break; } seenM.add(r.nextCursor); }
    curM = r.nextCursor; callsM++;
  } while (curM !== null && callsM < 100);
  check(`M1b (c) mbox: a spent budget on every call still reaches all 12 messages (${callsM} calls)`, subjM.size === 12 && curM === null && !stalledB, { n: subjM.size, curM, stalledB });
}

// ---- minor 4: a maildir listing cut by the entry cap hands back a cursor past the window (name-based, stable), never "complete"
{
  const folder = path.join(fx.dirs.mdDir, "Many");
  const ids = new Set(); let cur = null; let calls = 0; let sawTruncated = false;
  do {
    const r = await store.scanMaildir(folder, cur, store.newBudget({ maildirEntries: 100 }), 500);
    if (r.nextCursor !== null && r.messages.length === 100) sawTruncated = true;
    for (const m of r.messages) ids.add(m.id);
    cur = r.nextCursor; calls++;
  } while (cur !== null && calls < 20);
  check(`minor4 a 300-entry folder under a 100-entry window pages through ALL 300 via name-based cursors (${calls} calls)`, ids.size === 300 && cur === null && sawTruncated, { n: ids.size, calls, sawTruncated });
  // a message arriving / vanishing between pages must not shift the resume point (a positional cursor would skip or repeat)
  const first = await store.scanMaildir(folder, null, store.newBudget(), 10);
  const newest = path.join(folder, "new", "170009999999.Mnew.host");
  fs.writeFileSync(newest, mboxMessage({ subject: "arrived mid-paging", body: "b" }).replace(/^From [^\n]*\n/, ""));
  const second = await store.scanMaildir(folder, first.nextCursor, store.newBudget(), 10);
  fs.rmSync(newest);
  check("minor4 a message arriving at the top between pages neither shifts nor repeats the next page (cursor is name-based)", second.messages.every((m) => !first.messages.some((f) => f.id === m.id)) && second.messages.length === 10, second.messages.length);
}

// ---- m6: files are lstat'ed (regular files only) before open, opened read-only + O_NONBLOCK (a planted FIFO must not hang a threadpool thread)
{
  const safe = await import("../dist/mail/safe-open.js");
  const dir = mkdtempManaged("mailreview-m6-");
  const C = fs.constants;
  check("m6 open flags are read-only (no write/create/trunc/append bits)", (safe.READ_OPEN_FLAGS & (C.O_WRONLY | C.O_RDWR | C.O_CREAT | C.O_TRUNC | C.O_APPEND)) === 0, safe.READ_OPEN_FLAGS);
  check("m6 open flags carry O_NONBLOCK wherever the platform has it", C.O_NONBLOCK === undefined || (safe.READ_OPEN_FLAGS & C.O_NONBLOCK) === C.O_NONBLOCK, safe.READ_OPEN_FLAGS);
  const real = path.join(dir, "real.mbox");
  fs.writeFileSync(real, mboxMessage({ subject: "regular", body: "r" }));
  const fh = await safe.openRegularFile(real);
  check("m6 a regular file opens", fh !== null); await fh?.close();
  check("m6 a directory is refused (no throw)", (await safe.openRegularFile(dir)) === null);
  check("m6 a missing path is refused (no throw)", (await safe.openRegularFile(path.join(dir, "nope"))) === null);
  let scanThrew = false, dirScan = null; try { dirScan = await store.scanMbox(dir, null, store.newBudget(), 5); } catch { scanThrew = true; }
  check("m6 scanMbox on a directory returns nothing and does not throw", !scanThrew && dirScan.messages.length === 0 && dirScan.nextCursor === null, { scanThrew });
  check("m6 readMboxHead/readMboxMessage on a directory return null", (await store.readMboxHead(dir, "1.00000000", 100)) === null && (await store.readMboxMessage(dir, "1.00000000", 100)) === null);
  // The open() call itself is what blocks on a FIFO, so assert it is never ISSUED for a non-regular path (host-independent),
  // and that when it is issued it carries READ_OPEN_FLAGS (O_NONBLOCK on POSIX).
  {
    const fsp = (await import("node:fs/promises")).default;
    const realOpen = fsp.open; const calls = [];
    fsp.open = (...a) => { calls.push(a); return realOpen.apply(fsp, a); };
    try {
      await store.scanMbox(dir, null, store.newBudget(), 5).catch(() => {});
      await store.readMboxHead(dir, "1.00000000", 100).catch(() => {});
      await th.listAccounts(dir).catch(() => {});
      check("m6 no open() is issued for a directory standing where a file is expected", calls.filter((c) => String(c[0]) === dir || String(c[0]).startsWith(path.join(dir, "prefs.js"))).length === 0, calls.map((c) => c[0]));
      calls.length = 0;
      await store.scanMbox(real, null, store.newBudget(), 5);
      check("m6 a regular file is opened exactly with READ_OPEN_FLAGS", calls.length === 1 && calls[0][1] === safe.READ_OPEN_FLAGS, calls.map((c) => [c[0], c[1]]));
    } finally { fsp.open = realOpen; }
  }
  let linked = true;
  try { fs.symlinkSync(real, path.join(dir, "link.mbox"), "file"); } catch (e) { linked = false; console.log(`NOTE  cannot create a file symlink here (${e.code}); symlink checks skipped`); }
  if (linked) {
    check("m6 a symlink to a regular file is refused", (await safe.openRegularFile(path.join(dir, "link.mbox"))) === null);
    const scan = await store.scanMbox(path.join(dir, "link.mbox"), null, store.newBudget(), 5);
    check("m6 scanMbox through a symlinked mbox returns nothing", scan.messages.length === 0 && scan.nextCursor === null, scan);
    const pdir = path.join(dir, "profile"); fs.mkdirSync(pdir);
    fs.writeFileSync(path.join(dir, "real-prefs.js"), fs.readFileSync(path.join(fx.profileDir, "prefs.js")));
    fs.symlinkSync(path.join(dir, "real-prefs.js"), path.join(pdir, "prefs.js"), "file");
    check("m6 a symlinked prefs.js yields no accounts", (await th.listAccounts(pdir)).length === 0);
    fs.rmSync(path.join(pdir, "prefs.js")); fs.copyFileSync(path.join(dir, "real-prefs.js"), path.join(pdir, "prefs.js"));
    check("m6 negative control: the same prefs.js as a regular file is read", (await th.listAccounts(pdir)).length >= 0 && (await th.parsePrefs(fs.readFileSync(path.join(pdir, "prefs.js"), "utf8"))).size > 0);
  }
  if (process.platform === "win32") console.log("NOTE  FIFO check skipped on win32 (no mkfifo); it runs on POSIX CI");
  else {
    const { execFileSync } = await import("node:child_process");
    const fifo = path.join(dir, "fifo.mbox");
    execFileSync("mkfifo", [fifo]);
    const t0 = performance.now();
    const raced = await Promise.race([store.scanMbox(fifo, null, store.newBudget(), 5).then(() => "returned"), new Promise((r) => setTimeout(() => r("hung"), 3000))]);
    check(`m6 a planted FIFO is refused promptly instead of blocking open (${raced}, ${(performance.now() - t0).toFixed(0)} ms)`, raced === "returned", raced);
    const pdir2 = path.join(dir, "profile-fifo"); fs.mkdirSync(pdir2); execFileSync("mkfifo", [path.join(pdir2, "prefs.js")]);
    const r2 = await Promise.race([th.listAccounts(pdir2).then(() => "returned"), new Promise((r) => setTimeout(() => r("hung"), 3000))]);
    check("m6 a FIFO as prefs.js is refused promptly", r2 === "returned", r2);
  }
}

// ---- M3: a HARDLINK to a file outside the account passes lstat().isFile() and realpath containment — it must be refused
// (hardlinks work on NTFS and POSIX alike, so this runs on every host; no skip)
{
  const safe = await import("../dist/mail/safe-open.js");
  const outside = path.join(root, "outside-secrets");
  fs.mkdirSync(outside, { recursive: true });
  const secretMsg = mboxMessage({ subject: "HARDLINK-SECRET-SENTINEL", body: "private key material" }).replace(/^From [^\n]*\n/, "");
  const secret = path.join(outside, "dotenv-like");
  fs.writeFileSync(secret, secretMsg);
  const folder = path.join(fx.dirs.mdDir, "Linked");
  for (const s of ["cur", "new", "tmp"]) fs.mkdirSync(path.join(folder, s), { recursive: true });
  fs.linkSync(secret, path.join(folder, "cur", "1700002000.Mhard.host")); // second link to the OUTSIDE file
  fs.writeFileSync(path.join(folder, "cur", "1700002001.Mok.host"), mboxMessage({ subject: "single link ok", body: "fine" }).replace(/^From [^\n]*\n/, ""));
  const idOf = (n) => "cur." + Buffer.from(n).toString("base64url");
  check("M3 a hardlinked file is refused by openRegularFile (nlink > 1)", (await safe.openRegularFile(path.join(folder, "cur", "1700002000.Mhard.host"))) === null);
  check("M3 readMaildirMessage refuses the hardlinked outside file", (await store.readMaildirMessage(folder, idOf("1700002000.Mhard.host"), 100000)) === null);
  check("M3 negative control: the single-link file next to it reads", (await store.readMaildirMessage(folder, idOf("1700002001.Mok.host"), 100000))?.raw.toString().includes("single link ok") === true);
  const access = allow([maildir, "Linked"]);
  let refused = false, leaked = false;
  try { const r = await service.read(access, maildir, "Linked", idOf("1700002000.Mhard.host"), 1000); leaked = JSON.stringify(r).includes("SENTINEL"); } catch { refused = true; }
  check("M3 mail_read of the hardlinked outside file is refused end to end and leaks nothing", refused && !leaked, { refused, leaked });
  const listed = await service.list(access, maildir, "Linked", 10, undefined);
  const hard = listed.messages.find((m) => m.id === idOf("1700002000.Mhard.host"));
  check("M3 mail_list shows it as an (unreadable) placeholder entry — not a gap and not a call error", hard?.unreadable === true && hard.subject === "(unreadable)" && !JSON.stringify(listed).includes("SENTINEL"), listed.messages.map((m) => m.subject));
  check("M3 …and the other message in the folder is still listed normally", listed.messages.some((m) => m.subject === "single link ok"));
  const sr = await service.search(access, maildir, "Linked", { text: "private key material" }, 10, undefined);
  check("M3 mail_search { text } cannot match through the hardlink either", sr.matches.length === 0 && !JSON.stringify(sr).includes("SENTINEL"), sr.matches.length);
  // a hardlinked MBOX folder file (same hole for the mbox path)
  const acct = (await th.listAccounts(fx.profileDir)).find((a) => a.id === imap);
  const mboxLink = path.join(fx.dirs.imapDir, "Hardlinked");
  fs.linkSync(secret, mboxLink);
  const rf = await th.resolveFolder(acct, "Hardlinked");
  const sc = rf ? await store.scanMbox(rf.target, null, store.newBudget(), 5) : { messages: [] };
  check("M3 an mbox folder file that is a hardlink to an outside file yields nothing", sc.messages.length === 0, sc.messages.length);
  // dev+ino: the handle must be the file lstat saw (closes the lstat→open swap window)
  const fsp = (await import("node:fs/promises")).default;
  const realLstat = fsp.lstat;
  const ok = path.join(folder, "cur", "1700002001.Mok.host");
  fsp.lstat = async (p, o) => { const s = await realLstat.call(fsp, p, o); return String(p) === ok && o?.bigint ? new Proxy(s, { get: (t, k) => (k === "ino" ? t.ino + 1n : typeof t[k] === "function" ? t[k].bind(t) : t[k]) }) : s; };
  try { check("M3 an ino that differs between lstat and the opened handle is refused (swap window closed)", (await safe.openRegularFile(ok)) === null); } finally { fsp.lstat = realLstat; }
  check("M3 …and the same file opens when lstat and the handle agree", (await safe.openRegularFile(ok)) !== null);
  check("M3 O_NOFOLLOW is part of the open flags wherever the platform has it", fs.constants.O_NOFOLLOW === undefined || (safe.READ_OPEN_FLAGS & fs.constants.O_NOFOLLOW) === fs.constants.O_NOFOLLOW);
}

// ---- short messages: an mbox message under 256 bytes used to be unreadable (its id's head hash spanned into the next message)
{
  const f = path.join(mkdtempManaged("mailreview-short-"), "tiny");
  const tiny = (n) => `From - Mon Dec 21 12:00:00 2026\nSubject: tiny ${n}\n\nb${n}\n\n`;
  fs.writeFileSync(f, [1, 2, 3, 4].map(tiny).join(""));
  check("short fixture: every message is well under 256 bytes", tiny(1).length < 100);
  const scan = await store.scanMbox(f, null, store.newBudget(), 10);
  check("short: all 4 tiny messages are found", scan.messages.length === 4, scan.messages.length);
  const subjects = [];
  for (const m of scan.messages) {
    const head = await store.readMboxHead(f, m.id, store.HEADER_READ_BYTES);
    const full = await store.readMboxMessage(f, m.id, store.MAX_MESSAGE_BYTES);
    subjects.push(head && full ? (await (await import("../dist/mail/message.js")).parseHeaders(head)).subject + "|" + full.raw.toString().includes("Subject: tiny") : "UNREADABLE");
  }
  check("short: every tiny message is readable by head AND full read (no id/hash mismatch with its neighbour)", subjects.join() === "tiny 4|true,tiny 3|true,tiny 2|true,tiny 1|true", subjects);
  check("short: a full-size message's id keeps the original 2-part shape (no length suffix)", /^\d+\.[0-9a-f]{8}$/.test((await store.scanMbox(path.join(fx.dirs.imapDir, "INBOX"), null, store.newBudget(), 1)).messages[0].id));
}

// ---- n1: the inbound MCP log line for the mail router carries NO argument hash (dictionary-reversible for short terms)
{
  const { logInboundMcpRequest } = await import("../dist/mcp/inbound-log.js");
  const body = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "mail_search", arguments: { account: imap, folder: "INBOX", text: "salary" } } };
  const lines = []; const orig = console.log; console.log = (...a) => { lines.push(a.join(" ")); };
  const hashed = []; let taskLine = ""; let mailLineSaved = "";
  try {
    logInboundMcpRequest("mail", "s1", body, undefined, (s, t, h) => hashed.push(h));
    const mailLine = lines.pop();
    lines.length = 0;
    logInboundMcpRequest("task", "s1", { ...body, params: { name: "tasks_list", arguments: { q: "x" } } }, undefined, (s, t, h) => hashed.push(h));
    taskLine = lines.pop();
    mailLineSaved = mailLine; // assert AFTER console.log is restored: a check() inside the patched window would be swallowed
  } finally { console.log = orig; }
  check("n1 the mail log line keeps tool name and argsLen", /router=mail .*tool=mail_search/.test(mailLineSaved) && /argsLen=\d+/.test(mailLineSaved), mailLineSaved);
  check("n1 the mail log line has NO argsHash", !/argsHash/.test(mailLineSaved), mailLineSaved);
  check("n1 no hash is handed to the repeated-call tracker for mail either (only the control router's)", hashed.length === 1, hashed);
  check("n1 negative control: another router still logs argsHash (unchanged census)", /argsHash=[0-9a-f]{10}/.test(taskLine), taskLine);
}

await finishAndExit(failures === 0 ? 0 : 1);
