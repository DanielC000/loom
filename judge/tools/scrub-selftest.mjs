#!/usr/bin/env node
// Self-test of lib/scrub.mjs and of every judge writer that uses it (run.mjs, run-chunk.mjs, run-mutants.mjs):
// no spelling of the home path survives, and each writer, run with the scrubber stubbed out, does leak (so a clean result could have failed).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scrubCheck } from "../mutants/classify.mjs";
import { judgeLabels, tooLong } from "./check-label-length.mjs";
import { extraBareNames, mangledBareNames, askWindows, askWsl, CMD_ARGS, decodeCmdOutput, extraHosts, leaksHome, leaksHomeBytes, linuxHomes, mentionsLinuxHome, pipeScrubbed, resolveScrubOpts, scrubBuffer, scrubChecked, scrubHome, scrubWarning, wslWindowsIdentity } from "../lib/scrub.mjs";

let failures = 0;
const t = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures++; };
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Hand-written, independent of lib/scrub.mjs: every spelling of C:\Users\<n> (and the POSIX homes) a judge log can hold.
const spellingsOf = (n, drive = "C") => [
  `${drive}:\\Users\\${n}`, `${drive}:\\\\Users\\\\${n}`, `${drive}:\\\\\\\\Users\\\\\\\\${n}`, `${drive}:/Users/${n}`,
  `/${drive.toLowerCase()}/Users/${n}`, `/mnt/${drive.toLowerCase()}/Users/${n}`,
  `${drive}%3A%5CUsers%5C${n}`, `${drive}%3A%2FUsers%2F${n}`, `${drive}%3a%5cUsers%5c${n}`, `${drive}:%5CUsers%5C${n}`,
  `/home/${n}`, `/Users/${n}`,
];

const fakeOwner = "some.owner";
const opts = { home: `C:\\Users\\${fakeOwner}`, user: fakeOwner, ci: false, wsl: false };
for (const [i, s] of spellingsOf(fakeOwner).entries()) {
  t(`scrubbed: spelling #${i} of the home path`, scrubHome(`x ${s}\\y z`, opts) === "x <home>\\y z" || scrubHome(`x ${s}/y z`, opts) === "x <home>/y z");
  t(`scrubbed inside a URL/JSON context: spelling #${i}`, !scrubHome(`{"u":"file:///${s}/q"}`, opts).includes(fakeOwner));
}
t("a POSIX home given as the home dir is scrubbed", scrubHome("a /home/some.owner/b", { home: "/home/some.owner", user: fakeOwner, ci: false, wsl: false }) === "a <home>/b");
t("the placeholder replaces only the path", scrubHome("x C:/Users/some.owner/a y", opts) === "x <home>/a y");
t("text without the path is unchanged", scrubHome("no path /home/other C:\\Users\\other /mnt/c/Users/other", opts) === "no path /home/other C:\\Users\\other /mnt/c/Users/other");
t("a longer user name sharing the prefix is not partly scrubbed", scrubHome("C:\\Users\\some.owner2\\x /home/some.owner-b/y C:\\Users\\some.ownerX", opts) === "C:\\Users\\some.owner2\\x /home/some.owner-b/y C:\\Users\\some.ownerX");
t("a path at the end of a sentence still scrubs", scrubHome("see C:\\Users\\some.owner. Next", opts) === "see <home>. Next");
t("a differently cased spelling is scrubbed when case-insensitive", scrubHome("c:\\users\\SOME.OWNER\\x", { ...opts, ci: true }) === "<home>\\x");
t("a differently cased Windows-style spelling is scrubbed even when case-sensitive", scrubHome("c:\\users\\SOME.OWNER\\x", opts) === "<home>\\x" && scrubHome("/MNT/C/USERS/SOME.OWNER/x", opts) === "<home>/x");
t("a differently cased POSIX spelling follows the case switch", scrubHome("/HOME/SOME.OWNER/x", opts) === "/HOME/SOME.OWNER/x" && scrubHome("/HOME/SOME.OWNER/x", { ...opts, ci: true }) === "<home>/x");
t("a regex metacharacter in the name is matched literally", scrubHome("a/home/someXowner/b", { home: "/home/some.owner", user: fakeOwner, ci: false, wsl: false }) === "a/home/someXowner/b");
t("an empty home and user scrub nothing", scrubHome("abc", { home: "", user: "" }) === "abc");

// The shape that leaked into a committed log: a German wsl.exe warning (UTF-8 quotes and umlaut) naming the profile's .wslconfig, as UTF-8 and as wsl.exe's own UTF-16LE.
const wslLine = `wsl: Unbekannter Schl\u00fcssel \u201ewsl2.pageReporting\u201c in C:\\Users\\${fakeOwner}\\.wslconfig:6\n`;
const wslClean = "wsl: Unbekannter Schl\u00fcssel \u201ewsl2.pageReporting\u201c in <home>\\.wslconfig:6\n";
t("a German wsl.exe .wslconfig warning is scrubbed as text", scrubHome(wslLine, opts) === wslClean);
t("the same warning as UTF-8 bytes is scrubbed", scrubBuffer(Buffer.from(wslLine, "utf8"), opts) === wslClean);
t("the same warning as UTF-16LE bytes is scrubbed", scrubBuffer(Buffer.from(wslLine, "utf16le"), opts) === wslClean);
t("the same warning as BOM-prefixed UTF-16LE bytes is scrubbed", scrubBuffer(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(wslLine, "utf16le")]), opts) === wslClean);
t("control: UTF-16LE bytes read as UTF-8 hide the path from a plain scrub", scrubHome(Buffer.from(wslLine, "utf16le").toString("utf8"), opts).includes(fakeOwner[0]) && scrubHome(Buffer.from(wslLine, "utf16le").toString("utf8"), opts) !== wslClean);

// Lines are classified by their terminator (`0a 00` ends a UTF-16LE line, a bare `0a` a UTF-8 one), and the output is checked fail-closed.
const homePath = `C:\\Users\\${fakeOwner}\\x`;
const u16 = (s) => Buffer.from(s, "utf16le");
const BOM = Buffer.from([0xff, 0xfe]);
const cat = (...b) => Buffer.concat(b);
const run = (b) => scrubChecked(b, opts);
// the earlier classifier: a line is UTF-16LE only if it holds a NUL, and a leading NUL is dropped only after such a line
function oldScrubBuffer(buf) {
  const lines = [];
  let prev16 = false;
  for (let start = 0; start <= buf.length; ) {
    const nl = buf.indexOf(0x0a, start);
    let piece = buf.subarray(start, nl < 0 ? buf.length : nl);
    if (prev16 && piece[0] === 0) piece = piece.subarray(1);
    const utf16 = piece.includes(0) || (piece[0] === 0xff && piece[1] === 0xfe);
    lines.push(piece.toString(utf16 ? "utf16le" : "utf8").replace(/^\uFEFF/, ""));
    prev16 = utf16;
    if (nl < 0) break;
    start = nl + 1;
  }
  return scrubHome(lines.join("\n"), opts);
}
const neverLeaks = (r) => !r.text.includes(fakeOwner) && !leaksHome(r.text, opts) && (r.refused || r.text.includes("<home>"));
const cyrillic = "\u041f\u0440\u0438\u0432\u0435\u0442";
const cyrAndPath = cat(u16(`${cyrillic}\n`), u16(`${homePath}\n`));
t("an all-Cyrillic UTF-16LE line (no NUL byte) followed by a path line scrubs the path", run(cyrAndPath).text === `${cyrillic}\n<home>\\x\n` && !run(cyrAndPath).refused);
t("control: the earlier classifier mangles that path line into text the leak check flags", leaksHome(oldScrubBuffer(cyrAndPath), opts));
t("a U+010A (`0a 01`) UTF-16LE line followed by a path line ends scrubbed or refused, never leaked", neverLeaks(run(cat(u16("\u010a\u010a\u010a\n"), u16(`${homePath}\n`)))));
t("a mixed line (UTF-8 bytes then UTF-16LE, odd parity) is scrubbed", run(cat(Buffer.from("abc"), u16(`${homePath}\n`))).text === "abc<home>\\x\n");
t("a UTF-8 line with a stray NUL inside the home path is scrubbed", run(Buffer.from(`C:\\Users\\some.o\0wner\\x\nnext\n`)).text === "<home>\\x\nnext\n");
t("a UTF-8 line with a stray NUL ahead of it is scrubbed", run(Buffer.from(`okk\n\0${homePath}\n`)).text === "okk\n<home>\\x\n");
t("a multi-line UTF-16LE log scrubs every line and keeps their order", run(u16(`a ${homePath}\nb ${homePath}\\y\nc\n`)).text === "a <home>\\x\nb <home>\\x\\y\nc\n");
t("a UTF-16LE line then a UTF-8 line then a UTF-16LE line each scrub", run(cat(u16(`${homePath}\n`), Buffer.from(`${homePath}\n`), u16(`${homePath}\n`))).text === "<home>\\x\n<home>\\x\n<home>\\x\n");
const bomBytes = cat(BOM, u16("\u040a\u0416"), u16("\n"), u16(`${homePath}\n`));
t("a BOM line with no NUL byte and a character holding `0a` (U+040A) stays one line, the next line scrubs", run(bomBytes).text === "\u040a\u0416\n<home>\\x\n");
t("an unterminated BOM line with no NUL byte decodes as UTF-16LE", run(cat(BOM, u16("\u0416\u0416"))).text === "\u0416\u0416");
t("CRLF in UTF-8 and in UTF-16LE is kept", run(Buffer.from(`a ${homePath}\r\nb\r\n`)).text === "a <home>\\x\r\nb\r\n" && run(u16(`a ${homePath}\r\nb\r\n`)).text === "a <home>\\x\r\nb\r\n");
t("an odd trailing byte after a UTF-16LE line, and after an unterminated one, is kept and nothing leaks", run(cat(u16(`${homePath}\n`), Buffer.from([0x41]))).text === "<home>\\x\nA" && neverLeaks(run(cat(u16(homePath), Buffer.from([0x41])))));
t("an empty buffer scrubs to an empty string", run(Buffer.alloc(0)).text === "");

const shifted = u16(` ${homePath}`).subarray(1).toString("utf16le");
t("control (leak check): flags the plain path, the NUL-interleaved path, the byte-swapped path and a bare user name", [
  homePath, u16(homePath).toString("latin1"), shifted, `who ${fakeOwner} said`, Buffer.from(homePath, "latin1").toString("utf16le"),
].every((s) => leaksHome(s, opts)));
t("the leak check passes scrubbed text, a user name glued to letters and unrelated CJK", ["<home>\\x", "some.ownerx and xsome.owner", "\u6f22\u5b57\u6f22\u5b57"].every((s) => !leaksHome(s, opts)));
t("the leak check refuses a user name glued to digits only (a collapsed ls -l column)", ["1some.owner22 x", "some.owner2"].every((s) => leaksHome(s, opts)));
const refusedRun = scrubChecked(Buffer.from(`leak ${homePath}\n`), opts, { scrub: (b) => b.toString("utf8") });
t("text that still leaks is withheld and replaced by one SCRUB-REFUSED line naming nothing", refusedRun.refused && /^SCRUB-REFUSED: [^\n]*\n$/.test(refusedRun.text) && !refusedRun.text.includes(fakeOwner));

const ciOpts = { home: "/home/runner", user: "runner" };
const ciLine = "at async runScenarios (file:///home/runner/work/loom/loom/judge/lib/runner.mjs:280:9)";
t("the public hosted-runner user: its home path is scrubbed, the repo file runner.mjs is not a leak, so a stack line naming it is kept", scrubHome(ciLine, ciOpts) === "at async runScenarios (file://<home>/work/loom/loom/judge/lib/runner.mjs:280:9)" && !scrubChecked(Buffer.from(`${ciLine}\n`), ciOpts).refused);
t("control: a real user's bare name is still refused, and the hosted-runner home path alone is still a leak", leaksHome("who fakeowner said", { home: "/home/fakeowner", user: "fakeowner" }) && leaksHome("/home/runner/x", ciOpts));

// 8.3 short names: `some.owner` is not 8.3-safe, so Windows can hand out SOMEOW~1 (spaces and dots dropped, uppercased, first 6 chars)
const win = { ...opts, ci: true, short: true, wsl: false };
t("a short-name profile path is scrubbed (native)", scrubHome("C:\\Users\\SOMEOW~1\\AppData\\Local\\Temp", win) === "<home>\\AppData\\Local\\Temp");
t("a short-name profile path is scrubbed (lower case, forward slash, ~12)", scrubHome("c:/users/someow~12/x", win) === "<home>/x");
t("a short-name profile path is scrubbed (escaped, MSYS, WSL, URL-encoded)", ["C:\\\\Users\\\\SOMEOW~1\\\\x", "/c/Users/SOMEOW~1/x", "/mnt/c/Users/SOMEOW~1/x", "C%3A%5CUsers%5CSOMEOW~1%5Cx"].every((s) => !scrubHome(s, win).includes("SOMEOW")));
t("a short-name profile path on a drive other than the profile's is scrubbed too (D:, /mnt/e, MSYS)", ["D:\\Users\\SOMEOW~1\\x", "/mnt/e/Users/SOMEOW~1/x", "/z/Users/SOMEOW~1/x"].every((p) => scrubHome(p, win).startsWith("<home>")));
t("a short name is left alone off Windows", scrubHome("C:\\Users\\SOMEOW~1\\x", { ...opts, short: false }) === "C:\\Users\\SOMEOW~1\\x");
t("another profile's short name is left alone", scrubHome("C:\\Users\\OTHERP~1\\x", win) === "C:\\Users\\OTHERP~1\\x");
t("an 8.3-safe name gets no short form", scrubHome("C:\\Users\\ALEX~1\\x", { home: "C:\\Users\\alex", user: "alex", ci: true, short: true, wsl: false }) === "C:\\Users\\ALEX~1\\x");
t("a short name followed by a name character is not scrubbed", scrubHome("C:\\Users\\SOMEOW~1x", win) === "C:\\Users\\SOMEOW~1x");

// WSL: the Linux user and the Windows user differ. Windows-style forms scrub case-insensitively everywhere; only the WINDOWS user's bare name is refused.
const wslOpts = { home: "/home/fakewsl", user: "fakewsl", ci: false, wsl: true, winUsers: ["fakewin"] };
const wslScrub = (s) => scrubHome(s, wslOpts);
t("WSL: a /mnt/c/Users/<windows user> path in WSL-side output is scrubbed", wslScrub("PATH=/mnt/c/Users/fakewin/AppData/x:/usr/bin") === "PATH=<home>/AppData/x:/usr/bin");
t("WSL: an upper-case C:\\USERS\\<WINDOWS USER> path is scrubbed with ci off", wslScrub("at C:\\USERS\\FAKEWIN\\y") === "at <home>\\y" && wslScrub("c:/users/FakeWin/y") === "<home>/y" && wslScrub("C%3A%5CUSERS%5CFAKEWIN%5Cy") === "<home>%5Cy");
t("WSL: the Linux user's /home path is still scrubbed, case-sensitively", wslScrub("/home/fakewsl/z") === "<home>/z" && wslScrub("/HOME/FAKEWSL/z") === "/HOME/FAKEWSL/z");
t("WSL: a /mnt/c/users/<windows user> path in any case is scrubbed", wslScrub("/MNT/C/USERS/FAKEWIN/q") === "<home>/q");
t("WSL: an 8.3 short form of a long Windows user name is scrubbed", scrubHome("/mnt/c/Users/FAKEWI~1/x", { ...wslOpts, winUsers: ["fake.winuser"] }) === "<home>/x");
const phrase = Buffer.from("my name is fakewsl and fakewsl said hi\n");
t("WSL: the fixture phrase with the Linux user's bare name is NOT refused", !leaksHome(phrase.toString(), wslOpts) && !scrubChecked(phrase, wslOpts).refused && scrubChecked(phrase, wslOpts).text === phrase.toString());
t("WSL: the Windows user's bare name IS refused", leaksHome("who fakewin said", wslOpts) && scrubChecked(Buffer.from("who FAKEWIN said\n"), wslOpts).refused);
t("WSL: a /mnt/c/Users line and an upper-case C:\\USERS line pass the checked scrub, scrubbed", [["/mnt/c/Users/fakewin/x", "<home>/x"], ["C:\\USERS\\FAKEWIN\\x", "<home>\\x"]].every(([p, want]) => { const r = scrubChecked(Buffer.from(`${p}\n`), wslOpts); return !r.refused && r.text === `${want}\n`; }));
t("control: a scrubber that only knows the Linux user leaves the Windows-side path in WSL output", scrubHome("/mnt/c/Users/fakewin/x", { ...wslOpts, winUsers: [] }) === "/mnt/c/Users/fakewin/x" && leaksHome("/mnt/c/Users/fakewin/x", { ...wslOpts, winUsers: [] }) === false);
t("WSL: a Windows path whose user could not be derived is a name-free SCRUB-WARNING", /^SCRUB-WARNING: [^\n]*\n$/.test(scrubWarning({ ...wslOpts, winUsers: [] })) && !scrubWarning({ ...wslOpts, winUsers: [] }).includes("fakewsl") && scrubWarning(wslOpts) === null && scrubWarning({ ...wslOpts, wsl: false, winUsers: [] }) === null);
const ident = (run, env = {}) => wslWindowsIdentity({ run: () => run, env });
t("WSL identity: the user and profile come from cmd.exe output", JSON.stringify(ident("fakewin\r\nC:\\Users\\fakewin\r\n")) === JSON.stringify({ names: ["fakewin"], drive: "C" }));
t("WSL identity: a profile folder that differs from the user name adds both, on its own drive", JSON.stringify(ident("fakewin\r\nD:\\Users\\fakewin.old\r\n")) === JSON.stringify({ names: ["fakewin", "fakewin.old"], drive: "D" }));
t("WSL identity: unexpanded %VARS% and no output derive nothing, never a bogus name", ident("%USERNAME%\r\n%USERPROFILE%\r\n").names.length === 0 && ident("").names.length === 0);
t("WSL identity: a WSLENV USERPROFILE (Windows or /mnt form) and JUDGE_SCRUB_EXTRA_USERS fill in when cmd.exe gave nothing", JSON.stringify(ident("", { USERPROFILE: "/mnt/e/Users/fakeenv", JUDGE_SCRUB_EXTRA_USERS: "fakex, fakey" })) === JSON.stringify({ names: ["fakeenv", "fakex", "fakey"], drive: "E" }) && ident("", { USERPROFILE: "C:\\Users\\fakeenv2" }).names[0] === "fakeenv2");

// cmd.exe stand-in: evaluates the echo chain of its `/c` argument against a fake environment and writes UTF-16LE with `/u`, else the given OEM code page.
const CP850 = { "\u00e9": 0x82 };
const CP866 = { "\u0418": 0x88, "\u0432": 0xa2, "\u0430": 0xa0, "\u043d": 0xad };
const fakeCmd = (env, oem = {}) => (cmd, args) => {
  if (cmd !== "cmd.exe" || args[args.indexOf("/c") + 1] === undefined) return { status: 1, stdout: Buffer.alloc(0) };
  const lines = args[args.indexOf("/c") + 1].split("&").map((p) => p.replace(/^echo /, "").replace(/%(\w+)%/g, (m, k) => env[k] ?? m));
  const text = `${lines.join("\r\n")}\r\n`;
  return { status: 0, stdout: args.includes("/u") ? Buffer.from(text, "utf16le") : Buffer.from([...text].map((c) => oem[c] ?? c.charCodeAt(0))) };
};
const cyrUser = "Иван";
const jose = "Jos\u00e9";
const win1 = { USERNAME: jose, USERPROFILE: `C:\\Users\\${jose}` };
t("WSL cmd.exe: a non-ASCII user name comes back from `/u` UTF-16LE output exactly", askWindows(fakeCmd(win1)) === `${jose}\r\nC:\\Users\\${jose}\r\n`);
t("WSL cmd.exe: the query names both %USERNAME% and %USERPROFILE%, so a profile folder that differs from the user is found", ident(askWindows(fakeCmd({ USERNAME: "fakewin", USERPROFILE: "C:\\Users\\fakewin.old" }))).names.join() === "fakewin,fakewin.old");
const josePath = `/mnt/c/Users/${jose}/x`;
const viaCmd = (env, oem) => ({ home: "/home/fakewsl", user: "fakewsl", ci: false, wsl: true, env: {}, run: () => askWindows(fakeCmd(env, oem)) });
t("WSL: resolveScrubOpts derives the Windows user through its `run` seam, and that user's non-ASCII paths are then scrubbed", resolveScrubOpts(viaCmd(win1)).winUsers.join() === jose && scrubHome(josePath, viaCmd(win1)) === "<home>/x");
const cyrEnv = { USERNAME: cyrUser, USERPROFILE: `C:\\Users\\${cyrUser}` };
t("WSL: a Cyrillic Windows user is derived and scrubbed the same way", scrubHome(`/mnt/c/Users/${cyrUser}/x`, viaCmd(cyrEnv)) === "<home>/x" && resolveScrubOpts(viaCmd(cyrEnv)).winUsers.join() === cyrUser);
const oemJose = askWindows((c, a) => fakeCmd(win1, CP850)(c, a.filter((x) => x !== "/u")));
const oemIvan = askWindows((c, a) => fakeCmd(cyrEnv, CP866)(c, a.filter((x) => x !== "/u")));
t("WSL: OEM-encoded cmd.exe output (CP850 \"Jos\u00e9\", CP866 Cyrillic) is rejected by the decoder, not decoded into a wrong name", oemJose === "" && oemIvan === "");
t("WSL: a rejected decode ends in the name-free SCRUB-WARNING, never a wrong name, and the non-ASCII path is not scrubbed", [[win1, CP850], [cyrEnv, CP866]].every(([env, cp]) => {
  const o = { ...viaCmd(env, cp), run: () => askWindows((c, a) => fakeCmd(env, cp)(c, a.filter((x) => x !== "/u"))) };
  return resolveScrubOpts(o).winUsers.length === 0 && /^SCRUB-WARNING/.test(scrubWarning(o) ?? "");
}));
t("WSL identity: a name holding U+FFFD or a control character is rejected, falling back to the next source", ident("Jos\ufffd\r\nC:\\Users\\Jos\ufffd\r\n").names.length === 0 && ident("a\u0007b\r\n").names.length === 0 && ident("Jos\ufffd\r\n", { JUDGE_SCRUB_EXTRA_USERS: jose }).names.join() === jose);
t("decoder: UTF-16LE with a BOM is accepted, an odd-length or unterminated buffer is not", decodeCmdOutput(cat(BOM, u16("ab\r\n"))) === "ab\r\n" && decodeCmdOutput(cat(u16("ab\r\n"), Buffer.from([0x41]))) === "" && decodeCmdOutput(u16("ab")) === "");
t("WSL: the cmd.exe query runs `/u`", CMD_ARGS.includes("/u") && /%USERNAME%/.test(CMD_ARGS.join(" ")) && /%USERPROFILE%/.test(CMD_ARGS.join(" ")));
if (fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop")) {
  const live = resolveScrubOpts({ wsl: true, home: "/home/x", user: "x" });
  t("WSL live: resolveScrubOpts derives a non-empty Windows user from cmd.exe interop", live.winUsers.length > 0 && live.winUsers.every((n) => !/[\ufffd%\\/]/.test(n)));
} else console.log("SKIP  WSL live: resolveScrubOpts derivation (not WSL, or no interop)");

// a path broken across two lines, and non-Latin names that only the offset-1 and byte-swapped views can find
t("a path split across two lines (UTF-8, LF and CRLF) is refused", ["C:\\Users\\some.\nowner\\x\n", "C:\\Users\\some.\r\nowner\\x\r\n", "C:\\Users\\some.own\ner\\x"].every((s) => scrubChecked(Buffer.from(s), opts).refused));
t("a path split across two lines in UTF-16LE (NUL-stripped view) is refused", leaksHomeBytes(u16("C:\\Users\\some.\r\nowner\\x"), opts) && leaksHomeBytes(u16("C:\\Users\\some.\nowner\\x"), opts));
t("control: the same split names without the user are not refused", !scrubChecked(Buffer.from("C:\\Users\\other.\nperson\\x\n"), opts).refused);
const ivan = "\u0418\u0432\u0430\u043d";
const cyr = { home: `C:\\Users\\${ivan}`, user: ivan, ci: false, wsl: false };
const ivanPath = u16(`C:\\Users\\${ivan}\\x`);
const odd = (b) => cat(Buffer.from([0x41]), b);
t("control (non-Latin user): the plain view finds the path, and a clean buffer is not flagged", leaksHomeBytes(ivanPath, cyr) && !leaksHomeBytes(u16("C:\\Users\\other\\x"), cyr));
t("a non-Latin user's UTF-16LE path at an ODD byte offset is found (only the offset-1 views can)", leaksHomeBytes(odd(ivanPath), cyr));
t("a non-Latin user's byte-swapped UTF-16 path is found (only the swapped views can)", leaksHomeBytes(Buffer.from(ivanPath).swap16(), cyr));
t("a non-Latin user's byte-swapped path at an odd offset is found (needs both)", leaksHomeBytes(odd(Buffer.from(ivanPath).swap16()), cyr));

const chunks = ["line /home/some.owner/a\nstart /home/so", "me.owner/b\nlast /home/some", ".owner"];
const lineOpts = { home: "/home/some.owner", user: fakeOwner, ci: false, wsl: false };
t("control: a per-chunk scrub leaks a path split across chunk boundaries", chunks.map((c) => scrubHome(c, lineOpts)).join("").includes(fakeOwner));
const out = [];
await pipeScrubbed(Readable.from(chunks), (l) => out.push(l), lineOpts);
t("a path split across chunk boundaries is scrubbed, because lines are re-assembled first", out.join("") === "line <home>/a\nstart <home>/b\nlast <home>");

// The three writers, end to end, in throwaway copies of the tree. `stubbed` swaps the scrubber for an identity copy: every writer must then leak.
const real = os.homedir();
const user = os.userInfo().username;
// A documentation address (RFC 5737) stands for the laptop's: the real one is never written here. Every writer below inherits it as JUDGE_SCRUB_EXTRA_HOSTS.
const HOST = "192.0.2.7";
process.env.JUDGE_SCRUB_EXTRA_HOSTS = HOST;
// a made-up user name stands for the box's; the real one is never written here
const BOX_USER = "quentin";
// the words are joined so this file and its log never carry the warning whole
const khWord = ["Permanently", "added"].join(" ");
const kh = (h) => `Warning: ${khWord} '${h}' (ED25519) to the list of known hosts.`;
const leaks = [real, encodeURIComponent(real), ...spellingsOf(user), HOST];
const stubScrub = `export const scrubHome = (t) => t; export const scrubText = (t) => t; export const scrubOwnOutput = () => {};
export function pipeScrubbed(r, w) { r.setEncoding("utf8"); r.on("data", (d) => w(d)); return new Promise((res) => r.on("end", res)); }\n`;
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };
const leakLines = `${JSON.stringify(leaks)}.forEach((s, i) => console.log("L" + i + " tail:" + s + "/x")); console.log(${JSON.stringify(kh("box.example.test"))});`;

// The reader stays away for a while, as one does on a loaded host: the list is bigger than a pipe, so it must still arrive whole.
const listSlowly = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [file, "--list"], { stdio: ["ignore", "pipe", "pipe"] });
  const out = [], err = [];
  child.stderr.on("data", (d) => err.push(d));
  setTimeout(() => child.stdout.on("data", (d) => out.push(d)), 1500);
  child.on("close", (status) => resolve({ status, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
});

async function exercise(stubbed) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ljscrub-"));
  try {
    const scrubFile = (j) => (stubbed ? put(path.join(j, "lib", "scrub.mjs"), stubScrub) : copy(path.join(root, "lib", "scrub.mjs"), path.join(j, "lib", "scrub.mjs")));
    // run.mjs itself: a scenario whose title and top-level output carry the paths
    const a = path.join(tmp, "a", "judge");
    fs.cpSync(root, a, { recursive: true, filter: (src) => !/[\\/](runs|slice-runs|goldens|conformance)$/.test(src) });
    scrubFile(a);
    put(path.join(a, "scenarios", "zz-leak.mjs"), `${leakLines}\nconsole.error("E tail:" + ${JSON.stringify(real)});\nexport default [{ id: "leaky", title: ${JSON.stringify(`t ${real}`)} }];\n`);
    const ra = await listSlowly(path.join(a, "run.mjs"));
    // run-chunk and run-mutants, over a stand-in run.mjs that prints every spelling unscrubbed
    const b = path.join(tmp, "b", "judge");
    scrubFile(b);
    copy(path.join(root, "tools", "run-chunk.mjs"), path.join(b, "tools", "run-chunk.mjs"));
    copy(path.join(root, "lib", "daemon-command.mjs"), path.join(b, "lib", "daemon-command.mjs"));
    put(path.join(b, "tools", "mutant-verdict-selftest.mjs"), "");
    copy(path.join(root, "mutants", "run-mutants.mjs"), path.join(b, "mutants", "run-mutants.mjs"));
    copy(path.join(root, "mutants", "verdict.mjs"), path.join(b, "mutants", "verdict.mjs"));
    for (const f of ["cli.mjs", "classify.mjs", "confirm.mjs", "script-args.mjs"]) copy(path.join(root, "mutants", f), path.join(b, "mutants", f));
    const mid = `m00-control-${encodeURIComponent(real)}`;
    put(path.join(b, "mutants", "mutants.mjs"), `export default [${JSON.stringify({ id: mid, control: true, file: "index.js", find: "", replace: "", what: "x" })}];\n`);
    put(path.join(tmp, "b", "packages", "daemon", "dist", "index.js"), "");
    put(path.join(b, "run.mjs"), `if (process.argv.includes("--list")) { console.log("s-" + ${JSON.stringify(real)} + "\\ttitle"); process.exit(0); }\n${leakLines}\nconsole.error("E tail:" + ${JSON.stringify(real)});\nprocess.exit(1);\n`);
    const crash = (name, body) => {
      put(path.join(b, name), `import { scrubOwnOutput } from "./lib/scrub.mjs";\nscrubOwnOutput(); scrubOwnOutput();\n${body}\n`);
      return spawnSync(process.execPath, [path.join(b, name)], { encoding: "utf8" });
    };
    const rt = crash("crash-throw.mjs", `throw new Error("boom " + ${JSON.stringify(real)} + "/x");`);
    const rr = crash("crash-reject.mjs", `await Promise.reject(new Error("boom " + ${JSON.stringify(real)} + "/x"));`);
    const rc = spawnSync(process.execPath, [path.join(b, "tools", "run-chunk.mjs"), "0/1"], { encoding: "utf8" });
    const logDir = path.join(tmp, "logs");
    const rm = spawnSync(process.execPath, [path.join(b, "mutants", "run-mutants.mjs"), "--log-dir", logDir], { encoding: "utf8" });
    const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), "utf8")).join("\n") : "";
    return {
      "run.mjs": { text: `${ra.stdout}\n${ra.stderr}`, ok: ra.status === 0 && ra.stdout.includes("leaky\t") },
      "run-chunk.mjs": { text: `${rc.stdout}\n${rc.stderr}`, ok: rc.status === 1 && /CHUNK 0\/1 EXIT=1/.test(rc.stdout) },
      "a synchronous throw": { text: `${rt.stdout}\n${rt.stderr}`, ok: rt.status === 1 && rt.stderr.includes("boom ") },
      "an unhandled rejection": { text: `${rr.stdout}\n${rr.stderr}`, ok: rr.status === 1 && rr.stderr.includes("boom ") },
      "run-mutants.mjs (stdout)": { text: `${rm.stdout}\n${rm.stderr}`, ok: rm.stdout.includes("m00-control-") },
      "run-mutants.mjs (log file)": { text: logs, ok: logs.includes("EXIT=") && logs.includes("L0 tail:") },
    };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const hasLeak = (text) => leaks.some((l) => text.toLowerCase().includes(l.toLowerCase()));
const clean = await exercise(false);
const stubbed = await exercise(true);
for (const w of Object.keys(clean)) {
  t(`${w}: ran to its normal end with real scrubbing`, clean[w].ok);
  t(`${w}: no spelling of the home path survives`, !hasLeak(clean[w].text));
  t(`${w}: a placeholder stands in for the path`, clean[w].text.includes("<home>"));
  t(`control (${w}): with the scrubber stubbed out the same run leaks, so the clean result above could have failed`, stubbed[w].ok && hasLeak(stubbed[w].text));
}
for (const w of ["run.mjs", "run-chunk.mjs", "run-mutants.mjs (log file)"]) {
  t(`${w}: ssh's known-hosts warning is refused at the writer and does not survive`, !clean[w].text.includes(khWord));
  t(`control (${w}): with the scrubber stubbed out the warning does reach the output`, stubbed[w].text.includes(khWord));
}
t("scrubOwnOutput called twice prints a fatal trace once", ["a synchronous throw", "an unhandled rejection"].every((w) => (clean[w].text.match(/boom /g) ?? []).length === 1));
t("a Buffer write passes through byte-exact and unscrubbed", (() => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import { scrubOwnOutput } from ${JSON.stringify(new URL("../lib/scrub.mjs", import.meta.url).href)}; scrubOwnOutput({ home: "/home/some.owner", user: "some.owner", ci: false, wsl: false }); process.stdout.write(Buffer.from([0xe2, 0x82])); process.stdout.write(Buffer.from([0xac])); process.stdout.write("/home/some.owner");`], { encoding: "buffer" });
  return r.stdout.equals(Buffer.concat([Buffer.from("€"), Buffer.from("<home>")]));
})());
const ts = (text) => text.replace(/<(?:home|host)>/g, "@");
t("every leaked line keeps its marker and tail after scrubbing (run.mjs)", leaks.every((_, i) => ts(clean["run.mjs"].text).includes(`L${i} tail:@`)));

// The WSL user's home on a Windows host: derived through an injectable wsl.exe query, scrubbed and refused as a PATH, its bare name never refused.
const winHost = { home: "C:\\Users\\fakewin", user: "fakewin", ci: true, wsl: false, winUsers: [] };
const withHomes = { ...winHost, linuxHomes: ["/home/fakewsl"] };
const wslSpawn = (r) => { const calls = []; const fn = (...a) => { calls.push(a); return r; }; fn.calls = calls; return fn; };
const okOut = (buf) => ({ status: 0, stdout: buf });
const asked = (buf) => askWsl(wslSpawn(okOut(buf)));
t("wsl.exe is asked for the user and home, stdin ignored and stderr dropped, bounded", (() => {
  const sp = wslSpawn(okOut(Buffer.from("fakewsl\n/home/fakewsl\n")));
  askWsl(sp);
  const [cmd, args, o] = sp.calls[0];
  return cmd === "wsl.exe" && args.join(" ") === "-e sh -c id -un; echo $HOME" && o.stdio[0] === "ignore" && o.stdio[2] === "ignore" && o.timeout > 0;
})());
t("WSL user: UTF-8 output derives the home", JSON.stringify(asked(Buffer.from("fakewsl\n/home/fakewsl\n"))) === JSON.stringify({ state: "ok", homes: ["/home/fakewsl"] }));
t("WSL user: UTF-16LE (BOM, CRLF) output derives the same home", JSON.stringify(asked(Buffer.concat([BOM, u16("fakewsl\r\n/home/fakewsl\r\n")]))) === JSON.stringify({ state: "ok", homes: ["/home/fakewsl"] }));
t("WSL user: a non-/home HOME is kept next to the /home/<user> form", asked(Buffer.from("fakewsl\n/srv/fakewsl\n")).homes.join() === "/home/fakewsl,/srv/fakewsl");
t("WSL user: a garbled name (U+FFFD or a control character) derives nothing: state failed", ["fake\ufffdwsl", "fake\x07wsl"].every((n) => { const r = asked(Buffer.from(`${n}\n/home/${n}\n`)); return r.state === "failed" && r.homes.length === 0; }));
t("WSL user: no wsl.exe (ENOENT) is absent, a non-zero exit or empty output is failed", askWsl(wslSpawn({ error: Object.assign(new Error("x"), { code: "ENOENT" }) })).state === "absent" && askWsl(wslSpawn({ status: 1, stdout: Buffer.from("fakewsl\n/home/fakewsl\n") })).state === "failed" && asked(Buffer.alloc(0)).state === "failed" && askWsl(wslSpawn({ status: null, error: new Error("timed out") })).state === "failed");
t("WSL user: JUDGE_SCRUB_EXTRA_HOMES adds absolute paths and drops the rest", linuxHomes({ env: { JUDGE_SCRUB_EXTRA_HOMES: "/home/fakeextra, relative/x ,/srv/fakey" } }).homes.join() === "/home/fakeextra,/srv/fakey");
t("WSL user: derived homes and the explicit list merge without duplicates", linuxHomes({ derive: true, run: () => ({ state: "ok", homes: ["/home/fakewsl"] }), env: { JUDGE_SCRUB_EXTRA_HOMES: "/home/fakewsl,/home/fakeextra" } }).homes.join() === "/home/fakewsl,/home/fakeextra");
t("WSL home: every path spelling is scrubbed on the Windows side", ["/home/fakewsl/x", "\\home\\fakewsl\\x", "\\\\home\\\\fakewsl\\\\x", "%2Fhome%2Ffakewsl%2Fx", "%2fhome%2ffakewsl%2fx"].every((p) => !scrubHome(`a ${p} b`, withHomes).includes("fakewsl")));
t("WSL home: a path is replaced, its tail kept; a longer user name sharing the prefix is left alone", scrubHome("see /home/fakewsl/x and /home/fakewsl2/y /home/fakewslx", withHomes) === "see <home>/x and /home/fakewsl2/y /home/fakewslx");
t("WSL home: a line reaching the checked scrub as UTF-8 and as UTF-16LE is scrubbed", [Buffer.from("log /home/fakewsl/x\n"), u16("log /home/fakewsl/x\r\n"), cat(BOM, u16("log /home/fakewsl/x\r\n"))].every((b) => { const r = scrubChecked(b, withHomes); return !r.refused && r.text.startsWith("log <home>/x"); }));
t("WSL home: a path broken across two lines is refused (the joined-lines view)", leaksHome("/home/fake\nwsl/x", withHomes) && scrubChecked(Buffer.from("/home/fake\nwsl/x\n"), withHomes).refused);
t("WSL home: the bare name is NOT refused, in text, UTF-16LE or a longer word", ["my name is fakewsl\n", "Fakewsl said hi\n"].every((s) => !leaksHome(s, withHomes) && !scrubChecked(Buffer.from(s), withHomes).refused && !scrubChecked(u16(s), withHomes).refused));
t("control: without the derived home the same Windows-side line leaks and is not refused", scrubHome("/home/fakewsl/x", winHost) === "/home/fakewsl/x" && !leaksHome("/home/fakewsl/x", winHost));
t("WSL home: only a /home/ mention triggers the query, once, in any encoding", (() => {
  const run = (b) => { let n = 0; const r = scrubChecked(b, { ...winHost, wslRun: () => { n++; return { state: "ok", homes: ["/home/fakewsl"] }; } }); return { n, r }; };
  const hits = [Buffer.from("x /home/fakewsl/y\n"), u16("x /home/fakewsl/y\r\n"), Buffer.from("x %2Fhome%2Ffakewsl\n"), Buffer.from("x \\home\\fakewsl\n")].map(run);
  const miss = run(Buffer.from("nothing to see, no path\n"));
  return hits.every((h) => h.n === 1 && !h.r.refused && !h.r.text.includes("fakewsl")) && miss.n === 0 && miss.r.text === "nothing to see, no path\n";
})());
t("WSL home: a failed derivation gives a name-free SCRUB-WARNING, an absent wsl.exe none", (() => {
  const w = (state) => scrubChecked(Buffer.from("x /home/fakewsl/y\n"), { ...winHost, wslRun: () => ({ state, homes: [] }) }).warning;
  return /^SCRUB-WARNING: [^\n]*\n$/.test(w("failed")) && !w("failed").includes("fakewsl") && w("absent") === null && w("ok") === null;
})());
t("WSL home: no warning without a /home/ mention, whatever wsl.exe would say", scrubChecked(Buffer.from("plain\n"), { ...winHost, wslRun: () => ({ state: "failed", homes: [] }) }).warning === null);
t("WSL home: the derivation is memoized per process", resolveScrubOpts({ deriveLinux: true }).linuxHomes === resolveScrubOpts({ deriveLinux: true }).linuxHomes);
const absentExe = path.join(os.tmpdir(), "no-such-wsl-exe-for-the-selftest");
// Separator spellings: the WSL user's bare name has no refusal backstop, so each spelling of the path must scrub on its own. Derived-home and WSL-host cases.
const looseShapes = [
  "/home\\fakewsl\\x", "\\home/fakewsl/x", "/home//fakewsl/x", "/home/./fakewsl/x", "\\/home\\/fakewsl\\/x", "\\\\home\\\\fakewsl\\\\x", "\\home\\.\\fakewsl\\x",
  "%2Fhome/fakewsl/x", "/home%2Ffakewsl/x", "%2Fhome%5Cfakewsl/x", "%2fhome%2ffakewsl%2fx", "\\\\wsl$\\Ubuntu\\home\\fakewsl\\x", "\\\\wsl.localhost\\Ubuntu\\home\\fakewsl\\x",
  "//wsl.localhost/Ubuntu/home/fakewsl/x", "//wsl$/Ubuntu/home/fakewsl/x", "\\\\wsl.localhost\\Ubuntu/home\\fakewsl/x",
];
const looseCases = [["derived home", withHomes], ["WSL host", wslOpts]];
for (const [label, o] of looseCases) {
  for (const s of looseShapes) {
    const r = scrubChecked(Buffer.from(`a ${s} b\n`), { ...o, wslRun: () => ({ state: "ok", homes: [] }) });
    t(`separator spelling (${label}): ${s} is scrubbed, never refused`, !r.refused && !r.text.includes("fakewsl") && r.text.includes("<home>") && r.text.endsWith(" b\n"));
    t(`separator spelling (${label}): ${s} is flagged by the leak check`, leaksHome(s, o));
  }
  t(`separator spelling (${label}): the trigger sees every shape, so the query runs`, looseShapes.every((s) => mentionsLinuxHome(Buffer.from(`x ${s}\n`)) && mentionsLinuxHome(u16(`x ${s}\r\n`))));
  t(`separator spelling (${label}): a longer user name, another user and the bare name are left alone`, ["/home//fakewsl2/y", "\\home\\fakewslx\\y", "/home/./other/y", "my fakewsl said"].every((s) => scrubHome(s, o) === s));
}
t("separator spelling: a path split across two lines is still refused", scrubChecked(Buffer.from("/home\\fake\nwsl/x\n"), withHomes).refused);
t("mixed-separator Windows paths never leak (scrubbed or refused)", ["C:\\Users/fakewin/x", "C:/Users\\fakewin\\x", "/mnt/c\\Users/fakewin/x"].every((s) => neverLeaks(scrubChecked(Buffer.from(`${s}\n`), { ...winHost, home: "C:\\Users\\fakewin" }))));
t("WSL host: UNC and mixed Windows-side paths for the Windows user never leak", ["\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\fakewin\\x", "/mnt/c\\Users/fakewin/x", "C:\\Users/fakewin/x"].every((s) => neverLeaks(scrubChecked(Buffer.from(`${s}\n`), wslOpts))));
t("an explicit JUDGE_WSL_EXE that does not exist is an absent wsl.exe, which draws no warning", (() => {
  const env = { JUDGE_WSL_EXE: absentExe };
  return linuxHomes({ derive: true, env }).state === "absent" && scrubChecked(Buffer.from("x /home/fakewsl/y\n"), { ...winHost, env }).warning === null;
})());
t("the memoized derivation honours the env it is given, not process.env", (() => {
  const a = resolveScrubOpts({ deriveLinux: true, env: { JUDGE_WSL_EXE: absentExe, JUDGE_SCRUB_EXTRA_HOMES: "/home/fakeone" } });
  const b = resolveScrubOpts({ deriveLinux: true, env: { JUDGE_WSL_EXE: absentExe, JUDGE_SCRUB_EXTRA_HOMES: "/home/faketwo" } });
  return a.linuxHomes.join() === "/home/fakeone" && b.linuxHomes.join() === "/home/faketwo";
})());
t("WSL home: scrub-log.mjs warns, name-free, when its query fails (a node stand-in that exits 1 as wsl.exe) and still scrubs an explicit home", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ljscrublog-"));
  try {
    const file = path.join(dir, "l.txt");
    fs.writeFileSync(file, "tee /home/fakewsl/x\n");
    const env = { ...process.env, JUDGE_WSL_EXE: process.execPath, JUDGE_SCRUB_EXTRA_HOMES: "/home/fakewsl" };
    const r = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), file], { env, encoding: "utf8" });
    return r.status === 0 && /^SCRUB-WARNING: /m.test(r.stderr) && !r.stderr.includes("fakewsl") && fs.readFileSync(file, "utf8") === "tee <home>/x\n";
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})());
// Windows ships an inbox wsl.exe even where no distro is installed (a hosted runner), and there the live query can only fail: a distro is the precondition of the live check.
const wslDistroCount = (spawn = spawnSync, exe = "wsl.exe") => {
  const r = spawn(exe, ["-l", "-q"], { timeout: 15000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  if (r.status !== 0 || !Buffer.isBuffer(r.stdout)) return 0;
  const text = r.stdout.includes(0) ? r.stdout.toString("utf16le") : r.stdout.toString("utf8");
  return text.split(/\r?\n/).map((l) => l.replace(/^﻿/, "").trim()).filter((l) => l && !/^docker-desktop(-data)?$/.test(l)).length;
};
const distroList = (text, status = 0) => wslSpawn({ status, stdout: Buffer.from(text, "utf16le") });
t("WSL distro probe: a listed distro counts, in UTF-16LE and UTF-8; the Docker Desktop helper distros do not", wslDistroCount(distroList("Ubuntu\r\ndocker-desktop\r\n")) === 1 && wslDistroCount(wslSpawn(okOut(Buffer.from("Ubuntu\n")))) === 1 && wslDistroCount(distroList("docker-desktop\r\ndocker-desktop-data\r\n")) === 0);
t("WSL distro probe: the inbox stub (non-zero exit, or empty output), a missing exe and a timeout count none", [distroList("no distro installed\r\n", 1), distroList(""), wslSpawn({ error: Object.assign(new Error("x"), { code: "ENOENT" }), status: null }), wslSpawn({ status: null, error: new Error("timed out") })].every((sp) => wslDistroCount(sp) === 0));
if (process.platform === "win32" && wslDistroCount() > 0) {
  const live = askWsl();
  t("WSL live: wsl.exe derives a home that is then scrubbed", live.state === "ok" && live.homes.every((h) => scrubHome(`a ${h}/x b`, { ...winHost, linuxHomes: live.homes }) === "a <home>/x b"));
} else console.log("SKIP  WSL live: wsl.exe derivation (not Windows, or no WSL distro installed)");

// Goldens: a home path in a recorded value (string or JSON) is written as `<home>`; a copy of lib/ with the scrubber stubbed must leak.
async function goldenWrites(libDir) {
  const { checkGolden } = await import(pathToFileURL(path.join(libDir, "golden.mjs")).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ljgold-"));
  try {
    const write = (name, value) => { checkGolden({ dir, name, value, updateGoldens: true }); return fs.readFileSync(path.join(dir, name + (typeof value === "string" ? ".txt" : ".json")), "utf8"); };
    return [write("s", `cwd ${real}/x`), write("o", { path: `${real}/x`, list: [`${user}`.length ? `${real}\\y` : ""] })].join("\n");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const goldenLib = path.join(root, "lib");
const stubLib = fs.mkdtempSync(path.join(os.tmpdir(), "ljgoldstub-"));
try {
  for (const f of ["golden.mjs", "normalize.mjs"]) copy(path.join(goldenLib, f), path.join(stubLib, f));
  put(path.join(stubLib, "scrub.mjs"), stubScrub);
  const real_ = await goldenWrites(goldenLib);
  t("a golden recorded from home-path-bearing values holds no spelling of the home path", !hasLeak(real_));
  t("a golden shows the placeholder where the home path was", real_.includes("<home>/x"));
  t("control (golden): with the scrubber stubbed out the same write leaks", hasLeak(await goldenWrites(stubLib)));
} finally { fs.rmSync(stubLib, { recursive: true, force: true }); }

const conformanceSrc = fs.readFileSync(path.join(root, "scenarios", "mcp-conformance.mjs"), "utf8");
t("the mcp-conformance log is written through scrubHome (source check, not a run)", /writeFileSync\([^;]*\.log`\), scrubHome\(run\.log\)\)/.test(conformanceSrc));

// check-label-length guard and scrubCheck (pure units; this selftest is in lib/pre-run.mjs, confirm-selftest is not)
const srcWith = (n) => ["c.check(\"", "a".repeat(n), "\", ok, \"d\");\nc.eq(`short`, 1, 1);"].join("");
t("the label-length guard finds a literal label over the cap and its line, and passes one at the cap", tooLong(srcWith(151)).length === 1 && tooLong(srcWith(151))[0].line === 1 && tooLong(srcWith(150)).length === 0);
const entry = { file: "f.mjs", label: "a".repeat(151) };
const problemsOf = (src, list) => judgeLabels({ "f.mjs": src }, list);
t("a NEW over-cap label is red, naming file, line and label", (() => { const p = problemsOf(srcWith(151), []); return p.length === 1 && p[0].startsWith("f.mjs:1 ") && p[0].includes(entry.label); })());
t("an allowlisted over-cap label is green", problemsOf(srcWith(151), [entry]).length === 0);
t("a STALE allowlist entry (label edited, or now within the cap) is red", problemsOf(srcWith(150), [entry]).length === 1 && /stale/.test(problemsOf(srcWith(150), [entry])[0]) && problemsOf(srcWith(152), [entry]).length === 2);

const multi = (eol) => ["c.check(\`", "a".repeat(100), "\${x}", "\n", "b".repeat(60), "\`, ok);"].join("").replace(/\n/g, eol);
t("a multi-line over-cap template label measures and keys the same as CRLF and as LF", (() => {
  const lf = tooLong(multi("\n")), crlf = tooLong(multi("\r\n"));
  return lf.length === 1 && crlf.length === 1 && lf[0].label === crlf[0].label && judgeLabels({ "f.mjs": multi("\r\n") }, [{ file: "f.mjs", label: lf[0].label }]).length === 0;
})());

const longLabel = "word ".repeat(40) + "ab";
t("scrubCheck keeps a 202-char label whole and cuts only the detail", scrubCheck(`${longLabel} -- ${"x".repeat(500)}`).startsWith(`${longLabel} -- `) && scrubCheck(`${longLabel} -- ${"x".repeat(500)}`).length < longLabel.length + 210);
t("scrubCheck passes null through and keeps a detail-less label whole", scrubCheck(null) === null && scrubCheck(longLabel) === longLabel);

// Live output (run.mjs, run-chunk): a line that still leaks after scrubbing is dropped to a fixed marker, never failing the run; a clean line is byte-identical.
const lineCases = (m) => {
  const leakLine = "who FAKEWIN said /mnt/c/Users/fakewin/x";
  const clean = "plain line /home/other/x €\r\n";
  const sink = [];
  return {
    "a clean line passes byte-identical": m.scrubLine(clean, wslOpts) === clean && m.scrubText(`${clean}tail`, wslOpts) === `${clean}tail`,
    "a leaking line becomes the marker, keeping its terminator": m.scrubLine(`${leakLine}\r\n`, wslOpts) === `${m.REFUSED_LINE}\r\n` && m.scrubLine(leakLine, wslOpts) === m.REFUSED_LINE,
    "only the leaking line of a multi-line string is replaced": m.scrubText(`a\n${leakLine}\nb\n`, wslOpts) === `a\n${m.REFUSED_LINE}\nb\n`,
    "a scrubbable path is scrubbed, not refused": m.scrubLine("at /mnt/c/Users/fakewin/x\n", wslOpts) === "at <home>/x\n",
    pipe: (async () => { await m.pipeScrubbed(Readable.from(["ok\nwho fake", "win said\nend"]), (l) => sink.push(l), wslOpts); return sink.join("") === `ok\n${m.REFUSED_LINE}\nend`; })(),
  };
};
const resolveCases = async (c) => Object.fromEntries(await Promise.all(Object.entries(c).map(async ([k, v]) => [k, await v])));
const realScrub = await import("../lib/scrub.mjs");
for (const [k, ok] of Object.entries(await resolveCases(lineCases(realScrub)))) t(`live line scrub: ${k}`, ok === true);
const mutDir = fs.mkdtempSync(path.join(os.tmpdir(), "ljscrubmut-"));
try {
  const src = fs.readFileSync(path.join(root, "lib", "scrub.mjs"), "utf8");
  const mutated = src.replace("check = leaksHome }", "check = () => false }");
  t("control: the mutant differs from the real module", mutated !== src);
  fs.writeFileSync(path.join(mutDir, "scrub.mjs"), mutated);
  const mutCases = await resolveCases(lineCases(await import(pathToFileURL(path.join(mutDir, "scrub.mjs")).href)));
  t("mutant (leak check removed): every leaking-line case fails, so the selftest could fail", mutCases["a leaking line becomes the marker, keeping its terminator"] === false && mutCases["only the leaking line of a multi-line string is replaced"] === false && mutCases.pipe === false);
  t("mutant (leak check removed): the clean-line case still passes, so the leak cases are what discriminate", mutCases["a clean line passes byte-identical"] === true);
} finally { fs.rmSync(mutDir, { recursive: true, force: true }); }
const ownRun = spawnSync(process.execPath, ["--input-type=module", "-e", `import { scrubOwnOutput } from ${JSON.stringify(new URL("../lib/scrub.mjs", import.meta.url).href)}; scrubOwnOutput(${JSON.stringify(wslOpts)}); process.stdout.write("keep\\nwho FAKEWIN said\\nkeep2\\n"); process.exitCode = 3;`], { encoding: "utf8" });
t("scrubOwnOutput: the leaking line is replaced, the others kept, and the exit code is unchanged", ownRun.stdout === `keep\n${realScrub.REFUSED_LINE}\nkeep2\n` && ownRun.status === 3);
t("a refused check line keeps its indent and status token, so the mutant classifier still sees it", realScrub.scrubLine(`  x who FAKEWIN said\n`, wslOpts) === `  x ${realScrub.REFUSED_LINE}\n` && realScrub.scrubLine(`  ! who FAKEWIN said\n`, wslOpts) === `  ! ${realScrub.REFUSED_LINE}\n` && realScrub.scrubLine(`✓ who FAKEWIN said\n`, wslOpts) === `✓ ${realScrub.REFUSED_LINE}\n`);
const warnRun = spawnSync(process.execPath, ["--input-type=module", "-e", `import { scrubText } from ${JSON.stringify(new URL("../lib/scrub.mjs", import.meta.url).href)}; scrubText("a /home/x/y\\nb /home/x/z\\n", ${JSON.stringify({ ...winHost, deriveLinux: true, winUsers: ["fakewin"] })}); process.env.JUDGE_WSL_EXE = "";`], { encoding: "utf8", env: { ...process.env, JUDGE_WSL_EXE: process.execPath } });
t("a failed WSL home query warns exactly once on stderr across many lines", (warnRun.stderr.match(/SCRUB-WARNING: wsl\.exe is present/g) ?? []).length === 1);

// Other machines' addresses (JUDGE_SCRUB_EXTRA_HOSTS) and ssh's known-hosts warning. The warning's words are joined here so this file and its log never carry them whole.
const hostOpts = { home: "/home/some.owner", user: fakeOwner, ci: false, wsl: false, hosts: [HOST] };
const noHosts = { ...hostOpts, hosts: [] };
t("an IPv4 address in extra hosts is scrubbed to a placeholder, bounded by digits and dots only", scrubHome(`to ${HOST} ok; ${HOST}. ${HOST}:22 ${HOST}0 1${HOST} ${HOST}x kh_${HOST} x-${HOST} ${HOST}.5 192.0.2.70`, hostOpts) === "to <host> ok; <host>. <host>:22 192.0.2.70 1192.0.2.7 <host>x kh_<host> x-<host> 192.0.2.7.5 192.0.2.70");
t("an address glued to a word is also a leak when left unscrubbed", leaksHome(`kh_${HOST}`, hostOpts) && leaksHome(`x-${HOST}`, hostOpts) && !leaksHome(`a ${HOST}0 x`, hostOpts) && !leaksHome(`a 1${HOST} x`, hostOpts));
t("an IPv6 address matches in the spelling it was given, bounded by hex digits and colons, and its other spelling is a recorded limitation", scrubHome("a 2001:db8::7 b x_2001:db8::7 2001:db8::77 2001:db8:0:0:0:0:0:7", { ...hostOpts, hosts: ["2001:db8::7"] }) === "a <host> b x_<host> 2001:db8::77 2001:db8:0:0:0:0:0:7");
const badHosts = (v) => realScrub.mangledExtraHosts({ JUDGE_SCRUB_EXTRA_HOSTS: v });
t("a malformed JUDGE_SCRUB_EXTRA_HOSTS (space separated, semicolons, an invalid entry) is refused, naming a count and no value", ["192.0.2.7 192.0.2.8", "192.0.2.7;192.0.2.8", `${HOST},bad host`, "/x"].every((v) => /not an IP address or host name/.test(badHosts(v) ?? "") && !badHosts(v).includes(HOST)));
const lsLineForMarker = `-rw-r--r-- 1 ${fakeOwner} staff 1 Dec 5 x`;
t("control: a well-formed, blank or unset JUDGE_SCRUB_EXTRA_HOSTS is not refused", [`${HOST}`, `${HOST}, box.lan ,2001:db8::7`, "", " ", ",,"].every((v) => badHosts(v) === null) && realScrub.mangledExtraHosts({}) === null);
t("an all-numeric token that is no IP address (a top-level domain is never numeric) and a 0x-prefixed one are refused; real addresses and names are not", ["192.0.2.999", "1.2.3", "1.2.3.4.5", "0x7f.0.0.1", "0x7f000001", "2130706433"].every((v) => badHosts(v) !== null && !badHosts(v).includes(v)) && ["192.0.2.7", "1.2.3.4", "box.lan", "a1.example", "2001:db8::7"].every((v) => badHosts(v) === null));
t("a trailing-dot host is not an entry the list accepts (ssh -G's own trailing dot is dropped by remoteHosts instead)", badHosts("box.lan.") !== null);
const noLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "ljnolog-"));
try {
  const noLog = path.join(noLogDir, "nolog.txt");
  for (const [tool, extra] of [["gated-run.mjs", ["--min-kb", "1", noLog, "--", process.execPath, "-e", "1"]], ["scrub-log.mjs", [noLog]]]) {
    const r = spawnSync(process.execPath, [path.join(root, "tools", tool), ...extra], { encoding: "utf8", env: { ...process.env, JUDGE_SCRUB_EXTRA_HOSTS: `${HOST} 192.0.2.8` } });
    t(`${tool} refuses a malformed JUDGE_SCRUB_EXTRA_HOSTS with exit 2, writing no log and not echoing the value`, r.status === 2 && /JUDGE_SCRUB_EXTRA_HOSTS/.test(r.stderr) && !r.stderr.includes(HOST) && !fs.existsSync(noLog));
  }
} finally { fs.rmSync(noLogDir, { recursive: true, force: true }); }
t("the refusal marker names what survived by category, never the value", (() => {
  const a = scrubChecked(Buffer.from(`${kh("box.example.test")}\n`), noHosts).text;
  const b = scrubChecked(Buffer.from(`${lsLineForMarker}\n`), opts).text;
  const c = scrubChecked(Buffer.from(`${kh("box.example.test")}\n${lsLineForMarker}\n`), opts).text;
  return /known-hosts warning survived/.test(a) && !/home path/.test(a) && /home path or user name survived/.test(b) && /home path or user name and ssh's known-hosts warning survived/.test(c) && ![a, b, c].some((x) => x.includes(HOST) || x.includes(khWord));
})());
t("a host name is matched case-insensitively, and not inside a longer name", scrubHome("via BOX.lan:22, boxes, box.lan.example", { ...hostOpts, hosts: ["box.lan"] }) === "via <host>:22, boxes, box.lan.example");
t("control: with no extra hosts the address is neither scrubbed nor refused", scrubHome(`to ${HOST}`, noHosts) === `to ${HOST}` && !leaksHome(`to ${HOST}`, noHosts));
t("an address left in text is a leak, in UTF-8, UTF-16LE and byte-swapped UTF-16", leaksHome(`to ${HOST}`, hostOpts) && leaksHomeBytes(u16(`to ${HOST}`), hostOpts) && leaksHomeBytes(Buffer.from(`to ${HOST}`, "utf16le").swap16(), hostOpts));
t("scrubChecked scrubs an address and does not refuse it", (() => { const r = scrubChecked(Buffer.from(`ssh to ${HOST} failed\n`), hostOpts); return !r.refused && r.text === "ssh to <host> failed\n"; })());
t("extraHosts keeps IPv4, IPv6 and names, lower-cased, and drops blanks and values with spaces", extraHosts({ JUDGE_SCRUB_EXTRA_HOSTS: ` ${HOST}, Box.Lan ,,bad host,2001:db8::7` }).join() === `${HOST},box.lan,2001:db8::7` && extraHosts({}).length === 0);
t("an IPv6 address is scrubbed like an IPv4 one", scrubHome("to 2001:db8::7 ok", { ...hostOpts, hosts: ["2001:db8::7"] }) === "to <host> ok");
const khLines = { "an RFC 5737 address": kh(HOST), "another address": kh("198.51.100.4"), "a host name": kh("box.example.test"), "an IPv6 address": kh("2001:db8::7") };
for (const [what, line] of Object.entries(khLines)) {
  t(`the known-hosts warning naming ${what} is refused with no extra hosts configured`, scrubChecked(Buffer.from(`${line}\n`), noHosts).refused && leaksHome(line, noHosts));
}
const khRefused = scrubChecked(Buffer.from(`ok\n${kh(HOST)}\nok\n`), hostOpts);
t("a refused file is replaced by the marker and carries neither the address nor the warning", khRefused.refused && /^SCRUB-REFUSED: /.test(khRefused.text) && !khRefused.text.includes(HOST) && !khRefused.text.includes(khWord));
t("a live line carrying the warning becomes the marker, its neighbours kept", realScrub.scrubText(`a\n${kh(HOST)}\nb\n`, hostOpts) === `a\n${realScrub.REFUSED_LINE}\nb\n`);
t("the warning in UTF-16LE bytes is refused too", scrubChecked(u16(`${kh("box.example.test")}\n`), noHosts).refused);
t("lines that merely contain 'added' or 'permanently' are not refused", ["3 files added to the index", "the user was added to the list", "permanently deleted", "Warning: permanent change"].every((l) => !leaksHome(l, noHosts) && !scrubChecked(Buffer.from(`${l}\n`), noHosts).refused));
t("loopback, any-address, documentation and private-range literals are NOT refused (a bare-literal layer was rejected: committed fixtures hold them, and a refusal ends a whole gated-run leg)", ["127.0.0.1", "0.0.0.0", "192.0.2.1", "198.51.100.4", "203.0.113.9", "10.0.0.5", "192.168.1.9", "172.16.0.2"].every((a) => !leaksHome(`connect ${a}:22`, noHosts)));
const lsLine = `-rw-r--r-- 1 ${fakeOwner} staff 1024 Dec  5 10:00 notes.txt`;
t("pin: a bare user name in an ls -l owner column is refused whole-word, glued to digits too, and a longer name is not", scrubChecked(Buffer.from(`${lsLine}\n`), opts).refused && leaksHome(lsLine, opts) && leaksHome(`-rw-r--r-- 1 ${fakeOwner}2 staff 1 Dec 5 x`, opts) && !leaksHome(`-rw-r--r-- 1 ${fakeOwner}x staff 1 Dec 5 x`, opts));
const hostOwn = spawnSync(process.execPath, ["--input-type=module", "-e", `import { scrubOwnOutput } from ${JSON.stringify(new URL("../lib/scrub.mjs", import.meta.url).href)}; scrubOwnOutput(); process.stdout.write("keep\\nvia ${HOST} ok\\n${kh("box.example.test")}\\nkeep2\\n");`], { encoding: "utf8" });
t("scrubOwnOutput (run.mjs, run-chunk.mjs): an address is scrubbed from the env, the warning line is refused, the rest kept", hostOwn.stdout === `keep\nvia <host> ok\n${realScrub.REFUSED_LINE}\nkeep2\n`);
const khPipe = [];
await pipeScrubbed(Readable.from([`first ${HOST}\n${kh("box.exam`, `ple.test")}\nlast\n`]), (l) => khPipe.push(l), hostOpts);
t("pipeScrubbed (the run-chunk stream): an address and a warning split across chunks are scrubbed and refused", khPipe.join("") === `first <host>\n${realScrub.REFUSED_LINE}\nlast\n`);
const khTmp = fs.mkdtempSync(path.join(os.tmpdir(), "ljscrubhost-"));
try {
  const logFile = path.join(khTmp, "log.txt");
  fs.writeFileSync(logFile, `ssh to ${HOST} ok\n`);
  const sl = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), logFile], { encoding: "utf8" });
  t("scrub-log: an address from the env is scrubbed and exits 0", sl.status === 0 && fs.readFileSync(logFile, "utf8") === "ssh to <host> ok\n");
  fs.writeFileSync(logFile, `${kh("box.example.test")}\n`);
  const slr = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), logFile], { encoding: "utf8", env: { ...process.env, JUDGE_SCRUB_EXTRA_HOSTS: "" } });
  t("scrub-log: a file with the warning (no hosts configured) is replaced by the marker and exits 1", slr.status === 1 && /^SCRUB-REFUSED: /.test(fs.readFileSync(logFile, "utf8")));
  const sshStub = path.join(khTmp, "ssh-g-stub.mjs");
  fs.writeFileSync(sshStub, `const m = process.env.STUB_G; if (m === "fail") process.exit(255); if (!process.argv.includes("-G")) { if (process.env.STUB_ID === "fail") process.exit(255); console.log(process.env.STUB_ID === "banner" ? "welcome" : "/home/stubbox"); console.log("${BOX_USER}"); process.exit(0); } console.log(m === "echo" ? "hostname " + process.argv.at(-1) : "hostname ${HOST}"); console.log("user wanda");\n`);
  const withStub = (g) => ({ ...process.env, LOOM_SSH_RUN_STUB: sshStub, STUB_G: g, JUDGE_SCRUB_EXTRA_HOSTS: "" });
  fs.writeFileSync(logFile, `ssh to ${HOST} ok\n`);
  const slRemote = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), "--remote", "judgebox-stub", logFile], { encoding: "utf8", env: withStub("ok") });
  t("scrub-log --remote: the address comes from `ssh -G` (a stub), not from the environment", slRemote.status === 0 && fs.readFileSync(logFile, "utf8") === "ssh to <host> ok\n");
  fs.writeFileSync(logFile, `ssh to ${HOST} ok\n`);
  const slEcho = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), "--remote", "judgebox-stub", logFile], { encoding: "utf8", env: withStub("echo") });
  t("scrub-log --remote: an unconfigured alias (ssh echoes it back) adds nothing to scrub and does not fail", slEcho.status === 0 && fs.readFileSync(logFile, "utf8") === `ssh to ${HOST} ok\n`);
  const nameLog = `owner ${BOX_USER.toUpperCase()}, ${BOX_USER}s, and wanda\n`;
  fs.writeFileSync(logFile, nameLog);
  const slName = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), "--remote", "judgebox-stub", logFile], { encoding: "utf8", env: withStub("ok") });
  t("scrub-log --remote: the login user (id -un over ssh) and ssh -G's user are replaced by <user> as whole words, a longer word is kept", slName.status === 0 && fs.readFileSync(logFile, "utf8") === "owner <user>, " + BOX_USER + "s, and <user>\n");
  for (const [why, env] of [["ssh could not run the login probe", { STUB_ID: "fail" }], ["the probe answered a banner", { STUB_ID: "banner" }]]) {
    fs.writeFileSync(logFile, nameLog);
    const r = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), "--remote", "judgebox-stub", logFile], { encoding: "utf8", env: { ...withStub("ok"), ...env } });
    t(`scrub-log --remote: ${why}: refused with exit 2, the file untouched`, r.status === 2 && fs.readFileSync(logFile, "utf8") === nameLog);
  }
  fs.writeFileSync(logFile, nameLog);
  const slEnvName = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), logFile], { encoding: "utf8", env: { ...process.env, JUDGE_SCRUB_BARE_NAMES: BOX_USER } });
  t("scrub-log: JUDGE_SCRUB_BARE_NAMES alone replaces that name, and nothing derived is added", slEnvName.status === 0 && fs.readFileSync(logFile, "utf8") === "owner <user>, " + BOX_USER + "s, and wanda\n");
  fs.writeFileSync(logFile, nameLog);
  const slBad = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), logFile], { encoding: "utf8", env: { ...process.env, JUDGE_SCRUB_BARE_NAMES: BOX_USER + " wanda" } });
  t("scrub-log: a malformed JUDGE_SCRUB_BARE_NAMES is refused with exit 2, the file untouched and the value not echoed", slBad.status === 2 && /JUDGE_SCRUB_BARE_NAMES/.test(slBad.stderr) && !slBad.stderr.includes(BOX_USER) && fs.readFileSync(logFile, "utf8") === nameLog);
  fs.writeFileSync(logFile, `ssh to ${HOST} ok\n`);
  const slFail = spawnSync(process.execPath, [path.join(root, "tools", "scrub-log.mjs"), "--remote", "judgebox-stub", logFile], { encoding: "utf8", env: withStub("fail") });
  t("scrub-log --remote: when `ssh -G` fails the run is refused with exit 2 and the file is untouched", slFail.status === 2 && fs.readFileSync(logFile, "utf8") === `ssh to ${HOST} ok\n`);
} finally { fs.rmSync(khTmp, { recursive: true, force: true }); }

// A configured user name (JUDGE_SCRUB_BARE_NAMES, or the box's from id -un): replaced by <user> as a whole word, refused when one survives; the Windows user words stay refuse-only.
const boxOpts = { ...opts, bareNames: [BOX_USER] };
t("a configured user name is replaced by <user> as a whole word in any case; a longer word and a name glued to letters are kept", scrubHome(`own ${BOX_USER[0].toUpperCase()}${BOX_USER.slice(1)} ${BOX_USER.toUpperCase()}: x ${BOX_USER}s x${BOX_USER}`, boxOpts) === `own <user> <user>: x ${BOX_USER}s x${BOX_USER}`);
t("a configured user name glued to digits (a collapsed ls -l column) is replaced", scrubHome(`x 12${BOX_USER}34 y`, boxOpts) === "x 12<user>34 y");
t("a configured user name inside a home path is replaced by <home> first, and the replacement text is no leak", scrubHome(`/home/${BOX_USER}/x ${BOX_USER}`, { ...boxOpts, wsl: true, linuxHomes: [`/home/${BOX_USER}`] }) === "<home>/x <user>" && !leaksHome("<home>/x <user>", boxOpts));
t("a configured user name that survives scrubbing is refused: split across two lines, and left by a scrubber that missed it", scrubChecked(Buffer.from(`own ${BOX_USER.slice(0, 4)}\n${BOX_USER.slice(4)}\n`), boxOpts).refused && scrubChecked(Buffer.from(`own ${BOX_USER}\n`), boxOpts, { scrub: (b) => b.toString() }).refused);
t("a configured user name in UTF-16LE bytes is decoded, replaced and kept", scrubChecked(u16(`own ${BOX_USER}\n`), boxOpts).text === "own <user>\n" && leaksHomeBytes(u16(`own ${BOX_USER}`), boxOpts) && !leaksHomeBytes(u16(`own ${BOX_USER}s`), boxOpts));
const survived = scrubChecked(Buffer.from(`own ${BOX_USER}\n`), boxOpts, { scrub: (b) => b.toString() });
t("the refusal marker names a category, never the name", /^SCRUB-REFUSED: another machine's user name survived scrubbing; \d+ bytes withheld\n$/.test(survived.text) && !survived.text.includes(BOX_USER));
t("the Windows user words keep their refuse-only behaviour: the bare name is refused, not replaced", scrubHome(`own ${fakeOwner} x`, opts) === `own ${fakeOwner} x` && leaksHome(`own ${fakeOwner} x`, opts));
t("no configured user name: nothing is replaced or refused", scrubHome(`own ${BOX_USER}`, opts) === `own ${BOX_USER}` && !leaksHome(`own ${BOX_USER}`, opts));
t("extraBareNames: lower-cased, de-duplicated; an entry under three characters, with a space or a path character is dropped", JSON.stringify(extraBareNames({ JUDGE_SCRUB_BARE_NAMES: `Quentin, quentin ,ab,a b,x/y,;x,wanda` })) === JSON.stringify(["quentin", "wanda"]));
t("resolveScrubOpts reads JUDGE_SCRUB_BARE_NAMES by default and lets an explicit bareNames win", JSON.stringify(resolveScrubOpts({ env: { JUDGE_SCRUB_BARE_NAMES: "Quentin" } }).bareNames) === '["quentin"]' && resolveScrubOpts({ env: { JUDGE_SCRUB_BARE_NAMES: "Quentin" }, bareNames: [] }).bareNames.length === 0);
const metaOpts = (n) => ({ ...opts, bareNames: [n] });
t("a configured name with a regex metacharacter is matched literally: `a.b` scrubs `a.b` and keeps `axb`", scrubHome("see a.b and axb", metaOpts("a.b")) === "see <user> and axb");
let metaThrew = false;
let metaOut = "";
try { metaOut = scrubHome("see j(k now", metaOpts("j(k")); } catch { metaThrew = true; }
t("a configured name with an unbalanced parenthesis does not throw and is scrubbed: `j(k`", !metaThrew && metaOut === "see <user> now" && leaksHome("see j(k", metaOpts("j(k")));
const hexName = (v) => mangledBareNames({ JUDGE_SCRUB_BARE_NAMES: v });
t("isBareName refuses a name made only of the letters a-f in any case (it would match inside a hex sha), through the exit-2 refusal, never echoed; extraBareNames drops it", ["dee", "DEE", "Dead,quentin", "fade"].every((v) => hexName(v) !== null && !hexName(v).toLowerCase().includes("dee") && !hexName(v).toLowerCase().includes("fade")) && hexName("deep") === null && hexName("quentin") === null && extraBareNames({ JUDGE_SCRUB_BARE_NAMES: "dee,quentin" }).join() === "quentin");
const badNames = (v) => mangledBareNames({ JUDGE_SCRUB_BARE_NAMES: v });
t("mangledBareNames: a space or semicolon separated list, a path and a name under three characters are refused, never echoed; a good list and none pass", ["quentin wanda", "quentin;wanda", "a/b", "ab", "quentin,,wanda,ab"].every((v) => badNames(v) !== null && !badNames(v).includes("quentin") && !badNames(v).includes("wanda")) && badNames("quentin,wanda") === null && badNames("") === null && mangledBareNames({}) === null);

// Mutants of lib/scrub.mjs (ids are the judge's reserved range m4953-m4969, never in a mutants list): each must turn the cases above red, so they could fail.
const hostMutDir = fs.mkdtempSync(path.join(os.tmpdir(), "ljscrubhostmut-"));
try {
  const src = fs.readFileSync(path.join(root, "lib", "scrub.mjs"), "utf8");
  const mutate = (id, from, to) => {
    const mutated = src.replace(from, to);
    t(`control (${id}): the mutant differs from the real module`, mutated !== src);
    const file = path.join(hostMutDir, `${id}.mjs`);
    fs.writeFileSync(file, mutated);
    return import(pathToFileURL(file).href);
  };
  const m4953 = await mutate("m4953 host pattern not used for scrubbing", "const hostless = host ? scrubbed.replace(host, \"<host>\") : scrubbed;", "const hostless = scrubbed;");
  t("mutant m4953 (host pattern dropped from the scrub): the address survives scrubbing", m4953.scrubHome(`to ${HOST} ok`, hostOpts) === `to ${HOST} ok`);
  const m4954 = await mutate("m4954 host pattern not used for refusing", "[...paths, bare, host, names, KNOWN_HOSTS_WARNING]", "[...paths, bare, names, KNOWN_HOSTS_WARNING]");
  t("mutant m4954 (host pattern dropped from the leak check): an address left in text is no longer a leak", m4954.leaksHome(`to ${HOST}`, hostOpts) === false && realScrub.leaksHome(`to ${HOST}`, hostOpts) === true);
  const m4955 = await mutate("m4955 known-hosts warning not refused", "[...paths, bare, host, names, KNOWN_HOSTS_WARNING]", "[...paths, bare, host, names]");
  t("mutant m4955 (warning shape dropped from the leak check): the warning is no longer refused", m4955.scrubChecked(Buffer.from(`${kh("box.example.test")}\n`), noHosts).refused === false);
  const m4956 = await mutate("m4956 extra hosts not read from the env", "hosts: o.hosts ?? extraHosts(o.env ?? process.env)", "hosts: o.hosts ?? []");
  t("mutant m4956 (JUDGE_SCRUB_EXTRA_HOSTS ignored): the env address is no longer scrubbed", m4956.scrubHome(`to ${HOST}`) === `to ${HOST}` && realScrub.scrubHome(`to ${HOST}`) === "to <host>");
  const m4957 = await mutate("m4957 host token boundary dropped", "${e}(?![0-9])(?!\\\\.[0-9])`", "${e}`");
  t("mutant m4957 (trailing boundary dropped): 192.0.2.70 is half-scrubbed", m4957.scrubHome("at 192.0.2.70", hostOpts) !== "at 192.0.2.70");
  const m4968 = await mutate("m4968 malformed hosts not refused", "return bad.length ? `JUDGE_SCRUB_EXTRA_HOSTS holds", "return false ? `JUDGE_SCRUB_EXTRA_HOSTS holds");
  t("mutant m4968 (malformed list not refused): a space separated list passes silently", m4968.mangledExtraHosts({ JUDGE_SCRUB_EXTRA_HOSTS: `${HOST} 192.0.2.8` }) === null && badHosts(`${HOST} 192.0.2.8`) !== null);
  const m5052 = await mutate("m5052 numeric non-IP token accepted", "(!NUMERIC_NOT_IP.test(h) && ", "(");
  t("mutant m5052 (numeric rule dropped): 192.0.2.999 is accepted as a host", m5052.mangledExtraHosts({ JUDGE_SCRUB_EXTRA_HOSTS: "192.0.2.999" }) === null && badHosts("192.0.2.999") !== null);
  const m5054 = await mutate("m5054 0x token accepted", "!HEX_PREFIXED.test(h) && ", "");
  t("mutant m5054 (0x rule dropped): 0x7f000001 is accepted as a host", m5054.mangledExtraHosts({ JUDGE_SCRUB_EXTRA_HOSTS: "0x7f000001" }) === null && badHosts("0x7f000001") !== null);
  const m4969 = await mutate("m4969 old word boundaries for an IPv4 address", "return `(?<![0-9])(?<![0-9]\\\\.)${e}(?![0-9])(?!\\\\.[0-9])`;", "return `(?<![\\\\w-])${e}(?![\\\\w-]|\\\\.\\\\w)`;");
  t("mutant m4969 (word boundaries again): an address glued to a word survives scrubbing and is no leak", m4969.scrubHome(`kh_${HOST}`, hostOpts) === `kh_${HOST}` && m4969.leaksHome(`kh_${HOST}`, hostOpts) === false);
} finally { fs.rmSync(hostMutDir, { recursive: true, force: true }); }

if (failures) { console.error(`${failures} scrub selftest failure(s)`); process.exit(1); }
console.log("scrub selftest ok");
