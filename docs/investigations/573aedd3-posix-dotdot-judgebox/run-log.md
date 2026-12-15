# 573aedd3 — LOOM_HOME symlink-`..`: Linux box run (v3, adds tail-`..` and ELOOP refusals)

Box: Linux 6.14, node v22.23.5, non-root user (judgebox; paths/user/host scrubbed). Test: packages/daemon/test/canonical-home-posix-dotdot.mjs at commit f7efe6d4b (the tree tested).
Supersedes run-log-superseded-73f7d582d-before-tail-dotdot.md (v2) and, before it, run-log-superseded-138e159bd-physical-canonicaliser.md (v1, a refuted design).

Variants: `fixed` = the branch tree; `physical` = fixed with bin/lib/canonical-home.mjs replaced by 138e159bd's physical canonicaliser (negative control i); `nocheck` = fixed with nocheck-mutant.patch applied (negative control ii; the patch is committed next to this log, applied on the box after stripping CRs because git archive exports CRLF). Not run: the rest of the daemon suite on Linux.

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
PASS  (4b) ELOOP spelling (<loopA>/../.loom) is REFUSED under a marker
PASS  (4b) ...physicalHomeResolution reports it as null
PASS  (4c) CONTROL: the physical and lexical readings AGREE for the tail-`..` spelling (the blind spot)
PASS  (4c) the tail-`..` spelling is REFUSED under a marker
PASS  (4c) ...with its own message
PASS  (4c) ...by the stop/restart refusal too
PASS  (4c) no marker -> allowed (a human's boot is unchanged)
PASS  (4c) a missing tail WITHOUT `..` is still allowed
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
PASS  (4b) ELOOP spelling (<loopA>/../.loom) is REFUSED under a marker
PASS  (4b) ...physicalHomeResolution reports it as null
PASS  (4c) CONTROL: the physical and lexical readings AGREE for the tail-`..` spelling (the blind spot)
PASS  (4c) the tail-`..` spelling is REFUSED under a marker
PASS  (4c) ...with its own message
PASS  (4c) ...by the stop/restart refusal too
PASS  (4c) no marker -> allowed (a human's boot is unchanged)
PASS  (4c) a missing tail WITHOUT `..` is still allowed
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
FAIL  (4b) ELOOP spelling (<loopA>/../.loom) is REFUSED under a marker
PASS  (4b) ...physicalHomeResolution reports it as null
PASS  (4c) CONTROL: the physical and lexical readings AGREE for the tail-`..` spelling (the blind spot)
FAIL  (4c) the tail-`..` spelling is REFUSED under a marker
FAIL  (4c) ...with its own message
FAIL  (4c) ...by the stop/restart refusal too
PASS  (4c) no marker -> allowed (a human's boot is unchanged)
PASS  (4c) a missing tail WITHOUT `..` is still allowed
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
8 FAILED
exit=1
=== home-lock-contract (fixed): PASS lines
26

Linux 6.14.0-37-generic
v22.23.5
non-root
