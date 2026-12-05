// The human-edited libraries: preset prompts (and their suggestions), skills, and profiles. All REST, hermetic LOOM_HOME.
import { own, S } from "../lib/runner.mjs";

export default [
  S("presets-crud-and-validation", "preset prompts are created, edited and deleted with field validation, and unknown ids are a 404 on edit", ["POST /api/preset-prompts", "PUT /api/preset-prompts/:id", "DELETE /api/preset-prompts/:id", "GET /api/preset-prompts"], async (c) => {
    const empty = await c.api.post("/api/preset-prompts", { label: "", prompt: "p" });
    c.status("empty label", empty, 400);
    c.eq("with the reason", empty.json, { error: "label must not be empty" });
    c.status("missing prompt", await c.api.post("/api/preset-prompts", { label: "l" }), 400);
    const made = await c.api.post("/api/preset-prompts", { label: `  ${c.uniq("lbl")}  `, prompt: "do the thing" });
    c.status("create", made, 201);
    c.check("the label is stored trimmed", made.json.label === made.json.label.trim() && made.json.label.length > 0, made.text);
    const id = made.json.id;
    const put = await c.api.put(`/api/preset-prompts/${id}`, { prompt: "changed", position: 7 });
    c.status("edit", put, 200);
    c.eq("the edit changed prompt and position and kept the label", [put.json.prompt, put.json.position, put.json.label], ["changed", 7, made.json.label]);
    c.status("a non-numeric position is refused", await c.api.put(`/api/preset-prompts/${id}`, { position: "x" }), 400);
    c.eq("the refused edit changed nothing", (await c.api.get("/api/preset-prompts")).json.find((p) => p.id === id).position, 7);
    c.status("edit of an unknown id", await c.api.put("/api/preset-prompts/00000000-0000-4000-8000-000000000000", { label: "x" }), 404);
    c.status("delete", await c.api.del(`/api/preset-prompts/${id}`), 200);
    c.eq("the deleted preset is gone from the list", (await c.api.get("/api/preset-prompts")).json.some((p) => p.id === id), false);
    c.status("delete is idempotent", await c.api.del(`/api/preset-prompts/${id}`), 200);
  }),

  S("preset-suggestions-dedupe-adopt-dismiss", "a suggestion is deduped against presets and other suggestions, adopting mints a preset once, dismissing hides it, and stale ids conflict", ["POST /api/preset-prompt-suggestions", "POST /api/preset-prompt-suggestions/:id/adopt", "POST /api/preset-prompt-suggestions/:id/dismiss", "GET /api/preset-prompt-suggestions"], async (c) => {
    const prompt = c.uniq("suggested prompt");
    const s1 = await c.api.post("/api/preset-prompt-suggestions", { label: "S1", prompt, rationale: "seen often" });
    c.status("first suggestion", s1, 201);
    c.eq("it starts pending with its rationale", [s1.json.status, s1.json.rationale], ["pending", "seen often"]);
    const dup = await c.api.post("/api/preset-prompt-suggestions", { label: "other label", prompt });
    c.status("same prompt again", dup, 200);
    c.eq("is deduped, not stored twice", dup.json.deduped, true);
    c.status("an oversized-field/empty label is refused", await c.api.post("/api/preset-prompt-suggestions", { label: "", prompt: "x" }), 400);
    c.status("a non-string rationale is refused", await c.api.post("/api/preset-prompt-suggestions", { label: "l", prompt: "y", rationale: 5 }), 400);

    const adopted = await c.api.post(`/api/preset-prompt-suggestions/${s1.json.id}/adopt`, {});
    c.status("adopt", adopted, 201);
    c.eq("the minted preset carries the suggestion's text", [adopted.json.label, adopted.json.prompt], ["S1", prompt]);
    c.check("it is now a real preset", (await c.api.get("/api/preset-prompts")).json.some((p) => p.id === adopted.json.id));
    c.eq("and no longer a pending suggestion", (await c.api.get("/api/preset-prompt-suggestions")).json.some((s) => s.id === s1.json.id), false);
    c.status("adopting twice conflicts", await c.api.post(`/api/preset-prompt-suggestions/${s1.json.id}/adopt`, {}), 409);
    c.eq("a prompt that is now a preset dedupes a new suggestion", (await c.api.post("/api/preset-prompt-suggestions", { label: "again", prompt })).json.deduped, true);

    const s2 = await c.api.post("/api/preset-prompt-suggestions", { label: "S2", prompt: c.uniq("second prompt") });
    c.status("dismiss", await c.api.post(`/api/preset-prompt-suggestions/${s2.json.id}/dismiss`, {}), 200);
    c.eq("a dismissed suggestion leaves the pending list", (await c.api.get("/api/preset-prompt-suggestions")).json.some((s) => s.id === s2.json.id), false);
    c.status("dismissing twice conflicts", await c.api.post(`/api/preset-prompt-suggestions/${s2.json.id}/dismiss`, {}), 409);
    c.status("adopting a dismissed suggestion conflicts", await c.api.post(`/api/preset-prompt-suggestions/${s2.json.id}/adopt`, {}), 409);
    const unknown = "00000000-0000-4000-8000-000000000000";
    c.status("adopt unknown", await c.api.post(`/api/preset-prompt-suggestions/${unknown}/adopt`, {}), 404);
    c.status("dismiss unknown", await c.api.post(`/api/preset-prompt-suggestions/${unknown}/dismiss`, {}), 404);
  }),

  S("skills-user-skill-lifecycle", "a user skill is created, read, edited and deleted, names are validated, and the bundled-only operations refuse it", ["POST /api/skills", "PUT /api/skills/:name", "DELETE /api/skills/:name", "POST /api/skills/:name/reset", "GET /api/skills/:name/update-diff", "GET /api/skills/:name/merge-preview", "POST /api/skills/:name/adopt", "GET /api/skills/:name/file-diff", "POST /api/skills/:name/file-resolve", "POST /api/skills/:name/publish"], async (c) => {
    const name = c.uniq("judge-skill").toLowerCase().replace(/[^a-z0-9-]/g, "-");
    c.status("an invalid name is refused", await c.api.post("/api/skills", { name: "Bad_Name" }), 400);
    c.status("a missing name is refused", await c.api.post("/api/skills", {}), 400);
    const made = await c.api.post("/api/skills", { name });
    c.status("create", made, 201);
    c.eq("create answers with the name", made.json, { name });
    c.status("creating it again conflicts", await c.api.post("/api/skills", { name }), 409);
    const read = await c.api.get(`/api/skills/${name}`);
    c.check("the new skill reads back with a template body naming itself", read.status === 200 && read.json.content.includes(`name: ${name}`), read.text);
    const body = `---\nname: ${name}\ndescription: edited by the judge\n---\n\nbody v2\n`;
    c.status("edit", await c.api.put(`/api/skills/${name}`, { content: body }), 200);
    c.eq("the edit is what reads back", (await c.api.get(`/api/skills/${name}`)).json.content.replace(/\r\n/g, "\n"), body);
    c.status("edit without content", await c.api.put(`/api/skills/${name}`, {}), 400);
    c.status("edit with an invalid name", await c.api.put("/api/skills/Bad_Name", { content: "x" }), 400);
    c.check("the listing shows it as a non-bundled skill", (await c.api.get("/api/skills")).json.some((s) => s.name === name && !s.bundled));

    c.status("reset has no bundled version to restore", await c.api.post(`/api/skills/${name}/reset`, {}), 404);
    c.status("update-diff has no bundled version", await c.api.get(`/api/skills/${name}/update-diff`), 404);
    c.status("merge-preview is refused with no update", await c.api.get(`/api/skills/${name}/merge-preview`), 409);
    c.status("adopt is refused with no update", await c.api.post(`/api/skills/${name}/adopt`, {}), 409);
    c.status("file-diff needs a path", await c.api.get(`/api/skills/${name}/file-diff`), 400);
    c.status("file-diff of an untracked path", await c.api.get(`/api/skills/${name}/file-diff?path=nope.md`), 404);
    c.status("file-resolve needs the shipped hash", await c.api.post(`/api/skills/${name}/file-resolve`, { path: "x", take: "mine" }), 400);
    c.status("file-resolve needs a valid side", await c.api.post(`/api/skills/${name}/file-resolve`, { path: "x", take: "both", shippedHash: "h" }), 400);
    c.status("publish is a dev-only feature", await c.api.post(`/api/skills/${name}/publish`, {}), 403);

    c.status("delete", await c.api.del(`/api/skills/${name}`), 200);
    c.status("the deleted skill is gone", await c.api.get(`/api/skills/${name}`), 404);
    c.status("delete with an invalid name", await c.api.del("/api/skills/Bad_Name"), 400);
  }),

  own("skills-bundled-edit-and-reset", "editing a bundled skill marks it customized, reset restores the shipped text, and its update diff is readable", ["PUT /api/skills/:name (bundled)", "POST /api/skills/:name/reset (bundled)", "GET /api/skills/:name/update-diff (bundled)", "GET /api/skills/:name"], async (c) => {
    const bundled = (await c.api.get("/api/skills")).json.find((s) => s.bundled);
    c.check("the daemon ships at least one bundled skill", !!bundled);
    const name = bundled.name;
    c.eq("a pristine bundled skill is not customized", [bundled.customized, bundled.updateAvailable], [false, false]);
    const original = (await c.api.get(`/api/skills/${name}`)).json.content;
    const edited = `${original}\njudge edit\n`;
    c.status("edit the bundled skill", await c.api.put(`/api/skills/${name}`, { content: edited }), 200);
    c.eq("the listing marks it customized", (await c.api.get("/api/skills")).json.find((s) => s.name === name).customized, true);
    c.status("its update diff answers", await c.api.get(`/api/skills/${name}/update-diff`), 200);
    const reset = await c.api.post(`/api/skills/${name}/reset`, {});
    c.status("reset", reset, 200);
    c.eq("reset restores the shipped content exactly", (await c.api.get(`/api/skills/${name}`)).json.content, original);
    c.eq("and the skill is pristine again", (await c.api.get("/api/skills")).json.find((s) => s.name === name).customized, false);
    c.status("with nothing to adopt, adopt is refused", await c.api.post(`/api/skills/${name}/adopt`, {}), 409);
  }),

  own("profiles-edit-reset-and-adopt-guards", "a bundled profile edit is validated and marks it customized, reset restores it, and bundled-only operations refuse a user profile", ["PUT /api/profiles/:id", "POST /api/profiles/:id/reset", "GET /api/profiles/:id/update-diff", "GET /api/profiles/:id/merge-preview", "POST /api/profiles/:id/adopt"], async (c) => {
    const list = (await c.api.get("/api/profiles")).json;
    const bundled = list.find((p) => p.bundled && p.role === "worker");
    c.check("a bundled worker profile is seeded", !!bundled);
    const id = bundled.id;
    c.eq("a pristine bundled profile is not customized", [bundled.customized, bundled.updateAvailable], [false, false]);
    const put = await c.api.put(`/api/profiles/${id}`, { description: "judge-edited" });
    c.status("edit", put, 200);
    c.eq("the edit is stored", put.json.description, "judge-edited");
    c.eq("and flags the profile customized", (await c.api.get(`/api/profiles/${id}`)).json.customized, true);
    const bad = await c.api.put(`/api/profiles/${id}`, { role: "nonsense" });
    c.status("an invalid role is refused", bad, 400);
    c.check("with an invalid-profile error", /^invalid profile: role/.test(bad.json?.error ?? ""), bad.text);
    c.eq("the refused edit changed nothing", (await c.api.get(`/api/profiles/${id}`)).json.role, bundled.role);
    c.status("edit of an unknown profile", await c.api.put("/api/profiles/00000000-0000-4000-8000-000000000000", { description: "x" }), 404);
    c.eq("a round-trip PUT of the GET body is accepted", (await c.api.put(`/api/profiles/${id}`, (await c.api.get(`/api/profiles/${id}`)).json)).status, 200);

    c.eq("update-diff of a bundled profile with no shipped change is empty", (await c.api.get(`/api/profiles/${id}/update-diff`)).json, { changed: [] });
    c.status("merge-preview is refused with no update", await c.api.get(`/api/profiles/${id}/merge-preview`), 409);
    c.status("adopt is refused with no update", await c.api.post(`/api/profiles/${id}/adopt`, {}), 409);
    const reset = await c.api.post(`/api/profiles/${id}/reset`, {});
    c.status("reset", reset, 200);
    c.eq("reset restores the shipped description", reset.json.description, bundled.description);
    c.eq("and the profile is pristine again", (await c.api.get(`/api/profiles/${id}`)).json.customized, false);

    const mine = await c.api.post("/api/profiles", { name: c.uniq("judge-profile"), role: "worker", description: "mine" });
    c.status("create a user profile", mine, 201);
    c.status("reset has no bundled version", await c.api.post(`/api/profiles/${mine.json.id}/reset`, {}), 404);
    c.status("update-diff has no bundled version", await c.api.get(`/api/profiles/${mine.json.id}/update-diff`), 404);
    c.status("merge-preview has no bundled version", await c.api.get(`/api/profiles/${mine.json.id}/merge-preview`), 404);
    c.status("adopt has no bundled version", await c.api.post(`/api/profiles/${mine.json.id}/adopt`, {}), 404);
  }),
];
