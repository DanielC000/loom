Card b23db034, family C of the reference sync (mergedStampSource, parked, hosts, modalHold, drainBlock, seven event kinds).

01-red-before.txt     judgebox, the six scenarios red on c5507fa21 before re-recording.
02-record-goldens.txt judgebox, node judge/run.mjs --update-goldens for those six scenarios (12 goldens).
03-mutants-exact-ids-and-control.txt  judgebox, the outer log of the mutant run of m312, m314, m327, m335, m336 and m4801 to m4806 with their control.
04-mutant-m4807-and-control.txt       judgebox, the outer log of the m4807 run with its control.
05-platform-red-before.txt   judgebox, contract-responses-platform red before re-recording (task-create only), on the merge of rust-port.
06-platform-record.txt       judgebox, --update-goldens for contract-responses-platform (task-create gains the mergedStampSource line only).
07-m4801-platform-and-control.txt  judgebox, the committed tip adbc67761a6d80117daafb3e63dbc75bfe80bf40 (the merge of rust-port plus the platform re-pin): m4801 with its control; the control's filter includes
                      contract-responses-platform, so its green is that scenario green on the re-recorded golden, and m4801 is killed by the platform task-create golden.
m5/   the per-job verdict and provenance files of run 07, same naming as m3.

m3/   the per-job verdict and provenance files of run 03, copied byte for byte from the downloaded ssh-run output, under short names:
      mNNNN.txt is linux-mNNNN-<mutant name>.txt, mNNNN-prov.txt its -provenance.txt, m00 is the control.
m4/   the same for run 04 (m4807 and the control).
      The .json reports and the -logs folders of those jobs are not copied (evidence files are .txt).
      03 ends EXIT=1 because m336 ran as its own job without its paired m335 (m3/m336.txt: "no-op mutant(s) whose paired mutant did not run and get killed ... -> m335"):
      the harness's pairing check (pairBad) fails it, a harness artifact and not a red. The no-op rewrite itself stayed green ("1 no-op rewrite(s) 1 green"). Every other job is OK.
gh-win/   the Windows leg: GitHub run 47408768723, snapshot c24248e94162ceee38b47ef668afc97157795247 of 868ecea3ddf9a7a6c42c32c56f3b44218c5c7bc9,
          12 jobs (control and 11 mutants), all EXIT=0, collected with judge/ci/collect.mjs --snapshot.
          SUMMARY.txt is collect's own. MAP.txt maps each short path (mNNNN/log.txt, prov.txt, mutant.txt) to the original path
          inside the collected folder, with the sha256 of the original; every copy was checked against it.
          This run predates the contract-responses-platform golden and the m4801 filter change: that part is Linux-only, a named gap.
