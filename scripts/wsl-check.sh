#!/usr/bin/env bash
# Prints Linux toolchain versions; exits non-zero if any is missing or if pnpm is the Windows one.
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
want_pnpm=$(sed -n 's/.*"packageManager": *"pnpm@\([^"]*\)".*/\1/p' "$(dirname "$0")/../package.json")
fail=0
check() {
  local name=$1; shift
  if out=$("$@" 2>&1 | head -n1) && [ -n "$out" ]; then printf '%-8s %s\n' "$name" "$out"; else printf '%-8s MISSING\n' "$name"; fail=1; fi
}
check node node -v
check git git --version
check cc cc --version
check make make --version
check python3 python3 --version
check rustc rustc -V
check cargo cargo -V
check clippy cargo clippy -V
check rustfmt rustfmt -V
check pnpm pnpm -v
check claude claude --version
case "$(command -v pnpm)" in /mnt/*) echo "pnpm resolves to the Windows pnpm: $(command -v pnpm)"; fail=1;; esac
[ "$(pnpm -v 2>/dev/null)" = "$want_pnpm" ] || { echo "pnpm version != packageManager $want_pnpm"; fail=1; }
exit $fail
