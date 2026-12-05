// fs-git B1 round 13: what a boot does to the skill store (TS tests skills-seed-asset-override, skills-seed-asset-override-default, skills-retire-orphaned, skills-autoff-boot, skills-store-durability).
// PLANTED state, not a product route: the judge stops the daemon, writes skill directories and base snapshots into its home and points LOOM_ASSET_SKILLS at a directory of its own, boots again, and reads the store through GET /api/skills and the files.
// The bundled assets are the judge's own synthetic ones, so every expectation is the judge's own bytes; the one exception is the unset-override scenario, which compares with the repository's own worker asset.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { own } from "../lib/runner.mjs";
import { bootOver, doc, listing, norm, paths, readOr, skill, stateOf, write } from "../lib/skill-boot.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export default [
  own("skill-boot-seeds-from-the-bundled-assets-by-default-and-from-LOOM_ASSET_SKILLS-when-set-with-the-base-snapshots-of-every-file", "with the override unset a boot seeds the worker skill from the repository's assets byte for byte; with it set a boot seeds only the judge's own skill, its reference file and both base snapshots, and a file added later backfills", ["GET /api/skills", "GET /api/skills/:name", "daemon boot (skill store seed)"], async (c) => {
    const { store, base, assets } = paths(c);
    const real = fs.readFileSync(path.join(REPO, "packages", "daemon", "assets", "skills", "worker", "SKILL.md"), "utf8");
    c.eq("(default) the worker skill the first boot seeded is the repository asset, byte for byte", readOr(path.join(store, "worker", "SKILL.md")), real);

    const synth = doc("synth-new-skill", "SYNTHETIC.");
    write(path.join(assets, "synth-new-skill", "SKILL.md"), synth);
    write(path.join(assets, "synth-new-skill", "references", "doc.md"), "SYNTHETIC doctrine.\n");
    await bootOver(c, { assets, plant: () => { fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true }); } });
    c.eq("(override) the store holds exactly the judge's skill, so no repository asset leaked in", (await listing(c)).map((s) => s.name), ["synth-new-skill"]);
    c.eq("(override) its SKILL.md and its reference file landed byte for byte", [readOr(path.join(store, "synth-new-skill", "SKILL.md")), readOr(path.join(store, "synth-new-skill", "references", "doc.md"))], [synth, "SYNTHETIC doctrine.\n"]);
    c.eq("(override) the base snapshot of SKILL.md and of the reference file were recorded", [readOr(path.join(base, "synth-new-skill.md")), readOr(path.join(base, "synth-new-skill", "references", "doc.md"))], [synth, "SYNTHETIC doctrine.\n"]);
    c.eq("(override) a skill seeded this way reads pristine", stateOf(await listing(c), "synth-new-skill"), { customized: false, updateAvailable: false });

    write(path.join(assets, "synth-new-skill", "references", "second.md"), "SECOND new file.\n");
    await bootOver(c, { assets });
    c.eq("(backfill) a file the bundle added after the skill was seeded reached the store and recorded its base", [readOr(path.join(store, "synth-new-skill", "references", "second.md")), readOr(path.join(base, "synth-new-skill", "references", "second.md"))], ["SECOND new file.\n", "SECOND new file.\n"]);
    c.eq("(backfill) the skill still reads pristine", stateOf(await listing(c), "synth-new-skill"), { customized: false, updateAvailable: false });
  }),

  own("skill-boot-retires-only-a-pristine-retired-bundled-name-that-has-no-asset-and-keeps-an-edited-one-a-user-one-and-a-re-shipped-one", "a boot removes the store directory and base snapshot of a retired bundled name that is pristine and not shipped, and keeps one that was edited, one with a user's name and one that is shipped again", ["GET /api/skills", "GET /api/skills/:name", "daemon boot (skill store seed)"], async (c) => {
    const { store, base, assets } = paths(c);
    const orphan = doc("pickup", "Never edited.");
    const editedBase = doc("doc-hygiene", "Original.");
    const edited = doc("doc-hygiene", "Original. EDITED BY THE USER.");
    const user = doc("my-custom-notes", "A user's own skill.");
    const shipped = doc("task-start", "Shipped again.");
    write(path.join(assets, "task-start", "SKILL.md"), shipped);
    await bootOver(c, {
      assets,
      plant: () => {
        fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true });
        write(path.join(base, "pickup.md"), orphan); write(path.join(store, "pickup", "SKILL.md"), orphan); // PLANTED: pristine, retired, not shipped
        write(path.join(base, "doc-hygiene.md"), editedBase); write(path.join(store, "doc-hygiene", "SKILL.md"), edited); // PLANTED: retired, edited
        write(path.join(store, "my-custom-notes", "SKILL.md"), user); // PLANTED: no base snapshot, no asset, not a retired name
        write(path.join(base, "task-start.md"), shipped); write(path.join(store, "task-start", "SKILL.md"), shipped); // PLANTED: retired name that is shipped again
      },
    });
    const names = (await listing(c)).map((s) => s.name).sort();
    c.eq("(boot) the skills left are the edited retired one, the user's one and the shipped one", names, ["doc-hygiene", "my-custom-notes", "task-start"]);
    c.eq("(boot) the retired pristine skill's store directory and base snapshot are gone", [fs.existsSync(path.join(store, "pickup")), fs.existsSync(path.join(base, "pickup.md"))], [false, false]);
    c.status("(boot) the retired skill reads as not found", await c.api.get("/api/skills/pickup"), 404);
    c.eq("(boot) the edited retired skill is byte for byte what the user left", (await skill(c, "doc-hygiene")).content, edited);
    c.eq("(boot) the user's skill is untouched", (await skill(c, "my-custom-notes")).content, user);
    c.eq("(boot) the shipped retired name is untouched", (await skill(c, "task-start")).content, shipped);
    await bootOver(c, { assets });
    c.eq("(second boot) a second boot retires nothing more", (await listing(c)).map((s) => s.name).sort(), names);
  }),

  own("skill-boot-advances-a-pristine-bundled-skill-to-the-shipped-text-and-never-an-edited-one", "a boot advances a skill whose copy equals its base (up to line endings and trailing blanks) to the shipped text, leaves an edited copy byte for byte with its update pending, and a second boot changes nothing", ["GET /api/skills", "GET /api/skills/:name", "daemon boot (skill store seed)"], async (c) => {
    const { store, base, assets } = paths(c);
    const oldDoc = (name) => `---\nname: ${name}\ndescription: ${name} desc\n---\n\n# ${name}\n\nLine one.\nLine two.\n`;
    const newDoc = (name) => `---\nname: ${name}\ndescription: ${name} desc\n---\n\n# ${name}\n\nLine one.\nNEW doctrine A.\nLine two.\nNEW doctrine B.\n`;
    const skewed = oldDoc("pristine").replace(/\n/g, "\r\n").replace("Line two.", "Line two.  ").replace(/\r\n$/, "");
    const editedMine = oldDoc("custom").replace("Line one.", "Line one - EDITED BY THE USER.");
    write(path.join(assets, "pristine", "SKILL.md"), newDoc("pristine"));
    write(path.join(assets, "custom", "SKILL.md"), newDoc("custom"));
    write(path.join(assets, "fresh", "SKILL.md"), oldDoc("fresh"));
    await bootOver(c, {
      assets,
      plant: () => {
        write(path.join(base, "pristine.md"), oldDoc("pristine")); fs.mkdirSync(path.join(store, "pristine"), { recursive: true }); fs.writeFileSync(path.join(store, "pristine", "SKILL.md"), skewed); // PLANTED: copy equals the older base but for line endings and a trailing blank
        write(path.join(base, "custom.md"), oldDoc("custom")); write(path.join(store, "custom", "SKILL.md"), editedMine); // PLANTED: an edited copy of the older base
        write(path.join(base, "fresh.md"), oldDoc("fresh")); write(path.join(store, "fresh", "SKILL.md"), oldDoc("fresh")); // PLANTED: copy, base and shipped all equal
      },
    });
    const shipped = newDoc("pristine");
    c.eq("(pristine) the copy is now the shipped text", norm((await skill(c, "pristine")).content), norm(shipped));
    c.eq("(pristine) every line the new text added is in the served copy", ["NEW doctrine A.", "NEW doctrine B."].filter((l) => !(readOr(path.join(store, "pristine", "SKILL.md")) ?? "").includes(l)), []);
    const list = await listing(c);
    c.eq("(pristine) it reads pristine with no update pending", stateOf(list, "pristine"), { customized: false, updateAvailable: false });
    c.eq("(custom) the edited copy is byte for byte what the user left", (await skill(c, "custom")).content, editedMine);
    c.eq("(custom) it still reads customized with its update waiting", stateOf(list, "custom"), { customized: true, updateAvailable: true });
    c.eq("(fresh) the copy equal to its base and the shipped text is unchanged and reads pristine", [(await skill(c, "fresh")).content, stateOf(list, "fresh")], [oldDoc("fresh"), { customized: false, updateAvailable: false }]);
    const after = [readOr(path.join(store, "pristine", "SKILL.md")), readOr(path.join(store, "custom", "SKILL.md")), readOr(path.join(store, "fresh", "SKILL.md"))];
    await bootOver(c, { assets });
    c.eq("(second boot) a second boot leaves all three copies as they were", [readOr(path.join(store, "pristine", "SKILL.md")), readOr(path.join(store, "custom", "SKILL.md")), readOr(path.join(store, "fresh", "SKILL.md"))], after);
  }),

  own("skill-boot-refills-a-hollow-skill-directory-and-backfills-a-new-bundled-file-without-touching-an-edited-skill-md", "a boot restores the SKILL.md of an empty store directory, keeps an edited SKILL.md, and gives a skill seeded before a script shipped that script without changing its edited SKILL.md", ["GET /api/skills", "GET /api/skills/:name", "daemon boot (skill store seed)"], async (c) => {
    const { store, assets } = paths(c);
    const asset = (name) => doc(name, "Shipped.");
    write(path.join(assets, "hollow-a", "SKILL.md"), asset("hollow-a"));
    write(path.join(assets, "edited-b", "SKILL.md"), asset("edited-b"));
    write(path.join(assets, "stale-c", "SKILL.md"), asset("stale-c"));
    write(path.join(assets, "stale-c", "scripts", "helper.mjs"), "export const helper = 1;\n");
    const editedB = "---\nname: edited-b\ndescription: edited\n---\nMY LOCAL EDIT";
    const editedC = "---\nname: stale-c\ndescription: edited\n---\nMY LOCAL EDIT";
    await bootOver(c, {
      assets,
      plant: () => {
        fs.rmSync(store, { recursive: true, force: true });
        fs.mkdirSync(path.join(store, "hollow-a"), { recursive: true }); // PLANTED: a directory with no SKILL.md in it
        write(path.join(store, "edited-b", "SKILL.md"), editedB); // PLANTED: an edited SKILL.md
        write(path.join(store, "stale-c", "SKILL.md"), editedC); // PLANTED: seeded before scripts/helper.mjs shipped, and edited
      },
    });
    c.eq("(hollow) the empty directory got the shipped SKILL.md", readOr(path.join(store, "hollow-a", "SKILL.md")), asset("hollow-a"));
    c.eq("(edited) the edited SKILL.md is byte for byte what the user left", readOr(path.join(store, "edited-b", "SKILL.md")), editedB);
    c.eq("(stale) the script the bundle added reached the skill seeded before it", readOr(path.join(store, "stale-c", "scripts", "helper.mjs")), "export const helper = 1;\n");
    c.eq("(stale) the edited SKILL.md beside it is untouched", readOr(path.join(store, "stale-c", "SKILL.md")), editedC);
  }),
];
