use rusqlite::Connection;

use super::{
    bump_image_gen_pin, bundled_capabilities, migrate_github_to_binary, migrate_image_gen_to_npm_pinned, seed_default_capabilities,
};
use crate::capability_defs::{self, NewCapabilityDef};
use crate::commondir::Walks;
use crate::testing::{booted, count, mem};
use crate::Store;

const LEGACY_GITHUB: &str = r#"{"kind":"bundled","command":"npx","args":["-y","@modelcontextprotocol/server-github"]}"#;
const LEGACY_IMAGE_GEN: &str =
    r#"{"kind":"bundled","command":"npx","args":["-y","mcp-imagenate@0.2.1"],"outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#;
const STALE_IMAGE_GEN: &str = r#"{"kind":"npm-pinned","package":"mcp-imagenate","version":"0.2.1","binRelativeToPackageJson":"dist/index.js","outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#;
const CURRENT_IMAGE_GEN: &str = r#"{"kind":"npm-pinned","package":"mcp-imagenate","version":"0.9.0","binRelativeToPackageJson":"dist/index.js","outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#;
const CURRENT_GITHUB: &str = r#"{"kind":"github-binary","version":"1.5.0"}"#;

fn fnv1a64(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3))
}

fn put(conn: &Connection, slug: &str, kind: &str, provision: &str) -> String {
    let mut def = bundled_capabilities().remove(0);
    def.slug = slug.into();
    def.kind = kind.into();
    def.provision_json = provision.into();
    def.tool_allowlist_json = "[\"mine\"]".into();
    capability_defs::create(conn, def).unwrap().id
}

fn row(conn: &Connection, slug: &str) -> (String, String, String) {
    let r = capability_defs::get_by_slug(conn, slug).unwrap().unwrap();
    (r.kind, r.provision_json, r.tool_allowlist_json)
}

fn all(conn: &Connection) -> Vec<loom_contract::connection::CapabilityDefRow> {
    capability_defs::list(conn).unwrap()
}

fn def_of<'a>(defs: &'a [NewCapabilityDef], slug: &str) -> &'a NewCapabilityDef {
    defs.iter().find(|d| d.slug == slug).unwrap()
}

#[test]
fn the_bundled_rows_are_the_reference_rows_byte_for_byte() {
    let defs = bundled_capabilities();
    assert_eq!(defs.iter().map(|d| d.slug.as_str()).collect::<Vec<_>>(), ["github", "image-gen", "shadcn"], "seed.ts 138 to 213");

    let github = def_of(&defs, "github");
    assert_eq!((github.name.as_str(), github.transport.as_str(), github.kind.as_str()), ("GitHub", "stdio", "github-binary"));
    assert_eq!(github.provision_json, CURRENT_GITHUB, "seed.ts 147 to 150, github-binary.ts 32");
    assert_eq!(github.tool_allowlist_json, r#"["mcp__github"]"#);
    assert_eq!((github.wants_scratch_dir, github.requires_connection), (false, true));
    assert_eq!(github.secret_env_var.as_deref(), Some("GITHUB_PERSONAL_ACCESS_TOKEN"));
    assert_eq!((github.description.len(), fnv1a64(&github.description)), (372, 0xf788_31b1_bea3_2816), "seed.ts 144");

    let image = def_of(&defs, "image-gen");
    assert_eq!(
        (image.name.as_str(), image.transport.as_str(), image.kind.as_str()),
        ("Image Generation (Gemini/Imagen)", "stdio", "npm-pinned")
    );
    assert_eq!(image.provision_json, CURRENT_IMAGE_GEN, "seed.ts 166 to 172, pin at 96");
    assert_eq!(image.tool_allowlist_json, r#"["mcp__image-gen__generate_image"]"#, "seed.ts 180, decision b7d6b7f3");
    assert_eq!((image.wants_scratch_dir, image.requires_connection), (true, true));
    assert_eq!(image.secret_env_var.as_deref(), Some("GEMINI_API_KEY"));
    assert_eq!((image.description.len(), fnv1a64(&image.description)), (830, 0xd41d_cb05_4d5a_8e1c), "seed.ts 163");

    let shadcn = def_of(&defs, "shadcn");
    assert_eq!((shadcn.name.as_str(), shadcn.transport.as_str(), shadcn.kind.as_str()), ("shadcn/ui components", "stdio", "npm-pinned"));
    assert_eq!(
        shadcn.provision_json,
        r#"{"kind":"npm-pinned","package":"shadcn","version":"4.23.0","binRelativeToPackageJson":"dist/index.js","args":["mcp"]}"#,
        "seed.ts 194 to 200, pin at 135"
    );
    assert_eq!(shadcn.tool_allowlist_json, r#"["mcp__shadcn"]"#);
    assert_eq!((shadcn.wants_scratch_dir, shadcn.requires_connection, shadcn.secret_env_var.as_deref()), (false, false, None));
    assert_eq!((shadcn.description.len(), fnv1a64(&shadcn.description)), (1079, 0x1f82_2460_76fb_2c74), "seed.ts 191");

    assert!(defs.iter().all(|d| d.pass_env.is_empty()), "a seed row never widens passEnv (card fafae623)");
}

#[test]
fn a_fresh_seed_adds_the_three_rows_in_order_and_a_second_seed_adds_nothing() {
    let conn = mem();
    assert_eq!(seed_default_capabilities(&conn).unwrap(), ["github", "image-gen", "shadcn"]);
    let first = all(&conn);
    assert_eq!(first.len(), 3);
    assert_eq!(seed_default_capabilities(&conn).unwrap(), Vec::<String>::new());
    assert_eq!(all(&conn), first);
}

#[test]
fn a_customized_row_is_never_overwritten_and_a_deleted_one_is_seeded_again() {
    let conn = mem();
    put(&conn, "github", "command", "{\"command\":\"mine\"}");
    conn.execute("UPDATE capability_defs SET name = 'Mine', pass_env_json = '[\"X\"]' WHERE slug = 'github'", []).unwrap();
    let before = capability_defs::get_by_slug(&conn, "github").unwrap();
    assert_eq!(seed_default_capabilities(&conn).unwrap(), ["image-gen", "shadcn"]);
    assert_eq!(capability_defs::get_by_slug(&conn, "github").unwrap(), before);

    conn.execute("DELETE FROM capability_defs WHERE slug = 'shadcn'", []).unwrap();
    assert_eq!(seed_default_capabilities(&conn).unwrap(), ["shadcn"]);
    assert_eq!(count(&conn, "SELECT COUNT(*) FROM capability_defs"), 3);
}

#[test]
fn the_github_row_moves_off_the_archived_npx_package_exactly_once() {
    let conn = mem();
    let id = put(&conn, "github", "bundled", LEGACY_GITHUB);
    assert!(migrate_github_to_binary(&conn).unwrap());
    assert_eq!(row(&conn, "github"), ("github-binary".into(), CURRENT_GITHUB.into(), "[\"mine\"]".into()), "kind and recipe only");
    assert_eq!(capability_defs::list(&conn).unwrap()[0].id, id);
    assert!(!migrate_github_to_binary(&conn).unwrap(), "the second boot finds nothing to do");
}

#[test]
fn the_github_migration_leaves_anything_but_the_exact_legacy_shape_alone() {
    let cases = [
        ("bundled", r#"{"kind":"bundled","command":"npx","args":["-y","@modelcontextprotocol/server-github","--x"]}"#),
        ("bundled", r#"{"kind":"bundled","command":"npx","args":["-y"]}"#),
        ("bundled", r#"{"kind":"bundled","command":"npx","args":["-z","@modelcontextprotocol/server-github"]}"#),
        ("bundled", r#"{"kind":"bundled","command":"/usr/bin/npx","args":["-y","@modelcontextprotocol/server-github"]}"#),
        ("bundled", r#"{"kind":"bundled","command":"npx"}"#),
        ("bundled", "not json"),
        ("bundled", "null"),
        ("bundled", r#"{"kind":"command","command":"npx","args":["-y","@modelcontextprotocol/server-github"]}"#),
        ("command", LEGACY_GITHUB),
        ("github-binary", CURRENT_GITHUB),
    ];
    for (kind, provision) in cases {
        let conn = mem();
        put(&conn, "github", kind, provision);
        assert!(!migrate_github_to_binary(&conn).unwrap(), "{kind} {provision}");
        assert_eq!(row(&conn, "github"), (kind.into(), provision.into(), "[\"mine\"]".into()));
    }
    assert!(!migrate_github_to_binary(&mem()).unwrap(), "no row is a no-op");
}

#[test]
fn the_image_gen_row_moves_off_the_archived_npx_package_onto_the_current_pin() {
    let conn = mem();
    put(&conn, "image-gen", "bundled", LEGACY_IMAGE_GEN);
    assert!(migrate_image_gen_to_npm_pinned(&conn).unwrap());
    assert_eq!(row(&conn, "image-gen"), ("npm-pinned".into(), CURRENT_IMAGE_GEN.into(), "[\"mine\"]".into()));
    assert!(!migrate_image_gen_to_npm_pinned(&conn).unwrap());
    assert!(!bump_image_gen_pin(&conn).unwrap(), "the legacy rewrite lands on the live pin, so the bump has nothing left");
}

#[test]
fn the_image_gen_npx_migration_leaves_anything_but_the_exact_legacy_shape_alone() {
    let cases = [
        ("bundled", r#"{"kind":"bundled","command":"npx","args":["-y","mcp-imagenate@0.9.0"],"outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#),
        ("bundled", r#"{"kind":"bundled","command":"npx","args":["-y","mcp-imagenate@0.2.1"]}"#),
        ("bundled", r#"{"kind":"bundled","command":"npx","args":["-y","mcp-imagenate@0.2.1"],"outputDirEnvVar":"OTHER"}"#),
        (
            "bundled",
            r#"{"kind":"bundled","command":"node","args":["-y","mcp-imagenate@0.2.1"],"outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#,
        ),
        ("bundled", r#"{"kind":"bundled","command":"npx","args":["mcp-imagenate@0.2.1"],"outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#),
        ("bundled", r#"{"kind":"command","command":"npx","args":["-y","mcp-imagenate@0.2.1"],"outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#),
        ("bundled", "{"),
        ("npm-pinned", LEGACY_IMAGE_GEN),
    ];
    for (kind, provision) in cases {
        let conn = mem();
        put(&conn, "image-gen", kind, provision);
        assert!(!migrate_image_gen_to_npm_pinned(&conn).unwrap(), "{kind} {provision}");
        assert_eq!(row(&conn, "image-gen"), (kind.into(), provision.into(), "[\"mine\"]".into()));
    }
    assert!(!migrate_image_gen_to_npm_pinned(&mem()).unwrap());
}

#[test]
fn the_pin_bump_moves_only_the_exact_stale_npm_pinned_shape_and_never_the_allowlist() {
    let conn = mem();
    put(&conn, "image-gen", "npm-pinned", STALE_IMAGE_GEN);
    assert!(bump_image_gen_pin(&conn).unwrap());
    assert_eq!(row(&conn, "image-gen"), ("npm-pinned".into(), CURRENT_IMAGE_GEN.into(), "[\"mine\"]".into()), "decision b7d6b7f3");
    assert!(!bump_image_gen_pin(&conn).unwrap());

    let cases = [
        (
            "npm-pinned",
            r#"{"kind":"npm-pinned","package":"mcp-imagenate","version":"0.5.0","binRelativeToPackageJson":"dist/index.js","outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#,
        ),
        (
            "npm-pinned",
            r#"{"kind":"npm-pinned","package":"other","version":"0.2.1","binRelativeToPackageJson":"dist/index.js","outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#,
        ),
        (
            "npm-pinned",
            r#"{"kind":"npm-pinned","package":"mcp-imagenate","version":"0.2.1","binRelativeToPackageJson":"bin/x.js","outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#,
        ),
        ("npm-pinned", r#"{"kind":"npm-pinned","package":"mcp-imagenate","version":"0.2.1","binRelativeToPackageJson":"dist/index.js"}"#),
        (
            "npm-pinned",
            r#"{"kind":"bundled","package":"mcp-imagenate","version":"0.2.1","binRelativeToPackageJson":"dist/index.js","outputDirEnvVar":"NANO_BANANA_OUTPUT_DIR"}"#,
        ),
        ("npm-pinned", "[1]"),
        ("bundled", STALE_IMAGE_GEN),
    ];
    for (kind, provision) in cases {
        let conn = mem();
        put(&conn, "image-gen", kind, provision);
        assert!(!bump_image_gen_pin(&conn).unwrap(), "{kind} {provision}");
        assert_eq!(row(&conn, "image-gen"), (kind.into(), provision.into(), "[\"mine\"]".into()));
    }
    assert!(!bump_image_gen_pin(&mem()).unwrap());
}

fn seed_report_shape(report: &crate::seed::SeedReport) -> (Vec<String>, bool, bool, bool) {
    (report.capabilities.clone(), report.migrated_github_capability, report.migrated_image_gen_capability, report.bumped_image_gen_pin)
}

#[tokio::test]
async fn two_boots_in_each_dev_state_seed_the_same_capability_rows_and_the_second_writes_nothing() {
    let mut per_state = Vec::new();
    for dev in [false, true] {
        let (store, home) = booted(if dev { "cap-dev" } else { "cap-nodev" }).await;
        let first = store.seed_boot(dev, "/loom-home".into(), Walks::new()).await.unwrap();
        assert!(first.warnings.is_empty(), "{:?}", first.warnings);
        assert_eq!(
            seed_report_shape(&first),
            (vec!["github".into(), "image-gen".into(), "shadcn".into()], false, false, false),
            "dev={dev}"
        );
        let rows = store.capability_defs_list().await.unwrap();
        assert_eq!(rows.len(), 3);

        store.close().await;
        let store = Store::boot(&home.0).await.unwrap();
        let second = store.seed_boot(dev, "/loom-home".into(), Walks::new()).await.unwrap();
        assert_eq!(seed_report_shape(&second), (Vec::new(), false, false, false), "dev={dev}");
        assert_eq!(store.capability_defs_list().await.unwrap(), rows, "the second boot rewrote nothing, dev={dev}");
        per_state
            .push(rows.into_iter().map(|r| (r.slug, r.kind, r.provision_json, r.tool_allowlist_json, r.description)).collect::<Vec<_>>());
    }
    assert_eq!(per_state[0], per_state[1], "nothing in the catalogue is LOOM_DEV-gated");
}

#[tokio::test]
async fn a_legacy_install_is_migrated_in_one_boot_and_the_next_boot_finds_it_done() {
    let (store, _home) = booted("cap-legacy").await;
    store
        .call(|c| {
            put(c, "github", "bundled", LEGACY_GITHUB);
            put(c, "image-gen", "bundled", LEGACY_IMAGE_GEN);
            Ok(())
        })
        .await
        .unwrap();
    let first = store.seed_boot(false, "/loom-home".into(), Walks::new()).await.unwrap();
    assert_eq!(seed_report_shape(&first), (vec!["shadcn".into()], true, true, false));
    let image = store.capability_def_by_slug("image-gen".into()).await.unwrap().unwrap();
    assert_eq!((image.kind.as_str(), image.provision_json.as_str()), ("npm-pinned", CURRENT_IMAGE_GEN));
    let second = store.seed_boot(false, "/loom-home".into(), Walks::new()).await.unwrap();
    assert_eq!(seed_report_shape(&second), (Vec::new(), false, false, false));
}

#[tokio::test]
async fn a_stale_pin_is_bumped_by_the_boot() {
    let (store, _home) = booted("cap-bump").await;
    store
        .call(|c| {
            put(c, "image-gen", "npm-pinned", STALE_IMAGE_GEN);
            Ok(())
        })
        .await
        .unwrap();
    let report = store.seed_boot(false, "/loom-home".into(), Walks::new()).await.unwrap();
    assert_eq!(seed_report_shape(&report), (vec!["github".into(), "shadcn".into()], false, false, true));
    let image = store.capability_def_by_slug("image-gen".into()).await.unwrap().unwrap();
    assert_eq!(image.provision_json, CURRENT_IMAGE_GEN);
}

#[tokio::test]
async fn a_failing_migration_warns_and_the_later_steps_still_run() {
    let (store, _home) = booted("cap-warn-migrate").await;
    store
        .call(|c| {
            put(c, "github", "bundled", LEGACY_GITHUB);
            c.execute_batch("CREATE TRIGGER no_cap_update BEFORE UPDATE ON capability_defs BEGIN SELECT RAISE(ABORT, 'no'); END;")?;
            Ok(())
        })
        .await
        .unwrap();
    let report = store.seed_boot(false, "/loom-home".into(), Walks::new()).await.unwrap();
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert!(report.warnings[0].starts_with("github capability provisioning migration failed (continuing boot)"));
    assert!(!report.migrated_github_capability);
    assert_eq!(report.capabilities, ["image-gen", "shadcn"], "the seed before it ran");
    assert_eq!(report.setup_home.len(), 3, "the steps after it ran");
}

#[tokio::test]
async fn a_failing_seed_warns_and_the_migrations_and_later_steps_still_run() {
    let (store, _home) = booted("cap-warn-seed").await;
    store
        .call(|c| {
            put(c, "github", "bundled", LEGACY_GITHUB);
            c.execute_batch("CREATE TRIGGER no_cap_insert BEFORE INSERT ON capability_defs BEGIN SELECT RAISE(ABORT, 'no'); END;")?;
            Ok(())
        })
        .await
        .unwrap();
    let report = store.seed_boot(false, "/loom-home".into(), Walks::new()).await.unwrap();
    assert_eq!(report.warnings.len(), 1, "{:?}", report.warnings);
    assert!(report.warnings[0].starts_with("capability catalog seed failed (continuing boot)"));
    assert!(report.capabilities.is_empty());
    assert!(report.migrated_github_capability, "the migrations ran after the failed seed");
    assert_eq!(report.setup_home.len(), 3);
}
