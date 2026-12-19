// The frozen v0.32.0 TypeScript test tree, read from this repo's own `v0.32.0` tag instead of an out-of-repo copy.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { here } from "./b1-rounds.mjs";

export const FROZEN_TAG = "v0.32.0";
export const FROZEN_TEST_PATH = "packages/daemon/test";
const repoRoot = path.resolve(here, "..", "..");

// Extracts the tag's test tree into a fresh temp dir and returns { dir, cleanup }. Throws, naming the fix, when the tag is absent.
export const extractFrozenTests = () => {
  try { execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${FROZEN_TAG}^{commit}`], { cwd: repoRoot, stdio: "ignore" }); }
  catch { throw new Error(`git tag ${FROZEN_TAG} is missing in ${repoRoot}: run \`git fetch --tags\` (the frozen TS tests are read from it)`); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "frozen-"));
  const tar = path.join(dir, "frozen.tar");
  execFileSync("git", ["archive", "-o", tar, FROZEN_TAG, FROZEN_TEST_PATH], { cwd: repoRoot });
  execFileSync("tar", ["-xf", "frozen.tar"], { cwd: dir });
  return { dir: path.join(dir, FROZEN_TEST_PATH), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
};
