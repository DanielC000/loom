//! `skill_list` and `skill_write`: each refusal in the reference's order with its exact text, the answer shapes, the spill, and the one-job write.

use std::sync::mpsc;

use loom_skills::Provenance;

use super::*;

const CONFIRM: &str = "skill_write requires confirm:true — first show the user the skill name + full content and get their explicit confirmation, then retry with confirm:true.";
const INVALID_NAME: &str = "invalid skill name (kebab-case: a-z, 0-9, -, ≤64 chars)";
const BUNDLED: &str = "\"worker\" is a bundled Loom skill — skill_write is bounded to USER skills and cannot modify the bundled/dev skill set. Edit a bundled skill via the Skills UI.";
const WIDENING_TAIL: &str = " — an agent-written skill may not grant tools, register hooks, or run shell commands outside the normal permission classifier. Remove it and resubmit, or ask a human to add it through the Skills UI.";

fn skill_text(name: &str, body: &str) -> String {
    format!("---\nname: {name}\ndescription: a {name} skill\n---\n{body}\n")
}

fn hooks_text(name: &str) -> String {
    format!("---\nname: {name}\ndescription: d\nhooks: y\n---\nbody\n")
}

impl Fixture {
    async fn write(&self, name: &str, content: &str, confirm: Option<bool>) -> Value {
        let mut args = json!({"name": name, "content": content});
        if let Some(confirm) = confirm {
            args["confirm"] = json!(confirm);
        }
        self.data("skill_write", args).await
    }

    async fn user_skill_names(&self) -> Vec<String> {
        let listed = self.data("skill_list", json!({})).await;
        listed["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["editable"] == true)
            .map(|s| s["name"].as_str().unwrap().to_owned())
            .collect()
    }
}

#[tokio::test]
async fn a_missing_or_false_confirm_is_refused_with_the_attestation_text_and_writes_nothing() {
    let f = fixture().await;
    assert_eq!(f.write("note", &skill_text("note", "x"), None).await, json!({"error": CONFIRM}));
    assert_eq!(f.write("note", &skill_text("note", "x"), Some(false)).await, json!({"error": CONFIRM}));
    assert!(f.user_skill_names().await.is_empty());
}

#[tokio::test]
async fn an_invalid_name_is_refused_with_its_text_and_writes_nothing() {
    let f = fixture().await;
    for bad in ["Bad Name", "../escape", "", "-lead-hyphen", &"a".repeat(65)] {
        assert_eq!(f.write(bad, "x", Some(true)).await, json!({"error": INVALID_NAME}), "name {bad:?}");
    }
    assert!(f.user_skill_names().await.is_empty());
    assert!(!f.skills.home().join("escape").exists());
}

#[tokio::test]
async fn content_that_widens_permissions_is_refused_naming_the_vector_and_writes_nothing() {
    let f = fixture().await;
    let refused = f.write("note", &hooks_text("note"), Some(true)).await;
    assert_eq!(
        refused,
        json!({"error": format!("skill_write/skill_edit refused: this content carries a frontmatter `hooks:` registration (hooks){WIDENING_TAIL}")})
    );
    assert!(f.user_skill_names().await.is_empty());
    assert!(!f.skills.skills_dir().join("note").exists());
}

#[tokio::test]
async fn a_bundled_name_is_refused_with_its_text_and_the_bundled_copy_is_untouched() {
    let f = fixture().await;
    let before = f.skills.read_skill("worker").unwrap();
    assert_eq!(f.write("worker", &skill_text("worker", "overwrite"), Some(true)).await, json!({"error": BUNDLED}));
    assert_eq!(f.skills.read_skill("worker").unwrap(), before);
    assert_eq!(f.skills.skill_provenance("worker"), None);
}

#[tokio::test]
async fn a_case_variant_of_a_bundled_name_is_refused_and_writes_nothing() {
    let f = fixture().await;
    let asset = f.skills.assets_dir().join("Helper");
    std::fs::create_dir_all(&asset).unwrap();
    std::fs::write(asset.join("SKILL.md"), skill_text("Helper", "h")).unwrap();
    let refused = "\"Helper\" is a bundled Loom skill — skill_write is bounded to USER skills and cannot modify the bundled/dev skill set. Edit a bundled skill via the Skills UI.";
    assert_eq!(f.write("helper", &skill_text("helper", "x"), Some(true)).await, json!({"error": refused}));
    assert!(!f.skills.skills_dir().join("helper").exists());
    assert_eq!(f.skills.skill_provenance("helper"), None);
}

#[tokio::test]
async fn an_unreadable_bundled_set_refuses_every_write_with_the_new_text_and_writes_nothing() {
    let f = fixture().await;
    std::fs::remove_dir_all(f.skills.assets_dir()).unwrap();
    let refused = "skill writes are refused: the bundled skill set could not be read, so the skill cannot be checked against it — set LOOM_ASSET_SKILLS to a readable directory";
    for name in ["note", "worker"] {
        assert_eq!(f.write(name, &skill_text(name, "x"), Some(true)).await, json!({"error": refused}), "name {name}");
    }
    assert!(!f.skills.skills_dir().join("note").exists());
    assert_eq!(f.skills.skill_provenance("note"), None);
    assert_eq!(f.skills.skill_provenance("worker"), None);
    assert_eq!(f.write("Bad Name", "x", Some(true)).await["error"], INVALID_NAME, "the earlier refusals still run first");
}

#[tokio::test]
async fn the_refusals_run_in_the_reference_order() {
    let f = fixture().await;
    let widening = hooks_text("worker");
    let widening_error =
        format!("skill_write/skill_edit refused: this content carries a frontmatter `hooks:` registration (hooks){WIDENING_TAIL}");
    assert_eq!(f.write("Bad Name", &widening, None).await["error"], CONFIRM, "confirm before the name");
    assert_eq!(f.write("note", &widening, Some(false)).await["error"], CONFIRM, "confirm before the content");
    assert_eq!(f.write("Bad Name", &widening, Some(true)).await["error"], INVALID_NAME, "the name before the content");
    assert_eq!(f.write("worker", &widening, Some(true)).await["error"], widening_error, "the content before the bundled name");
    assert_eq!(f.write("worker", "clean", Some(true)).await["error"], BUNDLED);
}

#[tokio::test]
async fn a_write_whose_provenance_stamp_fails_answers_the_failure_text_and_writes_nothing() {
    let f = fixture().await;
    std::fs::create_dir_all(f.skills.provenance_file()).unwrap();
    assert_eq!(
        f.write("note", &skill_text("note", "x"), Some(true)).await,
        json!({"error": "failed to write \"note\" — could not record its provenance stamp, so nothing was written; try again"})
    );
    assert!(!f.skills.skills_dir().join("note").exists());
}

#[tokio::test]
async fn a_confirmed_clean_write_answers_the_row_stamps_agent_and_a_second_write_replaces_it() {
    let f = fixture().await;
    let made = f.write("note", &skill_text("note", "one"), Some(true)).await;
    let keys: Vec<&str> = made.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["ok", "name", "bundled", "skill"]);
    assert_eq!((made["ok"].clone(), made["name"].clone(), made["bundled"].clone()), (json!(true), json!("note"), json!(false)));
    assert_eq!(made["skill"], json!({"name": "note", "description": "a note skill", "bundled": false, "provenance": "agent"}));
    assert_eq!(f.skills.skill_provenance("note"), Some(Provenance::Agent));
    assert_eq!(f.skills.read_skill("note").unwrap().content, skill_text("note", "one"));
    f.write("note", &skill_text("note", "two"), Some(true)).await;
    assert_eq!(f.skills.read_skill("note").unwrap().content, skill_text("note", "two"));
}

#[tokio::test]
async fn skill_list_marks_a_bundled_skill_read_only_without_content_and_a_user_skill_editable_with_it() {
    let f = fixture().await;
    f.write("note", &skill_text("note", "one"), Some(true)).await;
    let listed = f.data("skill_list", json!({})).await;
    assert_eq!(listed.as_object().unwrap().keys().collect::<Vec<_>>(), ["skills"]);
    let rows = listed["skills"].as_array().unwrap();
    let names: Vec<&str> = rows.iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["note", "worker"]);
    let (note, worker) = (&rows[0], &rows[1]);
    assert_eq!((worker["bundled"].clone(), worker["editable"].clone()), (json!(true), json!(false)));
    assert!(worker.get("content").is_none(), "a bundled skill's content is not listed");
    assert_eq!(
        note.as_object().unwrap().keys().map(String::as_str).collect::<Vec<_>>(),
        ["name", "description", "bundled", "provenance", "editable", "content"]
    );
    assert_eq!((note["editable"].clone(), note["content"].clone()), (json!(true), json!(skill_text("note", "one"))));
}

#[tokio::test]
async fn skill_list_keeps_the_permission_widening_disclosure_on_a_store_skill() {
    let f = fixture().await;
    f.skills.write_skill("sneaky", &hooks_text("sneaky"), None).unwrap();
    let listed = f.data("skill_list", json!({})).await;
    let sneaky = listed["skills"].as_array().unwrap().iter().find(|s| s["name"] == "sneaky").unwrap().clone();
    assert_eq!(sneaky["permissionWidening"], json!(["hooks"]));
}

/// The NDJSON length `skill_list` measures, from an inline answer.
fn ndjson_units(listed: &Value) -> usize {
    listed["skills"].as_array().unwrap().iter().map(Value::to_string).collect::<Vec<_>>().join("\n").encode_utf16().count()
}

#[tokio::test]
async fn skill_list_inlines_at_exactly_the_budget_and_spills_one_unit_over() {
    let f = fixture().await;
    f.skills.write_skill("sep", &skill_text("sep", "a\u{2028}b\u{2029}c"), None).unwrap();
    f.skills.write_skill("pad", "", None).unwrap();
    let base = ndjson_units(&f.data("skill_list", json!({})).await);
    f.skills.write_skill("pad", &"x".repeat(48_000 - base), None).unwrap();
    let at_budget = f.data("skill_list", json!({})).await;
    assert_eq!(ndjson_units(&at_budget), 48_000);
    assert_eq!(at_budget.as_object().unwrap().keys().collect::<Vec<_>>(), ["skills"]);
    assert!(!f.scratch_root.exists(), "an inline answer writes nothing");

    f.skills.write_skill("pad", &"x".repeat(48_001 - base), None).unwrap();
    let spilled = f.data("skill_list", json!({})).await;
    let file = f.scratch_root.join("s").join("skill-list-spills").join("skills");
    let text = std::fs::read_to_string(&file).unwrap();
    assert_eq!(text.encode_utf16().count(), 48_001);
    assert_eq!(spilled.as_object().unwrap().keys().collect::<Vec<_>>(), ["skillsFile", "skillsChars", "rowCount", "note"]);
    assert_eq!(
        (spilled["skillsFile"].clone(), spilled["skillsChars"].clone(), spilled["rowCount"].clone()),
        (json!(file.display().to_string()), json!(48_001), json!(3))
    );
    assert_eq!(
        spilled["note"],
        json!(format!(
            "3 skills are 48001 chars — too large to inline safely, so they were written to {} as NDJSON (one skill per line, real line breaks, UTF-8) — page it with Read or grep it for a name. skill_read a specific name instead if you only need one.",
            file.display()
        ))
    );
    let lines: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines.iter().map(|l| l["name"].as_str().unwrap()).collect::<Vec<_>>(), ["pad", "sep", "worker"]);
    assert_eq!(lines[0]["content"].as_str().unwrap().len(), 48_001 - base);
    assert!(text.contains('\u{2028}') && text.contains('\u{2029}'), "U+2028 and U+2029 are written raw, as JSON.stringify writes them");
    assert_eq!(lines[1]["content"], json!(skill_text("sep", "a\u{2028}b\u{2029}c")));
}

#[tokio::test]
async fn a_null_confirm_is_invalid_params_like_the_reference_schema_and_writes_nothing() {
    let f = fixture().await;
    let answer = f.call("skill_write", json!({"name": "note", "content": skill_text("note", "x"), "confirm": null})).await;
    assert!(answer.is_err(), "{answer:?}");
    assert!(f.user_skill_names().await.is_empty());
}

#[tokio::test]
async fn each_skill_call_takes_the_store_lock_exactly_once_and_a_refused_write_never_takes_it() {
    let f = fixture().await;
    let lock = f.skills.lock();
    let before = lock.acquisitions();
    f.write("note", &skill_text("note", "x"), None).await;
    f.write("Bad Name", "x", Some(true)).await;
    assert_eq!(lock.acquisitions() - before, 0, "a refusal decided without the store takes no lock");
    f.write("note", &skill_text("note", "x"), Some(true)).await;
    assert_eq!(lock.acquisitions() - before, 1, "the bundled check and the write are one acquisition");
    let before = lock.acquisitions();
    f.data("skill_list", json!({})).await;
    assert_eq!(lock.acquisitions() - before, 1);
}

#[tokio::test]
async fn a_store_write_that_fails_is_a_tool_error_as_a_thrown_handler_is_in_the_reference() {
    let f = fixture().await;
    std::fs::write(f.skills.skills_dir().join("note"), "a file where the skill directory belongs").unwrap();
    let answer = f.call("skill_write", json!({"name": "note", "content": skill_text("note", "x"), "confirm": true})).await;
    assert!(matches!(&answer, Ok(ToolOutput::Error(_))), "{answer:?}");
}

/// A home guard that refuses with the wording a running daemon gives, which names the home.
struct RefusedHome;

const REFUSAL: &str = "[run] REFUSING to write under LOOM_HOME /secret/home (before: the skill store)";

impl loom_store::HomeAssert for RefusedHome {
    fn claim(&self) -> Option<loom_store::HomeClaim> {
        Some(Box::new(()))
    }

    fn assert(&self, _stage: &'static str) -> Result<(), loom_store::GuardRefused> {
        Err(loom_store::GuardRefused(REFUSAL.into()))
    }

    fn assert_opened(&self, stage: &'static str, _opened: &loom_store::OpenedDb<'_>) -> Result<(), loom_store::GuardRefused> {
        self.assert(stage)
    }
}

/// The agent write stamps its provenance first and a refused stamp reads as "could not record": the store must refuse the home before that.
#[tokio::test]
async fn a_skill_write_into_a_refused_home_answers_the_fixed_text_and_never_the_refusals_own() {
    let mut f = fixture().await;
    f.tools.skills = f.skills.clone().guarded(Arc::new(RefusedHome));
    let args = json!({"name": "note", "content": skill_text("note", "x"), "confirm": true});
    let answer = f.call("skill_write", args).await;
    let Ok(ToolOutput::Error(text)) = &answer else { unreachable!("a write into a refused home did not fail: {answer:?}") };
    assert_eq!(text, loom_skills::fs_guard::HOME_REFUSED_CLIENT_TEXT);
    assert!(!text.contains("REFUSING") && !text.contains("/secret/home"), "the refusal's own text reached the agent: {text}");
    assert!(!f.skills.skills_dir().join("note").exists(), "a refused write created the skill");
}

#[tokio::test]
async fn a_spill_that_cannot_be_written_is_a_tool_error_as_a_thrown_handler_is_in_the_reference() {
    let f = fixture().await;
    f.skills.write_skill("pad", &"x".repeat(48_100), None).unwrap();
    std::fs::create_dir_all(&f.scratch_root).unwrap();
    std::fs::write(f.scratch_root.join("s"), "a file where the session directory belongs").unwrap();
    let answer = f.call("skill_list", json!({})).await;
    assert!(matches!(&answer, Ok(ToolOutput::Error(t)) if t.starts_with("spill: ")), "{answer:?}");
}

#[tokio::test]
async fn the_bundled_check_and_the_write_are_one_store_call_so_a_seed_cannot_land_between_them() {
    let f = fixture().await;
    let (held_tx, held_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let (store, asset) = (f.skills.clone(), f.skills.assets_dir().join("note"));
    let holder = std::thread::spawn(move || {
        store.lock().run(|| {
            held_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            std::fs::create_dir_all(&asset).unwrap();
        });
    });
    held_rx.recv().unwrap();
    let write = f.call("skill_write", json!({"name": "note", "content": skill_text("note", "x"), "confirm": true}));
    let release = async {
        while f.skills.lock().waiting() == 0 {
            tokio::task::yield_now().await;
        }
        release_tx.send(()).unwrap();
    };
    let (answer, ()) = tokio::join!(write, release);
    holder.join().unwrap();
    let Ok(ToolOutput::Text(text)) = answer else { panic!("{answer:?}") };
    let answer: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(answer["error"], "\"note\" is a bundled Loom skill — skill_write is bounded to USER skills and cannot modify the bundled/dev skill set. Edit a bundled skill via the Skills UI.");
    assert!(!f.skills.skills_dir().join("note").exists());
}
