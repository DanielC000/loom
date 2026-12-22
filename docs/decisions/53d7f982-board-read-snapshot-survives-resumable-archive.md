# 53d7f982 — a board-read snapshot survives a resumable archive; only retirement purges it

Amends card 15bdb031 (which purged on EVERY `archiveSession`). Cause: every pty exit auto-archives (`archiveOnExit`) and a crash runs the boot backstop's `archiveSession`; both purged `board_read:<sid>:*`, and a later resume un-archives the row but the snapshot was gone, so every resumed Lead's idle nudge read "[loom:board-delta] not computed".

## What changed

- `Db.archiveSession(id, at, { keepBoardRead })`: the RESUMABLE archives pass `keepBoardRead:true` — exit-archive (`SessionService` archive-on-exit), the crash backstop (`snapshotAndArchiveRecovered`), and the two "restore the pre-resume/pre-recycle archive state" re-archives. Every other caller still purges (permanent retirement): failed recycle successors (3 sites + `archiveDeadRecycleSuccessor`), the e2e cleanup route, and the spawn-failure path for a never-archived row.
- `deleteSession` / `deleteProject` / `deleteAgent` purge as before (unchanged).
- Recycle successors (`insertSession` with `recycledFrom`) COPY the predecessor's snapshot(s), same project only (a `platform` successor copies each project it read; any other role copies only its own project's key). The successor's first delta is therefore relative to the predecessor's last read.
- Bounded growth: `Db.sweepStaleBoardReadSnapshots` runs at boot and removes snapshots whose session row is gone or has been archived for over 30 days (so a never-resumed session is reclaimed; one resumed after 30 days gets `computed:false` once).

## Do not

- Do not purge on the exit/crash archive again — it silently disables the idle board-delta for every resumed session.
- Do not copy a snapshot across projects on recycle.
- Do not drop the boot sweep: without it a kept snapshot of a never-resumed session leaks forever.
