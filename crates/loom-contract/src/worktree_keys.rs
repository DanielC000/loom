//! The two name shapes the worktree axis reserves, so a repo-registry key can never collide with one (TS: `TASK_KEY_SHAPE_RE`
//! worktrees.ts 462 and `STALE_ASIDE_SUFFIX_RE` worktrees.ts 2398). The worktree step reuses these, never a second copy.

/// `^[0-9a-f]{12}$` (case-insensitive): the shape of a task worktree directory name.
pub fn is_task_key_shape(key: &str) -> bool {
    key.len() == 12 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `\.stale-\d+$`: the suffix a renamed-aside stale worktree leftover carries.
pub fn has_stale_aside_suffix(key: &str) -> bool {
    key.rfind(".stale-").is_some_and(|at| {
        let digits = &key[at + ".stale-".len()..];
        !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_key_is_exactly_twelve_hex_digits_of_either_case() {
        assert!(is_task_key_shape("0123456789ab"));
        assert!(is_task_key_shape("0123456789AB"));
        assert!(!is_task_key_shape("0123456789a"));
        assert!(!is_task_key_shape("0123456789abc"));
        assert!(!is_task_key_shape("0123456789ag"));
    }

    #[test]
    fn the_stale_suffix_needs_digits_at_the_very_end() {
        assert!(has_stale_aside_suffix("repo.stale-1700000000"));
        assert!(has_stale_aside_suffix("a.stale-1.stale-2"));
        assert!(!has_stale_aside_suffix("repo.stale-"));
        assert!(!has_stale_aside_suffix("repo.stale-12x"));
        assert!(!has_stale_aside_suffix("repo.stale-12 "));
        assert!(!has_stale_aside_suffix("repo.stale-１２"));
        assert!(!has_stale_aside_suffix("repo"));
    }
}
