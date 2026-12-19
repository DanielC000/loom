//! What the skills step is told: which capability-bound skill reaches a session, and which environment the Obsidian flag is read from.

use super::*;

const FRAGMENT: &str = "OBSIDIAN-PREFLIGHT-FRAGMENT-MARK";

fn store_skill(fx: &Fx, name: &str) {
    let dir = fx.loom_home.join("skills").join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), format!("---\nname: {name}\ndescription: probe\n---\nbody\n")).unwrap();
}

fn store_fragment(fx: &Fx) {
    let dir = fx.assets.join("skill-fragments");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("obsidian-preflight.md"), FRAGMENT).unwrap();
}

fn delivered(cwd: &Path, name: &str) -> Option<String> {
    fs::read_to_string(cwd.join(".claude").join("skills").join(name).join("SKILL.md")).ok()
}

fn worktree_cwd(fx: &Fx) -> PathBuf {
    let cwd = fx.scratch.path().join("worktrees").join("wt1");
    fs::create_dir_all(&cwd).unwrap();
    cwd
}

fn autostart(value: &str) -> Vec<(String, String)> {
    vec![("LOOM_OBSIDIAN_AUTOSTART".to_owned(), value.to_owned())]
}

#[test]
fn a_capability_bound_skill_reaches_only_a_granted_session_in_its_own_worktree() {
    let cases: [(&str, bool, &[&str], bool); 3] = [
        ("not granted", true, &[], false),
        ("granted in a directory that is no worktree", false, &["shadcn"], false),
        ("granted in a worktree", true, &["shadcn"], true),
    ];
    for (label, in_worktree, granted, expected) in cases {
        let fx = Fx::new(&format!("skills-bound-{}", label.replace(' ', "-")));
        store_skill(&fx, "loom-shadcn");
        store_skill(&fx, "probe-skill");
        let ctx = ctx(&fx);
        let mut input = input(&fx, "s1");
        input.cwd = if in_worktree { worktree_cwd(&fx) } else { fx.cwd.clone() };
        input.granted_capabilities = granted.iter().map(|g| (*g).to_owned()).collect();
        run(&ctx, input).result.unwrap();
        let cwd = if in_worktree { worktree_cwd(&fx) } else { fx.cwd.clone() };
        assert!(delivered(&cwd, "probe-skill").is_some(), "{label}: the control, an unbound skill, is delivered");
        assert_eq!(delivered(&cwd, "loom-shadcn").is_some(), expected, "{label}");
    }
}

#[test]
fn the_obsidian_fragment_follows_the_sessions_own_env_and_never_the_daemons() {
    let cases: [(&str, &str, &str, bool); 3] = [
        ("the session's flag is 1", "1", "", true),
        ("only the daemon's flag is 1", "", "1", false),
        ("the session's 0 over the daemon's 1", "0", "1", false),
    ];
    for (label, session, daemon, expected) in cases {
        let fx = Fx::new(&format!("skills-obsidian-{}", label.replace([' ', '\''], "-")));
        store_skill(&fx, "loom-pickup");
        store_fragment(&fx);
        let mut raw = raw_ctx(&fx, recorded_pause(0).0);
        if !daemon.is_empty() {
            raw.process_env = autostart(daemon);
        }
        let ctx = Arc::new(raw);
        let mut input = input(&fx, "s1");
        if !session.is_empty() {
            input.session_env = autostart(session);
        }
        run(&ctx, input).result.unwrap();
        let skill = delivered(&fx.cwd, "loom-pickup").unwrap_or_else(|| panic!("{label}: the skill is delivered"));
        assert_eq!(skill.contains(FRAGMENT), expected, "{label}: {skill}");
    }
}
