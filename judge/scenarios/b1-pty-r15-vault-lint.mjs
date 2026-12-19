// B1 pty round 15 (TS test vault-lint, the hook half): the PostToolUse hook a session of a project with a vault is started with, run as the engine would run it.
// The hook command is read from the engine's own `--settings` file (the fake engine's boot record carries it) and run with a synthetic tool payload on stdin; the note files are written by the scenario into the project's vault.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";

export const runHook = (command, payload) => {
  const r = spawnSync(command, { shell: true, input: JSON.stringify(payload), encoding: "utf8", timeout: 30000 });
  return { status: r.status, out: (r.stdout || "").trim() };
};
export const write = (vault, rel, text) => { const f = path.join(vault, rel); fs.writeFileSync(f, text); return f; };
export const payloadFor = (file, vault, tool = "Write") => ({ hook_event_name: "PostToolUse", tool_name: tool, tool_input: { file_path: file }, cwd: vault });

export default [
  S("pty-session-vault-lint-hook-flags-an-append-marker-in-a-vault-note-and-stays-silent-on-a-clean-note-a-non-note-and-a-file-outside-the-vault", "the vault-lint hook in a session's settings answers a Write of a vault note holding an UPDATE: marker with exactly one advisory in additionalContext, and answers nothing for a clean note, a file that is not markdown and a markdown file outside the vault", ["POST /api/projects", "POST /api/projects/:id/agents"], async (c) => {
    const vault = path.join(c.daemon.sandboxHome, c.uniq("vault"));
    const outside = path.join(c.daemon.sandboxHome, c.uniq("outside"));
    fs.mkdirSync(vault, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const p = await c.project(undefined, { vaultPath: vault });
    const a = await c.agent(p.id);
    const settings = (await c.startSession(a.id)).boot().settings;
    const group = (settings?.hooks?.PostToolUse ?? []).find((g) => g.matcher === "Write|Edit" && JSON.stringify(g).includes("vault-lint"));
    c.check("(setup) the session's settings carry the Write|Edit vault-lint group", !!group && group.hooks.length === 1 && group.hooks[0].type === "command", JSON.stringify(settings?.hooks?.PostToolUse ?? null));
    const command = group.hooks[0].command;
    const flagged = runHook(command, payloadFor(write(vault, "update.md", "# Note\n\nThe value is 42.\n\nUPDATE: actually it is 43.\n"), vault));
    const advisory = flagged.out ? JSON.parse(flagged.out) : null;
    c.eq("a note with an UPDATE: marker is answered with one hookSpecificOutput advisory naming the append marker and nothing else", [flagged.status, Object.keys(advisory ?? {}), /append marker/i.test(advisory?.hookSpecificOutput?.additionalContext ?? "")], [0, ["hookSpecificOutput"], true]);
    c.eq("the same marker written with the Edit tool is flagged too", /append marker/i.test(JSON.parse(runHook(command, payloadFor(path.join(vault, "update.md"), vault, "Edit")).out || "{}")?.hookSpecificOutput?.additionalContext ?? ""), true);
    c.eq("a clean note gets no answer", runHook(command, payloadFor(write(vault, "clean.md", "# Clean\n\nNothing to flag here.\n"), vault)), { status: 0, out: "" });
    c.eq("a file that is not markdown gets no answer, whatever it holds", runHook(command, payloadFor(write(vault, "data.txt", "UPDATE: not a note\n"), vault)), { status: 0, out: "" });
    c.eq("a markdown file outside the vault gets no answer even with the marker", runHook(command, payloadFor(write(outside, "elsewhere.md", "# X\n\nUPDATE: outside\n"), vault)), { status: 0, out: "" });
  }, { own: true }),
];
