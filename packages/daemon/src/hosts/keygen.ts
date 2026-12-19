/**
 * Daemon-side ed25519 keypair for a compute host (card 0e742b2a). The Platform Lead and the UI never see a private
 * key: the daemon generates it, stores it only through the Connections envelope, and returns the PUBLIC half.
 *
 * Node's own `crypto.generateKeyPairSync` is the generator on purpose (the ssh2 generator is banned in `src/` by
 * `ssh2-keygen-product-ban-guard.mjs`); the private half is then serialized to an unencrypted `openssh-key-v1`
 * container by `connections/sshKey.ts`'s own serializer, because ssh2 cannot re-import PKCS8 ed25519.
 */
import crypto from "node:crypto";
import ssh2 from "ssh2";
import { rebuildUnencryptedOpenSshEd25519, selfVerifyKeyMaterial, sshString } from "../connections/sshKey.js";

const { utils: sshUtils } = ssh2;

export interface GeneratedHostKey {
  /** `openssh-key-v1` PEM, passphrase-free. Handed ONLY to `createSshConnection`; never returned to a caller. */
  privateKeyPem: string;
  /** `ssh-ed25519 AAAA… <comment>` — the one line a human appends to the host user's `authorized_keys`. */
  publicKeyLine: string;
}

export function generateHostKey(comment: string): GeneratedHostKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  if (pkcs8.length !== 48) throw new Error("unexpected ed25519 PKCS8 length");
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pub32 = spki.subarray(spki.length - 32);
  const blob = Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(pub32)]);
  const privateKeyPem = rebuildUnencryptedOpenSshEd25519(seed, pub32, blob);

  // Verify BEFORE anything is stored: ssh2 must re-parse the serialized key, sign with it, and Node's own crypto
  // (independent of ssh2) must verify that signature against the original public key.
  const reparsed = sshUtils.parseKey(privateKeyPem);
  if (!reparsed || reparsed instanceof Error || Array.isArray(reparsed)) throw new Error("generated host key failed to re-parse");
  const again = sshUtils.parseKey(privateKeyPem);
  if (!again || again instanceof Error || Array.isArray(again)) throw new Error("generated host key failed to re-parse");
  const selfErr = selfVerifyKeyMaterial(reparsed, again);
  if (selfErr) throw new Error(selfErr);
  const nonce = crypto.randomBytes(32);
  const sig = reparsed.sign(nonce);
  if (sig instanceof Error || !crypto.verify(null, nonce, publicKey, sig)) throw new Error("generated host key failed its signature check");

  const safeComment = comment.replace(/[^A-Za-z0-9_.@-]/g, "-").slice(0, 64) || "loom-host";
  return { privateKeyPem, publicKeyLine: `ssh-ed25519 ${blob.toString("base64")} ${safeComment}` };
}
