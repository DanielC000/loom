//! Mirrors packages/daemon/test/cmd-exe-metachar-preflight.mjs (primary `172b9e9ca`).

use super::*;
use crate::argv::{build_spawn_args, McpConfig, Resume, SpawnArgsRequest};
use crate::cmdline::{preflight_windows_command_line, CommandLineRefused};
use crate::disallow::{disallowed_tools_for_spawn, SpawnDisallowInputs};
use crate::modes::CliPermissionMode;
use loom_contract::enums::SessionRole;

const CMD: &str = r"C:\npm\claude.cmd";

fn s(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| (*a).to_owned()).collect()
}

fn refused(args: &[&str]) -> bool {
    find_cmd_exe_injection(CMD, &s(args)).is_some()
}

fn hit(args: &[&str]) -> CmdExeHit {
    find_cmd_exe_injection(CMD, &s(args)).unwrap_or_else(|| panic!("expected a refusal for {args:?}"))
}

#[test]
fn only_a_cmd_or_bat_program_is_run_by_cmd_exe_in_any_case() {
    for bin in [r"C:\n\claude.cmd", r"C:\n\CLAUDE.CMD", r"C:\n\c.Bat", "x.bat"] {
        assert!(is_cmd_exe_script(bin), "{bin}");
    }
    for bin in [r"C:\n\claude.exe", "claude", r"C:\n\claude.cmd.exe", r"C:\n\cmd"] {
        assert!(!is_cmd_exe_script(bin), "{bin}");
    }
}

#[test]
fn a_clean_argv_passes() {
    assert!(!refused(&["--model", "claude-opus-4-8[1m]", "--strict-mcp-config"]));
}

#[test]
fn each_operator_outside_quotes_is_refused_with_its_class() {
    for op in ['&', '|', '<', '>', '^', '(', ')'] {
        let found = hit(&["--model", &format!("a{op}b")]);
        assert_eq!((found.index, found.class), (2, OPERATOR_CLASS), "{op}");
    }
}

#[test]
fn a_quote_a_percent_and_a_line_break_are_refused_anywhere_in_a_value() {
    assert_eq!(hit(&["--model", "a\"b"]).class, QUOTE_CLASS);
    assert_eq!(hit(&["--model", "a%b"]).class, PERCENT_CLASS);
    assert_eq!(hit(&["--model", "a\nb"]).class, LINE_BREAK_CLASS);
    assert_eq!(hit(&["--model", "a\rb"]).class, LINE_BREAK_CLASS);
    assert!(refused(&["--settings", r"C:\Users\50 %off\s.json"]));
    assert!(refused(&["--settings", r#"C:\Users\a "b\s.json"#]));
    assert!(refused(&["--settings", "C:\\Users\\a b\nc\\s.json"]));
}

#[test]
fn a_bang_is_never_refused_because_delayed_expansion_substitutes_and_never_executes() {
    assert!(!refused(&["--settings", r"C:\Users\Bob!\s.json"]));
    assert!(!refused(&["--model", "a!b"]));
}

#[test]
fn a_spaced_value_keeps_its_operators_inert_and_an_unspaced_one_does_not() {
    assert!(!refused(&["--settings", r"C:\Users\R & D\s.json"]));
    assert!(!refused(&["--settings", r"C:\Users\R ^ D\s.json"]));
    assert!(!refused(&["--settings", r"C:\Users\a | b < c > d\s.json"]));
    assert!(!refused(&["--settings", r"C:\Program Files (x86)\loom\s.json"]));
    assert!(refused(&["--settings", r"C:\Users\R&D\s.json"]));
    assert!(refused(&["--settings", r"C:\Users\a(b)\s.json"]));
    for op in ["^", "|", "<", ">"] {
        assert!(refused(&["--settings", &format!(r"C:\Users\a{op}b\s.json")]), "{op}");
    }
}

#[test]
fn a_spaced_path_holding_a_percent_or_a_quote_is_still_refused() {
    assert!(refused(&["--settings", r"C:\Users\50%off\s.json"]));
    assert!(refused(&["--settings", r#"C:\Users\a "b\s.json"#]));
}

#[test]
fn an_empty_argument_does_not_unbalance_the_quote_state() {
    assert!(refused(&["--x", "", "a&b"]));
    assert!(!refused(&["--x", "", "a b"]));
}

#[test]
fn the_quote_state_carries_across_arguments() {
    assert!(!refused(&["--a", "x & y", "--b", "p q"]));
    assert!(refused(&["--a", "x & y", "--b", "x&y"]));
    assert!(!refused(&["--a", "x y", "--b", "p & q"]));
    assert!(refused(&["--a", "x y", "--b", "p&q"]));
    assert!(refused(&["--a", "say \"hi", "b c"]));
}

#[test]
fn a_pnpm_shaped_payload_is_refused_as_the_last_argument_and_passes_when_spaced() {
    assert!(refused(&["--strict-mcp-config", "--mcp-config", r"C:\m.json", "x),else,(echo.INJECTED)"]));
    assert!(!refused(&["--mcp-config", "x ), else, (echo INJECTED)"]));
    assert!(refused(&["--model", "x)y"]) && refused(&["--model", ")"]));
    assert!(refused(&["--model", "x(y"]) && refused(&["--model", "("]));
}

#[test]
fn a_spaced_program_path_does_not_disturb_the_scan() {
    let bin = r"C:\Program Files\nodejs\claude.cmd";
    let scan = |args: &[&str]| find_cmd_exe_injection(bin, &s(args));
    assert_eq!(scan(&["--model", "opus", "--settings", r"C:\a b\s.json"]), None);
    assert!(scan(&["--model", "x&y"]).is_some());
    assert_eq!(scan(&["--settings", r"C:\R & D\s.json"]), None);
    assert!(scan(&["--model", "x)y"]).is_some());
}

#[test]
fn a_program_path_with_an_operator_is_never_scanned() {
    assert_eq!(find_cmd_exe_injection(r"C:\R&D\claude.cmd", &s(&["--model", "opus"])), None);
    assert_eq!(find_cmd_exe_injection(r"C:\R&D\claude.cmd", &[]), None);
}

#[test]
fn the_first_argument_is_number_one() {
    let first = find_cmd_exe_injection(CMD, &s(&["a&b"])).unwrap();
    assert_eq!((first.index, first.flag), (1, None));
}

#[test]
fn a_value_taking_flag_directly_before_the_argument_is_named() {
    let found = hit(&["--model", "secretvalue&x"]);
    assert_eq!((found.index, found.flag), (2, Some("--model")));
    for flag in VALUE_FLAGS {
        assert_eq!(hit(&[flag, "a&b"]).flag, Some(flag), "{flag}");
    }
}

#[test]
fn a_later_variadic_value_a_boolean_flag_and_an_unknown_token_name_no_flag() {
    let later = hit(&["--disallowedTools", "A", "b&c"]);
    assert_eq!((later.index, later.flag), (3, None));
    assert_eq!(hit(&["--strict-mcp-config", "a&b"]).flag, None);
    assert_eq!(hit(&["--fork-session", "a&b"]).flag, None);
    assert_eq!(hit(&["--unknown-flag", "a&b"]).flag, None);
    assert_eq!(hit(&["--model", "opus", "a%b"]).flag, None);
}

#[test]
fn the_hit_carries_no_argument_text_and_the_message_never_echoes_a_value() {
    let args = s(&["--model", "secretvalue&calc"]);
    let refusal = preflight_windows_command_line(CMD, &args).unwrap_err();
    let message = refusal.to_string();
    assert!(message.contains("argument #2 (the value of --model)"), "{message}");
    assert!(message.contains(OPERATOR_CLASS) && message.contains("claude.exe"), "{message}");
    assert!(!message.contains("secretvalue") && !message.contains("calc"), "{message}");
    assert!(!message.to_lowercase().contains("profile"), "{message}");
}

#[test]
fn a_real_argv_with_a_hostile_model_is_refused_on_a_cmd_and_not_on_an_exe() {
    let request = |model| SpawnArgsRequest {
        resume: None,
        settings_path: r"C:\Users\Bob\s.json",
        mode: CliPermissionMode::Auto,
        mcp: McpConfig::File(r"C:\Users\Bob\m.json"),
        model,
        disallowed_tools: &["AskUserQuestion"],
        session_name: Some("proj-agent"),
    };
    let clean = build_spawn_args(&request(Some("claude-opus-4-8[1m]")));
    assert_eq!(preflight_windows_command_line(CMD, &clean), Ok(()));
    let evil = build_spawn_args(&request(Some("x&calc")));
    assert!(matches!(preflight_windows_command_line(CMD, &evil), Err(CommandLineRefused::CmdExe(_))));
    assert_eq!(preflight_windows_command_line(r"C:\bin\claude.exe", &evil), Ok(()));
}

/// The real argv a legitimate spawn carries must pass on a `.cmd` (every npm-global claude install): every role, restricted or not, every
/// resume shape, every permission mode, a plain and a spaced `-n` name, built by the real argv builder from the real disallow list.
#[test]
fn a_real_argv_for_every_role_and_spawn_shape_is_not_refused_on_a_cmd() {
    let roles = ["worker", "manager", "platform", "setup", "auditor", "workspace-auditor", "assistant", "run"];
    let roles: Vec<Option<SessionRole>> = std::iter::once(None).chain(roles.iter().map(|r| Some(SessionRole::from(*r)))).collect();
    let image_gen = ["image-gen".to_owned()];
    let uuid = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
    let fork_id = "11111111-2222-4333-8444-555555555555";
    let resumes = [
        None,
        Some(Resume::Same(uuid)),
        Some(Resume::Fork { from: uuid, new_session_id: Some(fork_id) }),
        Some(Resume::Fork { from: uuid, new_session_id: None }),
    ];
    let modes = [
        CliPermissionMode::AcceptEdits,
        CliPermissionMode::Auto,
        CliPermissionMode::BypassPermissions,
        CliPermissionMode::Manual,
        CliPermissionMode::DontAsk,
        CliPermissionMode::Plan,
    ];
    let mut built = 0;
    for role in &roles {
        for restricted_tools in [false, true] {
            let inputs = SpawnDisallowInputs {
                restricted_tools,
                codescape_mounted: true,
                playwright_mounted: true,
                image_gen_mount_keys: &image_gen,
            };
            let disallowed = disallowed_tools_for_spawn(role.as_ref(), &inputs);
            let tools: Vec<&str> = disallowed.iter().map(String::as_str).collect();
            for resume in resumes {
                for mode in modes {
                    for name in ["loom-proj-dev-fix-bug", "my spaced session"] {
                        let args = build_spawn_args(&SpawnArgsRequest {
                            resume,
                            settings_path: r"C:\Users\x\.loom\settings\s.json",
                            mode,
                            mcp: McpConfig::File(r"C:\Users\x\.loom\mcp\s.json"),
                            model: Some("claude-opus-4-8[1m]"),
                            disallowed_tools: &tools,
                            session_name: Some(name),
                        });
                        built += 1;
                        assert_eq!(
                            preflight_windows_command_line(CMD, &args),
                            Ok(()),
                            "{role:?} restricted={restricted_tools} {resume:?} {mode:?} {name}"
                        );
                    }
                }
            }
        }
    }
    assert_eq!(built, 9 * 2 * 4 * 6 * 2);
}

#[test]
fn the_fixed_system_prompt_carries_no_cmd_metacharacter() {
    let prompt = crate::argv::LOOM_PASTED_CONTENT_SYSTEM_PROMPT;
    assert!(!prompt.contains(['&', '|', '<', '>', '^', '%', '!', '"', '\r', '\n']));
}

#[test]
fn the_inline_mcp_config_json_is_refused_on_a_cmd_and_fine_on_an_exe() {
    let servers = serde_json::json!({});
    let args = build_spawn_args(&SpawnArgsRequest {
        resume: None,
        settings_path: r"C:\s.json",
        mode: CliPermissionMode::Auto,
        mcp: McpConfig::Inline(&servers),
        model: None,
        disallowed_tools: &[],
        session_name: None,
    });
    assert!(matches!(preflight_windows_command_line(CMD, &args), Err(CommandLineRefused::CmdExe(_))));
    assert_eq!(preflight_windows_command_line(r"C:\bin\claude.exe", &args), Ok(()));
}

#[test]
fn the_nul_check_runs_before_the_cmd_exe_scan_and_the_scan_before_the_length_check() {
    let nul_and_amp = s(&["--model", "a&b", "c\u{0}d"]);
    assert_eq!(preflight_windows_command_line(CMD, &nul_and_amp), Err(CommandLineRefused::NulInArgument { index: 2 }));
    let amp_and_long = s(&["--model", "a&b", &"x".repeat(40_000)]);
    assert!(matches!(preflight_windows_command_line(CMD, &amp_and_long), Err(CommandLineRefused::CmdExe(_))));
    let long_only = s(&["--model", &"x".repeat(40_000)]);
    assert!(matches!(preflight_windows_command_line(CMD, &long_only), Err(CommandLineRefused::TooLong(_))));
}

#[test]
fn an_exe_or_an_extensionless_program_is_never_refused_for_cmd_exe_text() {
    let args = s(&["--model", "x&y|z^(w)"]);
    assert_eq!(preflight_windows_command_line(r"C:\bin\claude.exe", &args), Ok(()));
    assert_eq!(preflight_windows_command_line("claude", &args), Ok(()));
}

/// Pins that the scan reads the line `loom_pty::windows_command_line` composes. It never reaches `windows.rs` `create`: that the spawned line is
/// this line rests on `crates/loom-pty/src/windows.rs:276`, which calls the same `windows_command_line(program, &spec.args)`.
#[test]
fn the_scan_reads_the_line_windows_command_line_composes() {
    let args = s(&["--settings", r"C:\Users\R & D\s.json", "--model", "a&b"]);
    let line = loom_pty::windows_command_line(CMD, &args);
    assert_eq!(line, r#"C:\npm\claude.cmd --settings "C:\Users\R & D\s.json" --model a&b"#);
    let found = find_cmd_exe_injection(CMD, &args).unwrap();
    assert_eq!((found.index, found.flag), (4, Some("--model")));
}
