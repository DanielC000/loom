#!/usr/bin/env node
// Usage: node judge/tools/store-presets-compare.mjs [--rust-presets <path to the loom-store `presets` example>] [--ts-db <path to the built TS db.js>] [--keep]
// Card 2b280a30: runs one fixed sequence of preset and suggestion operations (create, update, delete, the dedupe cases, adopt, dismiss, and their refusals)
// through the TS `Db` and through the Rust `Store`, each over its own fresh database, and compares every operation's result and both tables afterwards
// (with the column type of every position). Ids and timestamps are folded, in order of first appearance; key order is kept. Needs the TS daemon built (`pnpm build`) and
// `cargo build -p loom-store --example presets`. Exit 0 = all equal.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : dflt; };
const rustPresets = arg("--rust-presets", path.join(root, "target/debug/examples/presets" + (process.platform === "win32" ? ".exe" : "")));
const tsDb = arg("--ts-db", path.join(root, "packages/daemon/dist/db.js"));

const ops = [];
const add = (op) => ops.push(op) - 1;
const a = add({ op: "create", label: "A", prompt: "alpha" });
const b = add({ op: "create", label: "B", prompt: "beta" });
const c = add({ op: "create", label: "C", prompt: "gamma" });
add({ op: "list" });
add({ op: "update", of: a, label: "alpha2" });
add({ op: "update", of: b, position: 10 });
add({ op: "update", of: c });
add({ op: "update", of: c, prompt: "gamma2", position: -1.5 });
add({ op: "get", of: a });
add({ op: "get" });
add({ op: "delete", of: b });
add({ op: "delete", of: b });
add({ op: "create", label: "D", prompt: "delta" });
add({ op: "list" });
const s1 = add({ op: "suggest", label: "S1", prompt: "hello world", rationale: "why" });
add({ op: "suggest", label: "S1b", prompt: "hello world" });
add({ op: "suggest", label: "P", prompt: "alpha" });
add({ op: "suggest", label: "T", prompt: "  hello world \t\n" });
add({ op: "suggest", label: "N", prompt: "line\n" });
add({ op: "suggest", label: "N2", prompt: "line" });
add({ op: "suggest", label: "U", prompt: " nb﻿" });
add({ op: "suggest", label: "U2", prompt: "nb" });
add({ op: "suggest", label: "R", prompt: "\u0085x" });
add({ op: "suggest", label: "R2", prompt: "x" });
const spaced = add({ op: "suggest", label: "Sp", prompt: "  padded  " });
add({ op: "suggestions" });
add({ op: "adopt", of: s1 });
add({ op: "adopt", of: s1 });
const dropped = add({ op: "suggest", label: "Dr", prompt: "to dismiss" });
add({ op: "dismiss", of: dropped });
add({ op: "dismiss", of: dropped });
add({ op: "adopt", of: dropped });
add({ op: "adopt" });
add({ op: "dismiss" });
add({ op: "suggestion", of: s1 });
add({ op: "suggestion", of: dropped });
add({ op: "adopt", of: spaced });
add({ op: "suggest", label: "again", prompt: "padded" });
add({ op: "suggest", label: "again", prompt: "hello world" });
add({ op: "list" });
add({ op: "suggestions" });

const idOf = (op, results) => {
  const r = results[op.of];
  return (r && (r.id ?? r.suggestion?.id)) ?? "missing";
};

const tsOps = {
  create: (db, o) => db.createPresetPrompt({ label: o.label, prompt: o.prompt }),
  list: (db) => db.listPresetPrompts(),
  get: (db, o, id) => db.getPresetPrompt(id) ?? null,
  update: (db, o, id) => {
    const patch = {};
    for (const k of ["label", "prompt", "position"]) if (o[k] !== undefined) patch[k] = o[k];
    db.updatePresetPrompt(id, patch);
    return null;
  },
  delete: (db, o, id) => { db.deletePresetPrompt(id); return null; },
  suggest: (db, o) => {
    const r = db.suggestPresetPrompt({ label: o.label, prompt: o.prompt, rationale: o.rationale });
    return r.deduped ? { deduped: true, reason: r.reason } : { deduped: false, suggestion: r.suggestion };
  },
  suggestions: (db) => db.listPresetPromptSuggestions(),
  suggestion: (db, o, id) => db.getPresetPromptSuggestion(id) ?? null,
  adopt: (db, o, id) => { try { return db.adoptPresetPromptSuggestion(id) ?? null; } catch (e) { return { error: e.message }; } },
  dismiss: (db, o, id) => { try { return db.dismissPresetPromptSuggestion(id); } catch (e) { return { error: e.message }; } },
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const STAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;
/** Ids by order of first appearance, every timestamp one token; key order untouched. */
const fold = (value) => {
  const seen = new Map();
  const text = JSON.stringify(value).replace(UUID, (m) => { if (!seen.has(m)) seen.set(m, `<id${seen.size}>`); return seen.get(m); }).replace(STAMP, "<ts>");
  return JSON.parse(text);
};

const dump = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = (table, cols) => db.prepare(`SELECT ${cols}, typeof(position) AS positionType FROM ${table} ORDER BY position, rowid`).all().map((r) => ({ ...r }));
    return {
      presets: rows("preset_prompts", "id, label, prompt, position, created_at, updated_at"),
      suggestions: rows("preset_prompt_suggestions", "id, label, prompt, rationale, status, position, created_at, updated_at"),
    };
  } finally { db.close(); }
};

const diff = (x, y, at, lines) => {
  if (JSON.stringify(x) === JSON.stringify(y)) return;
  if (x && y && typeof x === "object" && typeof y === "object") { for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) diff(x[k], y[k], `${at}.${k}`, lines); return; }
  lines.push(`  ${at}\n    ts:   ${JSON.stringify(x)}\n    rust: ${JSON.stringify(y)}`);
};

let work;
let failed = 0;
try {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "presets-cmp-"));
  process.env.LOOM_HOME = work;
  process.env.LOOM_TEST = "1";
  const { Db } = await import(pathToFileURL(tsDb).href);
  const tsFile = path.join(work, "ts.db");
  const db = new Db(tsFile);
  const tsResults = [];
  for (const o of ops) tsResults.push(tsOps[o.op](db, o, idOf(o, tsResults)) ?? null);
  db.close();

  const rustHome = path.join(work, "rust");
  fs.mkdirSync(rustHome);
  const r = spawnSync(rustPresets, [rustHome], { input: JSON.stringify(ops), encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`the rust presets example failed: ${r.stderr || r.error}`);
  const rustResults = JSON.parse(r.stdout);

  const lines = [];
  diff({ results: fold(tsResults), tables: fold(dump(tsFile)) }, { results: fold(rustResults), tables: fold(dump(path.join(rustHome, "loom.db"))) }, "", lines);
  const names = ops.map((o, i) => `${i}:${o.op}`);
  console.log(`${lines.length ? "FAIL" : "PASS"} ${ops.length} operations (${[...new Set(ops.map((o) => o.op))].join(", ")}), results and both tables with position column types, ${lines.length} differences`);
  if (lines.length) { failed++; console.log(lines.slice(0, 40).join("\n")); console.log(`operations: ${names.join(" ")}`); }
} finally {
  if (work && !process.argv.includes("--keep")) fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
