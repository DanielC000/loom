//! The two permission-mode vocabularies: the values the CLI accepts as `--permission-mode`, and the modes a footer read can report.

use loom_contract::enums::PermissionMode;

/// The values `claude --permission-mode` accepts (probe-verified against 2.1.246; re-verify against `claude --help` on a newer CLI).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliPermissionMode {
    AcceptEdits,
    Auto,
    BypassPermissions,
    Manual,
    DontAsk,
    Plan,
}

impl CliPermissionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AcceptEdits => "acceptEdits",
            Self::Auto => "auto",
            Self::BypassPermissions => "bypassPermissions",
            Self::Manual => "manual",
            Self::DontAsk => "dontAsk",
            Self::Plan => "plan",
        }
    }

    fn from_literal(literal: &str) -> Option<Self> {
        [Self::AcceptEdits, Self::Auto, Self::BypassPermissions, Self::Manual, Self::DontAsk, Self::Plan]
            .into_iter()
            .find(|mode| mode.as_str() == literal)
    }

    /// Loom's config name `default` is the CLI's `manual`. A stored literal outside the contract's four is kept when the CLI knows it
    /// and otherwise becomes `acceptEdits`, the platform default; TS would hand the CLI the unknown literal, which refuses to boot.
    pub fn from_permission(mode: &PermissionMode) -> Self {
        match mode {
            PermissionMode::Default => Self::Manual,
            PermissionMode::AcceptEdits => Self::AcceptEdits,
            PermissionMode::Plan => Self::Plan,
            PermissionMode::BypassPermissions => Self::BypassPermissions,
            PermissionMode::Other(literal) => Self::from_literal(literal).unwrap_or(Self::AcceptEdits),
        }
    }
}

/// The permission mode a spawned `claude` landed in, as the footer reports it. `Default` is the unlabeled normal mode, `Unknown` means no
/// footer could be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LandedMode {
    AcceptEdits,
    Plan,
    Auto,
    BypassPermissions,
    Default,
    Unknown,
}

impl LandedMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AcceptEdits => "acceptEdits",
            Self::Plan => "plan",
            Self::Auto => "auto",
            Self::BypassPermissions => "bypassPermissions",
            Self::Default => "default",
            Self::Unknown => "unknown",
        }
    }

    /// The modes `--permission-mode` takes directly as a boot value. `Default`, `Unknown` and `BypassPermissions` are not: none is a
    /// confirmed boot value, and the return type keeps a non-CLI mode from being added.
    pub fn direct_boot_mode(self) -> Option<CliPermissionMode> {
        match self {
            Self::AcceptEdits => Some(CliPermissionMode::AcceptEdits),
            Self::Plan => Some(CliPermissionMode::Plan),
            Self::Auto => Some(CliPermissionMode::Auto),
            Self::BypassPermissions | Self::Default | Self::Unknown => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cli_literals_are_the_six_the_cli_accepts() {
        let all = [
            (CliPermissionMode::AcceptEdits, "acceptEdits"),
            (CliPermissionMode::Auto, "auto"),
            (CliPermissionMode::BypassPermissions, "bypassPermissions"),
            (CliPermissionMode::Manual, "manual"),
            (CliPermissionMode::DontAsk, "dontAsk"),
            (CliPermissionMode::Plan, "plan"),
        ];
        for (mode, literal) in all {
            assert_eq!(mode.as_str(), literal);
            assert_eq!(CliPermissionMode::from_literal(literal), Some(mode));
        }
    }

    #[test]
    fn a_config_mode_maps_to_the_cli_mode_and_default_is_manual() {
        // claude-settings.ts:159 `toCliPermissionMode`
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::Default), CliPermissionMode::Manual);
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::AcceptEdits), CliPermissionMode::AcceptEdits);
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::Plan), CliPermissionMode::Plan);
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::BypassPermissions), CliPermissionMode::BypassPermissions);
    }

    #[test]
    fn a_stored_literal_outside_the_contract_is_kept_when_the_cli_knows_it_and_is_accept_edits_otherwise() {
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::Other("auto".into())), CliPermissionMode::Auto);
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::Other("dontAsk".into())), CliPermissionMode::DontAsk);
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::Other("nonsense".into())), CliPermissionMode::AcceptEdits);
        assert_eq!(CliPermissionMode::from_permission(&PermissionMode::Other(String::new())), CliPermissionMode::AcceptEdits);
    }

    #[test]
    fn only_accept_edits_plan_and_auto_boot_directly() {
        // host.ts:1935 DIRECT_BOOT_MODES, decision 016ee373
        assert_eq!(LandedMode::AcceptEdits.direct_boot_mode(), Some(CliPermissionMode::AcceptEdits));
        assert_eq!(LandedMode::Plan.direct_boot_mode(), Some(CliPermissionMode::Plan));
        assert_eq!(LandedMode::Auto.direct_boot_mode(), Some(CliPermissionMode::Auto));
        assert_eq!(LandedMode::BypassPermissions.direct_boot_mode(), None);
        assert_eq!(LandedMode::Default.direct_boot_mode(), None);
        assert_eq!(LandedMode::Unknown.direct_boot_mode(), None);
    }
}
