// Records the reference daemon's own tool definitions (name, description, input schema, in registration order) of the MCP surfaces the Rust registry carries.
// Usage: node judge/tools/mcp-tool-defs.mjs [--check] [--out-dir <dir>] [--help]
//   writes (default crates/loom-mcp/assets): tools-setup.json, tools-orchestration-worker.json, tools-orchestration-manager.json
//   --check  writes nothing; exits 1 when a committed file differs from what the reference registers now
// Needs the reference built (`pnpm install --frozen-lockfile && pnpm build`): the routers are driven in-process over an MCP InMemoryTransport.
// A tool registered only under a condition carries `when`: it is listed in every file's order but absent when its condition is off.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";
import { REPO_ROOT } from "../lib/daemon.mjs";

const argv = process.argv.slice(2);
refuseUnknownFlags(argv, { value: ["--out-dir"], bool: ["--check"], usage: "usage: node judge/tools/mcp-tool-defs.mjs [--check] [--out-dir <dir>] [--help]" });
const check = argv.includes("--check");
const outFlag = argv.indexOf("--out-dir");
const outDir = path.resolve(outFlag >= 0 ? argv[outFlag + 1] : path.join(REPO_ROOT, "crates", "loom-mcp", "assets"));

const daemon = path.join(REPO_ROOT, "packages", "daemon");
const dist = (rel) => import(pathToFileURL(path.join(daemon, "dist", rel)).href);
const sdk = (rel) => import(pathToFileURL(path.join(daemon, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", rel)).href);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lmd-"));
fs.mkdirSync(path.join(home, "logs"), { recursive: true });
process.env.LOOM_TEST = "1";
process.env.LOOM_HOME = home;
process.env.HOME = path.join(home, "home");
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(process.env.HOME, { recursive: true });
delete process.env.LOOM_PROJECT_WORK_ROOT;
delete process.env.LOOM_SUPERVISED;
delete process.env.LOOM_DEV;

const { Db } = await dist("db.js");
const { OrchestrationMcpRouter } = await dist("mcp/orchestration.js");
const { SetupMcpRouter } = await dist("mcp/setup.js");
const { SessionService } = await dist("sessions/service.js");
const { OrchestrationControl } = await dist("orchestration/control.js");
const { Client } = await sdk("client/index.js");
const { InMemoryTransport } = await sdk("inMemory.js");

const now = new Date().toISOString();
const repo = path.join(home, "repo");
fs.mkdirSync(repo, { recursive: true });
const db = new Db();
for (const id of ["p1", "p2"]) db.insertProject({ id, name: id, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
db.insertAgent({ id: "a1", projectId: "p1", name: "A", startupPrompt: "x", position: 0, profileId: null });
for (const role of ["manager", "worker", "setup"]) {
  db.insertSession({
    id: `s-${role}`, projectId: "p1", agentId: "a1", engineSessionId: null, title: null, cwd: repo,
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null,
    role, parentSessionId: null,
  });
}

/** The tools the server put on the wire, in its own key order: the client's schema parse would reorder keys (`$schema` after `required`), which the goldens keep as the reference emits them. */
async function listTools(server) {
  const client = new Client({ name: "mcp-tool-defs", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  let wire = null;
  const send = st.send.bind(st);
  st.send = (message, options) => {
    if (message.result?.tools) wire = message.result.tools;
    return send(message, options);
  };
  await Promise.all([server.connect(st), client.connect(ct)]);
  await client.listTools();
  await client.close();
  if (!wire) fail("the server answered tools/list without a tools array");
  return wire.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

const cleanup = () => {
  try {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  } catch (e) {
    console.error(`mcp-tool-defs: cleanup failed: ${e.message}`);
    process.exit(2);
  }
};
const fail = (msg) => { console.error(`mcp-tool-defs: ${msg}`); cleanup(); process.exit(2); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The three conditions the reference registers a manager tool under, each a switch on the state its router reads at build time. */
const conditions = {
  supervised: { on: () => { process.env.LOOM_SUPERVISED = "1"; }, off: () => { delete process.env.LOOM_SUPERVISED; } },
  deployCommand: {
    on: () => db.setProjectConfig("p1", { orchestration: { deployCommand: "echo deploy" } }),
    off: () => db.setProjectConfig("p1", {}),
  },
  peerLinks: {
    on: () => { if (!db.listProjectLinks().length) db.createProjectLink("p1", "p2"); },
    off: () => { for (const l of db.listProjectLinks()) db.deleteProjectLink(l.id); },
  },
};
const setConditions = (names) => { for (const [n, c] of Object.entries(conditions)) (names.includes(n) ? c.on : c.off)(); };

const ptyStub = { stop() {}, isAlive: () => false, enqueueStdin: () => ({ delivered: false }) };
const sessions = new SessionService(db, ptyStub, new OrchestrationControl());
const orch = new OrchestrationMcpRouter(db, sessions);
const surface = async (role) => listTools(orch.buildServer(`s-${role}`, role));

setConditions([]);
const worker = await surface("worker");
const managerOff = await surface("manager");
setConditions(Object.keys(conditions));
const workerAllOn = await surface("worker");
const managerOn = await surface("manager");
if (!same(worker, workerAllOn)) fail("the worker surface changes with a condition; its registry entry would need one");

const offNames = new Set(managerOff.map((t) => t.name));
const when = new Map();
for (const name of Object.keys(conditions)) {
  setConditions([name]);
  for (const t of await surface("manager")) {
    if (offNames.has(t.name)) continue;
    if (when.has(t.name)) fail(`${t.name} appears under two conditions`);
    when.set(t.name, name);
  }
}
const manager = managerOn.map((t) => (when.has(t.name) ? { ...t, when: when.get(t.name) } : t));
if (manager.filter((t) => !t.when).map((t) => t.name).join() !== managerOff.map((t) => t.name).join()) fail("the manager's unconditional tools differ between the all-off and all-on listings");
if (!same(manager.filter((t) => !t.when).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })), managerOff)) fail("a manager tool's definition changes with a condition");
if (when.size !== managerOn.length - managerOff.length) fail("conditions interact: the all-on listing holds tools no single condition adds");

setConditions([]);
const setupRouter = new SetupMcpRouter(db, {});
const setup = await listTools(setupRouter.buildServer("s-setup"));
process.env.LOOM_DEV = "1";
process.env.LOOM_SUPERVISED = "1";
if (!same(setup, await listTools(setupRouter.buildServer("s-setup")))) fail("the setup surface changes with LOOM_DEV or LOOM_SUPERVISED");

for (const [what, defs] of [["worker", worker], ["manager", manager], ["setup", setup]]) {
  const bad = defs.find((t) => /~undefined|\bNaN\b|\[object /.test(t.description));
  if (bad) fail(`the ${what} tool ${bad.name} describes itself with an unset value`);
}

const files = {
  "tools-setup.json": setup,
  "tools-orchestration-worker.json": worker,
  "tools-orchestration-manager.json": manager,
};
let drift = 0;
for (const [name, defs] of Object.entries(files)) {
  const text = JSON.stringify(defs, null, 2) + "\n";
  const file = path.join(outDir, name);
  if (check) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (have !== text) {
      drift++;
      let at = 0;
      if (have !== null) while (at < Math.min(text.length, have.length) && text.charCodeAt(at) === have.charCodeAt(at)) at++;
      console.log(`DRIFT ${name}: ${defs.length} tools registered now, committed file ${have === null ? "missing" : `differs from UTF-16 unit ${at} (committed ${have.length} chars, registered ${text.length}): ${JSON.stringify(text.slice(Math.max(0, at - 40), at + 40))} vs ${JSON.stringify(have.slice(Math.max(0, at - 40), at + 40))}`}`);
    }
    else console.log(`SAME  ${name}: ${defs.length} tools`);
  } else {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(file, text);
    console.log(`wrote ${defs.length} tools to ${file}`);
  }
}
cleanup();
process.exitCode = drift ? 1 : 0;
