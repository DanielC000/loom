#!/usr/bin/env node
// Usage: node judge/tools/gen-webhook-mask-vectors.mjs [--ts-config <path to the TS packages/shared/src/config.ts>] [--out <file>]
// Runs the TS `maskAlertWebhookUrl` (its own source text, extracted and evaluated, so no build is needed) over a fixed list of inputs under the node it
// is started with, and writes the inputs, outputs and provenance as JSON. The Rust unit test `purge::tests::the_masker_matches_the_ts_vectors` replays the file.
// The committed file was produced on judgebox (linux, see its `node` and `platform` fields) from the frozen v0.32.0 source.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : dflt; };
const configTs = arg("--ts-config", path.join(root, "packages/shared/src/config.ts"));
const out = arg("--out", path.join(root, "crates/loom-store/src/migrate/webhook_mask_vectors.json"));

const source = fs.readFileSync(configTs);
const text = source.toString("utf8").replace(/\r\n/g, "\n");
const match = /export function maskAlertWebhookUrl\(url: string\): string \{\n([\s\S]*?)\n\}\n/.exec(text);
if (!match || !match[1].includes("new URL(url)")) throw new Error("maskAlertWebhookUrl not found in " + configTs);
const mask = new Function("url", match[1]);

const inputs = [
  "https://hooks.example/x?k=1", "https://hooks.example/x", "HTTPS://A.B/", "http://h:80/", "https://user:pw@h/", "https://é.example/",
  " https://hooks.example/x", "\thttps://a/b", "\nhttps://a/b\n", "http://host:99999/x", "http://exa mple.com/", "http://a b",
  "not a url", "", "https:", "https://", "http:///x", "//host/x", "https:\\\\host\\x", "a:b", "1http://h", "http://[::1]/x", "http://[::1/x",
  "http://1.2.3.4.5/", "http://0x7f.1/", "mailto:a@b", "file:///etc/x", "ws://h", "wss://h/p", "ftp://h/f", "foo://bar", "foo:bar",
  "http://١٢٣/", "javascript:alert(1)", "data:text/plain,hi", "blob:https://h/uuid",
];
const vectors = inputs.map((url) => ({ url, masked: mask(url) }));
const doc = {
  provenance: {
    generator: "judge/tools/gen-webhook-mask-vectors.mjs",
    source: "packages/shared/src/config.ts maskAlertWebhookUrl (frozen v0.32.0)",
    sourceSha256: crypto.createHash("sha256").update(source).digest("hex"),
    node: process.version,
    platform: process.platform,
  },
  vectors,
};
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
console.log(`wrote ${vectors.length} vectors to ${out}`);
