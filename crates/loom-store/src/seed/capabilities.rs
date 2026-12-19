//! The bundled capability catalogue and its three boot migrations. TS: `capabilities/seed.ts` (`bundledCapabilities` 138 to 213,
//! `seedDefaultCapabilities` 226, the three `migrate*` 260, 296 and 335) and `github-binary.ts:32` (`GITHUB_MCP_SERVER_VERSION`).
//!
//! The seed is seed-if-absent by slug: a row that exists, customized or not, is never touched, and a deleted bundled slug comes back
//! (decision 3b0c4aef). Each migration reads one row and rewrites its kind and recipe only when the recipe is EXACTLY the legacy shape; a
//! customized, malformed, absent or already migrated row is left alone, which is what makes every boot safe. None keeps a marker.

use rusqlite::Connection;
use serde_json::Value;

use crate::capability_defs::{self, NewCapabilityDef};
use crate::StoreError;

/// `github-binary.ts:32`.
const GITHUB_MCP_SERVER_VERSION: &str = "1.5.0";
/// `seed.ts:96`. Bumping it is a reviewed act (decision b7d6b7f3).
const MCP_IMAGENATE_VERSION: &str = "0.9.0";
/// `seed.ts:109`: the one pin the archived npx row ever carried. Frozen: the legacy match must keep recognizing it after the live pin moves.
const LEGACY_BUNDLED_MCP_IMAGENATE_VERSION: &str = "0.2.1";
/// `seed.ts:118`: the npm-pinned row's pin before the b7d6b7f3 bump.
const STALE_MCP_IMAGENATE_VERSION: &str = "0.2.1";
/// `seed.ts:135`.
const SHADCN_VERSION: &str = "4.23.0";

const IMAGE_GEN_OUTPUT_DIR_ENV: &str = "NANO_BANANA_OUTPUT_DIR";

/// `JSON.stringify` of the image-gen recipe, keys in the TS order (`seed.ts:166` to `172`, `:307` to `:310`).
fn image_gen_provision() -> String {
    format!(
        r#"{{"kind":"npm-pinned","package":"mcp-imagenate","version":"{MCP_IMAGENATE_VERSION}","binRelativeToPackageJson":"dist/index.js","outputDirEnvVar":"{IMAGE_GEN_OUTPUT_DIR_ENV}"}}"#
    )
}

fn github_provision() -> String {
    format!(r#"{{"kind":"github-binary","version":"{GITHUB_MCP_SERVER_VERSION}"}}"#)
}

/// The shipped definition of every bundled capability, in seed order (`seed.ts:138` to `213`).
pub(crate) fn bundled_capabilities() -> Vec<NewCapabilityDef> {
    vec![
        NewCapabilityDef {
            slug: "github".into(),
            name: "GitHub".into(),
            description: "Inject a per-session GitHub MCP so a bound rig can read and act on issues, pull requests, and repo content via the GitHub API. Needs a bound connection holding a GitHub personal access token — that token's OWN scopes are the containment boundary for the granted tool surface (the allowlist grants the whole read+write mcp__github server; the PAT's scopes are the guard).".into(),
            transport: "stdio".into(),
            kind: "github-binary".into(),
            provision_json: github_provision(),
            tool_allowlist_json: r#"["mcp__github"]"#.into(),
            wants_scratch_dir: false,
            requires_connection: true,
            secret_env_var: Some("GITHUB_PERSONAL_ACCESS_TOKEN".into()),
            pass_env: Vec::new(),
        },
        NewCapabilityDef {
            slug: "image-gen".into(),
            name: "Image Generation (Gemini/Imagen)".into(),
            description: "Inject a per-session Google Gemini/Imagen image-generation MCP so a bound rig (e.g. Web Designer) can generate an image from a text prompt and have it written to disk in the session's own scratch dir — a PNG on disk is then real multimodal input via Claude Code's built-in Read, no extra plumbing needed. Needs a bound connection holding a Gemini API key (Google AI Studio). SPEND-GUARD GAP: Loom's connection rate/spend guard (ConnectionsGuardConfig) covers only the P2 authenticated_request HTTP path, NOT this MCP subprocess path — the MCP calls Google's API directly, outside Loom's own request path entirely. Spend control here rests on opt-in + off-by-default + low-frequency use, plus an OWNER-SET spend cap on the bound key in Google AI Studio/Cloud Console — Loom cannot rate-limit or cap spend on this path itself.".into(),
            transport: "stdio".into(),
            kind: "npm-pinned".into(),
            provision_json: image_gen_provision(),
            tool_allowlist_json: r#"["mcp__image-gen__generate_image"]"#.into(),
            wants_scratch_dir: true,
            requires_connection: true,
            secret_env_var: Some("GEMINI_API_KEY".into()),
            pass_env: Vec::new(),
        },
        NewCapabilityDef {
            slug: "shadcn".into(),
            name: "shadcn/ui components".into(),
            description: "Inject a per-session, read-only shadcn/ui MCP (search/view/list/examples against a component registry) so a bound rig can look up shadcn/ui components before writing UI code. Useful ONLY in a React + Tailwind project — it works against the project's own components.json when present, or the public @shadcn registry otherwise. NETWORK DEPENDENCY: every call fetches from a registry (the one-time install also fetches from npm) — it does not work offline, and it deliberately fetches WITHOUT any proxy configured (no proxy env var reaches this row's child; its own registry client can be made, by a repo-controlled components.json, to forward an env var's value to an attacker-chosen URL, so this row gets nothing beyond the shared launcher's base allowlist). The MCP tools never write to the repo; component CODE enters the repo only when the agent runs the CLI's own `shadcn add` in its own shell (a tool here only ever returns that command, never executes it) — Loom's ordinary worker-branch merge gate is the real backstop for that third-party source landing in the repo.".into(),
            transport: "stdio".into(),
            kind: "npm-pinned".into(),
            provision_json: format!(
                r#"{{"kind":"npm-pinned","package":"shadcn","version":"{SHADCN_VERSION}","binRelativeToPackageJson":"dist/index.js","args":["mcp"]}}"#
            ),
            tool_allowlist_json: r#"["mcp__shadcn"]"#.into(),
            wants_scratch_dir: false,
            requires_connection: false,
            secret_env_var: None,
            pass_env: Vec::new(),
        },
    ]
}

/// Insert every bundled capability whose slug is absent. Returns the slugs added.
pub(super) fn seed_default_capabilities(conn: &Connection) -> Result<Vec<String>, StoreError> {
    let existing: Vec<String> = capability_defs::list(conn)?.into_iter().map(|c| c.slug).collect();
    let mut seeded = Vec::new();
    for bundled in bundled_capabilities() {
        if existing.contains(&bundled.slug) {
            continue;
        }
        seeded.push(bundled.slug.clone());
        capability_defs::create(conn, bundled)?;
    }
    Ok(seeded)
}

fn str_at<'a>(recipe: &'a Value, key: &str) -> Option<&'a str> {
    recipe.get(key).and_then(Value::as_str)
}

/// `args` is exactly these strings, in order.
fn args_are(recipe: &Value, expected: &[&str]) -> bool {
    recipe
        .get("args")
        .and_then(Value::as_array)
        .is_some_and(|args| args.len() == expected.len() && args.iter().zip(expected).all(|(got, want)| got.as_str() == Some(*want)))
}

fn is_legacy_npx_github(recipe: &Value) -> bool {
    str_at(recipe, "kind") == Some("bundled")
        && str_at(recipe, "command") == Some("npx")
        && args_are(recipe, &["-y", "@modelcontextprotocol/server-github"])
}

fn is_legacy_npx_image_gen(recipe: &Value) -> bool {
    str_at(recipe, "kind") == Some("bundled")
        && str_at(recipe, "command") == Some("npx")
        && str_at(recipe, "outputDirEnvVar") == Some(IMAGE_GEN_OUTPUT_DIR_ENV)
        && args_are(recipe, &["-y", &format!("mcp-imagenate@{LEGACY_BUNDLED_MCP_IMAGENATE_VERSION}")])
}

fn is_stale_npm_pinned_image_gen(recipe: &Value) -> bool {
    str_at(recipe, "kind") == Some("npm-pinned")
        && str_at(recipe, "package") == Some("mcp-imagenate")
        && str_at(recipe, "version") == Some(STALE_MCP_IMAGENATE_VERSION)
        && str_at(recipe, "binRelativeToPackageJson") == Some("dist/index.js")
        && str_at(recipe, "outputDirEnvVar") == Some(IMAGE_GEN_OUTPUT_DIR_ENV)
}

/// Rewrite the row at `slug` to `(to_kind, to_provision)` when its kind is `from_kind` and its recipe is JSON that `matches`. True when it wrote.
fn migrate(
    conn: &Connection,
    slug: &str,
    from_kind: &str,
    matches: fn(&Value) -> bool,
    to_kind: &str,
    to_provision: &str,
) -> Result<bool, StoreError> {
    let Some(row) = capability_defs::get_by_slug(conn, slug)? else { return Ok(false) };
    if row.kind != from_kind {
        return Ok(false);
    }
    let Ok(recipe) = serde_json::from_str::<Value>(&row.provision_json) else { return Ok(false) };
    if !matches(&recipe) {
        return Ok(false);
    }
    capability_defs::update_provision(conn, &row.id, to_kind, to_provision)?;
    Ok(true)
}

/// `migrateGithubCapabilityToBinary`: the archived npx package onto the Loom-managed binary.
pub(super) fn migrate_github_to_binary(conn: &Connection) -> Result<bool, StoreError> {
    migrate(conn, "github", "bundled", is_legacy_npx_github, "github-binary", &github_provision())
}

/// `migrateImageGenCapabilityToNpmPinned`: the archived npx package onto the pinned install.
pub(super) fn migrate_image_gen_to_npm_pinned(conn: &Connection) -> Result<bool, StoreError> {
    migrate(conn, "image-gen", "bundled", is_legacy_npx_image_gen, "npm-pinned", &image_gen_provision())
}

/// `migrateImageGenNpmPinnedVersionBump`: the pre-b7d6b7f3 pin onto the current one. It never touches the tool allowlist (decision b7d6b7f3).
pub(super) fn bump_image_gen_pin(conn: &Connection) -> Result<bool, StoreError> {
    migrate(conn, "image-gen", "npm-pinned", is_stale_npm_pinned_image_gen, "npm-pinned", &image_gen_provision())
}

#[cfg(test)]
mod tests;
