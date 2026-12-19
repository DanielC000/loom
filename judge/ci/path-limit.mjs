// The longest tracked path, in characters (a hosted GitHub Windows runner checks out under MAX_PATH = 260). The canonical value is MAX_PATH_CHARS in xtask/src/paths.rs; selftest.mjs fails if the two differ.
import path from "node:path";

export const MAX_PATH_CHARS = 200;

export const overLimit = (paths) => paths.filter((p) => [...p].length > MAX_PATH_CHARS).map((p) => `${p} (${[...p].length} characters)`);

export const trackedForm = (...parts) => path.join(...parts).split(path.sep).join("/");
