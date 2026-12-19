// Card 2d868448: the twelve /api/skills routes driven against the reference TS daemon and a candidate over the same synthetic asset directory, each daemon with its
// own home, compared on the raw response text (status line and body, key order and formatting). Folded: the daemon's own root and nothing else.
// Boots: 1 seeds the assets; 2 plants a customized skill and a customized reference file under shipped updates (clean merge, file diff and resolve, dev publish);
// 3 plants a conflicting edit. PLANTED state is written into the stopped daemon's home, as the b1-fsgit-r13 scenarios do.
// Usage: node judge/runs/2d868448/slice-compare-skills.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// The reference always runs `defaultDaemonCommand()` (the frozen TS daemon), never `daemonCommand()`. `--perturb-body` changes ONE candidate row and must exit 1.
// Exit 0: every row RAW-EQUAL; 1: a difference; 2: harness error.
import fs from "node:fs";
import path from "node:path";
import { DaemonProcess, defaultDaemonCommand, parseCommand, tempDir } from "../../lib/daemon.mjs";
import { Api } from "../../lib/client.mjs";
import { compareRaw, rawText } from "../../lib/raw-compare.mjs";
import { doc, write } from "../../lib/skill-boot.mjs";

const i = process.argv.indexOf("--candidate");
if (i < 0 || !process.argv[i + 1]) { console.error("--candidate is required"); process.exit(2); }
const candidateCmd = parseCommand(process.argv[i + 1]);

async function drive(cmd) {
  const d = new DaemonProcess({ LOOM_DEV: "0" });
  d.cmd = cmd;
  d.root = tempDir("lj-");
  const R = (...p) => path.join(d.root, ...p);
  const assets = R("assets");
  const store = (...p) => path.join(R("h"), "skills", ...p);
  const base = (...p) => path.join(R("h"), "skill-base", ...p);
  write(path.join(assets, "alpha", "SKILL.md"), doc("alpha", "Line one.\nLine two.\nLine three.\nLine four.\nLine five.\nLine six."));
  write(path.join(assets, "alpha", "references", "guide.md"), "Guide v1.\n");
  write(path.join(assets, "alpha", "scripts", "run.sh"), "echo v1\n");
  write(path.join(assets, "beta", "SKILL.md"), doc("beta", "Beta body."));
  write(path.join(assets, "gamma", "SKILL.md"), doc("gamma", "Gamma body."));
  write(path.join(assets, "gamma", "references", "note.md"), "Note v1.\n");
  d.extraEnv.LOOM_ASSET_SKILLS = assets;
  await d.start();
  const rows = [];
  const fold = (text) => text.split(d.root).join("<root>").split(JSON.stringify(d.root).slice(1, -1)).join("<root>");
  const api = new Api(d);
  const row = (name, r) => rows.push([`${name} -> ${r.status}`, fold(r.text)]);
  const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
    const res = await fetch(`${d.base}${p}`, { method, headers: { authorization: `Bearer ${d.token}`, ...headers }, body });
    rows.push([`${name} -> ${res.status}`, fold(await res.text())]);
  };
  const json = { "content-type": "application/json" };
  const restart = async (plant, env = {}) => { await d.stop({ keep: true }); plant?.(); Object.assign(d.extraEnv, env); await d.start(); };
  try {
    // boot 1: the seeded store and every refusal that needs no update
    row("GET skills", await api.get("/api/skills"));
    row("GET skills no secret", await api.get("/api/skills", { auth: false }));
    for (const n of ["alpha", "gamma", "nope", "Bad", "x".repeat(65), "-lead", "a%2Fb", "..%2Fx"]) row(`GET skill ${n.slice(0, 12)}`, await api.get(`/api/skills/${n}`));
    row("POST skill no name", await api.post("/api/skills", {}));
    for (const [label, body] of [["empty name", { name: "" }], ["upper", { name: "Mine" }], ["number", { name: 5 }], ["zero", { name: 0 }], ["array", { name: ["mine"] }], ["null", { name: null }], ["true", { name: true }], ["object", { name: {} }]]) row(`POST skill ${label}`, await api.post("/api/skills", body));
    row("POST skill with the template", await api.post("/api/skills", { name: "mine" }));
    row("GET the template", await api.get("/api/skills/mine"));
    row("POST skill duplicate", await api.post("/api/skills", { name: "mine" }));
    row("POST skill over a bundled name", await api.post("/api/skills", { name: "alpha" }));
    row("POST skill with content", await api.post("/api/skills", { name: "custom", content: "---\nname: custom\ndescription: Mine\n---\nBody\n" }));
    row("POST skill with a hazard", await api.post("/api/skills", { name: "hazard", content: "---\nname: hazard\nallowed-tools: Bash\nhooks:\n  x: y\n---\nRun `!git status`\n" }));
    row("GET the hazard skill", await api.get("/api/skills/hazard"));
    row("POST skill content a number", await api.post("/api/skills", { name: "numbody", content: 5 }));
    row("POST skill content false", await api.post("/api/skills", { name: "falsebody", content: false }));
    row("POST skill content an array", await api.post("/api/skills", { name: "arrbody", content: [1] }));
    row("POST skill content a fraction", await api.post("/api/skills", { name: "fracbody", content: 1.5 }));
    row("POST skill content null", await api.post("/api/skills", { name: "nullbody", content: null }));
    row("POST skill content an object", await api.post("/api/skills", { name: "objbody", content: {} }));
    for (const n of ["a-b", "ab", "a0", "a-", "a--b", "0a", "a9", "9", "a-0", "a0-", "zz", "z-z"]) row(`POST skill ${n} (list order)`, await api.post("/api/skills", { name: n }));
    row("GET skills (after creates)", await api.get("/api/skills"));
    for (const [label, body] of [["no content", {}], ["number", { content: 5 }], ["null", { content: null }], ["empty", { content: "" }]]) row(`PUT skill ${label}`, await api.put("/api/skills/mine", body));
    row("PUT skill replace", await api.put("/api/skills/mine", { content: "---\nname: mine\ndescription: Changed\n---\nNew body\n" }));
    row("PUT skill invalid name", await api.put("/api/skills/Bad", { content: "x" }));
    row("PUT skill creates", await api.put("/api/skills/brandnew", { content: "x" }));
    row("PUT bundled skill", await api.put("/api/skills/beta", { content: "---\nname: beta\ndescription: beta desc\n---\n\n# beta\n\nBeta body EDITED.\n" }));
    row("GET skills (customized beta)", await api.get("/api/skills"));
    row("DELETE skill", await api.del("/api/skills/brandnew"));
    row("DELETE skill again", await api.del("/api/skills/brandnew"));
    row("DELETE skill invalid", await api.del("/api/skills/Bad"));
    row("POST reset invalid", await api.post("/api/skills/Bad/reset"));
    row("POST reset unbundled", await api.post("/api/skills/mine/reset"));
    row("POST reset bundled", await api.post("/api/skills/beta/reset"));
    row("GET skills (after reset)", await api.get("/api/skills"));
    row("GET update-diff", await api.get("/api/skills/alpha/update-diff"));
    row("GET update-diff unbundled", await api.get("/api/skills/mine/update-diff"));
    row("GET update-diff invalid", await api.get("/api/skills/Bad/update-diff"));
    row("GET merge-preview no update", await api.get("/api/skills/alpha/merge-preview"));
    row("POST adopt no update", await api.post("/api/skills/alpha/adopt", {}));
    row("POST adopt unbundled", await api.post("/api/skills/mine/adopt", {}));
    row("POST adopt invalid", await api.post("/api/skills/Bad/adopt", {}));
    row("GET file-diff no path", await api.get("/api/skills/alpha/file-diff"));
    row("GET file-diff empty path", await api.get("/api/skills/alpha/file-diff?path="));
    row("GET file-diff two paths", await api.get("/api/skills/alpha/file-diff?path=SKILL.md&path=references/guide.md"));
    row("GET file-diff SKILL.md", await api.get("/api/skills/alpha/file-diff?path=SKILL.md"));
    row("GET file-diff reference", await api.get("/api/skills/alpha/file-diff?path=references/guide.md"));
    row("GET file-diff untracked", await api.get("/api/skills/alpha/file-diff?path=references/missing.md"));
    row("GET file-diff traversal", await api.get("/api/skills/alpha/file-diff?path=../../x"));
    row("GET file-diff absolute", await api.get("/api/skills/alpha/file-diff?path=/etc/passwd"));
    row("GET file-diff invalid name", await api.get("/api/skills/Bad/file-diff?path=SKILL.md"));
    for (const [label, body] of [["no path", { take: "mine", shippedHash: "x" }], ["bad take", { path: "references/guide.md", take: "both", shippedHash: "x" }], ["no hash", { path: "references/guide.md", take: "mine" }], ["SKILL.md", { path: "SKILL.md", take: "mine", shippedHash: "x" }], ["untracked", { path: "nope.md", take: "mine", shippedHash: "x" }], ["in sync", { path: "references/guide.md", take: "mine", shippedHash: "x" }]]) row(`POST file-resolve ${label}`, await api.post("/api/skills/alpha/file-resolve", body));
    row("POST file-resolve invalid name", await api.post("/api/skills/Bad/file-resolve", { path: "a", take: "mine", shippedHash: "x" }));
    row("POST publish when not dev", await api.post("/api/skills/alpha/publish"));
    for (const [label, body] of [["[1]", "[1]"], ['"x"', '"x"'], ["null", "null"], ["an empty body", ""], ["malformed JSON", "{nope"]]) await rawRow(`POST skills, body ${label}`, "POST", "/api/skills", { headers: json, body });
    await rawRow("POST skills, text/plain", "POST", "/api/skills", { headers: { "content-type": "text/plain" }, body: "x" });
    row("DELETE skill no secret", await api.del("/api/skills/mine", { auth: false }));
    row("POST skills no secret", await api.post("/api/skills", { name: "zz" }, { auth: false }));
    row("DELETE skill mine", await api.del("/api/skills/mine"));

    // boot 2: alpha edited in the store and a new shipped text elsewhere in it; a customized reference file under a new shipped one; gamma pristine
    await restart(() => {
      write(path.join(assets, "alpha", "SKILL.md"), doc("alpha", "Line one.\nLine two.\nLine three.\nLine four.\nLine five.\nLine six.\nLine seven shipped."));
      write(path.join(assets, "alpha", "references", "guide.md"), "Guide v2.\n");
      write(path.join(assets, "gamma", "references", "note.md"), "Note v2.\n");
      write(store("alpha", "SKILL.md"), doc("alpha", "Line one EDITED.\nLine two.\nLine three.\nLine four.\nLine five.\nLine six."));
      write(store("alpha", "references", "guide.md"), "Guide v1, edited by hand.\n");
      write(base("alpha", "references", "guide.md"), "Guide v1.\n");
    }, { LOOM_DEV: "1" });
    row("GET skills (update pending)", await api.get("/api/skills"));
    row("GET skill gamma (fast-forwarded)", await api.get("/api/skills/gamma"));
    row("GET update-diff (pending)", await api.get("/api/skills/alpha/update-diff"));
    row("GET merge-preview clean", await api.get("/api/skills/alpha/merge-preview"));
    const fd = await api.get("/api/skills/alpha/file-diff?path=references/guide.md");
    row("GET file-diff customized reference", fd);
    const hash = fd.json?.shippedHash ?? "missing";
    row("POST file-resolve stale hash", await api.post("/api/skills/alpha/file-resolve", { path: "references/guide.md", take: "shipped", shippedHash: "0000000000000000" }));
    row("POST file-resolve take mine", await api.post("/api/skills/alpha/file-resolve", { path: "references/guide.md", take: "mine", shippedHash: hash }));
    row("GET file-diff after keeping mine", await api.get("/api/skills/alpha/file-diff?path=references/guide.md"));
    row("POST file-resolve take shipped", await api.post("/api/skills/alpha/file-resolve", { path: "references/guide.md", take: "shipped", shippedHash: hash }));
    row("POST file-resolve again (in sync)", await api.post("/api/skills/alpha/file-resolve", { path: "references/guide.md", take: "shipped", shippedHash: hash }));
    row("GET skill alpha reference after take shipped", { status: 200, text: fs.readFileSync(store("alpha", "references", "guide.md"), "utf8") });
    row("POST adopt merged", await api.post("/api/skills/alpha/adopt", {}));
    row("GET skill alpha (adopted)", await api.get("/api/skills/alpha"));
    row("GET skills (after adopt)", await api.get("/api/skills"));
    row("POST adopt again", await api.post("/api/skills/alpha/adopt", {}));
    row("PUT beta then publish", await api.put("/api/skills/beta", { content: "---\nname: beta\ndescription: beta desc\n---\n\nPublished body.\n" }));
    row("POST publish bundled", await api.post("/api/skills/beta/publish"));
    row("GET skills (after publish)", await api.get("/api/skills"));
    row("POST publish unbundled", await api.post("/api/skills/zzz/publish"));
    row("POST publish invalid", await api.post("/api/skills/Bad/publish"));
    rows.push(["the published asset", fs.readFileSync(path.join(assets, "beta", "SKILL.md"), "utf8")]);

    // boot 3: both sides changed the same line
    await restart(() => {
      write(path.join(assets, "gamma", "SKILL.md"), doc("gamma", "Gamma body CHANGED BY THE SHIP."));
      write(store("gamma", "SKILL.md"), doc("gamma", "Gamma body CHANGED BY ME."));
    });
    row("GET skills (conflict pending)", await api.get("/api/skills"));
    row("GET merge-preview conflict", await api.get("/api/skills/gamma/merge-preview"));
    row("POST adopt conflict without content", await api.post("/api/skills/gamma/adopt", {}));
    row("POST adopt conflict with content", await api.post("/api/skills/gamma/adopt", { content: doc("gamma", "Gamma resolved by hand.") }));
    row("POST adopt content empty string", await api.post("/api/skills/gamma/adopt", { content: "" }));
    row("GET skills (end)", await api.get("/api/skills"));
    row("POST reset gamma", await api.post("/api/skills/gamma/reset"));
    row("GET update-diff after the reset", await api.get("/api/skills/gamma/update-diff"));
  } finally {
    await d.stop();
  }
  return rows;
}

const referenceCmd = defaultDaemonCommand();
console.log(`reference argv: ${JSON.stringify(referenceCmd.map((a) => path.basename(a)))}
candidate argv: ${JSON.stringify(candidateCmd.map((a) => path.basename(a)))}`);
const reference = await drive(referenceCmd);
const candidate = await drive(candidateCmd);
if (process.argv.includes("--perturb-body")) candidate[3][1] += " perturbed";
const result = compareRaw(reference, candidate);
console.log(result.report.join("\n"));
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same synthetic assets): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
