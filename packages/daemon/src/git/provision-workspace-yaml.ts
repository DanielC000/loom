/**
 * What a worktree's own `pnpm-workspace.yaml` sets, for the settings pnpm may obey from it without reporting them
 * to `config get` (`provision-ask.ts`). Not a YAML reader: a key is either not mentioned, written in the one
 * form understood here, or unclear.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { readBoundedRegularFile } from "../fs-bounded-read.js";
import type { Read } from "./provision-reads.js";

export const WORKSPACE_FILE = "pnpm-workspace.yaml";
const MAX_BYTES = 1024 * 1024;

/** `unclear` is a mention in any other form. */
export type Setting = { state: "absent" } | { state: "value"; value: string } | { state: "unclear" };

/** `'…'`, `"…"` without a backslash, or a plain word that starts no other YAML construct. */
const VALUE = String.raw`(?:'([^']*)'|"([^"\\]*)"|((?:[A-Za-z]:)?[^\s#'"{}\[\],&*!|>%@\x60$:?-][^\s#'"{}\[\],&*!|>%@\x60$:?]*))`;
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * `key` (`lockfile-dir`) as `text` sets it, in camel or kebab case, any letter case. A mention is the whole key,
 * outside a full comment line.
 *
 * @decision 4b4d0194 — positive form or refuse: do not widen the pattern, or add a YAML reader.
 */
export function workspaceSetting(text: string, key: string): Setting {
  const name = key.split("-").join("-?");
  const lines = text.replace(/^\ufeff/, "").split(/\r\n|\r|\n/);
  // a longer name that holds the key (`virtualStoreDirMaxLength`) is another setting
  const mention = new RegExp(String.raw`(?<![\p{L}\p{N}_-])${name}(?![\p{L}\p{N}_-])`, "giu");
  const mentions = lines.filter((line) => !/^[ \t]*#/.test(line)).join("\n").match(mention)?.length ?? 0;
  if (mentions === 0) return { state: "absent" };
  if (mentions > 1) return { state: "unclear" };
  const whole = new RegExp(String.raw`^${name}[ \t]*:[ \t]+${VALUE}(?:[ \t]+(?:#.*)?)?$`, "i");
  const at = lines.findIndex((line) => whole.test(line));
  if (at < 0) return { state: "unclear" };
  const found = whole.exec(lines[at]!)!;
  const value = found[1] ?? found[2] ?? found[3] ?? "";
  // an indented line after it continues a value that this line only starts
  const next = lines.slice(at + 1).find((line) => !/^[ \t]*(?:#.*)?$/.test(line));
  if (/^[ \t]/.test(next ?? "") || value.includes("${") || UNPRINTABLE.test(value)) return { state: "unclear" };
  return { state: "value", value };
}

/** The text of `worktreePath`'s workspace file, which pnpm reads through a link; `""` when there is none, and
 *  `null` when something is there that cannot be read. */
export async function readWorkspaceFile(worktreePath: string, read: Read): Promise<string | null> {
  const file = path.join(worktreePath, WORKSPACE_FILE);
  return read(worktreePath, async () => {
    try {
      const stat = await fsp.stat(file);
      // pnpm takes only a file as its workspace manifest
      if (!stat.isFile()) return stat.isDirectory() ? "" : null;
      const content = await readBoundedRegularFile(await fsp.realpath(file), MAX_BYTES);
      return content.ok ? content.text : null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "" : null;
    }
  });
}
