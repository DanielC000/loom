//! The boot `--permission-mode` value: the session's real target mode when the CLI takes it directly, so a fresh spawn or a resume does not
//! transit an intermediate mode on its way to the target (decision 51926260).

use crate::modes::{CliPermissionMode, LandedMode};
use loom_contract::enums::PermissionMode;

/// The order Shift+Tab walks from the `acceptEdits` boot mode, as observed (decision f05e4897): never a universal cycle guarantee.
const ACCEPT_EDITS_CYCLE_ORDER: [LandedMode; 4] = [LandedMode::AcceptEdits, LandedMode::Plan, LandedMode::Auto, LandedMode::Default];

/// The mode reached after `cycles` presses from `acceptEdits`. JavaScript arithmetic: the count truncates toward zero, a negative count
/// wraps, and `NaN` or an infinity lands on `acceptEdits`.
pub fn mode_after_cycles_from_accept_edits(cycles: f64) -> LandedMode {
    let wrapped = ((cycles.trunc() % 4.0) + 4.0) % 4.0;
    ACCEPT_EDITS_CYCLE_ORDER.get(wrapped as usize).copied().unwrap_or(LandedMode::AcceptEdits)
}

/// How many Shift+Tab presses from `acceptEdits` land on `target`: the inverse of `mode_after_cycles_from_accept_edits`. A mode the cycle
/// never reaches (`bypassPermissions`, `unknown`) stays at the boot mode, 0 presses.
pub fn cycles_to_reach_from_accept_edits(target: LandedMode) -> usize {
    ACCEPT_EDITS_CYCLE_ORDER.iter().position(|&mode| mode == target).unwrap_or(0)
}

/// An explicit resume target wins; otherwise a positive cycle count derives one; otherwise there is no target and the boot mode stays as
/// configured. The one derivation the boot value, the post-SessionStart convergence and the heal share.
pub fn resolve_mode_target(resume_target: Option<LandedMode>, startup_mode_cycles: Option<f64>) -> Option<LandedMode> {
    resume_target.or_else(|| {
        let cycles = startup_mode_cycles.unwrap_or(0.0);
        (cycles > 0.0).then(|| mode_after_cycles_from_accept_edits(cycles))
    })
}

/// The value passed to `--permission-mode` and written as the settings file's default mode: the target when it boots directly, else the
/// configured mode.
pub fn compute_boot_mode(
    configured: &PermissionMode,
    startup_mode_cycles: Option<f64>,
    resume_target: Option<LandedMode>,
) -> CliPermissionMode {
    resolve_mode_target(resume_target, startup_mode_cycles)
        .and_then(LandedMode::direct_boot_mode)
        .unwrap_or_else(|| CliPermissionMode::from_permission(configured))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn boot(cycles: Option<f64>, resume: Option<LandedMode>) -> CliPermissionMode {
        compute_boot_mode(&PermissionMode::AcceptEdits, cycles, resume)
    }

    #[test]
    fn cycles_walk_accept_edits_plan_auto_default_and_wrap() {
        // host.ts:1852; boot-mode-direct.mjs 39, 62, 66
        let expected = [
            (0.0, LandedMode::AcceptEdits),
            (1.0, LandedMode::Plan),
            (2.0, LandedMode::Auto),
            (3.0, LandedMode::Default),
            (4.0, LandedMode::AcceptEdits),
            (6.0, LandedMode::Auto),
            (1.9, LandedMode::Plan),
            (-1.0, LandedMode::Default),
            (-2.0, LandedMode::Auto),
            (-5.0, LandedMode::Default),
        ];
        for (cycles, mode) in expected {
            assert_eq!(mode_after_cycles_from_accept_edits(cycles), mode, "{cycles}");
        }
    }

    #[test]
    fn a_count_that_is_not_a_finite_number_lands_on_accept_edits() {
        for cycles in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(mode_after_cycles_from_accept_edits(cycles), LandedMode::AcceptEdits, "{cycles}");
        }
    }

    #[test]
    fn two_cycles_boot_directly_at_auto_for_a_fresh_spawn() {
        // boot-mode-direct.mjs 39
        assert_eq!(boot(Some(2.0), None), CliPermissionMode::Auto);
    }

    #[test]
    fn only_a_positive_count_derives_a_target() {
        for cycles in [Some(0.0), Some(-1.0), Some(f64::NAN), None] {
            assert_eq!(resolve_mode_target(None, cycles), None, "{cycles:?}");
        }
        assert_eq!(resolve_mode_target(None, Some(1.0)), Some(LandedMode::Plan));
        assert_eq!(compute_boot_mode(&PermissionMode::Plan, Some(0.0), None), CliPermissionMode::Plan);
    }

    #[test]
    fn one_cycle_boots_directly_at_plan_and_a_negative_count_keeps_the_configured_mode() {
        assert_eq!(boot(Some(1.0), None), CliPermissionMode::Plan);
        assert_eq!(boot(Some(-1.0), None), CliPermissionMode::AcceptEdits);
    }

    #[test]
    fn a_resume_target_boots_directly_and_wins_over_the_cycle_count() {
        // boot-mode-direct.mjs 41, 45
        assert_eq!(boot(None, Some(LandedMode::Auto)), CliPermissionMode::Auto);
        assert_eq!(boot(Some(2.0), Some(LandedMode::Plan)), CliPermissionMode::Plan);
    }

    #[test]
    fn no_cycles_and_no_target_keep_the_configured_mode() {
        // boot-mode-direct.mjs 49, 51, 53, 58
        assert_eq!(boot(Some(0.0), None), CliPermissionMode::AcceptEdits);
        assert_eq!(boot(None, None), CliPermissionMode::AcceptEdits);
        assert_eq!(compute_boot_mode(&PermissionMode::Plan, None, None), CliPermissionMode::Plan);
    }

    #[test]
    fn a_non_positive_or_nan_count_derives_no_target() {
        for cycles in [-1.0, -0.0, f64::NAN] {
            assert_eq!(resolve_mode_target(None, Some(cycles)), None, "{cycles}");
        }
        assert_eq!(resolve_mode_target(None, Some(f64::INFINITY)), Some(LandedMode::AcceptEdits));
    }

    #[test]
    fn a_fraction_below_one_derives_the_accept_edits_target() {
        // `0.5 > 0` is true in JavaScript, `Math.trunc(0.5)` is 0, so the target is acceptEdits and not "no target"
        assert_eq!(resolve_mode_target(None, Some(0.5)), Some(LandedMode::AcceptEdits));
    }

    #[test]
    fn a_target_the_cli_does_not_take_directly_falls_back_to_the_configured_mode() {
        // boot-mode-direct.mjs 66, 68, 70
        assert_eq!(boot(Some(3.0), None), CliPermissionMode::AcceptEdits);
        assert_eq!(boot(None, Some(LandedMode::Default)), CliPermissionMode::AcceptEdits);
        assert_eq!(boot(None, Some(LandedMode::BypassPermissions)), CliPermissionMode::AcceptEdits);
        assert_eq!(boot(None, Some(LandedMode::Unknown)), CliPermissionMode::AcceptEdits);
    }

    #[test]
    fn the_configured_default_alias_falls_back_as_manual() {
        assert_eq!(compute_boot_mode(&PermissionMode::Default, Some(3.0), None), CliPermissionMode::Manual);
        assert_eq!(compute_boot_mode(&PermissionMode::Default, None, None), CliPermissionMode::Manual);
    }

    #[test]
    fn the_boot_mode_agrees_with_the_shared_target_for_every_cycle_count() {
        // boot-mode-direct.mjs 91
        for cycles in [-3.0, -1.0, 0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0] {
            let target = resolve_mode_target(None, Some(cycles));
            let expected = target.and_then(LandedMode::direct_boot_mode).unwrap_or(CliPermissionMode::AcceptEdits);
            assert_eq!(boot(Some(cycles), None), expected, "{cycles}");
        }
    }

    #[test]
    fn the_press_count_inverts_the_cycle_walk() {
        // host.ts:1866
        for (mode, presses) in [(LandedMode::AcceptEdits, 0), (LandedMode::Plan, 1), (LandedMode::Auto, 2), (LandedMode::Default, 3)] {
            assert_eq!(cycles_to_reach_from_accept_edits(mode), presses);
            assert_eq!(mode_after_cycles_from_accept_edits(presses as f64), mode);
        }
        // a mode the cycle never reaches stays at the boot mode
        assert_eq!(cycles_to_reach_from_accept_edits(LandedMode::BypassPermissions), 0);
        assert_eq!(cycles_to_reach_from_accept_edits(LandedMode::Unknown), 0);
    }
}
