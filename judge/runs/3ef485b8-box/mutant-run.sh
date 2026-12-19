export RUSTUP_HOME=$HOME/loom-judge/tools/rustup CARGO_HOME=$HOME/loom-judge/tools/cargo PATH=$HOME/loom-judge/tools/cargo/bin:$PATH
cd ~/loom-judge/r-3ef485b8/src
m=$(awk '/MemAvailable/{print $2}' /proc/meminfo); echo MemAvailable=$m; [ "$m" -ge 6815744 ] || { echo RAM-FLOOR; exit 9; }
F=$1; SEDEXPR=$2; shift 2
cp "$F" "$F.orig"
sed -i "$SEDEXPR" "$F"
echo "--- diff"; diff "$F.orig" "$F"
nice cargo test -j 4 "$@" 2>&1 | grep -E "^test .*FAILED|^test result|error(\[|:)|EXIT"
echo "TEST-EXIT=${PIPESTATUS[0]}"
cp "$F.orig" "$F"; rm "$F.orig"; echo restored
