// Card 5e19f155 (primary 832463ae and 6ad95cfe): GET /api/secret-key reports the missing-key episode and the derived re-enter flags, and POST /api/secret-key/fresh refuses until it may start one.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";

const STATUS_KEYS = ["state", "reason", "file", "checkedAt", "freshKeyStartedAt", "missingSince", "unusable", "rows", "canStartFresh"];
const ROW_KEYS = ["kind", "id", "name", "projectId", "projectName", "revoked", "reenterable", "reenter"];
const DISPLAY_PATH = "<LOOM_HOME>/secret.key";
const PHRASE = "start a fresh key";
const WRONG_LENGTH_TEXT = "The secret key file is the wrong length (expected 32 bytes). It may be cut short or not Loom's key; put the original secret.key back.";

export default [
  own("rest-secret-key-status-reports-the-missing-key-episode-and-clears-it-when-the-key-returns", "GET /api/secret-key has the reference keys, a missing key over a stored row gives one onset kept across reads, an unreadable file keeps the episode open, a returned key clears it, no path is named", ["GET /api/secret-key"], async (c) => {
    const keyFile = path.join(c.daemon.loomHome, "secret.key");
    const leaf = path.basename(path.dirname(c.daemon.loomHome));
    const status = async () => (await c.api.get("/api/secret-key")).json;
    const leaks = [];

    const empty = await c.api.get("/api/secret-key");
    leaks.push(empty.text);
    c.eq("a fresh home answers 200 with the reference keys in order", [empty.status, Object.keys(empty.json)], [200, STATUS_KEYS]);
    c.eq("a fresh home has no unusable episode", empty.json.unusable, null);
    c.eq("a fresh home: missing, nothing to start a fresh key over, no rows, the fixed display path", [empty.json.state, empty.json.canStartFresh, empty.json.rows, empty.json.file, empty.json.missingSince], ["missing", false, [], DISPLAY_PATH, null]);

    const made = await c.api.post("/api/connections", { name: c.uniq("sealed"), host: "api.example.com", authScheme: "bearer", secret: "judge-secret-5e19f155" });
    c.eq("(setup) a connection save creates the key", [made.status, fs.existsSync(keyFile) && fs.readFileSync(keyFile).length], [201, 32]);
    const original = fs.readFileSync(keyFile);
    const present = await status();
    c.eq("a present key: no onset, no fresh-key start, one connection row with the reference keys", [present.state, present.missingSince, present.freshKeyStartedAt, present.rows.length, Object.keys(present.rows[0])], ["present", null, null, 1, ROW_KEYS]);
    c.eq("the row is a reenterable connection that does not need re-entering", [present.rows[0].kind, present.rows[0].reenterable, present.rows[0].reenter], ["connection", true, false]);

    // PLANTED: a host restored from a database backup has the rows and not the key; deleting the file is the only way to stage that.
    fs.rmSync(keyFile);
    const missing = await c.api.get("/api/secret-key");
    leaks.push(missing.text);
    const onset = missing.json.missingSince;
    c.eq("a missing key over a stored row: missing, a fresh key is offered, and the episode has an ISO onset", [missing.json.state, missing.json.canStartFresh, typeof onset === "string" && !Number.isNaN(Date.parse(onset))], ["missing", true, true]);
    c.eq("the episode names why the key is unusable (missing) and since when, the onset", missing.json.unusable, { reason: "missing", since: onset });
    c.eq("while the key is missing nothing is flagged re-enter", missing.json.rows.map((r) => r.reenter), [false]);
    c.eq("a second read keeps the first onset", (await status()).missingSince, onset);

    fs.writeFileSync(keyFile, Buffer.alloc(5, 1));
    const short = await c.api.get("/api/secret-key");
    leaks.push(short.text);
    c.eq("a 5-byte key: unreadable with the fixed wrong-length reason and no onset shown", [short.json.state, short.json.reason, short.json.missingSince, short.json.canStartFresh], ["unreadable", WRONG_LENGTH_TEXT, null, false]);
    c.eq("the unreadable file keeps the onset and names the wrong length as the reason", short.json.unusable, { reason: "wrong-length", since: onset });
    fs.rmSync(keyFile);
    c.eq("the episode stayed open through the unreadable file: the same onset when the key is missing again", (await status()).missingSince, onset);

    fs.writeFileSync(keyFile, original);
    const back = await status();
    c.eq("the original key back closes the episode", back.unusable, null);
    c.eq("the original key back: present, no onset, and the row still does not need re-entering", [back.state, back.missingSince, back.rows[0].reenter], ["present", null, false]);
    fs.rmSync(keyFile);
    const again = (await status()).missingSince;
    c.check("a second disappearance is a new episode with its own onset", typeof again === "string" && again !== onset, `${onset} ${again}`);
    c.check("no answer named the home or its folder", !leaks.some((t) => t.includes(c.daemon.loomHome) || t.includes(leaf)), leaks.join(" ").slice(0, 300));
  }),

  own("rest-secret-key-fresh-refuses-until-the-key-is-missing-over-sealed-rows-then-keeps-every-row", "POST /api/secret-key/fresh refuses a wrong phrase, nothing sealed, a present and an unreadable key; once allowed it keeps the row, flags it re-enter and a second call is refused", ["POST /api/secret-key/fresh", "GET /api/secret-key"], async (c) => {
    const keyFile = path.join(c.daemon.loomHome, "secret.key");
    const leaf = path.basename(path.dirname(c.daemon.loomHome));
    const fresh = (confirm) => c.api.post("/api/secret-key/fresh", { confirm });
    const refusal = (r) => [r.status, r.json];

    c.eq("a wrong phrase is a 400 CONFIRM_MISMATCH with the fixed text", refusal(await fresh("start a fresh key please")), [400, { error: `type "${PHRASE}" to confirm`, code: "CONFIRM_MISMATCH" }]);
    c.eq("a phrase of the wrong type is the same 400", (await fresh(5)).json.code, "CONFIRM_MISMATCH");
    c.eq("nothing stored: a 409 NOTHING_SEALED and no key is made", [refusal(await fresh(PHRASE)), fs.existsSync(keyFile)], [[409, { error: "no secrets are stored yet; the next save creates the key", code: "NOTHING_SEALED" }], false]);

    const made = await c.api.post("/api/connections", { name: c.uniq("sealed"), host: "api.example.com", authScheme: "bearer", secret: "judge-secret-5e19f155" });
    c.eq("(setup) a connection save creates the key", [made.status, fs.existsSync(keyFile)], [201, true]);
    const original = fs.readFileSync(keyFile);
    const present = await fresh(PHRASE);
    c.eq("a present key is never replaced: 409 KEY_PRESENT", refusal(present), [409, { error: "the secret key file is present; there is nothing to replace", code: "KEY_PRESENT" }]);
    c.eq("the refused call left the key as it was", fs.readFileSync(keyFile).equals(original), true);

    fs.writeFileSync(keyFile, Buffer.alloc(5, 1));
    const short = await fresh(PHRASE);
    c.eq("an unreadable key is a 409 KEY_UNREADABLE that says to move it aside", [short.status, short.json.code, short.json.error], [409, "KEY_UNREADABLE", `${WRONG_LENGTH_TEXT} Move it aside yourself before starting a fresh key; Loom never overwrites it.`]);
    c.eq("the unreadable file was left exactly as it was", fs.readFileSync(keyFile).length, 5);
    c.check("the refusals name no path", ![short.text, present.text].some((t) => t.includes(c.daemon.loomHome) || t.includes(leaf)), short.text);

    // PLANTED: a host restored from a database backup has the rows and not the key; deleting the file is the only way to stage that.
    fs.rmSync(keyFile);
    const started = await fresh(PHRASE);
    c.eq("with the key missing over a stored row a fresh key starts: 200 with the key present and the start time stamped", [started.status, started.json.state, typeof started.json.freshKeyStartedAt], [200, "present", "string"]);
    c.eq("it made a new 32-byte key that is not the old one", [fs.readFileSync(keyFile).length, fs.readFileSync(keyFile).equals(original)], [32, false]);
    c.eq("the stored row was kept and now reads re-enter, with no fresh-key offer left", [started.json.rows.length, started.json.rows[0].reenter, started.json.canStartFresh], [1, true, false]);
    c.eq("the connection row was not deleted", (await c.api.get("/api/connections")).json.length, 1);
    c.eq("a second call is a KEY_PRESENT 409", (await fresh(PHRASE)).json.code, "KEY_PRESENT");

    fs.writeFileSync(keyFile, original);
    c.eq("the re-enter flag is derived: the original key back clears it with nothing stored", (await c.api.get("/api/secret-key")).json.rows[0].reenter, false);
  }),
];
