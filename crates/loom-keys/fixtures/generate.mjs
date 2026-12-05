// Regenerates vectors.json from the reference TypeScript in packages/daemon/src/keys, with the reference's own node.
// Run from the repo root: LOOM_HOME=<temp dir> packages/daemon/node_modules/.bin/tsx crates/loom-keys/fixtures/generate.mjs
// (tsx is only the loader that lets node import the .ts files; no network is used).
import { createCipheriv } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "../../../packages/daemon/src/keys");
const load = (name) => import(pathToFileURL(path.join(src, name)).href);
const hash = await load("hash.ts");
const envelope = await load("envelope.ts");
const credEnv = await load("credentialSessionEnv.ts");

const out = {};

// Node's lenient decoders, probed directly: the Rust codecs must give the same bytes for the same string.
const b64Probes = ["QUJD", "QUJDRA==", "QUJDRA", "QUJDR", "QU JD\n", "QU!JD", "Q=UJD", "QUJD=RA", "QUJD====RA", "-_-_", "+/+/", "QUJDRA=", "Q", "QU", "QUJ", "A", "", "=", "QUJDRA==QUJD", "é", "QUJDé", "QUJ=D", "\u{1F600}QUJD", "QU\u{1F600}JD", "QUJD\u{1F600}", "ĀQUJD", "中QUJD", "QU中JD", "ŁłŃń", "!!QUJD"];
out.base64Decode = b64Probes.map((s) => ({ input: s, hex: Buffer.from(s, "base64").toString("hex") }));
const hexProbes = ["00ff", "0", "0g", "abc", "ab0xcd", "ABCDEF", "é0", "00 11", "", "zz", "0x00", "0011223", "İı", "00\u{1F600}", "0011\u{1F600}", "é00"];
out.hexDecode = hexProbes.map((s) => ({ input: s, hex: Buffer.from(s, "hex").toString("hex") }));

const KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-keys-gen-"));
const keyPath = path.join(dir, "secret.key");
fs.writeFileSync(keyPath, Buffer.from(KEY_HEX, "hex"));
out.keyHex = KEY_HEX;

// hashSecret is private; mintApiKey exposes it through (salt, hash) of a secret we can read back from the plaintext.
const salts = ["", "00", "0123456789abcdef0123456789abcdef", "salt.with.dots", "é-salt"];
const secrets = ["", "s", "abc.def", "ünïcode✓", "x".repeat(300)];
out.hashes = [];
for (const salt of salts) {
  for (const secret of secrets) {
    const hex = (await import("node:crypto")).createHash("sha256").update(salt).update(".").update(secret).digest("hex");
    out.hashes.push({ salt, secret, hash: hex, verifies: hash.verifySecret(secret, salt, hex) });
  }
}

const good = out.hashes[7]; // salt "0123…", a normal case
const goodHash = good.hash;
const storedVariants = [
  goodHash,
  goodHash.toUpperCase(),
  goodHash + "zz",
  goodHash + "0",
  goodHash + "aa",
  goodHash.slice(0, 62),
  goodHash.slice(0, 63),
  goodHash.slice(0, 20) + "zz" + goodHash.slice(22),
  "",
  "zz",
  " " + goodHash,
];
out.verify = storedVariants.map((stored) => ({
  secret: good.secret,
  salt: good.salt,
  stored,
  ok: hash.verifySecret(good.secret, good.salt, stored),
}));
out.verify.push({ secret: "other", salt: good.salt, stored: goodHash, ok: hash.verifySecret("other", good.salt, goodHash) });
out.verify.push({ secret: good.secret, salt: "other", stored: goodHash, ok: hash.verifySecret(good.secret, "other", goodHash) });

const tokenCandidates = [
  "", "lrk_", "lrk_a", "lrk_a.", "lrk_.b", "lrk_a.b", "lrk_a.b.c", "lrk_a..b", "lrk_id.sec", "lrk_ab.c",
  "lgw_a.b", "pair_a.b", "pair_a.", "LRK_a.b", " lrk_a.b", "lrk_a.b ", "lrk_é.ü", "lrk_a.é", "lrk_a.\u{1F600}",
  "lrk_" + "a".repeat(40) + "." + "b".repeat(43), "lgw_x.y.z", "pair_.y", "lgw_.", "xlrk_a.b",
];
out.parse = tokenCandidates.map((token) => ({
  token,
  apiKey: hash.parseApiKey(token),
  pairing: hash.parsePairingCode(token),
  gateway: hash.parseGatewayToken(token),
}));

// Minted shapes (random): the Rust test checks the format and that the stored hash verifies, not exact values.
const m = hash.mintApiKey("fixed-id");
out.mintShape = {
  apiKey: m.plaintext.length, apiKeySecretLen: m.plaintext.split(".")[1].length, saltLen: m.salt.length, hashLen: m.hash.length,
  gatewayPrefix: hash.mintGatewayToken("i").plaintext.slice(0, 4),
  pairingPrefix: hash.mintPairingCode("i").plaintext.slice(0, 5),
};

const plaintexts = ["", "a", "bot:123456:TELEGRAM-token", "ünïcode ✓ \u{1F600}", "line1\nline2", "x".repeat(1000)];
out.envelopes = plaintexts.map((plaintext) => {
  const blob = envelope.encryptSecret(plaintext, keyPath);
  return { plaintext, blob, ctLen: envelope.secretEnvelopeByteLength(blob) };
});

// A blob whose plaintext is NOT valid UTF-8: node decodes lossily.
const rawKey = Buffer.from(KEY_HEX, "hex");
const iv = Buffer.alloc(12, 7);
const cipher = createCipheriv("aes-256-gcm", rawKey, iv);
const badUtf8 = Buffer.concat([cipher.update(Buffer.from([0x41, 0xff, 0xc3, 0x28, 0xe2, 0x82])), cipher.final()]);
const badBlob = ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), badUtf8.toString("base64")].join(":");
out.lossy = { blob: badBlob, plaintext: envelope.decryptSecret(badBlob, keyPath) };

const attempt = (fn) => {
  try {
    return { ok: fn() };
  } catch (e) {
    return { err: String(e.message).replace(keyPath, "<key>") };
  }
};
const base = envelope.encryptSecret("tamper-me", keyPath);
const [v, ivB, tagB, ctB] = base.split(":");
const flip = (b64) => {
  const b = Buffer.from(b64, "base64");
  b[0] ^= 1;
  return b.toString("base64");
};
const urlSafe = (s) => s.replace(/\+/g, "-").replace(/\//g, "_");
// Reencode until the segments carry a character that differs between alphabets and padding, so the lenient rules bite.
let lenientBase = base;
for (let i = 0; i < 200 && !/[+/=]/.test(lenientBase.split(":").slice(1).join("")); i++) lenientBase = envelope.encryptSecret("tamper-me", keyPath);
const [, lIv, lTag, lCt] = lenientBase.split(":");
const cases = {
  ok: base,
  badVersion: ["v2", ivB, tagB, ctB].join(":"),
  tooFewParts: [v, ivB, tagB].join(":"),
  tooManyParts: [v, ivB, tagB, ctB, "x"].join(":"),
  empty: "",
  flippedIv: [v, flip(ivB), tagB, ctB].join(":"),
  flippedTag: [v, ivB, flip(tagB), ctB].join(":"),
  flippedCiphertext: [v, ivB, tagB, flip(ctB)].join(":"),
  truncatedCiphertext: [v, ivB, tagB, Buffer.from(ctB, "base64").subarray(1).toString("base64")].join(":"),
  shortIv: [v, Buffer.alloc(11).toString("base64"), tagB, ctB].join(":"),
  longIv: [v, Buffer.alloc(13).toString("base64"), tagB, ctB].join(":"),
  shortTag: [v, ivB, Buffer.alloc(15).toString("base64"), ctB].join(":"),
  emptyCiphertext: [v, ivB, tagB, ""].join(":"),
  urlSafeAlphabet: [v, urlSafe(lIv), urlSafe(lTag), urlSafe(lCt)].join(":"),
  unpadded: [v, lIv.replace(/=+$/, ""), lTag.replace(/=+$/, ""), lCt.replace(/=+$/, "")].join(":"),
  whitespace: [v, " " + lIv + "\n", lTag, lCt + " "].join(":"),
  junkChars: [v, lIv.slice(0, 4) + "!" + lIv.slice(4), lTag, lCt].join(":"),
};
out.decrypt = Object.entries(cases).map(([name, blob]) => ({ name, blob, ...attempt(() => envelope.decryptSecret(blob, keyPath)) }));
out.byteLength = Object.entries(cases).map(([name, blob]) => ({ name, blob, ...attempt(() => envelope.secretEnvelopeByteLength(blob)) }));

// Credential env-var names: every quoted token in the two deny lists and the allow list, plus variants of each.
const text = fs.readFileSync(path.join(src, "credentialSessionEnv.ts"), "utf8");
const block = (re) => [...(text.match(re)?.[1] ?? "").matchAll(/"([A-Za-z0-9_]+)"/g)].map((x) => x[1]);
const exact = block(/RESERVED_ENV_VAR_EXACT = new Set\(\[([\s\S]*?)\]\)/);
const prefixes = block(/RESERVED_ENV_VAR_PREFIXES = \[([\s\S]*?)\];/);
const allow = block(/RESERVED_ENV_VAR_ALLOW_EXACT = new Set\(\[([\s\S]*?)\]\)/);
const names = new Set(["", "1A", "A-B", "A B", "A.B", "é", "_", "_X", "MY_APP_KEY", "NODE_AUTH_TOKEN", "AWS_ACCESS_KEY_ID", "GOOGLE_APPLICATION_CREDENTIALS", "UV_INDEX_URL", "YARN_NPM_REGISTRY_SERVER", "CODEX_HOME", "path", "Path", "gIt_dir", "pythonpath", "MYAPP_OPENAI_KEY", "OPENAI_API_KEY"]);
for (const n of [...exact, ...allow]) {
  names.add(n); names.add(n.toLowerCase()); names.add(n + "_X"); names.add("X" + n);
}
for (const p of prefixes) {
  names.add(p); names.add(p + "X"); names.add(p.toLowerCase() + "x"); names.add(p.slice(0, -1)); names.add("X" + p);
}
out.envNames = [...names].map((name) => ({ name, valid: credEnv.isValidCredentialEnvVarName(name) }));
out.envLists = { exact, prefixes, allow };
out.envDescribe = credEnv.describeReservedEnvVarNames();

fs.writeFileSync(path.join(here, "vectors.json"), JSON.stringify(out, null, 1) + "\n");
fs.rmSync(dir, { recursive: true, force: true });
console.log(`vectors.json: ${out.hashes.length} hashes, ${out.parse.length} tokens, ${out.envelopes.length} envelopes, ${out.envNames.length} env names`);
