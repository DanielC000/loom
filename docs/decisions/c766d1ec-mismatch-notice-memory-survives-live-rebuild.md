# c766d1ec — the exact-repeat mismatch-notice dedupe survives a `Live` rebuild (host-level memory)

`Live.lastMismatchNoticeSignature` (c0323f8a) dies with its `Live`. A worker's `park_me` → park-wake resume rebuilds the `Live` (`submitGeneration` back to 1), so the same park-wake text re-fired an identical `[loom:prompt-mismatch]` notice every cycle.

## What

`PtyHost.mismatchNoticeMemory` (session id → last signature, last suppression record, last-update time) is written whenever the detector records a signature or a suppression, and read (hydrating a signature-less `Live`) right before the exact-repeat match. The match itself is unchanged: the exact `(gen, writtenHash, reportedHash)` triple.

## Why this is sound

`gen` restarting at 1 on resume is exactly why the same tuple recurs, but the hashes carry the content. A genuinely new mismatch has a different written or reported hash, hence a different signature, and is delivered. A different session has a different key and is delivered. Same session, same gen, same both hashes means the same bytes written and the same bytes reported, which is the case c0323f8a already ruled safe to suppress.

## Why in-memory, TTL 4 h, 256 sessions

The re-fire happens on park-wake cycles within a daemon lifetime; nothing found that needs it across a daemon restart, and a DB write would add schema for a diagnostic dedupe. The TTL is measured from the last update (a suppression refreshes it), so a cadence faster than 4 h keeps suppressing; a session quiet for longer than 4 h gets one fresh notice. The size bound evicts the oldest entry.

## Do not

- Do not clear the memory on session exit or `Live` removal; exit-then-resume is the path it exists for.
- Do not loosen the match beyond the exact triple, and do not drop `gen` from it (c0323f8a's proof).
- Do not reset `lastMismatchNoticeSuppressed.count` on rebuild; it accumulates while the same signature keeps repeating.
