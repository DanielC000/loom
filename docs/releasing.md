# Releasing Loom

How to cut a Loom release end-to-end. Distribution rationale (why npm, the channel model, the deferred desktop/single-binary phases) lives in [`docs/spikes/releases-distribution-research.md`](spikes/releases-distribution-research.md); this doc is the **operational runbook**.

> Status: Loom is **pre-1.0**; the npm package is **published as
> [`loomctl`](https://www.npmjs.com/package/loomctl)** (`npm i -g loomctl`, `npx loomctl`). The flow
> below is the operating runbook. The npm package itself (`bin`, published as `loomctl`) shipped in
> Releases v1 **Part 2** — `pnpm pack:npm` produces a locally-installable `loomctl-X.Y.Z.tgz` (see
> *Building & locally installing the npm package* below). The CI that automates the GitHub Release +
> npm publish from a pushed tag shipped in **Part 4** (`.github/workflows/release.yml` — see
> *Automated release (CI)* below).

## Versioning scheme

- **Single source of truth:** the umbrella **`loom`** package version in the **root `package.json`**.
  That is the one number users see (`loom --version`, `GET /api/version`, the web header chip). The daemon reads it **at runtime** (`packages/daemon/src/version.ts` walks up to the `name:"loom"` package.json) — there is no second hardcoded copy to drift, and `LOOM_VERSION` can override it.
- **Internal `@loom/*` packages stay private `0.0.0`.** `@loom/shared`, `@loom/daemon`, and
  `@loom/web` are `private: true` workspace packages that are never published on their own — they ship *inside* the `loom` package. They are deliberately **not** moved in lockstep: bumping them would be churn with no consumer. Only the umbrella `loom` version moves.
- **Semver, pre-1.0.** We are in `0.y.z`. While `< 1.0.0`, the **minor** (`y`) carries breaking
  changes and notable features; **patch** (`z`) is fixes and small additions. The first real version is **`0.1.0`**. The `1.0.0` line begins when the public surface (the npm package + update flows) is stable; from `1.0.0` on, standard semver (major = breaking) applies.

## Cutting a release

Once the owner's one-time setup is done (see *Automated release (CI)* below), cutting a release is **land the changelog + version bump, then push the tag** — CI does the build, test, npm publish, and GitHub Release.

1. **Land everything** for the release on `main` and confirm green: `pnpm build` + the hermetic
   daemon suite (`pnpm --filter @loom/daemon test:daemon`).
   - **Look at the Claude CLI's tool list** (its tools reference page, and the tools a current session offers).
     A tool in neither `RESTRICTED_NATIVE_TOOLS` nor `NATIVE_TOOLS_NOT_RESTRICTED` (`packages/daemon/src/pty/host.ts`)
     is open to restricted sessions, and nothing tells you it is there (card `54c8b0d3`).
   - **The local merge/self-host gate is NOT sufficient proof `main` is releasable.** It runs on the
     Windows self-host, *with* an ambient git identity and whatever else the host happens to have, so it
     can't catch Linux/POSIX-specific failures (path case-sensitivity, separators, permissions) or a test
     that implicitly depends on ambient host state a clean machine won't have. **"Green on the gate" means
     green on Windows** — for this class of failure it is structurally not a general correctness
     guarantee (card `4e762baf`; the specimens are `d88b8523` and `f33830d1`, the latter a 12-day /
     ~271-commit red-`main` episode nobody read for days). The manager can't run the Linux gate locally,
     so `ci.yml` is the only thing that can ever answer "is this exact commit releasable" for that class
     of failure — but only for a commit it has actually run against.
   - **`main` is pushed to `origin` at release time, not continuously (owner decision, request
     `381b60c0`).** Between releases, local `main` accumulates commits `origin/main` has never seen, and
     the latest `ci.yml` run on `origin/main` is expected to lag behind — sometimes by a lot. That gap is
     deliberate and accepted, **not** evidence those commits are broken, and **not** something this doc
     should imply is covered: `ci.yml`'s latest run is authoritative only for the commits it actually ran
     against, never for anything still unpushed.
   - **This is now enforced, not just advised:** step 3's `npm version` runs a `preversion` hook
     (`scripts/check-main-ci.mjs`) that checks `ci.yml` **by exact commit, not just recency** — it
     refuses outright if `HEAD` has any commit not yet on `origin/main` (telling you to push and wait for
     `ci.yml` to complete, then retry), and otherwise looks up the run for that specific sha via the
     GitHub API and **refuses to bump the version** if it isn't green. So a red, unreadable, or
     never-run CI status blocks the release at the exact command that starts one — and, under the
     push-at-release-time cadence above, so does an un-pushed `main`, which is exactly the case this
     check exists to catch. To check by hand anyway (or if the automated check can't reach GitHub):
     `gh run list --workflow=ci.yml --branch main --limit 1`. `LOOM_SKIP_CI_CHECK=1` bypasses the hook
     for a genuine emergency — it prints a loud warning when used; don't reach for it as a habit.
   - **Bundled-skill currency check.** If anything in this release added, renamed, or removed an MCP tool,
     skill, or capability, update the bundled doctrine skill(s) that teach it (`packages/daemon/assets/skills/**`)
     — and confirm no shipped skill now names a tool that doesn't exist. A wrong or stale tool **name** is
     the highest-harm skill error (it actively misleads the agent that reads it), so grep the changed
     skills' tool names against their `registerTool` sites.
2. **Update `CHANGELOG.md`.** Move the `Unreleased` items into a new `## [X.Y.Z] — YYYY-MM-DD`
   section (keep an empty `Unreleased` on top). This section's text becomes the GitHub Release notes (the CI extracts it with `scripts/extract-changelog.mjs X.Y.Z`).
3. **Bump the version** with npm so the tag and the root `package.json` move together:
   ```sh
   npm version <major|minor|patch>     # e.g. `npm version minor` → 0.1.0 → 0.2.0
   ```
   `npm version` edits the root `package.json` `version`, commits it, and creates an annotated **`vX.Y.Z` git tag** in one step. (Use `--no-git-tag-version` only if you need to stage the CHANGELOG edit into the same commit, then tag manually with `git tag -a vX.Y.Z`.) **The tag version must match `package.json`** — the release workflow fails fast if they diverge. **This command itself runs the main-CI-green check** (its `preversion` hook — see step 1 above); it refuses to bump the version if `ci.yml` on `main` isn't green. **The manual `git tag -a` step in the `--no-git-tag-version` path is a raw git command, outside npm's lifecycle hooks — it is not covered by that check.** You no longer need to remember to re-run it by hand: `release.yml` itself re-checks `ci.yml` for the exact commit it's about to publish (tagged or, for a manual `workflow_dispatch` run, the dispatched ref's HEAD) as its own first real step, before install/build/test (`scripts/check-release-ci.mjs`, card `b854b35f`) — a structural gate that fails closed (including when no `ci.yml` run exists yet for that commit), not a step someone has to think to run. `LOOM_SKIP_CI_CHECK=1` bypasses both this and the `preversion` hook above.
   - For a **prerelease**, tag `vX.Y.Z-beta.N` (the version carries the `-beta.N`): CI publishes it
     to the **`beta`** npm dist-tag and marks the GitHub Release as a prerelease.
4. **Push** the commit and the tag — this **triggers the release workflow**:
   ```sh
   git push && git push --tags         # pushing vX.Y.Z runs .github/workflows/release.yml
   ```
   Pushing the bump commit and its tag together starts `ci.yml` and `release.yml` for the same commit at once; no manual rerun is needed — the release job's first step **waits** for that `ci.yml` run (polling every ~45 s, up to 50 min) and proceeds only on conclusion `success`; a red run, a timeout, or no run at all fails it closed.
   **After the bump is pushed, re-adopt Loom's mainline trust.** `npm version` commits on `main` outside a Loom landing, so the next Loom landing finds the bump unreachable from the trust record: trust freezes at the pre-bump tip and a `[loom:mainline-moved]` notice fires. This is expected, not a fault, and the recovery is cheap — do it right after the bump (before the next landing if possible):
   1. In the repo, run `git log <trusted-sha>..<tip>` (`<trusted-sha>` is the "from" sha in the notice; `<tip>` is the current `main` head).
   2. Confirm the only commit that did not come from a Loom landing is the `vX.Y.Z` version bump (plus anything you landed through Loom).
   3. Call `mainline_readopt` (the Lead or the project's manager) with the **full** tip sha you reviewed and a one-line `reason`, e.g. "only non-Loom commit is the vX.Y.Z version bump". Or, as the owner, use "Re-adopt current head" on the Git page.
   4. **If it refuses because a ref was written outside Loom (a raw-write refusal), do not retry or work around it** — that is the case only the owner may bless; hand it to the owner on the Git page.
   The `npm version` bump itself is deliberately *not* routed through a Loom landing: its `preversion` hook needs the commit pushed with `ci.yml` green for that exact sha (step 1), which a worker branch cannot satisfy.
   The workflow then (steps 5–7, automated): checks out → Node 22 + pnpm → **verifies `ci.yml` is green for this commit** (`scripts/check-release-ci.mjs`, waits for an in-flight run, fails closed) → `pnpm install` → `pnpm build` → daemon test gate → `pnpm pack:npm` → **real `npm i -g` smoke test on `windows-latest` + `ubuntu-latest`** (`global-install-smoke`, below — fails the release if the packed tarball doesn't install and run cleanly) → **`npm publish`** (to `latest`, or `beta` for a prerelease tag, with `--provenance`) → **creates the GitHub Release** with the CHANGELOG section as notes and `loomctl-X.Y.Z.tgz` attached. Watch it under the repo's **Actions** tab.

If you ever need to run any of these by hand (no CI, or a recovery), the manual equivalents are:

- **Build the artifact:** `pnpm pack:npm` → `loomctl-X.Y.Z.tgz` at the repo root.
- **Create the GitHub Release:** `gh release create vX.Y.Z --title "vX.Y.Z" \`
  `--notes-file <(node scripts/extract-changelog.mjs X.Y.Z) loomctl-X.Y.Z.tgz`.
- **Publish to npm:** owner-only, irreversible, outward — see *Owner publish steps* below.

## Automated release (CI)

`.github/workflows/release.yml` automates the publish + GitHub Release from a pushed `v*` tag (it also accepts a manual **workflow_dispatch** run, which releases the version currently in `package.json`). A companion `.github/workflows/ci.yml` runs the **build + daemon test gate** on every PR and `main` push (no publish, no secrets) — the same gate the release runs before shipping.

**The `build-windows-launcher` job builds win-job-launcher.exe (card `1718416d`) on `windows-latest`
before the main `release` job runs at all** — `release` `needs` it. It compiles the exe via the in-box
**.NET Framework `csc.exe`** (never the .NET SDK's own `csc` — a dev worktree's `build:native` uses the
same compiler), then load-smokes the REAL binary (`scripts/smoke-win-job-launcher.mjs`: a real spawn, a
confirmed abort, and git's own exit-code passthrough) and **hard-fails the release** on any problem —
unlike a dev `build:native`'s loud no-op, a release shipping silently without the launcher is not
acceptable. The built exe is uploaded as an artifact and downloaded back into `release`'s own checkout
before packing, since `release` itself runs on `ubuntu-latest` (no `csc.exe` there at all).
**`ci.yml` does NOT build or smoke this launcher** — it runs on `ubuntu-latest` only, so
`isWinJobLauncherAvailable()` is always `false` there and the four `win-job-launcher-*.mjs` real-exe
tests print an explicit `SKIP` and exit 0 (see each test's own win32/exe-existence gate); only
`build-windows-launcher` on an actual Windows runner ever exercises the real binary before a release.
**A merged `launcher.cs` fix now reaches the self-hosting daemon through an ordinary `daemon_restart`**
(card `0ec6fb57`) — its deploy rebuild runs `build:native` as a third, win32-only, non-fatal step right
after the TypeScript build, so no manual `build:native` is needed in the main checkout anymore; a
compile failure there (a blocked `csc.exe`, or the exe locked by the live daemon) only warns and leaves
the previous exe in place, it never blocks the restart. The next tagged release rebuilds the exe fresh
regardless, via this job.

**`global-install-smoke` (card `884c8d56`) — a matrix job on `windows-latest` AND `ubuntu-latest`,
between `release` (which packs the tarball and uploads it as an artifact) and `publish` (which
`release` and this job both gate).** **Card `d21719d3` crosses that `os` matrix with a second dimension,
`npm: [stock, pinned]`, for 4 legs total.** `stock` runs with whatever npm Node 22's `setup-node` action
bundles (npm ~10.x); `pinned` first upgrades to the exact npm 11.x version the `publish` job below pins
(`npm@11.18.0`, via `npm install -g npm@11.18.0`) before running the identical install. npm 11 is covered
because Node 24 ships it by default, and the upstream bug this whole job guards against
([npm/cli#7355](https://github.com/npm/cli/issues/7355), see
`docs/decisions/884c8d56-no-bundleddependencies-in-published-package.md`) is still open — the pinned leg
proves the global-install path stays clean on the newer npm major too, not only the one Node 22 happens
to bundle. Each leg logs its own `npm --version` so the four legs (`windows-latest`/`ubuntu-latest` ×
`stock`/`pinned`) are distinguishable in the Actions log. Each matrix leg downloads the packed tarball
and runs a real `npm install --global <tarball>` into a scratch `--prefix`, then two checks, each
hard-failing the release on any problem:

1. **`loom --version`** — npm's `--prefix` global-install layout differs by platform (POSIX puts shims
   in `<prefix>/bin`, Windows puts them directly in `<prefix>`), so this step puts the right bin dir on
   `PATH` per-platform and runs the REAL installed shim via the bare `loom` name on BOTH legs — one code
   path — never a hand-built `bin/loom.mjs` path (correct on one platform only, breaking the other).
   `shell: bash` on `windows-latest` is Git-for-Windows' MSYS Git Bash, where `$RUNNER_TEMP` arrives in
   WINDOWS form (e.g. `D:\a\_temp`); joining that directly into PATH (`PATH="$PREFIX:$PATH"`) splits on
   the drive letter's own colon and loses it, and npm's generated sh shim's own `$0`/basedir computation
   (`sed`+`cygpath -w`) then re-maps the drive-missing basedir onto the MSYS/Git install root instead of
   the real path — a genuine `MODULE_NOT_FOUND` for a path that was never real, reproduced directly in
   Git Bash. The fix is to `cygpath -u` the prefix into POSIX form before putting it on `PATH`, so the
   shim's own `$0` is a genuine POSIX path and its `cygpath -w` round-trips back to the real Windows
   path — not to call a different shim name (an earlier version of this doc, and of the CI step, blamed
   a nonexistent "MSYS argv-mangling bug" in the bare `loom` shim and worked around it with `loom.cmd`,
   which only avoided the failure because it never computes a basedir from `$0` at all). This only proves
   `bin/loom.mjs` itself runs and reads `package.json` correctly — it never loads `dist/` or `vendor/`.
2. **A dynamic-import smoke** (`scripts/smoke-dist-shared-import.mjs`) — imports a real nested `dist/`
   module that imports `@loom/shared` (rewritten to `"#loom-shared"` at pack time, resolved via
   `npm root -g --prefix`, never hand-built), proving the vendored-shared `"#loom-shared"` imports-map
   resolution works end to end from a nested `dist/` path, without booting the daemon. (The imported
   module itself pulls in no third-party dependency — this does not catch a missing *runtime* dependency,
   only a broken vendored-shared resolution.)

Together these close the exact gap that let `npm i -g loomctl` break on Windows for every published
version (`bundledDependencies` + a transitive OS-restricted optional dependency, see the *Building &
locally installing the npm package* section above) ship silently: there was previously no real
global-install smoke test anywhere in CI or the release workflow.

**Owner one-time setup (the release workflow is inert until all are done):**

1. **The public GitHub repo must exist.** Pushing tags + Actions + Releases all require the repo to
   be published on GitHub (tied to the repo-publication work in the blocked lane). Until then the workflow file simply rides along unused.
2. **Reserve the npm name.** Same prerequisite as a manual publish (see *Owner publish steps*): own
   the `loomctl` name on npm (the published name set in `scripts/build-npm-package.mjs`; the `loom` name itself is taken). The license is already wired — the repo ships an MIT `LICENSE` and `pnpm pack:npm` bundles it + sets `"license": "MIT"` on the generated `package.json`.
3. **Configure a Trusted Publisher on npmjs.com (no token).** Publishing uses npm **trusted publishing
   (OIDC)** — there is **no `NPM_TOKEN` secret**. On the `loomctl` package's npmjs.com page → *Settings → Trusted Publisher → GitHub Actions*, set: **Organization or user** `DanielC000`, **Repository** `loom`, **Workflow filename** `release.yml`, **Environment** (leave blank), **Allowed action** `npm publish`. The workflow mints a short-lived OIDC credential at publish time (it grants `id-token: write`) and upgrades npm to ≥ 11.5.1 (Node 22 ships npm 10.x); npm generates provenance automatically. Requires npm ≥ 11.5.1 + Node ≥ 22.14.0 (handled by the workflow). See <https://docs.npmjs.com/trusted-publishers>. (`GITHUB_TOKEN` is provided automatically; the workflow grants it `contents: write` for the GitHub Release.)

**Cut a release:** push a `vX.Y.Z` tag (step 4 above). That's the whole trigger. Prerelease tags (`vX.Y.Z-beta.N`) go to the `beta` channel; normal tags go to `latest`.

## Building & locally installing the npm package

The publishable `loomctl` package is **assembled**, not the dev root packed directly — the published shape differs from the monorepo (clean deps, a generated `package.json`, the private `@loom/*` built output bundled in). One command does it:

```sh
pnpm pack:npm        # → loomctl-X.Y.Z.tgz at the repo root
```

`scripts/build-npm-package.mjs` builds the workspace, then assembles `dist-npm/` and runs `npm pack`:

| In the package | Source | Why there |
|---|---|---|
| `dist/` | `packages/daemon/dist` (copied as-is, **not** bundled) | daemon entry `dist/index.js`; copying preserves each module's `import.meta.url` so the daemon's relative asset lookups still resolve |
| `dist/web/` | `packages/web/dist` | Part 1's `resolveWebDistDir()` resolves `<daemon-dist>/web` |
| `assets/` | `packages/daemon/assets` (**skills curated**) | the daemon reads `hook-relay.mjs` / `vault-lint.mjs` / bundled skills LIVE from here. The build **omits the dev-only / private-product skills** from the staged `assets/skills/` — the current omitted set, and why each entry is withheld, is `DEV_ONLY_SKILLS` in `scripts/curate-release-skills.mjs`; see *The dev-only Platform layer* below |
| `vendor/loom-shared/dist/` | `packages/shared/dist` | `@loom/shared` is private (not on npm) → **vendored outside `node_modules`**, resolved via the package.json `imports` map (`"#loom-shared"`) — **never `bundledDependencies`**, see below |
| `bin/loom.mjs` | repo `bin/` | the `loom` command: boots the daemon, waits for `/api/version`, opens the browser |
| `package.json` | generated; `name:"loomctl"`, `version` = root `package.json` | a `name:"loom"` (monorepo) OR `name:"loomctl"` (packaged) package.json above the daemon satisfies Part 3's `loomVersion()` walk-up — `GET /api/version` returns the real version |

Native deps (`better-sqlite3`, `node-pty`) and the runtime-resolved `@playwright/mcp` stay **real `dependencies`**, so a plain `npm install` fetches their prebuilt binaries. **pnpm is a contributor tool only** — end users need just Node 22+.

**`ssh2` (+ its optional `cpu-features`) at `npm i -g` time (card `fcf2d7e6`, measured 2026-11-04):** both run an `install` script during a real end-user install (they're excluded from the dev root's own `pnpm.onlyBuiltDependencies`, so a contributor's `pnpm install` never builds them — only a packaged `npm install` does). `ssh2`'s own `install.js` always `process.exit(0)` regardless of whether its `node-gyp rebuild` succeeds, so it can never fail the overall install; `cpu-features` is a real `optionalDependency` of `ssh2`, so npm tolerates its script failing too. Measured on this host (Windows, VS2022 Build Tools + Python present): both build cleanly and quietly, producing a working native binding each. When the build succeeds, `ssh2` uses its own compiled `sshcrypto.node` native cipher implementation instead of its pure-JS fallback, and `cpu-features`'s AES-NI detection only affects cipher *offer order*, not which implementation runs. **The no-build-tools case is UNMEASURED** — on this host `node-gyp` could always find a real Python/MSVC toolchain no matter how the probe was aimed at it, so the actual "noisy failure on a vanilla end-user machine with no build tools" outcome was not reproduced; don't assume it's silent just because the always-exit-0 case is. See `docs/decisions/a3d5c7f4-ssh-connection-type.md` for the cross-environment crypto-path implication for Loom's own connections feature.

**`bundledDependencies` is forbidden in the generated package.json (card `884c8d56`).** `npm install
--global` of *any* tarball that declares `bundledDependencies` fails to os-gate-skip a transitive,
OS-restricted `optionalDependency` elsewhere in the tree — a known, still-open upstream bug,
[npm/cli#7355](https://github.com/npm/cli/issues/7355) (a regression from
[npm/cli#7126](https://github.com/npm/cli/pull/7126) on npm ≥10.4). This broke `npm i -g loomctl` on
Windows for every published version: `fsevents` (macOS-only, pulled in transitively via
`@playwright/mcp -> playwright`) tried to build and failed instead of being skipped. `@loom/shared` is
the only reason `bundledDependencies` was ever set, so it is now vendored outside `node_modules` (see
the table row above) and resolved via the package.json `imports` map instead of a bare `"@loom/shared"`
specifier — `rewriteSharedSpecifiers()` mechanically rewrites every compiled `from "@loom/shared"` import
in the staged `dist/` to `from "#loom-shared"`. Full record: `docs/decisions/884c8d56-no-bundleddependencies-in-published-package.md`.

`scripts/build-npm-package.mjs` also refuses the build outright (loud, exit 1) on packaging regressions, each checked at the point its own input is actually ready — never a silent strip: an **orphaned web bundle** (a stale content-hashed asset not referenced by Vite's own build manifest), a **stray dist-patch test shim** (a leftover `graceful-teardown.clockshim-*`/`graceful-teardown.winrace-*.js` sibling in `packages/daemon/dist`), a **surviving `@loom/shared` specifier of ANY form (`from`/bare `import`/dynamic `import()`/`require()`, either quote style, a subpath) or a reintroduced `bundledDependencies`/`bundleDependencies`** (`survivingSharedImportSpecifiers()`, checked against the package.json re-read from disk after writing it — widened beyond the (deliberately narrow) rewrite, which only ever handles the one `from "@loom/shared"` form tsc emits; restricted to `.js`, since the shipped `.d.ts` files also carry the `from`-form harmlessly, with no runtime import resolution to break), and — against the **actual packed tarball contents**, via `npm pack --dry-run --json` on the assembled `dist-npm/` staging dir, not just the source `assets/` tree — a **missing npm-pinned lock asset** for any bundled "npm-pinned" capability row (shadcn, image-gen): the required set is derived from `bundledCapabilities()` (`dist/capabilities/seed.js`) + `npmPinnedLockAssetPath()` (`dist/capabilities/npm-pinned.js`), never hardcoded, so a future npm-pinned row is covered automatically. See `docs/decisions/1ebbf523-npm-pinned-lock-pack-assertion.md` for why a source-only check (which `build-npm-package.mjs` also still runs, as a cheap "built inputs exist" precondition) isn't enough on its own: npm's own pack-time file-inclusion logic can drop a nested `package-lock.json`, and that earlier check only verified a single representative lock, not every seeded row. Hermetic fixture test: `packages/daemon/test/build-npm-package-shared-vendor.mjs`.

**A release-CI `global-install-smoke` job** (below) packs the real tarball and, on both
`windows-latest` and `ubuntu-latest` before publish, runs a real `npm i -g` + `loom --version` (via the
platform-correct installed shim on `PATH`, not a hand-built path) AND dynamic-imports a real nested
`dist/` module through the `"#loom-shared"` imports map (`scripts/smoke-dist-shared-import.mjs`) — the
`loom --version` step alone only proves `bin/loom.mjs` runs; it never loads `dist/` or `vendor/`, so the
dynamic-import step is what actually proves the vendored-shared resolution works end to end on a real
global install. Together they're the standing guard against this class of regression recurring, since
the upstream npm bug stays open and a future dependency could reintroduce a similar transitive,
OS-restricted optional dependency.

### The dev-only remainder of the Platform layer

Card `f437d4e9` shipped most of Loom's **Platform layer** — the `platform` role/router, the Lead agent/
profile/skill — to every `loomctl` install (re-homed onto the end-user "Platform" home); see
`docs/decisions/f437d4e9-end-user-platform-lead.md`. What stays **dev-only** (owner decision) is
narrower now: the reserved "Loom Platform" project (the owner's own dev/self-host home) + the **Platform
Auditor** agent/profile/skill (`role:"auditor"`), plus a small set of per-tool exclusions on the
end-user Lead's own surface (see that record's §2) and the Skills UI's "publish to repo" REST route.

- **Runtime seeding** is gated behind `LOOM_DEV` (one helper, `packages/daemon/src/paths.ts` › `isLoomDev`,
  read like `LOOM_SCHEDULER_ENABLED`): without the flag, the seeders skip the reserved "Loom Platform"
  project and its Auditor agent/profile. The end-user "Platform" home's own Lead agent/profile seed
  regardless of the flag (CORE-seed pattern, same as core orchestration).
- **The published bundle** drops the `platform-audit` skill dir, plus a few other dev-only / private-product /
  install-specific ones — the full omitted set, and why each entry is there, is `DEV_ONLY_SKILLS` in
  `scripts/curate-release-skills.mjs` (that file's own doc comment explains the reasons; don't restate the
  list here). `platform-lead` is **not** in that set — it ships to every install. `scripts/build-npm-package.mjs`
  curates the staged `assets/skills/` via the pure `curateSkillDirs()` helper in that same file. The core
  orchestration skills (`orchestrate`/`worker`/`loom-pickup`/…) always ship.

To add or remove a dev-only skill from the published package, edit `DEV_ONLY_SKILLS` in `scripts/curate-release-skills.mjs` — that one list drives both the build curation and the test.

**Smoke-test the tarball in a clean dir** (the install path an end user takes — never the repo). This is
a **local** `npm install`, which exercises the daemon boot path but — unlike a real `npm i -g` — would
not have caught the `bundledDependencies` global-install bug above (a local install already skips the
offending optional dependency gracefully); the `global-install-smoke` CI job is what actually proves the
`-g` path:

```sh
mkdir /tmp/loom-test && cd /tmp/loom-test && npm init -y
npm install /path/to/loomctl-X.Y.Z.tgz
# isolate state so the smoke test never touches the real ~/.loom or a running :4317 daemon:
LOOM_HOME=$PWD/.home npx loomctl --no-open --port 4399
curl -s http://127.0.0.1:4399/api/version     # → {"version":"X.Y.Z"}  (the real installed version)
```

`loom` (no flags) boots on `:4317` and opens the browser; `--port <n>` / `--no-open` / `--version` / `--help` are the flags.

## Owner publish steps (the irreversible, outward part)

`npm publish` is gated on the owner — it needs npm credentials, the `loomctl` name, and the license/signing decisions below. **A worker/manager never runs it.** One-time + per-release:

1. **Reserve the name.** The published name is `loomctl` (the `loom` name is already taken on npm);
   it is set in `scripts/build-npm-package.mjs` (the generated `package.json` `name`). Confirm it is available/owned (`npm view loomctl`) and claim it while logged in if free, before the first publish.
2. **License.** Loom is **MIT**-licensed. The repo ships a `LICENSE` file and `pnpm pack:npm` copies
   it into the tarball and sets `"license": "MIT"` on the generated `package.json`, so this is already wired — no per-publish action needed.
3. **`npm login`** as the publishing account.
4. **Build fresh + publish** (always re-run `pnpm pack:npm` immediately before, so the tarball matches
   the tag):
   ```sh
   pnpm pack:npm
   npm publish loomctl-X.Y.Z.tgz --access public     # → the `latest` dist-tag (stable channel)
   ```
5. **Signing / provenance (optional, recommended).** npm has no app-signing burden (see the research
   doc), but you can add **publish provenance** by running the publish from CI with `npm publish --provenance` — which the release workflow (`.github/workflows/release.yml`) already does (it grants `id-token: write` for OIDC). For pre-release betas use `--tag beta` (below).

## Channels (npm dist-tags)

Following the OpenClaw model in the research doc:

- **stable** → the `latest` dist-tag. End users install/update with:
  ```sh
  npm i -g loomctl@latest
  ```
- **beta** → a `beta` dist-tag for pre-releases (`X.Y.Z-beta.N`), published with
  `npm publish --tag beta` and installed via `npm i -g loomctl@beta`. A beta publish must **not** move `latest`.
- Promote a vetted beta to stable by re-tagging instead of re-publishing:
  `npm dist-tag add loomctl@X.Y.Z latest`.

## Package-manager wrappers (Homebrew / Scoop / winget)

Phase-2 convenience wrappers around the published npm package. The version-templated manifests live in [`packaging/`](../packaging/) (generated from the root version by `pnpm manifests` — `scripts/generate-manifests.mjs`, same single source of truth as `pack:npm`). Creating the tap/bucket repos and submitting to the registries are **owner actions** — the full submission runbook (hashes, tap/bucket setup, PR steps) is in [`docs/packaging-submission.md`](packaging-submission.md).

## Updating an installed Loom

- **CLI:** `npm i -g loomctl@latest` (or `loomctl@X.Y.Z` to pin / `loomctl@beta` for the beta channel).
- A daemon run under the **supervisor** (`pnpm daemon:stable`) adopts new code by exiting with the
  restart sentinel (exit `75`); outside the supervisor, restart `loom` after the install. A dep-adding upgrade needs the install to land **before** the restart (see `CLAUDE.md`).
- **From the UI** (a later layer, after the first publish): the daemon polls the npm registry's
  `dist-tags.latest`, shows an unobtrusive "update available" banner, and a **human-only** "Update & restart" REST action runs the install + exit-75 restart. Self-update is a privileged, outward-acting operation, so — like the vault/git writers — it is **never** an agent MCP tool.
