#!/usr/bin/env node
// Usage: node judge/tools/scrub-log.mjs [--remote <ssh host>] <log-file>...
// Scrubs the host's home path and user name out of logs a shell redirect wrote (`cmd >> log`), which never pass through lib/scrub.mjs; rewrites each file as UTF-8.
// --remote <host>: the logs came from a leg on that ssh host, so its address (`ssh -G`, plus JUDGE_SCRUB_EXTRA_HOSTS) and login user (`id -un`, plus JUDGE_SCRUB_BARE_NAMES) are scrubbed too; exit 2 when they cannot be read.
// A file whose scrubbed text still names the host is replaced by one SCRUB-REFUSED line, and the exit code is 1.
import fs from "node:fs";
import { extraBareNames, extraHosts, mangledBareNames, mangledExtraHomes, mangledExtraHosts, scrubChecked, scrubWarning } from "../lib/scrub.mjs";
import { remoteIdentity } from "../lib/ssh.mjs";

const argv = process.argv.slice(2);
const remoteAt = argv.indexOf("--remote");
const remote = remoteAt < 0 ? undefined : argv[remoteAt + 1];
const files = remoteAt < 0 ? argv : [...argv.slice(0, remoteAt), ...argv.slice(remoteAt + 2)];
if (!files.length || (remoteAt >= 0 && (!remote || remote.startsWith("-")))) {
  console.error("usage: scrub-log.mjs [--remote <ssh host>] <log-file>...");
  process.exit(2);
}
const mangled = mangledExtraHomes();
if (mangled) {
  console.error(`scrub-log: ${mangled}`);
  process.exit(2);
}
const mangledHosts = mangledExtraHosts() ?? mangledBareNames();
if (mangledHosts) {
  console.error(`scrub-log: ${mangledHosts}`);
  process.exit(2);
}
const id = remote ? remoteIdentity(remote) : { hosts: extraHosts(), names: extraBareNames() };
if (!id) { console.error(`scrub-log: cannot read the address or login user of ${remote}; refusing to scrub its logs without them`); process.exit(2); }
const warning = scrubWarning();
if (warning) console.error(warning.trimEnd());
let refused = 0;
for (const file of files) {
  const r = scrubChecked(fs.readFileSync(file), { hosts: id.hosts, bareNames: id.names });
  if (r.warning) console.error(r.warning.trimEnd());
  fs.writeFileSync(file, r.text);
  if (r.refused) { refused++; console.error(`scrub-log: refused ${file}`); }
}
process.exit(refused ? 1 : 0);
