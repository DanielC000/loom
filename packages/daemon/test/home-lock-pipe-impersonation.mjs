// Card 35625b35 — MEASURES whether the TS home-lock probes can be impersonated by a squatter of the pipe name.
// libuv's client-side CreateFileW (src/win/pipe.c open_named_pipe, v1.49.2 = process.versions.uv) passes no
// SECURITY_SQOS_PRESENT, so the client end defaults to SecurityImpersonation; but a pipe SERVER can only
// ImpersonateNamedPipeClient after it has READ data from the client, and every probe here only connects and reads.
// This test is the instrument: a throwaway server (PowerShell Add-Type P/Invoke) on `\\.\pipe\loom-test-<random>`
// (never loom-home-* / loom-start-*) attempts ImpersonateNamedPipeClient at three points and reports the
// TokenImpersonationLevel it got (0 Anonymous, 1 Identification, 2 Impersonation) or the Win32 error.
//   A = immediately after the client connects (nothing read)
//   B = after the server wrote its reply line (what the real daemon does), still nothing READ from the client
//   C = after the server's ReadFile returned (a byte arrived, or the client closed)
// Cases: (1) the REAL probeOwner; (2) POSITIVE CONTROL — a node client that writes one byte; (3) the REAL
// legacyGuardHeld (connect then destroy); (4) confound control — legacyGuardHeld's shape PLUS one written byte.
// Windows only: other platforms print a SKIP line. Never touches a real home or the live daemon's pipes.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import "./_guard.mjs";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

if (process.platform !== "win32") {
  console.log("SKIP  home-lock-pipe-impersonation.mjs — Windows named-pipe impersonation is Windows-only");
  process.exit(0);
}

useOwnLoomHome("hl-imp-");
requireHermeticEnv();

const { probeOwner } = await import("../dist/home-lock.js");
const { legacyGuardHeld } = await import(pathToFileURL(path.join(here, "..", "..", "..", "bin", "lib", "start-guard.mjs")).href);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const SERVER_PS = String.raw`
param([string]$PipeName)
$src = @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class P {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateNamedPipeW(string n, uint open, uint mode, uint max, uint o, uint i, uint t, IntPtr sa);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ConnectNamedPipe(IntPtr h, IntPtr ov);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadFile(IntPtr h, byte[] b, uint n, out uint r, IntPtr ov);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteFile(IntPtr h, byte[] b, uint n, out uint w, IntPtr ov);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool ImpersonateNamedPipeClient(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool RevertToSelf();
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenThreadToken(IntPtr t, uint a, bool self, out IntPtr tok);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentThread();
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr tok, int cls, out int val, int len, out int ret);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  static string Attempt(IntPtr h, string tag) {
    if (!ImpersonateNamedPipeClient(h)) return tag + ":err=" + Marshal.GetLastWin32Error();
    IntPtr tok; int val = -1, ret;
    string r;
    if (!OpenThreadToken(GetCurrentThread(), 8, true, out tok)) r = tag + ":tokerr=" + Marshal.GetLastWin32Error();
    else { GetTokenInformation(tok, 9, out val, 4, out ret); CloseHandle(tok); r = tag + ":level=" + val; }
    RevertToSelf();
    return r;
  }
  public static void Run(string name) {
    IntPtr h = CreateNamedPipeW(name, 3, 0, 1, 4096, 4096, 0, IntPtr.Zero);
    Console.WriteLine("READY"); Console.Out.Flush();
    ConnectNamedPipe(h, IntPtr.Zero);
    string a = Attempt(h, "A");
    byte[] reply = Encoding.UTF8.GetBytes("{\"pid\":1}\n"); uint w;
    WriteFile(h, reply, (uint)reply.Length, out w, IntPtr.Zero);
    string b = Attempt(h, "B");
    byte[] buf = new byte[16]; uint r2;
    ReadFile(h, buf, 16, out r2, IntPtr.Zero);
    string c = Attempt(h, "C") + ",read=" + r2;
    Console.WriteLine("RESULT " + a + " " + b + " " + c); Console.Out.Flush();
  }
}
"@
Add-Type -TypeDefinition $src
[P]::Run($PipeName)
`;

const scratch = mkdtempManaged("hl-imp-ps-");
const psFile = path.join(scratch, "server.ps1");
fs.writeFileSync(psFile, SERVER_PS);

/** Run one case: start the measuring server on a fresh throwaway pipe, run `client(endpoint)`, return the server's RESULT line parsed. */
async function runCase(client) {
  const pipe = `\\\\.\\pipe\\loom-test-${crypto.randomBytes(8).toString("hex")}`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile, "-PipeName", pipe], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "";
  let ready; const readyP = new Promise((r) => { ready = r; });
  const resultP = new Promise((resolve) => {
    child.stdout.on("data", (d) => { out += d; if (out.includes("READY")) ready(); const m = /RESULT (.*)/.exec(out); if (m) resolve(m[1].trim()); });
    child.once("exit", () => resolve(null));
  });
  const watchdog = setTimeout(() => { try { child.kill(); } catch {} }, 60000); // kills THIS captured child only
  try {
    await Promise.race([readyP, resultP]);
    const clientOut = await client(pipe);
    const line = await resultP;
    return { line, clientOut, parsed: line ? Object.fromEntries(line.split(/[ ,]/).filter((s) => s.includes(":")).map((s) => { const i = s.indexOf(":"); return [s.slice(0, i), s.slice(i + 1)]; })) : null };
  } finally { clearTimeout(watchdog); try { child.kill(); } catch {} }
}

const levelOf = (v) => (v && v.startsWith("level=") ? Number(v.slice(6)) : null);

const writeClient = (destroyAfterMs) => (pipe) => new Promise((resolve) => {
  const s = net.connect(pipe);
  s.on("connect", () => { s.write("x"); if (destroyAfterMs === 0) { s.destroy(); resolve(); } else setTimeout(() => { s.destroy(); resolve(); }, destroyAfterMs); });
  s.on("error", () => resolve());
});

const c1 = await runCase((pipe) => probeOwner(pipe, 1500));
const c2 = await runCase(writeClient(800));
const c3 = await runCase((pipe) => legacyGuardHeld(pipe));
const c4 = await runCase(writeClient(0));

for (const [name, c] of [["(1) real probeOwner", c1], ["(2) POSITIVE CONTROL: client writes 1 byte, stays 800ms", c2], ["(3) real legacyGuardHeld connect+destroy", c3], ["(4) confound control: connect + write 1 byte + destroy at once", c4]]) {
  console.log(`MEASURED ${name}: ${c.line} (client result: ${JSON.stringify(c.clientOut)})`);
}

// The instrument must see an impersonable client when one is armed, or a zero elsewhere means nothing.
check("(2) positive control: a client that wrote a byte IS impersonable at C (level 2 SecurityImpersonation)", levelOf(c2.parsed?.C) === 2);
check("(2) ...and the server had not been able to impersonate it at A (nothing read yet)", c2.parsed !== null && levelOf(c2.parsed.A) === null);
check("(1) real probeOwner: NO impersonation level obtainable at A, B or C", c1.parsed !== null && ["A", "B", "C"].every((k) => levelOf(c1.parsed[k]) === null));
check("(3) real legacyGuardHeld: NO impersonation level obtainable at A, B or C", c3.parsed !== null && ["A", "B", "C"].every((k) => levelOf(c3.parsed[k]) === null));
// (4) tells whether (3)'s zero is attributable to "never wrote" rather than to "client already gone": if (4) is impersonable at C
// even though the client had already been destroyed, a disconnected client does not mask impersonation.
check("(4) confound control: a destroyed client that had written a byte is still impersonable at C", levelOf(c4.parsed?.C) === 2);

process.exit(failures ? 1 : 0);
