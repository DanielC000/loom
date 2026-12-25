# bc4c1e59 — transcript usage is booked against a durable cursor per transcript

The sampler used to subtract "what it last saw" (memory), and after a restart or a resume the sum of a row's stored samples, snapshotted once per process. An exit followed by a resume in one daemon process booked the whole transcript again (true 21, booked 42). The same baseline double-booked or dropped usage after a rotation, a fork, the retention prune and a truncation.

## The rule

`usage_cursors` holds, per engine transcript, the cumulative totals already booked. A sample is `current - cursor`, and the sample row and the new cursor are written in one transaction. Nothing about "already booked" lives in memory, and the retention prune never touches a cursor. A transcript named by two rows is booked once; growth goes to the row that observes it.

`not_before`, fixed when the cursor is created, is the later of the row's `createdAt` and one millisecond after the newest usage line counted under any other transcript of the same row (never later than the time of that read, so that a line stamped in the future cannot shut a transcript out). Older usage lines are copied history and are not counted. A line without a time counts. A message's later line is skipped with its first.

A total below the cursor in any field books nothing and lowers the cursor. It is logged once (session id, the two totals), so that we learn whether it happens. A transcript that cannot be read moves nothing.

## Assumptions nobody has checked against a real program

- **Transcripts are append-only.** If one is rewritten shorter, usage appended between that and the next sample is lost. If one is ever read half rewritten, the cursor comes down and the difference is booked twice.
- **A fork, or a rotation, that copies history keeps the original time of each copied line.** If the program stamps copies afresh, they are booked again. Nothing is lost in that case.

## The upgrade (once, marker `usage_cursors_seeded_v1`)

It runs at boot (`UsageSampler.start`); every sample repeats the check and books nothing while it fails. It holds the event loop once: 4.9 s with 20,000 sessions and 2 million samples (one run, review of this card).

Each row's current transcript is seeded with the sum of the stored samples of the rows naming it. A row created before the retention cutoff is seeded with nothing booked and `not_before` = the time of the upgrade: its history may be pruned, so only lines stamped from then on count, however much later the session is resumed. Its cursor's last line time is the upgrade's too, so that a copy made by a later rotation is cut there. A usage line without a time counts there as well, so an old row books such history, at most once; that ordinary transcripts have none is unchecked. Stored rows are not changed. Lost, once:

- the usage not yet sampled, at the upgrade, of a row older than the retention;
- for an already double-booked row, and for a row whose transcript had rotated before the upgrade, the usage not yet sampled (a rotated row whose new transcript is larger than the old sum is under-booked by that sum).

## Accepted losses

- A row that switches to a second transcript, back, and to the second again within one sampler interval, before the second was ever sampled, gets a bound later than the second's first lines.
- A line stamped in the same millisecond as the other transcript's last counted line is not counted.
- A clock that steps back just after a row is created drops the lines stamped before `createdAt`.
- After a line stamped in the future, what the row's next transcript already holds at its first read is not counted.
- When a session rotates, what the old transcript gained since the last tick is never read.
- When the daemon crashes and a session is never resumed, what its transcript gained since the last tick is never read.
- When the parent writes while its fork starts, the copied lines are booked twice (505 instead of 305 in the review's case; 605 before this card).
- A downgrade followed by a later upgrade books everything in between twice: the older version ignores the cursors, and the seed does not run again.

## Do not

- Do not derive "already booked" from memory or from a sum of sample rows: samples are pruned, and they do not say which transcript they came from.
- Do not write a sample and its cursor in separate transactions.
- Do not book anything before the upgrade seed has succeeded.
- Do not hand a remembered total to the cursor when the file cannot be read: it can be behind the cursor and read as a shrink.
- Do not keep a high-water mark across a shrink: all later usage would be dropped until it passed the mark.
- Do not move an existing cursor's `not_before`: a row returning to an earlier transcript would lose its new lines.

## Rejected

- Querying the stored sum at each first sight: fixes only the exit and resume case.
- A ledger of booked message ids: exact, but grows with every turn, can never be pruned, and seeding it needs every transcript.
