use std::path::Path;

fn slashed(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

/// Per-session `--settings` file. Hooks run this same binary (`hook <events-file>`), which appends the
/// hook payload to the events file the host polls.
pub fn write_session_settings(
    dir: &Path,
    exe: &Path,
    events: &Path,
    mode: &str,
) -> std::io::Result<std::path::PathBuf> {
    let cmd = format!("\"{}\" hook \"{}\"", slashed(exe), slashed(events));
    let hook = serde_json::json!([{ "hooks": [{ "type": "command", "command": cmd }] }]);
    let settings = serde_json::json!({
        "hooks": { "SessionStart": hook, "UserPromptSubmit": hook, "Stop": hook },
        "permissions": { "defaultMode": mode, "allow": [], "deny": [] },
        "includeCoAuthoredBy": false,
        "env": {
            "CLAUDE_CODE_RESUME_THRESHOLD_MINUTES": "52560000",
            "CLAUDE_CODE_RESUME_TOKEN_THRESHOLD": "999999999"
        },
        "skipAutoPermissionPrompt": true,
        "skillOverrides": { "auto-mode-setup": "off" }
    });
    let file = dir.join("settings.json");
    std::fs::write(&file, serde_json::to_vec_pretty(&settings)?)?;
    Ok(file)
}

/// Appends stdin to the events file as one JSON line (the hook entry point).
pub fn relay_hook(events: &Path) -> std::io::Result<()> {
    use std::io::{Read, Write};
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let line = match serde_json::from_str::<serde_json::Value>(&input) {
        Ok(v) => v.to_string(),
        Err(_) => serde_json::json!({ "raw": input }).to_string(),
    };
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(events)?;
    writeln!(f, "{line}")
}
