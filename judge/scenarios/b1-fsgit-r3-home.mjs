// fs-git B1 round 3: what the daemon keeps in its own home directory at start (TS test secret-gitignore). The scenario owns its daemon so it can
// stop it, rewrite the home's .gitignore the way a user would and start it again over the same home.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";

const linesOf = (f) => fs.readFileSync(f, "utf8").split(/\r?\n/);
const count = (lines, entry) => lines.filter((l) => l === entry).length;

export default [
  own("daemon-home-gitignore-hides-the-key-and-certificate-files-and-keeps-what-the-user-already-listed", "the daemon's home directory carries a .gitignore naming secret.key, *.key and *.pem after a first start, none listed twice after further starts, a user's own lines are kept in order with the missing defaults added after them even when the file had no final newline, and a file that already lists one default gets only the missing ones", ["daemon start (home directory setup)"], async (c) => {
    const file = path.join(c.daemon.loomHome, ".gitignore");
    const fresh = linesOf(file);
    c.eq("(1) a first start writes the three entries", ["secret.key", "*.key", "*.pem"].map((e) => count(fresh, e)), [1, 1, 1]);

    await c.daemon.restart();
    await c.daemon.restart();
    c.eq("(2) two more starts list each entry still once", ["secret.key", "*.key", "*.pem"].map((e) => count(linesOf(file), e)), [1, 1, 1]);

    await c.daemon.stop({ keep: true });
    fs.writeFileSync(file, "my-notes.txt\ncustom.log");
    await c.daemon.start();
    const kept = linesOf(file);
    c.eq("(3) the user's two lines are kept as lines, first, in order", kept.slice(0, 2), ["my-notes.txt", "custom.log"]);
    c.eq("(3) the three defaults are appended once each", ["secret.key", "*.key", "*.pem"].map((e) => count(kept, e)), [1, 1, 1]);

    await c.daemon.stop({ keep: true });
    fs.writeFileSync(file, "secret.key\n");
    await c.daemon.start();
    const partial = linesOf(file).filter((l) => l.length > 0);
    c.eq("(4) an entry already listed is not repeated and the other two are added", [count(partial, "secret.key"), count(partial, "*.key"), count(partial, "*.pem")], [1, 1, 1]);
  }),
];
