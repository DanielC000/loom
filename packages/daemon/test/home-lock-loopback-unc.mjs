// Card 4d5e600a: the single-owner home claim (HomeLock, a named pipe) and the launcher start guard must give a Windows
// loopback UNC spelling of a home (`\\localhost\C$\<home>`) the SAME key as its local spelling, so an alias cannot start a
// second daemon on one home. Everything is IN-PROCESS on a temp home: this test never boots a daemon and never touches the
// real ~/.loom or a live daemon's lock. Off win32 there is no UNC concept: it only checks the canonicaliser is unchanged.
import "./_guard.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { reserveHermeticPort } from "./_hermetic-port.mjs";

useOwnLoomHome("hllu-");
requireHermeticEnv();

const { acquireHomeLock, probeHomeOwner, homeLockEndpoint, HomeOwnedError } = await import("../dist/home-lock.js");
// Namespace import + fallbacks (not named imports) so a pre-fix tree, which lacks the newer exports, still LOADS and fails on behaviour.
const canonicalHome = await import("../../../bin/lib/canonical-home.mjs");
const { canonicalLoomHome } = canonicalHome;
const foldLoomHome = canonicalHome.foldLoomHome ?? canonicalLoomHome;
const resolveLoomHome = canonicalHome.resolveLoomHome ?? ((h) => ({ fold: canonicalLoomHome(h), canonical: canonicalLoomHome(h), legacy: null, refusal: null }));
const isLoopbackHost = canonicalHome.isLoopbackHost ?? (() => false);
const legacyCanonicalLoomHome = canonicalHome.legacyCanonicalLoomHome ?? (() => null);
const loopbackUncRefusal = canonicalHome.loopbackUncRefusal ?? (() => null);
const startGuardMod = await import("../../../bin/lib/start-guard.mjs");
const { acquireStartGuard } = startGuardMod;
const guardKeyForCanonicalHome = startGuardMod.guardKeyForCanonicalHome ?? (() => "");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const owned = async (p) => { try { (await p).release(); return false; } catch (e) { return e instanceof HomeOwnedError; } };
const reachable = (p) => { try { fs.statSync(p); return true; } catch { return false; } };

if (process.platform !== "win32") {
  const d = mkdtempManaged("hllu-posix-");
  check("[posix] canonicalLoomHome is the plain realpath fold (no remap)", canonicalLoomHome(d) === fs.realpathSync.native(d));
  check("[posix] no legacy key, no refusal", legacyCanonicalLoomHome(d) === null && loopbackUncRefusal(d) === null);
} else {
  const base = fs.realpathSync.native(mkdtempManaged("hllu-"));
  const home = path.join(base, "h");
  fs.mkdirSync(home);
  const rest = home.slice(3); // drop `C:\`
  const letter = home[0].toUpperCase();
  const local = canonicalLoomHome(home);
  const spell = (host) => `\\\\${host}\\${letter}$\\${rest}`;
  const comp = os.hostname();

  // ── digest stability (no SMB needed): a local-form home keeps its exact pre-change pipe and guard names ──
  check("[stable] a local home has no legacy key and no refusal", legacyCanonicalLoomHome(home) === null && loopbackUncRefusal(home) === null);
  check("[stable] a local home's canonical form is its realpath fold, lower-cased", local === fs.realpathSync.native(home).toLowerCase() && local === foldLoomHome(home));
  check("[stable] pinned pipe name for a fixed canonical home (sha1, unchanged since 0fc40bfd)", homeLockEndpoint("c:\\users\\x\\.loom", "win32") === "\\\\.\\pipe\\loom-home-c2d3e7336d4f028f");
  check("[stable] pinned start-guard key for a fixed canonical home and port (sha256, unchanged since 4e026f35)", guardKeyForCanonicalHome("c:\\users\\x\\.loom", 4317) === "39b9ffe9d49284bdac6c");

  // ── pure host classification (hermetic: no network, injected interface list) ──
  const ifaces = {
    Ethernet: [{ address: "10.99.99.99", family: "IPv4" }, { address: "fe80::1234:5678:9abc:def0", family: "IPv6", scopeid: 5 }],
    "vEthernet (Switch)": [{ address: "172.28.99.1", family: "IPv4" }],
  };
  for (const [name, host, want] of [
    ["localhost", "localhost", true],
    ["127.0.0.1", "127.0.0.1", true],
    ["127.5.6.7 (all of 127/8)", "127.5.6.7", true],
    ["[::1]", "[::1]", true],
    ["ipv6-literal --1", "--1.ipv6-literal.net", true],
    ["ipv6-literal 0--1", "0--1.ipv6-literal.net", true],
    ["ipv6-literal 0000--1", "0000--1.ipv6-literal.net", true],
    ["ipv6-literal 0-0-0-0-0-0-0-1", "0-0-0-0-0-0-0-1.ipv6-literal.net", true],
    ["ipv6-literal 0000-0000-0000-0000-0000-0000-0000-0001", "0000-0000-0000-0000-0000-0000-0000-0001.ipv6-literal.net", true],
    ["ipv6-literal ::1 with a zone", "--1s7.ipv6-literal.net", true],
    ["upper-case ipv6-literal", "0--1.IPV6-LITERAL.NET", true],
    ["this computer's name", comp, true],
    ["this computer's name (upper)", comp.toUpperCase(), true],
    ["own IPv4 (interface list)", "10.99.99.99", true],
    ["second own IPv4", "172.28.99.1", true],
    ["own link-local IPv6 literal with its zone", "fe80--1234-5678-9abc-def0s5.ipv6-literal.net", true],
    ["own link-local IPv6 literal, zone-less", "fe80--1234-5678-9abc-def0.ipv6-literal.net", true],
    ["own link-local IPv6 literal, expanded zero-padded", "fe80-0000-0000-0000-1234-5678-9abc-def0.ipv6-literal.net", true],
    ["a foreign IPv4", "10.99.99.98", false],
    ["a foreign IPv6 literal", "2001-db8--1.ipv6-literal.net", false],
    ["a foreign host name", "some-other-box", false],
    ["::2 is not loopback", "--2.ipv6-literal.net", false],
  ]) check(`[host] ${name} -> ${want ? "loopback" : "NOT loopback"}`, isLoopbackHost(host, ifaces) === want);
  {
    const saved = process.env.USERDNSDOMAIN;
    try {
      process.env.USERDNSDOMAIN = "Corp.Example";
      check("[host] <computer>.<USERDNSDOMAIN> is this machine (exact, case-insensitive)", isLoopbackHost(`${comp}.corp.example`, {}) === true && isLoopbackHost(`${comp.toUpperCase()}.CORP.EXAMPLE`, {}) === true);
      check("[host] <computer> in any OTHER domain is not", isLoopbackHost(`${comp}.other.example`, {}) === false);
      delete process.env.USERDNSDOMAIN;
      check("[host] with USERDNSDOMAIN unset the FQDN form is not claimed", isLoopbackHost(`${comp}.corp.example`, {}) === false);
    } finally { if (saved === undefined) delete process.env.USERDNSDOMAIN; else process.env.USERDNSDOMAIN = saved; }
  }
  check("[host] without the injected interfaces an address that is not this machine's stays foreign", isLoopbackHost("10.99.99.99", {}) === false);

  // ── identity verify (hermetic via the stat seam; needs the localhost share only to fold the UNC spelling) ──
  const uncReachable = reachable(spell("localhost"));
  if (!uncReachable) {
    console.log(`SKIP  [unc] ${spell("localhost")} is NOT reachable on this host (the admin share / SMB loopback is off): every UNC-dependent check below is skipped, NOT passed.`);
  } else {
    const aliases = {
      localhost: spell("localhost"),
      "127.0.0.1": spell("127.0.0.1"),
      "computer name (upper)": spell(comp.toUpperCase()),
      "computer name (lower)": spell(comp.toLowerCase()),
      "ipv6-literal ::1": spell("--1.ipv6-literal.net"),
      "ipv6-literal 0--1": spell("0--1.ipv6-literal.net"),
      "ipv6-literal 0000--1": spell("0000--1.ipv6-literal.net"),
      "ipv6-literal 0-0-0-0-0-0-0-1": spell("0-0-0-0-0-0-0-1.ipv6-literal.net"),
      "\\\\?\\UNC": `\\\\?\\UNC\\localhost\\${letter}$\\${rest}`,
      "\\\\.\\UNC": `\\\\.\\UNC\\localhost\\${letter}$\\${rest}`,
      "lower-case drive share": `\\\\localhost\\${letter.toLowerCase()}$\\${rest}`,
    };
    // This machine's own LAN / virtual-switch IPv4 addresses: skipped one by one when not reachable on this host.
    const own = Object.values(os.networkInterfaces()).flat().filter((e) => e && e.family === "IPv4" && !e.internal).map((e) => e.address);
    for (const ip of own) {
      if (reachable(spell(ip))) aliases[`own interface ${ip}`] = spell(ip);
      else console.log(`SKIP  [alias] own interface ${ip} is not reachable via the admin share on this host`);
    }

    for (const [name, unc] of Object.entries(aliases)) {
      check(`[canon] ${name} maps to the local canonical form`, canonicalLoomHome(unc) === local);
      const r = resolveLoomHome(unc);
      check(`[canon] ${name} has a legacy (pre-remap) key distinct from the local one, from the SAME resolution`, r.legacy !== null && r.legacy !== local && r.canonical === local && r.refusal === null);
    }
    check("[canon] a not-yet-existing home under a UNC spelling maps to the local form", canonicalLoomHome(spell("localhost") + "\\later\\x") === canonicalLoomHome(path.join(home, "later", "x")));

    // Identity seam: two EXISTING paths that differ in ino must NOT remap; nor two with the same ino but a different tail.
    const realId = canonicalHome.fileIdentity ?? (() => null);
    const bump = (p) => { const r = realId(p); return r && { ...r, ino: r.ino + 1n }; };
    const retail = (p) => { const r = realId(p); return r && { ...r, tail: [...r.tail, "extra"] }; };
    const isUnc = (p) => p.startsWith("\\\\");
    const differ = resolveLoomHome(aliases.localhost, { identityOf: (p) => (isUnc(p) ? realId(p) : bump(p)) });
    check("[verify] two existing paths with DIFFERENT ino are not remapped (canonical stays UNC, no legacy)", differ.canonical === differ.fold && differ.legacy === null);
    check("[verify] ... and that is the fail-closed refusal, not a silent pass", typeof differ.refusal === "string" && /Use the local path/.test(differ.refusal));
    const retailed = resolveLoomHome(aliases.localhost, { identityOf: (p) => (isUnc(p) ? realId(p) : retail(p)) });
    check("[verify] the same ino with a DIFFERENT tail is not remapped either", retailed.canonical === retailed.fold && retailed.legacy === null && typeof retailed.refusal === "string");
    const nullId = resolveLoomHome(aliases.localhost, { identityOf: () => null });
    check("[verify] an unresolvable identity (a transient share error) is never a remap and never a legacy key", nullId.canonical === nullId.fold && nullId.legacy === null && typeof nullId.refusal === "string");
    const same = resolveLoomHome(aliases.localhost, { identityOf: realId });
    check("[verify] control: the real identity walk remaps", same.canonical === local && same.legacy !== null);

    // ── HomeLock: the claim made through the local spelling refuses the UNC spelling (RED before the fix) ──
    const lock = await acquireHomeLock(home);
    check("[lock] the local spelling acquires", typeof lock.endpoint === "string");
    for (const [name, unc] of Object.entries(aliases)) {
      check(`[lock] a second claim through ${name} is refused with HomeOwnedError`, await owned(acquireHomeLock(unc, { probeTimeoutMs: 1000 })));
    }
    check("[lock] probeHomeOwner through the UNC spelling sees the live owner", (await probeHomeOwner(aliases.localhost)).held === true);
    lock.release();
    check("[lock] after release the UNC spelling acquires", await (async () => { try { (await acquireHomeLock(aliases.localhost)).release(); return true; } catch { return false; } })());

    // ── start guard: the same, per (home, port) ──
    const port = await reserveHermeticPort();
    const g = await acquireStartGuard({ loomHome: home, port });
    check("[guard] the local spelling acquires", g.acquired === true);
    for (const [name, unc] of Object.entries(aliases)) {
      const r = await acquireStartGuard({ loomHome: unc, port });
      check(`[guard] a second start through ${name} is refused (EADDRINUSE)`, r.acquired === false && r.code === "EADDRINUSE");
      if (r.acquired) r.release();
    }
    g.release();

    // ── transitional legacy probe: a pre-remap build holding the UNC-string key still refuses (probe-only) ──
    const legacyHome = legacyCanonicalLoomHome(aliases.localhost);
    const oldDaemon = net.createServer((s) => { s.end(JSON.stringify({ pid: 4242, home: aliases.localhost }) + "\n"); });
    await new Promise((res) => oldDaemon.listen(homeLockEndpoint(legacyHome), res));
    try {
      const refused = await acquireHomeLock(aliases.localhost, { probeTimeoutMs: 1000 }).then((l) => { l.release(); return null; }, (e) => e);
      check("[legacy] a legacy-key holder refuses the UNC spelling's claim (HomeOwnedError, pid carried)", refused instanceof HomeOwnedError && refused.ownerPid === 4242);
      const p = await probeHomeOwner(aliases.localhost, { probeTimeoutMs: 1000 });
      check("[legacy] probeHomeOwner reports the legacy holder", p.held === true && p.pid === 4242);
      check("[legacy] the LOCAL spelling does not probe the legacy key (it is never computed) and still acquires", await (async () => { try { (await acquireHomeLock(home)).release(); return true; } catch { return false; } })());
    } finally { await new Promise((res) => oldDaemon.close(res)); }
    const legacyGuardTarget = `\\\\.\\pipe\\loom-start-${guardKeyForCanonicalHome(legacyHome, port)}`;
    const oldLauncher = net.createServer();
    await new Promise((res) => oldLauncher.listen(legacyGuardTarget, res));
    try {
      const r = await acquireStartGuard({ loomHome: aliases.localhost, port });
      check("[legacy] a legacy start-guard holder refuses the UNC spelling (EADDRINUSE)", r.acquired === false && r.code === "EADDRINUSE");
      if (r.acquired) r.release();
    } finally { await new Promise((res) => oldLauncher.close(res)); }
  }

  // ── fail closed: a loopback UNC that cannot be mapped or verified (needs no reachable share: the fold falls back) ──
  const port2 = await reserveHermeticPort();
  const nonAdmin = `\\\\localhost\\no-such-share-4d5e600a\\x`;
  const absent = ["Q", "Y", "Z"].find((l) => !fs.existsSync(`${l}:\\`));
  // The `\\?\UNC\` / `\\.\UNC\` prefixes survive the realpath fold only when nothing resolves (an absent drive), so that is
  // where the prefix handling is observable.
  const unmappable = {
    "non-admin loopback share": nonAdmin,
    "non-admin share of a compressed ipv6-literal ::1": `\\\\0--1.ipv6-literal.net\\no-such-share-4d5e600a\\x`,
    ...(absent ? {
      [`admin share of an absent drive (${absent}$)`]: `\\\\localhost\\${absent}$\\x`,
      [`\\\\?\\UNC admin share of an absent drive (${absent}$)`]: `\\\\?\\UNC\\localhost\\${absent}$\\x`,
      [`\\\\.\\UNC admin share of an absent drive (${absent}$)`]: `\\\\.\\UNC\\localhost\\${absent}$\\x`,
      [`compressed ipv6-literal admin share of an absent drive (${absent}$)`]: `\\\\0--1.ipv6-literal.net\\${absent}$\\x`,
    } : {}),
  };
  for (const [name, unc] of Object.entries(unmappable)) {
    check(`[closed] ${name}: loopbackUncRefusal names the local-path remedy`, /Use the local path/.test(loopbackUncRefusal(unc) ?? ""));
    const e = await acquireHomeLock(unc).then((l) => { l.release(); return null; }, (x) => x);
    check(`[closed] ${name}: acquireHomeLock refuses with an actionable, typed (non-HomeOwned) error`, e instanceof Error && !(e instanceof HomeOwnedError) && e.code === "ELOOPBACKUNC" && /Use the local path/.test(e.message));
    const pe = await probeHomeOwner(unc).then(() => null, (x) => x);
    check(`[closed] ${name}: probeHomeOwner throws the same typed message (never a fail-open "not held")`, pe instanceof Error && pe.code === "ELOOPBACKUNC" && /Use the local path/.test(pe.message));
    const r = await acquireStartGuard({ loomHome: unc, port: port2 });
    check(`[closed] ${name}: acquireStartGuard returns ELOOPBACKUNC with a message`, r.acquired === false && r.code === "ELOOPBACKUNC" && /Use the local path/.test(r.message ?? ""));
  }
  // A REMOTE host is never remapped nor refused (its aliases cannot be proven the same machine): unchanged string key.
  const remote = `\\\\not-this-computer-4d5e600a.invalid\\share\\x`;
  check("[remote] a non-loopback UNC host is neither remapped nor refused", loopbackUncRefusal(remote) === null && legacyCanonicalLoomHome(remote) === null && canonicalLoomHome(remote) === foldLoomHome(remote));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
