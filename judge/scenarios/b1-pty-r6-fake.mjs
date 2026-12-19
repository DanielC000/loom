// B1 pty round 6, the judge's own fake engine: an ESC that ends one stdin chunk and the `[Z` (Shift+Tab) that starts the next are ONE key, not a stray ESC plus the literal text "[Z".
// The fake is spawned directly on pipes (so its stdin is not a raw console on any platform), each case's second chunk is written only after the fake logged the first.
// On pipes RAW is false on both platforms, so this pins the fixture's own `!RAW` hold: it never runs the win32 raw-mode branch the daemon's ConPTY path takes, and it feeds a POSIX chunk split the canonical pty cannot produce below MAX_CANON.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { fileURLToPath } from "node:url";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

export default [
  S("pty-fake-engine-reads-an-escape-ending-one-stdin-chunk-and-the-bracket-starting-the-next-as-one-key", "the fake engine strips Shift+Tab whether its ESC and `[Z` arrive in one stdin chunk or in two, and a lone ESC before ordinary text leaves no trace", [], async (c) => {
    const dir = tempDir("fe-");
    const log = path.join(dir, "fake.log");
    fs.writeFileSync(path.join(dir, "daemon.pid"), String(process.pid));
    const events = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    const prompts = () => events().filter((e) => e.ev === "prompt").map((e) => e.prompt);
    const chunks = () => events().filter((e) => e.ev === "stdin-raw").length;
    const fake = process.env.JUDGE_FAKE_CLAUDE_SRC ?? path.join(here, "..", "fixtures", "fake-claude.mjs");
    const child = spawn(process.execPath, [fake], { cwd: dir, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env: { ...process.env, JUDGE_FAKE_CLAUDE_LOG: log, CLAUDE_CONFIG_DIR: path.join(dir, "cfg"), JUDGE_FAKE_SESSIONSTART_DELAY_MS: "0" } });
    try {
      await waitFor(() => events().some((e) => e.ev === "hook-start"), { what: "the fake engine started", timeoutMs: 30000 });
      const turn = async (parts) => {
        const before = prompts().length;
        for (const part of parts) {
          const seen = chunks();
          child.stdin.write(part);
          await waitFor(() => chunks() > seen, { what: "the fake engine reading a stdin chunk", timeoutMs: 15000 });
        }
        await waitFor(() => prompts().length > before, { what: "the fake engine's prompt", timeoutMs: 15000 });
        return prompts()[before];
      };
      c.eq("(control) Shift+Tab inside one chunk is stripped", await turn(["ab\x1b[Zcd\n"]), "abcd");
      c.eq("Shift+Tab whose ESC ends one chunk and whose `[Z` starts the next is stripped too, with no literal `[Z` left in the prompt", await turn(["ef\x1b", "[Zgh\n"]), "efgh");
      c.eq("a lone ESC ending one chunk before ordinary text in the next leaves no trace", await turn(["ij\x1b", "kl\n"]), "ijkl");
    } finally {
      fs.rmSync(path.join(dir, "daemon.pid"), { force: true });
      try { child.stdin.end(); } catch { /* already gone */ }
      await waitFor(() => child.exitCode !== null, { what: "the fake engine exiting", timeoutMs: 10000 }).catch(() => child.kill());
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }),
];
