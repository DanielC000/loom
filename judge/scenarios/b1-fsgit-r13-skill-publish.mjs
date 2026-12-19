// fs-git B1 round 13: the drift flag of a bundled skill and the publish and reset routes that clear it (TS test skills-publish-drift).
// PLANTED state, not a product route: the judge stops its own dev daemon (publish is a dev and self-host feature), plants a store copy that differs from the shipped text only by line endings and a trailing newline, and boots over assets of its own.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { bootOver, doc, listing, paths, readOr, write } from "../lib/skill-boot.mjs";

const flag = (list, name) => list.find((s) => s.name === name)?.customized;

export default [
  S("skill-publish-writes-the-store-text-over-a-bundled-asset-only-and-publish-and-reset-clear-the-drift-flag", "a store copy that differs from its shipped text only by line endings reads unedited; a real edit reads edited; publish copies it over the asset and reset takes the shipped text back, both clearing the flag; a user-made skill cannot be published", ["GET /api/skills", "PUT /api/skills/:name", "POST /api/skills", "POST /api/skills/:name/publish", "POST /api/skills/:name/reset", "daemon boot (skill store seed)"], async (c) => {
    const { store, base, assets } = paths(c);
    const LF = "---\nname: loom-x\ndescription: X\n---\n\n# loom-x\n\nDo the thing.\n";
    const asset = path.join(assets, "loom-x", "SKILL.md");
    write(asset, LF);
    await bootOver(c, { assets, plant: () => { fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true }); write(path.join(store, "loom-x", "SKILL.md"), `${LF.replace(/\n/g, "\r\n")}\r\n`); } }); // PLANTED: the shipped text with CRLF endings and one more trailing newline
    let list = await listing(c);
    c.eq("(drift) the skill is bundled and a line-ending and trailing-newline difference reads unedited", [list.find((s) => s.name === "loom-x")?.bundled, flag(list, "loom-x")], [true, false]);
    const edited = "---\nname: loom-x\ndescription: X\n---\n\n# loom-x\n\nEDITED in the UI.\n";
    c.status("(drift) a real edit is accepted", await c.api.put("/api/skills/loom-x", { content: edited }), 200);
    c.eq("(drift) it reads edited", flag(await listing(c), "loom-x"), true);
    c.eq("(publish) the publish answers 200 ok", [(await c.api.post("/api/skills/loom-x/publish", {})).status], [200]);
    c.eq("(publish) the asset is the store text byte for byte", readOr(asset), readOr(path.join(store, "loom-x", "SKILL.md")));
    c.eq("(publish) the flag is clear", flag(await listing(c), "loom-x"), false);
    c.status("(reset) a second edit is accepted", await c.api.put("/api/skills/loom-x", { content: "---\nname: loom-x\ndescription: X\n---\n\nLOCAL EDIT to be reverted.\n" }), 200);
    c.eq("(reset) it reads edited", flag(await listing(c), "loom-x"), true);
    c.status("(reset) the reset answers 200", await c.api.post("/api/skills/loom-x/reset", {}), 200);
    c.eq("(reset) the flag is clear and the store holds the published text", [flag(await listing(c), "loom-x"), readOr(path.join(store, "loom-x", "SKILL.md"))], [false, edited]);
    c.status("(local) a user-made skill is created", await c.api.post("/api/skills", { name: "local-y", content: "---\nname: local-y\ndescription: Y\n---\n\nUser-created.\n" }), 201);
    const pub = await c.api.post("/api/skills/local-y/publish", {});
    c.eq("(local) publishing it answers 404 no bundled version and mints no asset directory", [pub.status, pub.json, fs.existsSync(path.join(assets, "local-y"))], [404, { error: "no bundled version for this skill" }, false]);
    list = await listing(c);
    c.eq("(local) it carries no edited flag at all", [list.some((s) => s.name === "local-y"), "customized" in (list.find((s) => s.name === "local-y") ?? {})], [true, false]);
    const bad = await c.api.post("/api/skills/Bad%20Name/publish", {});
    c.eq("(name) an invalid name answers 400", [bad.status, bad.json], [400, { error: "invalid skill name" }]);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
