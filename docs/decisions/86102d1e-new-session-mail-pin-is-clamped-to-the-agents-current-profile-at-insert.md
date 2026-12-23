# 86102d1e — a new session row's mail pin is clamped to its agent's current profile at insert

Found by the e961fa6c security review; pre-existing since dd0f334b.

## The gap

Narrowing (profile edit, `dd0f334b`; agent rebind, `e961fa6c`) rewrites rows that EXIST. A spawn resolves `mailAccess` from the profile and then awaits (worker spawn: the worktree cut with its dependency install, minutes) before inserting, so an edit or rebind in that window missed the new row, which was written with the old, wider grant. Worker recycle was worse: it carried `mailAccess` from the predecessor's row as read BEFORE its teardown awaits.

## Decision

The agent's current profile is the CEILING of any session's pinned grant. No human path pins a session wider than it: the re-pin route (`repin-grants`) writes the profile's own value, and every other writer copies or intersects.

- `Db.insertSession` replaces a `mailAccess` pin with `intersectMailAccess(pin, current profile)` (the same function the narrowing uses) and writes the result back onto the passed `Session`, so the returned object matches the row. Missing agent, null or dangling profile, or a throwing lookup: no grant. It is synchronous.
- `recycleWorker` also re-reads the predecessor's pin synchronously beside the insert. The clamp alone is not enough there: narrowed then re-widened during the teardown, the stale snapshot is within the profile while the predecessor's row is narrow.

Fork and recycle still CARRY the pin and never re-resolve it from the profile; the intersection can only remove. For a row already within its profile it changes nothing.

## Do not

- Do not move this clamp out to individual spawn paths: a new async path would forget it.
- Do not replace the intersection with the profile's value: that widens a carried pin.
- Do not fall back to the caller's pin when a lookup fails.
- Do not carry `mailAccess` in `recycleWorker` from a row read before an await.
