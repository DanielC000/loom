//! The boot seeders: the bundled profiles, the reserved setup and platform homes and their agents. TS: `profiles/seed.ts`, `setup/seed.ts`,
//! `platform/seed.ts` and the call order at `index.ts` 246 to 407.
//!
//! Every seeder is seed-if-absent and idempotent: a second boot writes nothing, and a row a human edited, renamed or archived is never
//! overwritten. `dev` is `LOOM_DEV` and is a parameter, so a test pins both states without the process environment.
//!
//! The capability catalogue and its three migrations sit between the base snapshots and the setup-home rename, as in `index.ts` 256 to 293. The npm-pinned prewarm
//! after them (294 to 304) is not here: it needs a host process, card 1c41f979.
//!
//! Also here (card 03baf4ff): the credential-grant fan-out notice card and the boot step of `retireOperatorRole`. Card 02a608a9: the upgrade of an
//! existing pristine non-dev install's operator to the Platform Lead, with its one-time offer card.

mod capabilities;
pub(crate) mod homes;
mod lead_upgrade;
mod notice;
mod platform;
mod profiles;
mod retire;
pub(crate) mod setup;

pub use lead_upgrade::LeadUpgrade;
pub use retire::RetireOperatorResult;

use crate::commondir::Walks;
use crate::{Store, StoreError};

/// What one boot seed did, for the boot log. A best-effort step that failed (the TS wraps those in try/catch and boots on) adds a warning.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SeedReport {
    pub profiles: Vec<String>,
    pub profile_bases: Vec<String>,
    pub capabilities: Vec<String>,
    pub migrated_github_capability: bool,
    pub migrated_image_gen_capability: bool,
    pub bumped_image_gen_pin: bool,
    pub renamed_setup_home: Option<String>,
    pub setup_home: Vec<String>,
    pub renamed_setup_agent: Option<String>,
    pub lead_upgrade: LeadUpgrade,
    pub credential_grant_notice_filed: bool,
    pub auditor_agent: Option<String>,
    pub companion_agent: Option<String>,
    pub retired_operator: RetireOperatorResult,
    pub refreshed_setup_prompts: Vec<String>,
    pub platform_home: Vec<String>,
    pub migrated_platform_prompts: usize,
    pub refreshed_platform_prompts: Vec<String>,
    pub warnings: Vec<String>,
}

fn best_effort<T: Default>(warnings: &mut Vec<String>, what: &str, run: impl FnOnce() -> Result<T, StoreError>) -> T {
    run().unwrap_or_else(|e| {
        warnings.push(format!("{what} failed (continuing boot): {e}"));
        T::default()
    })
}

impl Store {
    /// All the seeders in the order `index.ts` runs them. `home` is `LOOM_HOME`, the folder both reserved homes bind, and `walks` holds the pin walk of it. A seeder the TS does not
    /// guard fails the boot with its error; one the TS wraps in try/catch warns instead.
    pub async fn seed_boot(&self, dev: bool, home: String, walks: Walks) -> Result<SeedReport, StoreError> {
        self.call(move |conn| {
            let mut warnings = Vec::new();
            let profiles = profiles::seed_default_profiles(conn, dev)?;
            let profile_bases = profiles::seed_profile_base_snapshots(conn)?;
            let capabilities = best_effort(&mut warnings, "capability catalog seed", || capabilities::seed_default_capabilities(conn));
            let migrated_github_capability =
                best_effort(&mut warnings, "github capability provisioning migration", || capabilities::migrate_github_to_binary(conn));
            let migrated_image_gen_capability = best_effort(&mut warnings, "image-gen capability provisioning migration", || {
                capabilities::migrate_image_gen_to_npm_pinned(conn)
            });
            let bumped_image_gen_pin =
                best_effort(&mut warnings, "image-gen npm-pinned version bump migration", || capabilities::bump_image_gen_pin(conn));
            let renamed_setup_home = best_effort(&mut warnings, "setup-home rename", || setup::rename_legacy_home(conn));
            let setup_home = setup::seed_setup_home(conn, dev, &home, &walks)?;
            let renamed_setup_agent = setup::rename_legacy_agent(conn)?;
            let lead_upgrade =
                best_effort(&mut warnings, "setup-home Lead upgrade migration", || lead_upgrade::migrate_setup_home_to_lead(conn, dev));
            let credential_grant_notice_filed =
                best_effort(&mut warnings, "credential-grant fan-out notice", || notice::file_credential_grant_notice_once(conn));
            let auditor_agent = setup::seed_auditor_agent(conn)?;
            let companion_agent = setup::seed_companion_agent(conn)?;
            let retired_operator = best_effort(&mut warnings, "retireOperatorRole", || retire::retire_operator_role(conn));
            let refreshed_setup_prompts = best_effort(&mut warnings, "setup-home prompt refresh", || setup::refresh_prompts_pristine(conn));
            let platform_home = platform::seed_platform_home(conn, dev, &home, &walks)?;
            let migrated_platform_prompts = best_effort(&mut warnings, "platform-prompt migration", || platform::migrate_prompts(conn));
            let refreshed_platform_prompts =
                best_effort(&mut warnings, "platform prompt refresh", || platform::refresh_prompts_pristine(conn));
            Ok(SeedReport {
                profiles,
                profile_bases,
                capabilities,
                migrated_github_capability,
                migrated_image_gen_capability,
                bumped_image_gen_pin,
                renamed_setup_home,
                setup_home,
                renamed_setup_agent,
                lead_upgrade,
                credential_grant_notice_filed,
                auditor_agent,
                companion_agent,
                retired_operator,
                refreshed_setup_prompts,
                platform_home,
                migrated_platform_prompts,
                refreshed_platform_prompts,
                warnings,
            })
        })
        .await
    }
}

#[cfg(test)]
mod tests;
