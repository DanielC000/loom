# 573aedd3 — LOOM_HOME symlink-`..`: Linux box run (v2, lexical identity + agent-session fail-closed check)

Box: Linux 6.14, node v22.23.5, non-root user (judgebox; paths/user/host scrubbed). Test: packages/daemon/test/canonical-home-posix-dotdot.mjs at commit 73f7d582d plus a follow-up edit to its EACCES case (spelling `<mode-000 dir>/child/../.loom`; glibc realpath pops `..` without a syscall, so `<locked>/../.loom` alone does not error).
Supersedes run-log-superseded-138e159bd-physical-canonicaliser.md, which proved the refuted physical canonicaliser (Code Review 9a38dc3d).

Variants: `fixed` = the branch tree; `physical` = fixed with bin/lib/canonical-home.mjs replaced by 138e159bd's physical canonicaliser (negative control i); `nocheck` = fixed with the agent-session ambiguity check disabled in agent-session-home.mjs (negative control ii). Not run: the rest of the daemon suite on Linux.

=== fixed
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) CONTROL: a PHYSICAL canonicaliser would NOT match the daemon's DB dir for the symlink-`..` spelling
PASS  (2) CONTROL: the lexical canonical form of the bypass spelling IS the protected real home
PASS  (2) the bypass spelling is REFUSED under a marker
PASS  (2) ...by the stop/restart refusal too
PASS  (2) ...and the message names the symlink-and-`..` ambiguity
PASS  (2) the human opt-in still bypasses
PASS  (2) no marker -> never refused (a human's own boot is unchanged)
PASS  (3) refused under a marker even though it names no protected home (ambiguous)
PASS  (3) no marker: canonical is the LEXICAL <root>/.loom
PASS  (3) no marker: its home-lock key equals a plain <root>/.loom daemon's
PASS  (3) a plain-home holder is seen through the symlink-`..` spelling (one daemon per real dir)
PASS  (4) ENOTDIR spelling (<file>/../.loom) is REFUSED under a marker
PASS  (4) ...its message says unresolvable
PASS  (4) physicalHomeResolution reports the failure as null
PASS  (4) EACCES spelling (<mode-000 dir>/child/../.loom) is REFUSED under a marker
PASS  (4) ...physicalHomeResolution reports it as null
PASS  (5) plain `..` over real dirs folds (canonical)
PASS  (5) repeated separators, `.` and a trailing separator collapse
PASS  (5) a plain real-home spelling is still REFUSED under a marker
PASS  (5) a plain `..` spelling of a non-protected dir is not refused
PASS  (5) a not-yet-existing tail is not refused
PASS  (5) a plain `..` spelling of the protected home is refused
PASS  (6) symlink-then-`..` resolves physically
PASS  (6) a tail `..` past its own segments pops the RESOLVED base
PASS  (6) ...through a symlinked base (pops the PHYSICAL parent)
PASS  (6) `..` after a missing segment folds inside the tail
PASS  (6) `..` past the root stays the root
PASS  (6) a relative spelling is prefixed with cwd, unfolded
ALL PASS
exit=0
=== physical
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
FAIL  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
FAIL  (1) canonicalLoomHome(.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) CONTROL: a PHYSICAL canonicaliser would NOT match the daemon's DB dir for the symlink-`..` spelling
FAIL  (2) CONTROL: the lexical canonical form of the bypass spelling IS the protected real home
FAIL  (2) the bypass spelling is REFUSED under a marker
FAIL  (2) ...by the stop/restart refusal too
FAIL  (2) ...and the message names the symlink-and-`..` ambiguity
PASS  (2) the human opt-in still bypasses
PASS  (2) no marker -> never refused (a human's own boot is unchanged)
FAIL  (3) refused under a marker even though it names no protected home (ambiguous)
FAIL  (3) no marker: canonical is the LEXICAL <root>/.loom
FAIL  (3) no marker: its home-lock key equals a plain <root>/.loom daemon's
FAIL  (3) a plain-home holder is seen through the symlink-`..` spelling (one daemon per real dir)
PASS  (4) ENOTDIR spelling (<file>/../.loom) is REFUSED under a marker
PASS  (4) ...its message says unresolvable
PASS  (4) physicalHomeResolution reports the failure as null
PASS  (4) EACCES spelling (<mode-000 dir>/child/../.loom) is REFUSED under a marker
PASS  (4) ...physicalHomeResolution reports it as null
PASS  (5) plain `..` over real dirs folds (canonical)
PASS  (5) repeated separators, `.` and a trailing separator collapse
PASS  (5) a plain real-home spelling is still REFUSED under a marker
PASS  (5) a plain `..` spelling of a non-protected dir is not refused
PASS  (5) a not-yet-existing tail is not refused
PASS  (5) a plain `..` spelling of the protected home is refused
PASS  (6) symlink-then-`..` resolves physically
PASS  (6) a tail `..` past its own segments pops the RESOLVED base
PASS  (6) ...through a symlinked base (pops the PHYSICAL parent)
PASS  (6) `..` after a missing segment folds inside the tail
PASS  (6) `..` past the root stays the root
PASS  (6) a relative spelling is prefixed with cwd, unfolded
10 FAILED
exit=1
=== nocheck
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(acct/.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) canonicalLoomHome(.loom) == realpath(dirname(DB_PATH)) the daemon derives
PASS  (1) CONTROL: a PHYSICAL canonicaliser would NOT match the daemon's DB dir for the symlink-`..` spelling
PASS  (2) CONTROL: the lexical canonical form of the bypass spelling IS the protected real home
PASS  (2) the bypass spelling is REFUSED under a marker
PASS  (2) ...by the stop/restart refusal too
FAIL  (2) ...and the message names the symlink-and-`..` ambiguity
PASS  (2) the human opt-in still bypasses
PASS  (2) no marker -> never refused (a human's own boot is unchanged)
FAIL  (3) refused under a marker even though it names no protected home (ambiguous)
PASS  (3) no marker: canonical is the LEXICAL <root>/.loom
PASS  (3) no marker: its home-lock key equals a plain <root>/.loom daemon's
PASS  (3) a plain-home holder is seen through the symlink-`..` spelling (one daemon per real dir)
PASS  (4) ENOTDIR spelling (<file>/../.loom) is REFUSED under a marker
FAIL  (4) ...its message says unresolvable
PASS  (4) physicalHomeResolution reports the failure as null
FAIL  (4) EACCES spelling (<mode-000 dir>/child/../.loom) is REFUSED under a marker
PASS  (4) ...physicalHomeResolution reports it as null
PASS  (5) plain `..` over real dirs folds (canonical)
PASS  (5) repeated separators, `.` and a trailing separator collapse
PASS  (5) a plain real-home spelling is still REFUSED under a marker
PASS  (5) a plain `..` spelling of a non-protected dir is not refused
PASS  (5) a not-yet-existing tail is not refused
PASS  (5) a plain `..` spelling of the protected home is refused
PASS  (6) symlink-then-`..` resolves physically
PASS  (6) a tail `..` past its own segments pops the RESOLVED base
PASS  (6) ...through a symlinked base (pops the PHYSICAL parent)
PASS  (6) `..` after a missing segment folds inside the tail
PASS  (6) `..` past the root stays the root
PASS  (6) a relative spelling is prefixed with cwd, unfolded
4 FAILED
exit=1
=== home-lock-contract (fixed): PASS lines
26

Linux 6.14.0-37-generic
v22.23.5
non-root
