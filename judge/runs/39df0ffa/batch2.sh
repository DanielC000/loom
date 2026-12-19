#!/usr/bin/env bash
# The fix round's baseline and mutant legs of card 39df0ffa as ONE serial batch, every cargo step through judge/ci/box-cargo-leg.sh (via box2.sh / legs2.sh).
#   batch2.sh <40-hex sha> <round>
# Logs: <round>-<leg>.txt in this directory, mutants in mutants/. Refuses to start while the pid in its lock file is a live process; run it from a COPY that
# nothing edits (bash reads a script as it goes). One df reading before every leg; the batch stops when the box has under 40 GB free or the reading is
# unreadable. Mutant legs share ONE mutant-only cargo target.
SHA=${1:?sha}; RND=${2:?round}
L="$LOOM_SCRATCH_DIR/batch.lock"
OUT="$LOOM_SCRATCH_DIR/batch2-$RND.out"
if [ -s "$L" ]; then
  pid=$(cat "$L")
  if powershell -NoProfile -Command "if (Get-Process -Id $pid -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"; then echo "REFUSED: batch already running as pid $pid"; exit 4; fi
fi
cat /proc/$$/winpid > "$L"
cd "$LOOM_WORKTREE" || exit 2
export KH="$LOOM_SCRATCH_DIR/kh"
R=judge/runs/39df0ffa
mkdir -p $R/mutants
df_ok() { log=$1
  bash $R/box2.sh $SHA $RND df $log >/dev/null 2>&1
  avail=$(grep '^# /dev' $log | awk '{print $5}' | tr -d 'G')
  echo "df $log avail=${avail}G" >> "$OUT"
  [ -n "$avail" ] && [ "${avail%.*}" -ge 40 ] || { echo "STOP: df below 40 GB or unreadable ($log)" >> "$OUT"; exit 3; }
}
leg() { name=$1; shift; df_ok $R/df-$RND-$name.txt; bash $R/box2.sh $SHA $RND "$@" >/dev/null 2>&1; echo "done $name" >> "$OUT"; }
df_ok $R/df-$RND-start.txt
bash $R/box2.sh $SHA $RND cleanup-target $R/cleanup-target-$RND.txt >/dev/null 2>&1
leg fmt fmt $R/fmt-$RND.txt
leg clippy clippy $R/clippy-$RND.txt
leg session tests $R/test-loom-session-$RND.txt loom-session
leg store tests $R/test-loom-store-$RND.txt loom-store
leg loom tests $R/test-loom-$RND.txt loom
mut() { id=$1; pkg=$2; shift 2
  df_ok $R/mutants/df-$RND-$id.txt
  PATCH=$R/mutant-patches/$id.patch bash $R/box2.sh $SHA $RND mutant $R/mutants/$RND-$id.txt $id.patch $pkg "$@" >/dev/null 2>&1
  echo "done $id" >> "$OUT"
}
for id in m8385 m8389; do mut $id loom-store session_limits; done
for id in m8369 m8388 m8310 m8311 m8312 m8313 m8315 m8316 m8317 m8321; do mut $id loom rate_limit::tests; done
mut m8386 loom start::tests::parked_hold
for id in m8318 m8319 m8320 m8387; do mut $id loom-session actor::tests; done
echo ALLDONE >> "$OUT"
