// fs-git B1 round 13: what a boot and the reset and adopt routes do to the files of a bundled skill beside its SKILL.md (TS test skills-reference-ff).
// PLANTED state, not a product route: the judge stops the daemon, writes skill directories, base snapshots and old reference files into its home, points LOOM_ASSET_SKILLS at assets of its own and boots again.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";
import { bootOver, doc, listing, paths, readOr, write } from "../lib/skill-boot.mjs";

const flags = (list, name) => { const s = list.find((x) => x.name === name); return s ? { customized: s.customized, updateAvailable: s.updateAvailable, mdCustomized: s.mdCustomized, mdUpdateAvailable: s.mdUpdateAvailable } : undefined; };
const COVERS = ["GET /api/skills", "POST /api/skills/:name/reset", "POST /api/skills/:name/adopt", "daemon boot (skill store seed)"];

export default [
  own("skill-boot-advances-a-pristine-reference-file-with-a-backup-and-never-an-edited-binary-orphaned-or-line-ending-only-one", "a boot takes the shipped text over a reference file nobody edited and keeps the old one as a one-time backup; edited, binary, store-only and CRLF-only files are left as they were, a second boot changes nothing", COVERS, async (c) => {
    const { store, base, assets } = paths(c);
    const backup = (name, rel) => path.join(base, ".pre-ff-backups", name, ...rel.split("/"));
    const skillMd = (name) => doc(name, "Body.");
    for (const n of ["refpristine", "refedited", "mixed", "refeol", "reforphan", "refbinary", "refmdpin", "refnew"]) write(path.join(assets, n, "SKILL.md"), skillMd(n));
    write(path.join(assets, "refpristine", "references", "doc.md"), "NEW doctrine - safety guidance added.\n");
    write(path.join(assets, "refedited", "references", "doc.md"), "NEW shipped doctrine.\n");
    write(path.join(assets, "mixed", "references", "doc.md"), "NEW reference content.\n");
    write(path.join(assets, "refeol", "references", "doc.md"), "Line one.\nLine two.\nLine three.\n");
    fs.mkdirSync(path.join(assets, "refbinary", "assets"), { recursive: true });
    fs.writeFileSync(path.join(assets, "refbinary", "assets", "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0xfd]));
    write(path.join(assets, "refmdpin", "references", "doc.md"), "ORIGINAL doctrine.\n");
    write(path.join(assets, "refnew", "references", "brand-new.md"), "BRAND NEW CONTENT.\n");
    const mixedBase = doc("mixed", "Original.");
    const mixedShipped = doc("mixed", "Original.\nNEW shipped SKILL.md line.");
    write(path.join(assets, "mixed", "SKILL.md"), mixedShipped);
    const mixedMine = mixedBase.replace("Original.", "Original - EDITED BY THE USER.");
    const binOld = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    const crlf = "Line one.\r\nLine two.\r\nLine three.\r\n";
    await bootOver(c, {
      assets,
      plant: () => {
        fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true });
        for (const n of ["refpristine", "refedited", "refeol", "reforphan", "refbinary", "refmdpin", "refnew"]) { write(path.join(store, n, "SKILL.md"), skillMd(n)); write(path.join(base, `${n}.md`), skillMd(n)); } // PLANTED: SKILL.md pristine
        write(path.join(store, "refpristine", "references", "doc.md"), "OLD doctrine.\n"); // PLANTED: frozen at the old seed, no base snapshot of the file
        write(path.join(store, "refedited", "references", "doc.md"), "ORIGINAL doctrine, EDITED.\n"); write(path.join(base, "refedited", "references", "doc.md"), "ORIGINAL doctrine.\n"); // PLANTED: edited
        write(path.join(store, "mixed", "SKILL.md"), mixedMine); write(path.join(base, "mixed.md"), mixedBase); write(path.join(store, "mixed", "references", "doc.md"), "OLD reference content.\n"); // PLANTED: edited SKILL.md, old reference
        write(path.join(store, "refeol", "references", "doc.md"), crlf); // PLANTED: CRLF copy of the shipped LF text
        write(path.join(store, "reforphan", "references", "removed-from-bundle.md"), "Still here, orphaned.\n"); // PLANTED: no shipped counterpart
        fs.mkdirSync(path.join(store, "refbinary", "assets"), { recursive: true }); fs.writeFileSync(path.join(store, "refbinary", "assets", "icon.png"), binOld); // PLANTED: an older binary file
        write(path.join(store, "refmdpin", "references", "doc.md"), "ORIGINAL doctrine, USER EDITED.\n"); write(path.join(base, "refmdpin", "references", "doc.md"), "ORIGINAL doctrine.\n"); // PLANTED: edited reference, pristine SKILL.md
      },
    });
    const list = await listing(c);
    const snapshot = () => ["refpristine/references/doc.md", "refedited/references/doc.md", "mixed/references/doc.md", "mixed/SKILL.md", "refeol/references/doc.md", "reforphan/references/removed-from-bundle.md", "refnew/references/brand-new.md", "refmdpin/references/doc.md"].map((f) => readOr(path.join(store, ...f.split("/"))));
    c.eq("(pristine) the reference file is the shipped text, its base is too, and it reads pristine", [readOr(path.join(store, "refpristine", "references", "doc.md")), readOr(path.join(base, "refpristine", "references", "doc.md")), flags(list, "refpristine")], ["NEW doctrine - safety guidance added.\n", "NEW doctrine - safety guidance added.\n", { customized: false, updateAvailable: false, mdCustomized: false, mdUpdateAvailable: false }]);
    c.eq("(pristine) the old text was kept as a one-time backup", readOr(backup("refpristine", "references/doc.md")), "OLD doctrine.\n");
    c.eq("(edited) the edited reference file is byte for byte as the user left it, with no backup, and the skill reads customized", [readOr(path.join(store, "refedited", "references", "doc.md")), fs.existsSync(backup("refedited", "references/doc.md")), flags(list, "refedited")?.customized], ["ORIGINAL doctrine, EDITED.\n", false, true]);
    c.eq("(mixed) an edited SKILL.md does not stop a pristine reference file advancing, and is itself untouched", [readOr(path.join(store, "mixed", "references", "doc.md")), readOr(path.join(store, "mixed", "SKILL.md")), flags(list, "mixed")?.customized], ["NEW reference content.\n", mixedMine, true]);
    c.eq("(line endings) the CRLF copy of an LF shipped text is not rewritten, has no backup and reads with no update pending", [readOr(path.join(store, "refeol", "references", "doc.md")), fs.existsSync(backup("refeol", "references/doc.md")), flags(list, "refeol")?.updateAvailable], [crlf, false, false]);
    c.eq("(orphan) a store-only file stays, gets no base snapshot and the skill reads pristine with no update", [readOr(path.join(store, "reforphan", "references", "removed-from-bundle.md")), fs.existsSync(path.join(base, "reforphan", "references", "removed-from-bundle.md")), flags(list, "reforphan")?.customized], ["Still here, orphaned.\n", false, false]);
    c.eq("(binary) a binary file is byte for byte as it was, with no base snapshot and no backup", [Buffer.compare(fs.readFileSync(path.join(store, "refbinary", "assets", "icon.png")), binOld), fs.existsSync(path.join(base, "refbinary", "assets", "icon.png")), fs.existsSync(backup("refbinary", "assets/icon.png"))], [0, false, false]);
    c.eq("(SKILL.md flag) an edited reference file under a pristine SKILL.md reads customized for the skill and not for SKILL.md", [flags(list, "refmdpin")?.customized, flags(list, "refmdpin")?.mdCustomized], [true, false]);
    c.eq("(new file) a reference file the bundle added is copied in, its base recorded, no backup, and it reads pristine", [readOr(path.join(store, "refnew", "references", "brand-new.md")), readOr(path.join(base, "refnew", "references", "brand-new.md")), fs.existsSync(backup("refnew", "references/brand-new.md")), flags(list, "refnew")?.customized], ["BRAND NEW CONTENT.\n", "BRAND NEW CONTENT.\n", false, false]);
    const first = snapshot();
    await bootOver(c, { assets });
    c.eq("(second boot) a second boot leaves every file as it was and the backup as the first overwrite made it", [snapshot(), readOr(backup("refpristine", "references/doc.md")), readOr(path.join(store, "refeol", "references", "doc.md"))], [first, "OLD doctrine.\n", crlf]);
  }),

  own("skill-reset-refreshes-the-base-of-every-file-and-adopt-is-allowed-when-only-a-reference-file-has-an-update", "POST /api/skills/:name/reset rewrites an edited reference file to the shipped text and its base so the skill reads pristine after a boot too; adopt answers 200 for a skill whose only pending update is a reference file and 409 when none is pending", COVERS, async (c) => {
    const { store, base, assets } = paths(c);
    for (const n of ["refreset", "refparity", "refplain"]) write(path.join(assets, n, "SKILL.md"), doc(n, "Body."));
    write(path.join(assets, "refreset", "references", "doc.md"), "SHIPPED reset content.\n");
    write(path.join(assets, "refparity", "references", "doc.md"), "NEW parity doctrine.\n");
    await bootOver(c, {
      assets,
      plant: () => {
        fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true });
        for (const n of ["refreset", "refparity", "refplain"]) { write(path.join(store, n, "SKILL.md"), doc(n, "Body.")); write(path.join(base, `${n}.md`), doc(n, "Body.")); } // PLANTED: SKILL.md pristine
        write(path.join(store, "refreset", "references", "doc.md"), "USER edited content.\n"); write(path.join(base, "refreset", "references", "doc.md"), "OLD base content.\n"); // PLANTED: edited
        write(path.join(store, "refparity", "references", "doc.md"), "OLD parity doctrine, USER EDITED.\n"); write(path.join(base, "refparity", "references", "doc.md"), "OLD parity doctrine.\n"); // PLANTED: edited, with a shipped update pending
      },
    });
    let list = await listing(c);
    c.eq("(setup) the edited reference file reads customized and nothing advanced it", [flags(list, "refreset")?.customized, readOr(path.join(store, "refreset", "references", "doc.md"))], [true, "USER edited content.\n"]);
    c.status("(reset) the reset answers 200", await c.api.post("/api/skills/refreset/reset", {}), 200);
    c.eq("(reset) the reference file and its base are both the shipped text", [readOr(path.join(store, "refreset", "references", "doc.md")), readOr(path.join(base, "refreset", "references", "doc.md"))], ["SHIPPED reset content.\n", "SHIPPED reset content.\n"]);
    list = await listing(c);
    c.eq("(reset) the skill reads pristine with no update pending", flags(list, "refreset"), { customized: false, updateAvailable: false, mdCustomized: false, mdUpdateAvailable: false });
    await bootOver(c, { assets });
    c.eq("(reset, next boot) a boot after the reset leaves the skill pristine", flags(await listing(c), "refreset"), { customized: false, updateAvailable: false, mdCustomized: false, mdUpdateAvailable: false });

    list = await listing(c);
    c.eq("(adopt) SKILL.md has no update but the skill's flag says one is pending", [flags(list, "refparity")?.mdUpdateAvailable, flags(list, "refparity")?.updateAvailable], [false, true]);
    c.status("(adopt) POST /adopt is allowed", await c.api.post("/api/skills/refparity/adopt", {}), 200);
    c.eq("(adopt) the edited reference file is byte for byte as the user left it", readOr(path.join(store, "refparity", "references", "doc.md")), "OLD parity doctrine, USER EDITED.\n");
    const none = await c.api.post("/api/skills/refplain/adopt", {});
    c.eq("(adopt) a skill with nothing pending answers 409 no update available", [none.status, none.json], [409, { error: "no update available" }]);
  }),
  own("skill-adopt-writes-the-resolved-text-and-advances-a-pristine-reference-file-and-a-second-adopt-answers-409", "after a boot that recorded the base of a reference file, a shipped change to it is taken by POST /adopt: the human-resolved SKILL.md is written and the pristine reference file advances, and a second adopt answers 409", COVERS, async (c) => {
    const { store, base, assets } = paths(c);
    const OLD = "OLD adopt doctrine.\n", NEW = "NEW adopt doctrine.\n";
    const mdBase = doc("adoptmanual", "Original."), mdShipped = doc("adoptmanual", "Original.\nNEW shipped SKILL.md line."), mdMine = mdBase.replace("Original.", "Original - user edit."), resolved = mdShipped.replace("Original.", "Original - user edit.");
    write(path.join(assets, "adoptmanual", "SKILL.md"), mdShipped); write(path.join(assets, "adoptmanual", "references", "doc.md"), OLD);
    write(path.join(assets, "adoptref", "SKILL.md"), doc("adoptref", "Body.")); write(path.join(assets, "adoptref", "references", "doc.md"), OLD);
    await bootOver(c, {
      assets,
      plant: () => {
        fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(base, { recursive: true, force: true });
        write(path.join(store, "adoptmanual", "SKILL.md"), mdMine); write(path.join(base, "adoptmanual.md"), mdBase); write(path.join(store, "adoptmanual", "references", "doc.md"), OLD); // PLANTED: edited SKILL.md with a shipped update, reference file equal to the shipped one
        write(path.join(store, "adoptref", "SKILL.md"), doc("adoptref", "Body.")); write(path.join(base, "adoptref.md"), doc("adoptref", "Body.")); write(path.join(store, "adoptref", "references", "doc.md"), OLD); // PLANTED: pristine SKILL.md, reference file equal to the shipped one
      },
    });
    c.eq("(setup) the boot advanced no reference file", [readOr(path.join(store, "adoptmanual", "references", "doc.md")), readOr(path.join(store, "adoptref", "references", "doc.md"))], [OLD, OLD]);
    write(path.join(assets, "adoptmanual", "references", "doc.md"), NEW); write(path.join(assets, "adoptref", "references", "doc.md"), NEW);
    const list = await listing(c);
    c.eq("(setup) after the shipped reference files change both skills show an update, and adoptref's SKILL.md has none", [flags(list, "adoptmanual")?.updateAvailable, flags(list, "adoptref")?.updateAvailable, flags(list, "adoptref")?.mdUpdateAvailable], [true, true, false]);
    const manual = await c.api.post("/api/skills/adoptmanual/adopt", { content: resolved });
    c.status("(adopt, resolved text) the adopt with the human-resolved SKILL.md answers 200", manual, 200);
    c.eq("(adopt, resolved text) the stored SKILL.md is the resolved text and the pristine reference file advanced to the shipped one", [readOr(path.join(store, "adoptmanual", "SKILL.md")), readOr(path.join(store, "adoptmanual", "references", "doc.md"))], [resolved, NEW]);
    c.status("(adopt, reference only) POST /adopt without a body answers 200", await c.api.post("/api/skills/adoptref/adopt", {}), 200);
    c.eq("(adopt, reference only) the pristine reference file advanced", readOr(path.join(store, "adoptref", "references", "doc.md")), NEW);
    const again = await c.api.post("/api/skills/adoptref/adopt", {});
    c.eq("(adopt, second) a second adopt of the same skill answers 409 no update available", [again.status, again.json], [409, { error: "no update available" }]);
  }),
];
