// Usage: node judge/ci/ssh-run.mjs --host <ssh destination> --commit <40-hex> --out <local dir> [--shards N [--chunks i,j] | --mutants a,b | --scenarios id,id | --only text] [--max-wait <s>] [--keep]
//        node judge/ci/ssh-run.mjs --host <ssh destination> --gc
// Runs a judge on the shared Linux box over ssh with nothing but ssh/tar/git on this side: the commit's files are streamed to the box (`git archive`, never a push and
// never a copy of this machine's .git) into its own ~/loom-judge/r-<tree>-<random> folder, built and judged there under box-job.sh (its own process group: flock lanes, a
// build lock, RAM gates that leave the box's owner their share, nice 10), and the sealed logs are streamed back into <local dir>; the folder is then removed unless --keep.
// This process holds the job's ssh stdin open for the whole run: if this process dies the box sees EOF, ends the job's process group and removes the folder.
// --max-wait <s>: if the build has not started after s seconds (a busy box), the run is ended and this exits 3 "box busy"; waits after the build starts stay unbounded. Then, from this repo:
//   node judge/ci/collect.mjs <local dir> judge/runs/<id> --tree <source tree sha>
// --gc removes this tool's own r-* folders older than 24 hours and nothing else under ~/loom-judge. The shapes are defined once, in box-args.mjs.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SSH_QUIET_OPTS, sshCommand } from "../lib/ssh.mjs";
import { MAX_RUN_LANES, OWNER_RESERVE_KB, RAMP_S, REAPED_EXIT, RUN_RESERVE_KB, SSH_USAGE, lanesFor, parseSshRunArgs } from "./box-args.mjs";

const args = parseSshRunArgs(process.argv.slice(2));
if (args.problems.length) { console.error(`ssh-run: ${args.problems.join("; ")}\n${SSH_USAGE}`); process.exit(2); }
const [sshBin, ...sshLead] = sshCommand();
const ssh = (cmd, stdio) => spawn(sshBin, [...sshLead, ...SSH_QUIET_OPTS, "--", args.host, cmd], { stdio });
const done = (child) => new Promise((resolve) => child.on("exit", (c) => resolve(c ?? 2)));
const sshQuiet = () => ["ignore", "inherit", "inherit"];

if (args.gc) {
  const status = await done(ssh(`find "$HOME/loom-judge" -maxdepth 1 -type d -name 'r-*' -mmin +1440 -print -exec rm -rf -- {} +`, sshQuiet()));
  console.log(`ssh-run: gc exit ${status}`);
  process.exit(status);
}

const tree = spawnSync("git", ["rev-parse", `${args.commit}^{tree}`], { encoding: "utf8" }).stdout.trim();
if (!/^[0-9a-f]{40}$/.test(tree)) { console.error("ssh-run: commit not found in this repo"); process.exit(2); }
const dir = `"$HOME/loom-judge/r-${tree}-${crypto.randomBytes(4).toString("hex")}"`;

// the lanes come from this side but the lock script from the uploaded commit: a commit whose script predates the admissions record scans lanes 0..N-1 with no admit.lock
const lanes = lanesFor(spawnSync("git", ["show", `${args.commit}:judge/ci/box-lane.sh`], { encoding: "utf8" }).stdout ?? "");

const archive = spawn("git", ["archive", "--format=tar", args.commit], { stdio: ["ignore", "pipe", "inherit"] });
const upload = ssh(`mkdir -p "$HOME/loom-judge" && mkdir ${dir} && tar -x -m -C ${dir}`, [archive.stdout, "inherit", "inherit"]);
const [uploaded, archived] = await Promise.all([done(upload), done(archive)]);
if (uploaded !== 0 || archived !== 0) { console.error("ssh-run: upload failed"); await done(ssh(`rm -rf -- ${dir}`, sshQuiet())); process.exit(2); }

const shapeArgs = Object.entries({ "--shards": args.shape.shards, "--chunks": args.shape.chunks?.join(","), "--mutants": args.shape.mutants?.join(","), "--scenarios": args.shape.ids?.join(","), "--only": args.shape.filter, "--whole-control": args.shape.wholeControl ? "true" : undefined })
  .filter(([, v]) => v !== undefined).map(([k, v]) => `${k} "${v}"`).join(" ");
const judgeCmd = `cd ${dir} && export JUDGE_SOURCE_TIP=${args.commit} JUDGE_SOURCE_TREE=${tree} && export BOX_RUN_RESERVE_KB=${RUN_RESERVE_KB} BOX_MAX_LANES=${args.runLanes ?? MAX_RUN_LANES} BOX_RAMP_S=${RAMP_S} BOX_REAP_BELOW_KB=${OWNER_RESERVE_KB} && bash judge/ci/box-job.sh ${dir} "$HOME/loom-judge/locks" ${lanes} ${OWNER_RESERVE_KB + RUN_RESERVE_KB} -- ${shapeArgs}`;
const job = ssh(judgeCmd, ["pipe", "pipe", "inherit"]);
let building = false;
let reapLine = null;
job.stdout.on("data", (d) => { process.stdout.write(d); if (/^RUN-START exclusive$/m.test(String(d))) building = true; reapLine ??= /^RAM-REAP .*$/m.exec(String(d))?.[0] ?? null; });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { job.kill(); process.exit(2); });
let busy = false;
const patience = args.maxWait === undefined ? null : setTimeout(() => { if (!building) { busy = true; job.kill(); } }, args.maxWait * 1000);
const status = await done(job);
clearTimeout(patience);
if (busy) {
  await done(ssh(`rm -rf -- ${dir}`, sshQuiet()));
  console.error(`ssh-run: box busy: no build slot after ${args.maxWait}s; the run was ended and its folder removed. Try again later.`);
  process.exit(3);
}

fs.mkdirSync(args.out, { recursive: true });
if (status === REAPED_EXIT || reapLine !== null) {
  fs.writeFileSync(path.join(args.out, "RAM-REAPED.txt"), `${reapLine ?? "RAM-REAP"}\nthe box's RAM backstop ended this run; nothing was judged and it is never a pass\n`);
  await done(ssh(`rm -rf -- ${dir}`, sshQuiet()));
  console.error(`ssh-run: RAM-REAPED: the box's owner backstop ended this run (${reapLine ?? `exit ${status}`}); its folder was removed. Retry later.`);
  process.exit(REAPED_EXIT);
}
// extract with cwd, never -C <path>: a Windows drive-letter path in tar's arguments is read as host:path (or mangled by its escapes)
const fetchTar = ssh(`tar -c -C ${dir}/out .`, ["ignore", "pipe", "inherit"]);
const extract = spawn("tar", ["-x"], { cwd: args.out, stdio: [fetchTar.stdout, "inherit", "inherit"] });
const fetched = (await Promise.all([done(extract), done(fetchTar)])).every((c) => c === 0);
if (fetched && !args.keep) await done(ssh(`rm -rf -- ${dir}`, sshQuiet()));
console.log(`ssh-run: judge exit ${status}, logs ${fetched ? `in ${args.out}` : "NOT fetched"}, tree ${tree}${args.keep || !fetched ? `, kept ${dir.replaceAll('"', "")} on the box` : ""}`);
process.exit(fetched ? status : 2);
