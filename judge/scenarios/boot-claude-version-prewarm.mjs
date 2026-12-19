// The claude version prewarm at boot (TS prewarmClaudeVersionAsync, index.ts:1183): a daemon that has just booted runs `<claude> --version`, off any
// session spawn, which is what warms the cache the session-name gate (`-n`) reads. The fake claude logs a `version-probe` event for that call.
import { waitFor } from "../lib/client.mjs";
import { own as S } from "../lib/runner.mjs";

export default [
  S("boot-prewarms-the-claude-version-with-a-version-probe-that-is-not-an-engine", "a freshly booted daemon, with no session started by this scenario, runs the configured claude with exactly --version, and that process is a probe, never an engine boot", [], async (c) => {
    const probe = await waitFor(() => c.fakeEvents().find((e) => e.ev === "version-probe"), { what: "the boot-time claude --version probe" }).catch(() => undefined);
    c.check("the booted daemon ran the configured claude as a version probe", probe !== undefined, "no version-probe event within the wait");
    c.eq("the probe was run with exactly the one argument --version", probe?.argv, ["--version"]);
    c.eq("the probe's process never booted as an engine", probe ? c.fakeEvents().filter((e) => e.pid === probe.pid && e.ev === "boot").length : null, 0);
  }),
];
