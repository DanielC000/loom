// POSIX: a node-shebang script. Windows: an npm cmd-shim-shaped .cmd (the shape the daemon resolves).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export function writeFakeClaude(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const entryDir = path.join(dir, "node_modules", "fake-claude", "bin");
  fs.mkdirSync(entryDir, { recursive: true });
  const entry = path.join(entryDir, "fake-claude.mjs");
  fs.copyFileSync(process.env.JUDGE_FAKE_CLAUDE_SRC ?? path.join(here, "fake-claude.mjs"), entry); // set only by the mutant runner, to a mutated copy
  if (process.platform === "win32") {
    const shim = path.join(dir, "claude.cmd");
    fs.writeFileSync(shim, [
      "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-claude\\bin\\fake-claude.mjs" %*', "",
    ].join("\r\n"));
    return { bin: shim, entry };
  }
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, `#!/usr/bin/env node\nimport(${JSON.stringify("file://" + entry)});\n`);
  fs.chmodSync(bin, 0o755);
  return { bin, entry };
}
