$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class P {
  [StructLayout(LayoutKind.Sequential)] public struct FT { public uint lo; public uint hi; }
  [StructLayout(LayoutKind.Sequential)] public struct BHFI {
    public uint attrs; public FT ct; public FT at; public FT wt;
    public uint volSerial; public uint sizeHigh; public uint sizeLow; public uint links;
    public uint idxHigh; public uint idxLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern SafeFileHandle CreateFileW(string n, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool GetFileInformationByHandle(SafeFileHandle h, out BHFI i);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder b, uint len, uint flags);
  public static string Probe(string path) {
    var h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero); // OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS
    if (h.IsInvalid) return "CreateFileW failed, win32 error " + Marshal.GetLastWin32Error();
    using (h) {
      BHFI i;
      if (!GetFileInformationByHandle(h, out i)) return "GetFileInformationByHandle failed, win32 error " + Marshal.GetLastWin32Error();
      var sb = new StringBuilder(1024);
      uint n = GetFinalPathNameByHandleW(h, sb, 1024, 0); // VOLUME_NAME_DOS, what std::fs::canonicalize uses
      ulong idx = ((ulong)i.idxHigh << 32) | i.idxLow;
      return "volume_serial=" + i.volSerial + " file_index=" + idx + " (high=" + i.idxHigh + " low=" + i.idxLow + ") final_path=" + sb.ToString();
    }
  }
}
'@

$root = Join-Path $env:TEMP ("loom-probe-44f067d2-" + $PID)
$home1 = Join-Path $root 'acct\.loom'
$other = Join-Path $root 'other'
New-Item -ItemType Directory -Force -Path $home1, $other | Out-Null
try {
  $drive = $root.Substring(0, 1).ToUpper()
  $rest = $root.Substring(2)
  function Scrub([string]$s) {
    return $s.Replace($root, '<T>').Replace($rest, '<T>').Replace($env:COMPUTERNAME, '<HOST>').Replace($env:USERNAME, '<user>').Replace($env:USERPROFILE, '<profile>')
  }
  function Spellings([string]$leaf) {
    $r = $rest + $leaf
    [ordered]@{
      'local'         = $root + $leaf
      'localhost'     = "\\localhost\$drive`$" + $r
      'loopback4'     = "\\127.0.0.1\$drive`$" + $r
      'computername'  = "\\$env:COMPUTERNAME\$drive`$" + $r
      'loopback6'     = "\\[::1]\$drive`$" + $r
      'ext_unc'       = "\\?\UNC\localhost\$drive`$" + $r
      'ext_local'     = "\\?\" + $root + $leaf
    }
  }
  foreach ($leaf in @('\acct\.loom', '\other')) {
    "== directory <T>$leaf =="
    foreach ($kv in (Spellings $leaf).GetEnumerator()) {
      "{0,-13} {1}" -f $kv.Key, (Scrub ([P]::Probe($kv.Value)))
    }
  }
  "== volume root =="
  "{0,-13} {1}" -f 'C:\', (Scrub ([P]::Probe("${drive}:\")))
  "{0,-13} {1}" -f '\\localhost\C$\', (Scrub ([P]::Probe("\\localhost\$drive`$\")))
  "== unreachable share =="
  "{0,-13} {1}" -f 'nosuchshare', (Scrub ([P]::Probe("\\localhost\NoSuchShare$PID`$\x")))
} finally {
  Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
}
