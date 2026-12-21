# 5f7502a3 step 1: does JS `toLowerCase` equality imply NTFS name equality?

Probe: `probe.mjs` (run `node probe.mjs <scratch> [--cs]`). Raw output: `output-case-insensitive.txt`, `output-case-sensitive.txt`. Host: Windows 11, NTFS. `bounded.ts` caseFold is `p.toLowerCase()` on win32.

| code point | JS fold | NTFS case-insensitive dir (vs fold / ASCII partner) | NTFS case-sensitive dir |
|---|---|---|---|
| U+212A KELVIN SIGN | `k` (ASCII) | DISTINCT from `k` and `K` | DISTINCT |
| U+0130 İ | `i` + U+0307 (not ASCII-only) | DISTINCT | DISTINCT |

Whole-BMP sweep (1177 pairs with equal JS fold): 973 NTFS-same, 204 NTFS-distinct on a case-insensitive dir; 0 same on a case-sensitive dir (case-sensitive dir enabled with `fsutil file setCaseSensitiveInfo`, no admin needed here).

Reverse direction (NTFS same but JS fold differs, ASCII letter vs non-ASCII): none found.

Verdict: YES, there are pairs where JS caseFold says equal but NTFS says distinct, including the ASCII-relevant U+212A vs `K`/`k`, plus 203 others (see output file). The JS fold is therefore coarser than NTFS: it can over-match, never under-match (in the measured BMP set).
