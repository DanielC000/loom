// Card eb30b066: a literal too large for a double (`1e400`, `-1e400`) in a request body, driven against the reference TS daemon (where `JSON.parse` reads it as
// Infinity) and a candidate over the same slice fixture, compared on the raw response text. The key and connection routes have their rows in the 198a3e33 and
// ff6a862a slices; this one holds the other routes that read a number from a body: preset position, skill name and content, the hook relay, both config PATCHes and
// project create. Folded: the ids of created presets and the temp root.
// EXPECTED-DIFF rows must DIFFER: a project create whose name or repoPath is a NUMBER answers differently in the reference and here (cutover-notes, the project
// write routes: a deviation that predates this card). Each runs for the finite 5 and for both infinities, on a real git repository, so the log shows whether the
// infinity rows answer as the finite one does in each daemon; they are not compared for equality.
// Usage: node judge/runs/eb30b066/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// The reference always runs `defaultDaemonCommand()` (the frozen TS daemon). `--perturb-body` changes ONE candidate row and must exit 1.
// Exit 0: every row RAW-EQUAL; 1: a difference; 2: harness error.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DaemonProcess, JUDGE_ROOT, defaultDaemonCommand, parseCommand, tempDir } from "../../lib/daemon.mjs";
import { compareRaw, rawText } from "../../lib/raw-compare.mjs";

const i = process.argv.indexOf("--candidate");
if (i < 0 || !process.argv[i + 1]) { console.error("--candidate is required"); process.exit(2); }
const candidateCmd = parseCommand(process.argv[i + 1]);
const fixtureDir = path.join(JUDGE_ROOT, "fixtures", "slice");
const ids = JSON.parse(fs.readFileSync(path.join(fixtureDir, "ids.json"), "utf8"));
const { alphaProjectId: ALPHA } = ids;
const LITERALS = ["1e400", "-1e400"];

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), path.join(d.root, "h", "loom.db"));
  await d.start();
  const created = [];
  const rows = [];
  let repos = 0;
  const repo = () => {
    const dir = path.join(d.root, `repo${repos++}`);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir]);
    return dir.replace(/\\/g, "/");
  };
  const fold = (text) => {
    let out = text.split(d.root).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<id${n}>`); });
    return out;
  };
  try {
    const json = { "content-type": "application/json" };
    const raw = async (name, method, p, body, { auth = true } = {}) => {
      const headers = { ...json, ...(auth ? { authorization: `Bearer ${d.token}` } : {}) };
      const res = await fetch(`${d.base}${p}`, { method, headers, body });
      const text = await res.text();
      rows.push([`${name} -> ${res.status}`, fold(text)]);
      return text;
    };
    const presetText = await raw("POST preset", "POST", "/api/preset-prompts", '{"label":"one","prompt":"do one"}');
    const preset = JSON.parse(presetText).id;
    created.push(preset);
    const agent = JSON.parse(await raw("POST agent", "POST", `/api/projects/${ALPHA}/agents`, '{"name":"scout"}')).id;
    created.push(agent);
    for (const literal of LITERALS) {
      await raw(`POST agent, startupPrompt ${literal}`, "POST", `/api/projects/${ALPHA}/agents`, `{"name":"big","startupPrompt":${literal}}`);
      await raw(`POST agent edit, profileId ${literal}`, "POST", `/api/agents/${agent}`, `{"profileId":${literal}}`);
      await raw(`POST agent edit, ioSchema nested ${literal}`, "POST", `/api/agents/${agent}`, `{"ioSchema":{"maximum":${literal},"list":[1,${literal}],"keep":1.5}}`);
      await raw(`POST agent edit, ioSchema root ${literal}`, "POST", `/api/agents/${agent}`, `{"ioSchema":${literal}}`);
      await raw(`POST preset suggestion, rationale ${literal}`, "POST", "/api/preset-prompt-suggestions", `{"label":"l","prompt":"p","rationale":${literal}}`);
      await raw(`POST template apply, templateName ${literal}`, "POST", "/api/setup/templates/apply", `{"projectId":"${ALPHA}","templateName":${literal}}`);
      await raw(`POST template apply, projectId ${literal}`, "POST", "/api/setup/templates/apply", `{"projectId":${literal},"templateName":"Solo builder"}`);
      await raw(`POST project-init, config pty.cols ${literal}`, "POST", "/api/setup/project-init", `{"name":"init-one","config":{"pty":{"cols":${literal}}}}`);
      await raw(`EXPECTED-DIFF POST project-init, dirName ${literal}`, "POST", "/api/setup/project-init", `{"name":"init-two","dirName":${literal}}`);
      await raw(`PUT preset, position ${literal}`, "PUT", `/api/preset-prompts/${preset}`, `{"label":"kept?","position":${literal}}`);
      await raw(`POST skill, name ${literal}`, "POST", "/api/skills", `{"name":${literal}}`);
      await raw(`POST skill, content ${literal}`, "POST", "/api/skills", `{"name":"big-content","content":${literal}}`);
      await raw(`PUT skill, content ${literal}`, "PUT", "/api/skills/big-content", `{"content":${literal}}`);
      for (const body of [
        `{"sessionId":${literal},"token":"t","hook":{"hook_event_name":"Stop"}}`,
        `{"sessionId":"s","token":${literal},"hook":{"hook_event_name":"Stop"}}`,
        `{"sessionId":"s","token":"t","hook":${literal}}`,
      ]) await raw(`POST hook ${body}`, "POST", "/internal/hook", body, { auth: false });
      await raw(`PATCH platform config, backup.keep ${literal}`, "PATCH", "/api/platform/config", `{"backup":{"keep":${literal}}}`);
      await raw(`PATCH platform config, backup.intervalMinutes ${literal}`, "PATCH", "/api/platform/config", `{"backup":{"intervalMinutes":${literal}}}`);
      await raw(`PATCH platform config, wrapped ${literal}`, "PATCH", "/api/platform/config", `{"config":{"backup":{"keep":${literal}}}}`);
      await raw(`PATCH platform config, body ${literal}`, "PATCH", "/api/platform/config", literal);
      await raw(`PATCH project config, pty.cols ${literal}`, "PATCH", `/api/projects/${ALPHA}/config`, `{"pty":{"cols":${literal}}}`);
      await raw(`PATCH project config, wrapped ${literal}`, "PATCH", `/api/projects/${ALPHA}/config`, `{"config":{"pty":{"cols":${literal}}}}`);
      await raw(`POST project, config pty.cols ${literal}`, "POST", "/api/projects", `{"name":"cfg","repoPath":"${repo()}","config":{"pty":{"cols":${literal}}}}`);
    }
    // A project name or repoPath that is a number (a deviation the project write routes already record): the infinities are compared with the finite
    // numbers, each row on its own git repository so one created project cannot refuse the next.
    for (const literal of ["5", ...LITERALS]) {
      await raw(`EXPECTED-DIFF POST project, name ${literal}`, "POST", "/api/projects", `{"name":${literal},"repoPath":"${repo()}"}`);
      await raw(`EXPECTED-DIFF POST project, repoPath ${literal}`, "POST", "/api/projects", `{"name":"big","repoPath":${literal}}`);
    }
    await raw("GET platform config (nothing stored)", "GET", "/api/platform/config", undefined);
    await raw("GET skills (nothing created)", "GET", "/api/skills", undefined);
  } finally {
    await d.stop();
  }
  return rows;
}

const referenceCmd = defaultDaemonCommand();
console.log(`reference argv: ${JSON.stringify(referenceCmd.map((a) => path.basename(a)))}
candidate argv: ${JSON.stringify(candidateCmd.map((a) => path.basename(a)))}`);
const expectedDiff = (row) => row[0].includes("EXPECTED-DIFF");
const [referenceAll, candidateAll] = [await drive(referenceCmd), await drive(candidateCmd)];
const [reference, candidate] = [referenceAll, candidateAll].map((rows) => rows.filter((row) => !expectedDiff(row)));
const [referenceDiff, candidateDiff] = [referenceAll, candidateAll].map((rows) => rows.filter(expectedDiff));
if (process.argv.includes("--perturb-body")) candidate[3][1] += " perturbed";
const stillDifferent = referenceDiff.every((row, n) => row[0] !== candidateDiff[n]?.[0] || row[1] !== candidateDiff[n]?.[1]);
console.log(`EXPECTED-DIFF rows: ${referenceDiff.length}, each differs: ${stillDifferent}`);
for (const [n, row] of referenceDiff.entries()) console.log(`  reference ${row[0]} ${row[1]}\n  candidate ${candidateDiff[n]?.[0]} ${candidateDiff[n]?.[1]}`);
if (!stillDifferent) {
  console.log("an EXPECTED-DIFF row came out equal (or missing): the deviation it marked is gone, so make it an ordinary row");
  process.exit(1);
}
const result = compareRaw(reference, candidate);
console.log(result.report.join("\n"));
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
