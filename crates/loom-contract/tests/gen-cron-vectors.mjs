// Generates cron_vectors.json: what the REAL cron-parser (the version packages/daemon pins, read from node_modules) answers, for the Rust port to match.
//   node crates/loom-contract/tests/gen-cron-vectors.mjs
// Each zone runs in its own child process with TZ set (luxon reads the system zone once). A row is one expression and one `from`:
//   { z: zone, c: cron, f: fromMs, n: [first up to 3 fires as TS nextFireTimes gives them], e?: "parse" | "next" }
// `e` names where cron-parser threw: while parsing, or during the walk (then `n` holds the fires that came before the throw).
// `H` (a hashed random slot) is never generated: cron-parser draws it from an unseeded random, so it has no value to pin.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const out = path.join(here, "cron_vectors.json");

const ZONES = ["Europe/Zurich", "America/New_York", "Asia/Kolkata", "Asia/Kathmandu", "Australia/Lord_Howe", "UTC"];
// The offset each zone must show in July 2026: proof the child process really runs in that zone (the zone's own name varies by ICU alias)
const JULY_OFFSET = { "Europe/Zurich": 120, "America/New_York": -240, "Asia/Kolkata": 330, "Asia/Kathmandu": 345, "Australia/Lord_Howe": 630, UTC: 0 };
const MIN = 60_000;
const HOUR = 60 * MIN;
const utc = (iso) => Date.parse(iso);

const GENERIC = [
  "* * * * *", "*/5 * * * *", "0 * * * *", "0 0 * * *", "30 9 * * 1-5", "0 0 1 * *", "0 0 L * *", "0 0 * * 5L", "0 0 * * 1#1", "0 0 * * 5#5",
  "0 0 * * 0#2", "0 0 * * 7", "0 0 * * 0", "0 0 * * 5-7", "0 0 * * 0-7", "0 0 * * 1-7", "0 0 * jan-mar *", "0 12 * * mon-fri", "0 12 * * MON,WED",
  "0 0 1,15 * *", "0 0 13 * 5", "0 0 13 * *", "0 0 * * 5", "0 0 1-7 * 1", "0 0 29 2 *", "0 0 29 2 1", "0 0 L 2 *", "0 0 15,L * *", "0 0 5L * *",
  "*/15 */2 * * *", "0 0 */2 * *", "0 0 2/5 * *", "5/15 * * * *", "10-20/3 * * * *", "0 0 ? * ?", "0 0 * * ?", "@daily", "@hourly", "@weekly",
  "@monthly", "@yearly", "@weekdays", "@weekends", "@minutely", "*/10 * * * * *", "30 0 0 * * *", "0 0 0 1 1 *", "0 0 0 * * 1#2", "  0   0 * * *  ",
  "0 0 */1 * 1", "0 0 1-31 * 1", "0 0 * * */2", "0 0 * * 7L", "0 0 * * 15L", "0 0 * * 99L", "0 0 * * 1,2L", "0 0 31 4,6 *", "0 0 31 4,6,9,11 *",
  "0 0 1,31 2 *", "", "* * * *", "* *", "5", "1-2-3 * * * *", "/2 * * * *", "0,0,1,1 * * * *", "* * * * 0,7", "* * * * 7,7", "* * * * 5-7,0",
  "* * * * jan", "* * * mon *", "* * * * fri-7", "* * * * 1#0x2", "* * * * 1#1e0", "0 0 * * mon#2", " *\t*\n* * *",
];

const DST = [
  "0 2 * * *", "30 2 * * *", "0 3 * * *", "30 1 * * *", "0 1 * * *", "*/30 1-4 * * *", "0 */2 * * *", "15 2 * * 0", "0 2,3 * * *", "59 1 * * *",
  "0 0 * * *", "0 12 * * *", "* 2 * * *", "*/20 * * * *", "0 * * * *", "30 * * * *", "0 0 30 2 * 0", "0 30 2 * * *",
];

const INVALID = [
  "* * * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 0 *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "5-1 * * * *",
  "1,,2 * * * *", "1, * * * *", ", * * * *", "a * * * *", "* * * foo *", "* * * * foo", "* * * sun *", "* * * * monday", "L * * * *", "* L * * *", "* * * L *",
  "* * * * L", "* * * * 1#6", "* * * * 1#0", "* * * * 1#", "* * * * #2", "* * * * 1#2#3", "* * * * 1,2#2", "* * * * 1-3#2", "* * * * 1/2#2",
  "* * * * 1#2.0", "* * * * 1#1.5", "* * 5#2 * *", "1/2/3 * * * *", "*/-1 * * * *", "*/ * * * *", "5/ * * * *", "0 0 /2 * *", "1,1 * * * *", "* * * * 1,1",
  "0 0 31 2 *", "0 0 30 2 *", "0 0 L-3 * *", "0 0 1-L * *", "99999999999999999999999 * * * *", "1e5 * * * *", "@reboot", "@daily ", "@DAILY",
  "constructor", "__proto__", "toString", "٣ * * * *", "* * * * dec", "* * * * sat-sun", "* * * * fri-sun", "0 0 * * 100L", "0 0 * * L5", "- * * * *", "1- * * * *",
  "-1 * * * *", "* * * * 1#", "?? * * * *", "* * ** * *", "0 0 L * * *x", "5L * * * *", "* * * 1L *", "x", "0 0 * * 1##2",
];

function child(zone) {
  const require = createRequire(path.join(root, "packages/daemon/package.json"));
  const { CronExpressionParser } = require("cron-parser");
  const version = require("cron-parser/package.json").version;
  if (version !== "5.5.0") throw new Error(`cron-parser ${version}, expected 5.5.0`);
  const offsetAt = (ms) => -new Date(ms).getTimezoneOffset();
  const july = offsetAt(utc("2026-07-01T00:00:00Z"));
  if (july !== JULY_OFFSET[zone]) throw new Error(`TZ ${zone} is not in force: the July 2026 offset is ${july}`);
  const start = utc("1970-01-01T00:00:00Z");
  const end = utc("2200-01-01T00:00:00Z"); // a never-firing expression walks 9999 days per fire, so a chain of three reaches the 2100s
  const transitions = [];
  let prev = offsetAt(start);
  for (let t = start + HOUR; t <= end; t += HOUR) {
    const o = offsetAt(t);
    if (o === prev) continue;
    let lo = t - HOUR;
    let hi = t;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offsetAt(mid) === prev) lo = mid;
      else hi = mid;
    }
    transitions.push([hi, o]);
    prev = o;
  }
  const initial = offsetAt(start);

  const ISO = (d) => d.toDate().toISOString();
  const row = (cron, from) => {
    const r = { z: zone, c: cron, f: from, n: [] };
    let it;
    try {
      CronExpressionParser.parse(cron);
    } catch {
      r.e = "parse";
      return r;
    }
    try {
      it = CronExpressionParser.parse(cron, { currentDate: new Date(from) });
    } catch {
      r.e = "from"; // the expression parses; it is the start date that luxon refuses
      return r;
    }
    for (let i = 0; i < 3; i++) {
      try {
        r.n.push(ISO(it.next()));
      } catch {
        r.e = "next";
        break;
      }
    }
    return r;
  };

  const genericFroms = [
    "2026-01-01T00:00:00.000Z", "2026-02-28T23:59:59.500Z", "2026-06-15T12:34:56.789Z", "2026-12-31T23:59:59.000Z", "2028-02-29T00:00:00.000Z",
    "2027-03-01T00:00:00.000Z", "2025-10-26T00:30:00.000Z", "1970-01-01T00:00:00.000Z", "2026-07-01T10:00:00.000Z",
  ].map(utc);
  const ownOffsets = [-3 * HOUR, -61 * MIN, -HOUR, -MIN, -1, 0, 1, 29 * MIN, 30 * MIN, 59 * MIN, HOUR, 90 * MIN, 25 * HOUR];
  const commonOffsets = [-90 * MIN, -MIN, 0, MIN, HOUR, 150 * MIN];
  const commonInstants = ["2026-03-29T01:00:00Z", "2026-10-25T01:00:00Z", "2026-03-08T07:00:00Z", "2026-11-01T06:00:00Z"].map(utc);
  const dstFroms = new Set();
  for (const [at] of transitions) {
    if (at >= utc("2025-01-01T00:00:00Z") && at < utc("2027-01-01T00:00:00Z")) ownOffsets.forEach((d) => dstFroms.add(at + d));
  }
  for (const at of commonInstants) commonOffsets.forEach((d) => dstFroms.add(at + d));

  const rows = [];
  for (const c of GENERIC) for (const f of genericFroms) rows.push(row(c, f));
  for (const c of DST) for (const f of [...dstFroms].sort((a, b) => a - b)) rows.push(row(c, f));
  if (zone === "UTC") {
    const edge = [utc("2026-01-01T00:00:00Z"), 8_640_000_000_000_000, 8_640_000_000_000_000 - 1000, -8_640_000_000_000_000];
    for (const c of INVALID) rows.push(row(c, edge[0]));
    for (const f of edge.slice(1)) for (const c of ["* * * * *", "0 0 1 1 *"]) rows.push(row(c, f));
  }
  // luxon judges the LOCAL reading (instant + offset) against the Date range, so a zone moves the edge: an instant inside the Date range can be refused
  const localEdge = { "America/New_York": [-8_640_000_000_000_000], "Asia/Kolkata": [8_640_000_000_000_000 - 2 * HOUR, 8_640_000_000_000_000 - 6 * HOUR] };
  for (const f of localEdge[zone] ?? []) for (const c of ["* * * * *", "0 0 1 1 *"]) rows.push(row(c, f));
  process.stdout.write(JSON.stringify({ zone, initial, transitions, rows }));
}

function parent() {
  const zones = {};
  const rows = [];
  let version = "";
  for (const zone of ZONES) {
    const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", zone], {
      env: { ...process.env, TZ: zone },
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    if (run.status !== 0) throw new Error(`${zone}: ${run.stderr || run.error}`);
    const got = JSON.parse(run.stdout);
    zones[zone] = { initial: got.initial, transitions: got.transitions };
    rows.push(...got.rows);
  }
  const require = createRequire(path.join(root, "packages/daemon/package.json"));
  version = require("cron-parser/package.json").version;
  const luxon = createRequire(require.resolve("cron-parser"))("luxon/package.json").version;
  if (luxon !== "3.7.2") throw new Error(`luxon ${luxon}, expected 3.7.2`);
  const meta = { cronParser: version, luxon, node: process.version, generator: "crates/loom-contract/tests/gen-cron-vectors.mjs" };
  writeFileSync(out, `${JSON.stringify({ meta, zones, rows })}\n`);
  console.log(`${rows.length} rows, ${rows.filter((r) => r.e).length} with an error -> ${out}`);
}

if (process.argv[2] === "--child") child(process.argv[3]);
else parent();
