# b8b9ab8b — sanitize the engine `-n` session-name argument on a `.cmd` claude

On a host whose claude is an npm `.cmd` shim, the cmd.exe argv refusal (`725bd13b`) also covered `-n <name>`, so an agent or project named `R&D` or `50%` could never start a session. Options: (a) sanitize the `-n` argument only, (b) drop `-n` on a `.cmd` bin. Chosen: **(a)** (Lead ruling). `-n` is a cosmetic resume-picker label; keeping it (with refused characters replaced by `_`) preserves it for the common case, and Loom's stored/displayed name is unchanged.

`engineSessionNameArg(name, bin)` (`pty/host.ts`) is applied at the single `createPty` call site and is keyed to `isCmdExeScriptBin(bin)`, the same predicate as the refusal. The replaced set is `" % & | < > ^ ( )` CR LF (a superset of what the stateful scan refuses for a spaced name, kept simple on purpose).

Rust twin: `session_name_gate.rs` (per the card) needs the same sanitizer keyed to its own `.cmd`-bin predicate.

## Do not

- Do not sanitize the stored/displayed name, only the `-n` argument.
- Do not add any behaviour that depends on cmd.exe being present beyond the `isCmdExeScriptBin` predicate: if card `6373e7f8` removes cmd.exe from the claude spawn path, `-n` must pass through untouched.
- Do not loosen the refusal for non-name arguments to make a name pass.
