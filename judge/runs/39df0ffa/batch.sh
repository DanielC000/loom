#!/usr/bin/env bash
# The baseline and mutant legs of card 39df0ffa as ONE serial batch.
#   batch.sh <40-hex sha> <round>
# Refuses to start while the pid in its lock file is a live process, and never takes a second copy's place: run it from a COPY that nothing edits while it
# runs (bash reads a script as it goes, so editing the file of a running batch changes what that batch does). One df reading before every leg; the batch
# stops when the box has under 40 GB free or the reading is unreadable. Every mutant leg shares ONE mutant-only cargo target.
SHA=${1:?sha}; RND=${2:?round}
L="$LOOM_SCRATCH_DIR/batch.lock"
OUT="$LOOM_SCRATCH_DIR/batch-$RND.out"
if [ -s "$L" ]; then
  pid=$(cat "$L")
  if powershell -NoProfile -Command "if (Get-Process -Id $pid -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"; then echo "REFUSED: batch already running as pid $pid"; exit 4; fi
fi
cat /proc/$$/winpid > "$L"
cd "$LOOM_WORKTREE" || exit 2
export KH="$LOOM_SCRATCH_DIR/kh"
R=judge/runs/39df0ffa
df_ok() { log=$1
  bash $R/box.sh $SHA $RND df $log >/dev/null 2>&1
  avail=$(grep '^# /dev' $log | awk '{print $5}' | tr -d 'G')
  echo "df $log avail=${avail}G" >> "$OUT"
  [ -n "$avail" ] && [ "${avail%.*}" -ge 40 ] || { echo "STOP: df below 40 GB or unreadable ($log)" >> "$OUT"; exit 3; }
}
df_ok $R/df-$RND-a.txt
# Cargo trusts source mtimes, and an archive stamps every file with the commit time: a target left by an earlier mutated build is taken as fresh. Start from none.
bash $R/box.sh $SHA $RND cleanup-target $R/cleanup-target-$RND.txt >/dev/null 2>&1
bash $R/box.sh $SHA $RND tests $R/test-loom-session-$RND.txt loom-session >/dev/null 2>&1
df_ok $R/df-$RND-b.txt
bash $R/box.sh $SHA $RND tests $R/test-loom-rate-limit-$RND.txt loom rate_limit::tests start::tests::parked_hold resume::tests::parked_hold >/dev/null 2>&1
df_ok $R/df-$RND-c.txt
bash $R/box.sh $SHA $RND tests $R/test-loom-store-$RND.txt loom-store session_limits >/dev/null 2>&1
run() { id=$1; pkg=$2; shift 2
  df_ok $R/mutants/df-$RND-$id.txt
  PATCH=$R/mutant-patches/$id.patch bash $R/box.sh $SHA $RND mutant $R/mutants/$RND-$id.txt $id.patch $pkg "$@" >/dev/null 2>&1
  echo "done $id" >> "$OUT"
}
for id in m8303 m8304 m8305 m8306 m8307 m8314; do run $id loom-store session_limits; done
for id in m8308 m8309; do run $id loom rate_limit::tests::deadline; done
for id in m8310 m8311 m8312 m8313 m8315 m8316 m8317 m8321; do run $id loom rate_limit::tests; done
for id in m8318 m8319 m8320; do run $id loom-session actor::tests; done
echo ALLDONE >> "$OUT"
