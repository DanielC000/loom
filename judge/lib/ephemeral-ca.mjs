import crypto from "node:crypto";

const OID_CN = [0x55, 0x04, 0x03];
const OID_BASIC_CONSTRAINTS = [0x55, 0x1d, 0x13];
const OID_SAN = [0x55, 0x1d, 0x11];
const OID_ECDSA_SHA256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];

const lengthBytes = (n) => {
  if (n < 0x80) return [n];
  const out = [];
  for (let v = n; v > 0; v >>= 8) out.unshift(v & 0xff);
  return [0x80 | out.length, ...out];
};
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  return Buffer.concat([Buffer.from([tag, ...lengthBytes(body.length)]), body]);
};
const seq = (...p) => der(0x30, ...p);
const oid = (bytes) => der(0x06, bytes);
const utcTime = (d) => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, "")}Z`, "ascii"));
const name = (cn) => seq(der(0x31, seq(oid(OID_CN), der(0x0c, Buffer.from(cn)))));
const extension = (extnId, value, critical) => seq(oid(extnId), ...(critical ? [der(0x01, [0xff])] : []), der(0x04, value));
const toPem = (label, buf) => `-----BEGIN ${label}-----\n${buf.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END ${label}-----\n`;

/**
 * A self-signed P-256 certificate (CA:TRUE, one day) valid for `hosts`, minted in memory with its own key: `{ cert, key }` as PEM. Nothing is committed and nothing outlives
 * the scenario that asked for it, so there is never a reusable interception key for a real host in the repo. Only node:crypto is used, so it runs wherever the judge does.
 */
export function mintSelfSignedCa(cn, hosts) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  serial[0] |= 0x01;
  const now = Date.now();
  const sigAlg = seq(oid(OID_ECDSA_SHA256));
  const extensions = der(0xa3, seq(
    extension(OID_BASIC_CONSTRAINTS, seq(der(0x01, [0xff])), true),
    extension(OID_SAN, seq(...hosts.map((h) => der(0x82, Buffer.from(h, "ascii")))), false),
  ));
  const tbs = seq(
    der(0xa0, der(0x02, [0x02])),
    der(0x02, serial),
    sigAlg,
    name(cn),
    seq(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 86_400_000))),
    name(cn),
    publicKey.export({ type: "spki", format: "der" }),
    extensions,
  );
  const signature = crypto.sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  const cert = seq(tbs, sigAlg, der(0x03, [0x00], signature));
  return { cert: toPem("CERTIFICATE", cert), key: privateKey.export({ type: "pkcs8", format: "pem" }) };
}
