# 55071a06: yarn's written files, PATH aliases, and what an install may put in a log

Scope: `ROOT_FILES` and `linkDestination` (`git/provision-links.ts`), `placeInWorktree` (`git/provision-root.ts`), `git/provision-mask.ts`, `formatTail` and `logProvisionFailure` (`git/worktrees.ts`). Extends `ba498d47`. The Rust port's side is its record `6e24e0f4`.

All four gaps were reproduced through `provisionWorktreeDeps` with real managers (yarn 1.22.22 and 4.14.1, pnpm 10.32.1, npm 10.9), on Linux and Windows. A review then found four more (yarn 1.22.19's error report, a member's linked lockfile, a dot inside a `PATH` entry, an entry that passes through the worktree).

## Files yarn writes

Measured by running each file as a link to a file outside, live and dangling, with `install --immutable`:

| Mode | Written through a link |
| --- | --- |
| yarn 1, `installConfig.pnp` | `.pnp.js` (and a dangling `yarn.lock`) |
| yarn 4, `nodeLinker: pnp` | `.pnp.cjs`, `.yarn/install-state.gz` |
| yarn 4, `pnpEnableInlining: false` | also `.pnp.data.json` |
| yarn 4, `pnpEnableEsmLoader: true` | also `.pnp.loader.mjs` |
| yarn 4, `nodeLinker: node-modules` or `pnpm` | `.yarn/install-state.gz` |
| yarn 4, `enableGlobalCache: false` (zero-install) | also `.yarn/cache/.gitignore` |

Run on Linux with yarn 1.22.19, 1.22.20 and 1.22.22 (the last row):

| Mode | Written through a link |
| --- | --- |
| yarn 1.22.19, an unexpected error such as a tarball it cannot reach | `yarn-error.log`, live or dangling. 1.22.20 dropped the write |
| the same with `enable-meta-folder true` | `.yarn-meta/yarn-error.log` instead |
| yarn 1.22.19 to 1.22.22, `enable-meta-folder true` | `.yarn-meta/.yarn-integrity` |

A review ran pnpm 5.18.10: on a failed install it opens `.pnpm-debug.log` in the worktree root without `O_NOFOLLOW`, so that name is listed too.

Not written through: `package.json`, `.yarnrc`, `.yarnrc.yml`, a cache zip (replaced), files under `node_modules` (replaced or left). These names are in `ROOT_FILES`, for every manager.

Each name is refused at the root and in every folder the link walk lists, so a member's own lockfile is too (pnpm writes it with `sharedWorkspaceLockfile: false`). The root is also checked by name, which sees a state file below a `.yarn` that is itself a link. A link with a listed name that leads outside is refused anywhere in the tree, fixtures included. A link that stays inside the worktree is allowed, as before. Without symlink privilege on Windows, git checks such a link out as a plain file and a file link cannot be made there, so the live file-link rows were run on Linux only.

## PATH aliases

An entry is followed by `linkDestination`, so a folder an install has yet to make and a dangling link are judged by where they lead. Not only the end is judged: a link followed on the way, or a folder a `..` leaves, that lies in the worktree drops the entry, because an install can replace it. Both the entry as written and its lexically normalised form are followed: POSIX follows `link/..` to the parent of the link's target, Windows drops it by spelling. On Windows a third form drops the dots and spaces that end each name, as `cmd.exe` reads it. macOS is compared without case, as Windows is (not run on macOS).

The filter runs before each command, so a planted program could run only inside the same install command: from a later lifecycle script. That is what ran it on the parent commit (Linux: missing folder, dangling link, `sublink/..`; Windows: missing folder, dangling junction, 8.3 name). A drive or folder that is not there stays on `PATH`.

## Logs

- A name from the worktree loses every control character, line separator and bidirectional override before it enters a reason (`scrub`).
- A child's output and an error text lose terminal sequences and controls, then credentials (`scrubLines`). Lines are kept.
- Every line of a failure's reason after the first starts with `  | `, so no output can pass for a log line of ours.
- A full output ring has cut its first line, which may have lost the scheme or key that marks its secret: the line is not shown, and when it was all there was the reason says a cut line was withheld.

The masking follows the Rust port's `mask.rs`: URL userinfo (a quote inside it, and `//user:pass@host` without a scheme), `_authToken`/`_auth`/`_password` values, `?token=` and `&token=`. It is best-effort. NOT masked: a bare token, a `Bearer` header, a `key: value` or JSON form, an `NPM_TOKEN=`-style variable, userinfo holding a space, `/`, `?` or `#`, a percent-encoded URL, `access_token`, `auth_token`, `authToken` and `;token=`. Masked only in part: a quoted or spaced password, as in `_password="two words"` or `_password=a'b`, stops at the first space or quote.

## Named gaps

- A linked file that is not named in `ROOT_FILES` (a custom `cacheFolder` or `installStatePath` in the worktree's own `.yarnrc.yml`) is not checked.
- Nothing below a `node_modules` is checked, so pnpm's state files there are not, nor yarn 4's `.yarn/unplugged/<x>/node_modules/<pkg>/.ready`, an empty file it was seen to write outside.
- For the same reason `node_modules/.pnpm-debug.log` (pnpm 5) is not checked.
- `pnpm-lock.<branch>.yaml`, which pnpm 7 and later write with `gitBranchLockfile`, is not a listed name.
- A `PATH` entry that resolves differently in the child than in the daemon, such as `/proc/self/cwd`, is not seen.
- Output that is not an install's or a build's during provisioning is not covered: see the card's report for the other places.

## Do not

- Do not drop a name from `ROOT_FILES` because another manager does not write it: one rule for every manager.
- Do not take a `PATH` entry with nothing at it as written, and do not resolve one only after removing its `..`.
- Do not judge a `PATH` entry only by where it ends.
- Do not check `ROOT_FILES` at the root alone, nor only in the walk: each sees what the other cannot.
- Do not log a child's output, an error text or a file name without `scrub` or `scrubLines`, and do not mask before removing control characters.
- Do not let a failure reason's later lines start at column one.
