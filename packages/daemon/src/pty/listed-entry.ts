import fs from "node:fs";

/**
 * For an entry a parent listing NAMED that then answered ENOENT / ENOTDIR: true only when it certainly holds
 * nothing, because it is really gone or is a plain file. A link whose target is away is still there, and what it
 * holds is unknown.
 *
 * @decision c62544fa — never read a link whose target is away as an empty folder: a sweep deletes by that.
 */
export function holdsNothingSync(entry: string): boolean {
  try {
    const st = fs.lstatSync(entry);
    return !st.isSymbolicLink() && !st.isDirectory();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export async function holdsNothing(entry: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(entry);
    return !st.isSymbolicLink() && !st.isDirectory();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}
