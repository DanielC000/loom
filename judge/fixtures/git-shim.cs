// win32 git.exe for the judge daemon's PATH: runs the real git, or fixtures/git-shim.mjs while a trigger is armed.
// Reads shim.cfg (line 1 real git, 2 node, 3 shim script) next to itself.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

static class GitShim
{
    const char BS = (char)92;

    static string Quote(string a)
    {
        if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return a;
        var sb = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in a)
        {
            if (c == BS) { slashes++; continue; }
            if (c == '"') { sb.Append(BS, slashes * 2 + 1).Append('"'); }
            else { sb.Append(BS, slashes).Append(c); }
            slashes = 0;
        }
        return sb.Append(BS, slashes * 2).Append('"').ToString();
    }

    static int Main(string[] args)
    {
        string dir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        string[] cfg = File.ReadAllLines(Path.Combine(dir, "shim.cfg"));
        bool armed = File.Exists(Path.Combine(dir, "trigger.json"));
        var parts = new System.Collections.Generic.List<string>();
        if (armed) parts.Add(Quote(cfg[2]));
        foreach (string a in args) parts.Add(Quote(a));
        var psi = new ProcessStartInfo { FileName = armed ? cfg[1] : cfg[0], Arguments = string.Join(" ", parts.ToArray()), UseShellExecute = false };
        using (var p = Process.Start(psi))
        {
            Environment.CurrentDirectory = Path.GetTempPath(); // the child already has the caller's directory; this exe must not keep a worktree the daemon may delete while the child hangs
            p.WaitForExit();
            return p.ExitCode;
        }
    }
}
