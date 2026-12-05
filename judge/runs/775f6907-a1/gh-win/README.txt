Windows evidence for card 775f6907, family A.
Run: GitHub Actions run 47405682784 of repository DanielC000/loom, 11 mutant jobs (control green, 10 of 10 mutants killed, rule-3 confirmed).
Source tip: d2a2d3d7813c84591e5bdbe1bb2d8924403478ed (tree 03358147f37c539ee736651e638c550cee291903).
Snapshot: 75057086587f883943b04680c64d92ba3eda3dc9 (tree 08c9c5c679e725df45aadc75dd7ba90bbc60e9d6).
Collected with: node judge/ci/collect.mjs <download dir> <collected dir> --snapshot 75057086587f883943b04680c64d92ba3eda3dc9
SUMMARY.txt here is collect's own SUMMARY.txt, byte for byte.

Every other file is a byte-for-byte copy (checked with cmp) of collect's output, renamed so that each path stays under 200 characters.
In this folder, m<number>/ holds one job. With <job> = the job's name in the table below, collect's original paths (relative to its output folder) are:
  m<number>/windows.txt     = judge-windows-<job>/windows-<job>.txt
  m<number>/provenance.txt  = judge-windows-<job>/windows-<job>-provenance.txt
  m<number>/report.json     = judge-windows-<job>/windows-<job>-report.json
  m<number>/mutant-log.txt  = judge-windows-<job>/windows-<job>-logs/mutant-<job>.txt
(For the control the job is m00-control-identity.)

Folder -> job:
  m00   m00-control-identity
  m1435 m1435-checkout-switches-to-a-branch-with-no-trust-record
  m1436 m1436-checkout-ignores-an-unresolved-mainline-alert
  m2241 m2241-watermark-reset-keeps-the-alert-marker
  m2242 m2242-watermark-reset-never-adopts-the-live-head
  m2243 m2243-watermark-reset-raw-excerpt-unbounded
  m2254 m2254-watermark-reset-adopts-a-sha-that-is-not-the-live-head
  m4775 m4775-watermark-reset-accepts-a-displayed-head-that-is-not-the-live-one
  m4776 m4776-watermark-reset-accepts-half-a-displayed-head
  m4777 m4777-watermark-reset-adopt-leaves-the-watermark-purged
  m4778 m4778-watermark-reset-response-omits-the-adopted-head

Scope: this run covers commit d2a2d3d78. The trust check added to the (I) refusal block of rest-mainline-watermark-reset-clears-audits-and-adopts-the-live-head in the following commit has Linux evidence only (named gap).
