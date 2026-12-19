// B1 pty round 16 (TS test vault-lint, the asset's own checks: L52 and L56 the wikilink and oversize checks, L81-L110 the opt-outs and the fence and code-span exemptions, L128 and L131 special-character links).
// Run as round 15 runs the hook: the command is read from the engine's own `--settings` file and run with a synthetic tool payload on stdin, over note files the scenario writes into the project's vault.
// The asset is outside the mutants tool (it edits the compiled daemon only): m8474-m8479 are hand-made asset mutants, see judge/runs/ec1fe86d-r14/README.md.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { payloadFor, runHook, write } from "./b1-pty-r15-vault-lint.mjs";

const advisory = (r) => (r.out ? JSON.parse(r.out)?.hookSpecificOutput?.additionalContext ?? "" : "");
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

export default [
  S("pty-session-vault-lint-hook-checks-note-size-and-opt-in-wikilinks-and-honours-the-opt-out-the-fences-and-the-code-spans", "the vault-lint hook flags a note over 400 lines, flags a dangling wikilink only for a note that opts in and only the dangling target among valid aliased, folder and special-character ones, stays silent for a note that opts out and for markers inside fences and code spans", ["POST /api/projects", "POST /api/projects/:id/agents"], async (c) => {
    const vault = path.join(c.daemon.sandboxHome, c.uniq("vault"));
    fs.mkdirSync(path.join(vault, "Projects", "Loom"), { recursive: true });
    fs.writeFileSync(path.join(vault, "Projects", "Loom", "Architecture.md"), "# Architecture\n");
    fs.writeFileSync(path.join(vault, "Projects", "Loom", "Vision & Architecture.md"), "# Vision\n");
    fs.writeFileSync(path.join(vault, "Projects", "Loom", "Operational Notes \u2014 Gotchas.md"), "# Ops\n");
    const p = await c.project(undefined, { vaultPath: vault });
    const a = await c.agent(p.id);
    const settings = (await c.startSession(a.id)).boot().settings;
    const group = (settings?.hooks?.PostToolUse ?? []).find((g) => g.matcher === "Write|Edit" && JSON.stringify(g).includes("vault-lint"));
    c.check("(setup) the session's settings carry the Write|Edit vault-lint group", !!group, JSON.stringify(settings?.hooks?.PostToolUse ?? null));
    const command = group.hooks[0].command;
    const hook = (rel, text) => runHook(command, payloadFor(write(vault, rel, text), vault));
    const SILENT = { status: 0, out: "" };

    c.eq("a note of 500 lines is flagged as oversized with its line count", /oversized note: 501 lines/.test(advisory(hook("big.md", `${lines(500)}\n`))), true);
    c.eq("a note of 100 lines gets no answer", hook("small.md", `${lines(100)}\n`), SILENT);

    c.eq("a dangling wikilink in a note that does not opt in gets no answer", hook("red.md", "# Red\n\nSee [[Nonexistent]] and [[Fire Studio]].\n"), SILENT);
    const dangling = advisory(hook("red-on.md", "---\ndoc-lint-links: true\n---\n# Red\n\nSee [[Nonexistent]].\n"));
    c.eq("the same link in a note with doc-lint-links: true is flagged and named", [/broken wikilink/i.test(dangling), dangling.includes("[[Nonexistent]]")], [true, true]);
    const valid = "[[Architecture|the arch doc]] and [[Projects/Loom/Architecture]] and [[Vision & Architecture]] and [[Vision & Architecture|vision]] and [[Operational Notes \u2014 Gotchas#Section]]";
    c.eq("valid aliased, folder, ampersand and em-dash links in an opted-in note get no answer", hook("resolves.md", `---\ndoc-lint-links: true\n---\n# Links\n\nSee ${valid}.\n`), SILENT);
    const mixed = advisory(hook("resolves-bad.md", "---\ndoc-lint-links: true\n---\n# Links\n\nSee [[Vision & Architecture]] (valid) and [[Totally Nonexistent Note]] (dangling).\n"));
    c.eq("only the dangling target of a mixed note is named", [/broken wikilink/i.test(mixed), mixed.includes("Totally Nonexistent Note"), mixed.includes("Vision & Architecture")], [true, true, false]);

    const everything = `# Note\n\nUPDATE: corrected.\n\nSee [[Nonexistent]].\n${lines(500)}\n`;
    c.eq("a note with doc-lint: false gets no answer although it holds a marker, a dangling link and 500 lines", hook("optout.md", `---\ndoc-lint: false\ndoc-lint-links: true\n---\n${everything}`), SILENT);
    c.eq("the same note without the opt-out is flagged for all three", ((t) => [/append marker/i.test(t), /broken wikilink/i.test(t), /oversized note/i.test(t)])(advisory(hook("optin.md", `---\ndoc-lint-links: true\n---\n${everything}`))), [true, true, true]);

    c.eq("markers inside a fenced code block get no answer", hook("fenced.md", "# Meta\n\nA doc about scars:\n\n```\nUPDATE: this is quoted\nEDIT: also quoted\n```\n\nClean prose.\n"), SILENT);
    c.eq("a marker outside the fence is flagged although one is also inside it", /append marker/i.test(advisory(hook("unfenced.md", "# Meta\n\n```\nUPDATE: quoted\n```\n\nUPDATE: but this one is real.\n"))), true);
    c.eq("markers and strikes inside single and double backtick code spans get no answer", hook("inline.md", "# Meta\n\nThe lint flags `~~strike~~` and a line starting with:\n\n> see ``UPDATE: x`` or ``~~a ` b~~`` or `Note (2026):` here\n\nClean prose.\n"), SILENT);
    c.eq("a real strike next to a code span is flagged", /struck-through/i.test(advisory(hook("inline-strike.md", "# Meta\n\nSpan `~~ok~~` but ~~real strike~~ in prose.\n"))), true);
  }, { own: true }),
];
