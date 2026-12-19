// Card 280bcb52 (primary 6ad95cfe): a connection save refuses to create the secret key while a sealed row exists, and a key file that cannot be used is a 409 with a stable code.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";

const MISSING_TEXT = "secret key file is missing — Loom won't save new secrets until the original secret.key is restored (a new key would strand the secrets already stored)";

const WRONG_LENGTH_TEXT = "The secret key file is the wrong length (expected 32 bytes). It may be cut short or not Loom's key; put the original secret.key back.";

export default [
  own("rest-connection-save-refuses-to-create-the-secret-key-over-a-sealed-row", "a connection save with no secret.key and a stored connection is a 409 SECRET_KEY_MISSING with the fixed text that creates no key and stores no row, for create and for a secret edit, a rename still works, a 5-byte key is a 409 SECRET_KEY_UNREADABLE naming the wrong length and no path, and with the key restored the same save works", ["POST /api/connections", "PATCH /api/connections/:id"], async (c) => {
    const keyFile = path.join(c.daemon.loomHome, "secret.key");
    const body = (name) => ({ name: c.uniq(name), host: "api.example.com", authScheme: "bearer", secret: "judge-secret-6ad95cfe" });
    const count = async () => (await c.api.get("/api/connections")).json.length;

    c.check("(setup) a fresh home has no secret.key yet", !fs.existsSync(keyFile), keyFile);
    const first = await c.api.post("/api/connections", body("sealed"));
    c.eq("the first save, with nothing stored, is a 201", first.status, 201);
    c.eq("it created a 32-byte key", fs.existsSync(keyFile) && fs.readFileSync(keyFile).length, 32);
    const id = first.json?.id;
    const original = fs.readFileSync(keyFile);

    // PLANTED: a host restored from a database backup has the rows and not the key; deleting the file is the only way to stage that.
    fs.rmSync(keyFile);
    const created = await c.api.post("/api/connections", body("refused"));
    c.eq("a create with sealed rows and no key is a 409 with the stable code and the fixed text", [created.status, created.json], [409, { error: MISSING_TEXT, code: "SECRET_KEY_MISSING" }]);
    const rotated = await c.api.patch(`/api/connections/${id}`, { secret: "another-secret" });
    c.eq("a secret edit is the same 409", [rotated.status, rotated.json], [409, { error: MISSING_TEXT, code: "SECRET_KEY_MISSING" }]);
    c.check("no key file was created by either refusal", !fs.existsSync(keyFile), keyFile);
    c.eq("the refused create stored no row", await count(), 1);
    c.eq("an edit that seals nothing (a rename) still works", (await c.api.patch(`/api/connections/${id}`, { name: c.uniq("renamed") })).status, 200);
    c.check("still no key file after the rename", !fs.existsSync(keyFile), keyFile);

    fs.writeFileSync(keyFile, Buffer.alloc(5, 1));
    const [outBefore, errBefore] = [c.daemon.stdoutAll.length, c.daemon.startOutput.length];
    const short = await c.api.post("/api/connections", body("short"));
    c.eq("a 5-byte key is a 409 with the whole TS body: the fixed wrong-length text and the code SECRET_KEY_UNREADABLE", [short.status, short.json], [409, { error: WRONG_LENGTH_TEXT, code: "SECRET_KEY_UNREADABLE" }]);
    const leaf = path.basename(path.dirname(c.daemon.loomHome));
    const logged = c.daemon.stdoutAll.slice(outBefore) + c.daemon.startOutput.slice(errBefore);
    c.check("the 409 body and what the daemon printed to stdout and stderr during that request name no path", ![short.text, logged].some((t) => t.includes(c.daemon.loomHome) || t.includes(leaf)), `${short.text} ${logged.slice(0, 300)}`);
    c.eq("the short key was left exactly as it was", fs.readFileSync(keyFile).length, 5);

    fs.writeFileSync(keyFile, original);
    c.eq("(control) with the original key back the same create works", (await c.api.post("/api/connections", body("restored"))).status, 201);
  }),
];
