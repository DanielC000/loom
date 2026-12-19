# 4c033db7 — the loopback key is opened O_NONBLOCK so a swapped-in FIFO cannot hang boot

Follows `1c50ea7d`. `readSecretIfPresent` (`gateway/loopback-secret.ts`) does `lstat` then `open`. A FIFO already at the path is classified `not-regular` by the lstat and never reaches the open. The gap is the swap between the two: a regular file at lstat time replaced by a FIFO before `openSync`. A read-only open of a FIFO with no writer blocks the thread, so boot hangs (a DoS needing write access to the home).

Fix: add `O_NONBLOCK` (`?? 0`, so it is absent on win32 and the win32 call is byte-identical) to the open flags. The existing post-open `fstat().isFile()` then classifies the FIFO `not-regular`, which takes the existing regenerate path (rename replaces the FIFO). On Linux/macOS `O_NONBLOCK` has no effect on a regular-file open or read, so the whole key is still read (the existing `loopback-secret.mjs` suite is unchanged and green).

Test: `loopback-secret-fifo-swap.mjs` simulates the race in a child process (lstat patched to report a regular file for the FIFO path) under a hard parent timeout. POSIX only; prints SKIP on win32. Proven RED/GREEN on the Linux judgebox: with the flag removed from the compiled output the child is killed by the timeout (exit 2); with it, green.

## Do not

- Do not drop `O_NONBLOCK` or move the open ahead of the `fstat().isFile()` classification.
- Do not "test" this with a static FIFO at the key path: the lstat catches that before the open, so it passes pre-fix and proves nothing.
- Do not make the win32 flags differ: `O_NONBLOCK` is undefined there and must stay `?? 0`.
