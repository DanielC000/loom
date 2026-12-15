# 573aedd3 — POSIX physical '..' canonicaliser: Linux box run

Box: Linux 6.14, node v22.23.5 (judgebox; paths/user/host scrubbed). Test: packages/daemon/test/canonical-home-posix-dotdot.mjs.
'fixed' = commit 138e159bd's tree; 'prefix' = the same tree with bin/lib/canonical-home.mjs from its parent (negative control). Not run: the rest of the daemon suite (non-Windows).

=== fixed
PASS  (1) CONTROL: the lexical fold names a DIFFERENT dir than the kernel does
PASS  (1) symlink-then-`..` canonicalises to the PHYSICAL dir
PASS  (1) ...with an existing leaf too
PASS  (1) the real-home refusal now fires for the symlink-`..` spelling
PASS  (1) NEGATIVE CONTROL: a lexical canonicaliser misses that spelling
PASS  (1) the stamp (LOOM_DAEMON_HOME) is compared the same way
PASS  (2) plain `..` over real dirs folds
PASS  (2) `..` landing on an existing dir
PASS  (2) repeated separators, `.` and a trailing separator collapse
PASS  (2) `..` past the root stays the root
PASS  (3) missing tail kept under the real ancestor
PASS  (3) missing tail under a symlinked ancestor
PASS  (3) `..` after a missing segment folds inside the tail
PASS  (3) tail `..` count exceeding its segments pops the resolved base
PASS  (3) ...through a symlinked base too (pops the PHYSICAL parent)
PASS  (3) symlink-`..` with a missing leaf
PASS  (4) a relative symlink-`..` spelling canonicalises physically
PASS  (5) both spellings key ONE endpoint
PASS  (5) ...and a lexical key would have split them
PASS  (5) a holder on one spelling is seen through the other
PASS  (5) a second claim under the other spelling is refused
ALL PASS
exit=0
=== prefix
PASS  (1) CONTROL: the lexical fold names a DIFFERENT dir than the kernel does
FAIL  (1) symlink-then-`..` canonicalises to the PHYSICAL dir
FAIL  (1) ...with an existing leaf too
FAIL  (1) the real-home refusal now fires for the symlink-`..` spelling
PASS  (1) NEGATIVE CONTROL: a lexical canonicaliser misses that spelling
FAIL  (1) the stamp (LOOM_DAEMON_HOME) is compared the same way
PASS  (2) plain `..` over real dirs folds
PASS  (2) `..` landing on an existing dir
PASS  (2) repeated separators, `.` and a trailing separator collapse
PASS  (2) `..` past the root stays the root
PASS  (3) missing tail kept under the real ancestor
PASS  (3) missing tail under a symlinked ancestor
PASS  (3) `..` after a missing segment folds inside the tail
PASS  (3) tail `..` count exceeding its segments pops the resolved base
FAIL  (3) ...through a symlinked base too (pops the PHYSICAL parent)
FAIL  (3) symlink-`..` with a missing leaf
FAIL  (4) a relative symlink-`..` spelling canonicalises physically
FAIL  (5) both spellings key ONE endpoint
PASS  (5) ...and a lexical key would have split them
FAIL  (5) a holder on one spelling is seen through the other
FAIL  (5) a second claim under the other spelling is refused
10 FAILED
exit=1

=== home-lock-contract.mjs on the fixed tree (26 PASS lines, 0 FAIL)
26
ex=0
ALL PASS

Linux 6.14.0-37-generic
v22.23.5
