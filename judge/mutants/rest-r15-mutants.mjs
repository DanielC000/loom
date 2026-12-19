// Mutants for the REST/WS/CLI/hook B1 mapping, round 15 (scenarios/b1-rest-r15-*.mjs), ids m7496-m7525. Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure.
const FS_F = "ws-fleet-closes-a-client-that-stops-reading";
const SG_F = "cli-start-detach-refuses-while-another-launcher";
const SL_F = "cli-start-detach-keys-the-start-guard-on-the-real-home-through-a-symlinked";
const SD_F = "cli-start-detach-keys-the-start-guard-on-the-long-spelling";

export default [
  { id: "m7496-control-identity-rest-r15-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [FS_F, SG_F, SL_F, SD_F, "cli-"].join(","), what: "no change; the round 15 scenarios must stay green" },
  { id: "m7497-fleet-client-backlog-unbounded", file: "gateway/fleet-hub.js", filter: FS_F, find: "if (socket.bufferedAmount > MAX_FLEET_SOCKET_BUFFERED_BYTES) {", replace: "if (false) {", what: "a /ws/fleet client that stops reading is never closed" },
  { id: "m7498-fleet-client-bound-raised-to-a-gigabyte", file: "gateway/fleet-hub.js", filter: FS_F, find: "export const MAX_FLEET_SOCKET_BUFFERED_BYTES = 4 * 1024 * 1024;", replace: "export const MAX_FLEET_SOCKET_BUFFERED_BYTES = 1024 * 1024 * 1024;", what: "the per-client fleet backlog bound is a gigabyte" },
  { id: "m7499-start-detach-ignores-a-held-guard", file: "bin/loom.mjs", filter: SG_F, find: "if (!guard.acquired) {", replace: "if (false) {", what: "loom start --detach goes on past a start guard another launcher holds" },
  { id: "m7500-start-guard-key-ignores-the-port", file: "bin/lib/start-guard.mjs", filter: SG_F, find: "update(`${home}::${port}`)", replace: "update(`${home}`)", what: "the start guard is keyed on the home alone" },
  { id: "m7501-start-guard-key-ignores-the-home", file: "bin/lib/start-guard.mjs", filter: SG_F, find: "update(`${home}::${port}`)", replace: "update(`${port}`)", what: "the start guard is keyed on the port alone" },
  { id: "m7504-slow-fleet-client-is-never-terminated", file: "gateway/slow-socket.js", filter: FS_F, find: "socket.terminate();", replace: "void 0;", what: "a slow client that never completes the close handshake is left to the close timeout instead of being terminated after the grace" },
  { id: "m7505-start-detach-refuses-whatever-guard-is-held", file: "bin/loom.mjs", filter: SG_F, find: "if (!guard.acquired) {", replace: "if (true) {", what: "loom start --detach reports a start in progress for any home and port" },
  { id: "m7506-start-guard-home-walk-stops-at-first-gap", file: "bin/lib/canonical-home.mjs", filter: SL_F, find: "if (err && err.code === \"ENOENT\") {", replace: "if (false) {", what: "a home that does not exist yet is keyed on its spelling, not on its deepest real ancestor" },
  { id: "m7502-start-guard-home-is-not-resolved-through-links", file: "bin/lib/canonical-home.mjs", filter: SL_F, find: "real = fs.realpathSync.native(existing);", replace: "real = existing;", what: "the start guard keys a home on its spelling, not its real path" },
  { id: "m7503-start-guard-home-keeps-an-8dot3-short-name", file: "bin/lib/canonical-home.mjs", filter: SD_F, platforms: ["win32"], find: "real = fs.realpathSync.native(existing);", replace: "real = fs.realpathSync(existing);", what: "the start guard resolves a home with the JS realpath, which leaves an 8.3 short name as spelt" },
];
