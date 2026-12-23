# 4b4d0194: keep a setting from outside a worktree from steering its install

Scope: `git/provision-ask.ts`, `git/provision-npm-env.ts`, `git/provision-npmrc.ts`, `provisionEnv`, `installEnv` and `walk` (`git/provision-root.ts`), the questions and the withheld-names log line in `provisionWorktreeDeps`, and `scrub` (`git/provision-reads.ts`). Follows `4339f94a`.

## Why

Reproduced through `provisionWorktreeDeps` with yarn 1.22.22, npm 10.9, pnpm 9.15.4, 10.6.4 and 11.7.0, each logged OK before this change:

- yarn 1 reads `.npmrc` in every folder above the worktree, the user's file and `<prefix>/etc/npmrc`, and takes any setting from them. A mirror with pruning there, or as `npm_config_*` variables, deleted another project's tarball. A `[env]` section gave scripts its variables; `script-shell` chose the program for `yarn build`.
- `global=true` or `location=global`, from a variable or a user or global file, made npm install into the prefix, not the worktree. On Windows that is a link to the worktree under `<prefix>/node_modules`.
- pnpm 9 and 10 took `modules-dir` and `virtual-store-dir` from variables, the user's `.npmrc` and pnpm's global rc; pnpm 11 took `pnpm_config_modules_dir` and `pnpm_config_virtual_store_dir`. Each wrote outside the worktree.
- npm and pnpm read no `.npmrc` of a folder above the worktree, only user and global files.
- Berry does not read `.npmrc` (no mention in the 4.14.1 bundle; a run with one changed nothing above).

## Decisions

- **npm is kept in by restating its defaults.** `installEnv` sets `npm_config_global=false` and `npm_config_location=user`. A variable beats project, user and global files, so no file is read and npm is asked nothing.
- **yarn and pnpm are asked, not imitated** (`provision-ask.ts`). `config get` in the worktree, with the install's environment, folder and isolating argument, returns what the install will use from every source. A copy of their config readers missed `DESTDIR`, a lowercase `prefix`, `${VAR}` in keys, `globalconfig=` in a user file, pnpm 11's `config.yaml` and yarn's root-only file.
  - pnpm: `modules-dir` and `virtual-store-dir`. yarn: `yarn --version` first (2 or later reads no `.npmrc` and is asked nothing more), then `yarn-offline-mirror`; pruning does nothing without a mirror.
  - The value is resolved as the manager reads it (relative to the worktree, links followed, pnpm's `~/` as the home folder). Outside the worktree refuses, naming the key and never the value. **A plain offline mirror outside, without pruning, refuses too**, as a `.yarnrc` one already does.
  - **Only one plain answer counts:** the last non-empty stdout line, `undefined`, empty, or one path. A relative path with a space, a notice or a box refuses. The refusal says what kind of thing came, never the thing.
  - **Terminal codes:** yarn 1 with colour forced prints line clear and cursor column before its answer. Those and colour are removed at the start of a line, colour at its end; a code anywhere else refuses.
  - **JSON and quoted answers refuse:** an answer starting with a quote, brace or bracket is never a path. A relative answer ending with one refuses too. An absolute path may hold or end with these characters (`repo [old]`).
  - **A value with a line break prints as several lines:** an earlier line that is an absolute path, or holds a `..` segment, refuses. Without `..` a relative value cannot climb out.
- **The question gets the install's environment unchanged, with no colour or JSON switch added.** Each such variable (`FORCE_COLOR`, `npm_config_color`, `npm_config_json`, `pnpm_config_json`) can be named in an `.npmrc` value. pnpm 9.15.9 and 10.32.1 take `${VAR-default}`: asked with `npm_config_json=false`, `virtual-store-dir=${npm_config_json-../outside}` answers `false`, while the install, without the variable, takes `../outside`. The reader handles colour instead, and pnpm prints nothing or `undefined` for an unset key under `json=true`.
- **Accepted refusal:** pnpm 10.32.1 with `json=true` and a custom folder inside the worktree quotes its answer, so it is refused; the text names the setting to remove. A second question with JSON off was not built.
- **yarn 1 with `--json` in a `.yarnrc` is refused even with nothing set:** it answers with a JSON object. `json=true` in an `.npmrc` does not change what yarn prints, so that installs.
  - A failed question refuses with the exit code and says the output is withheld, since it can hold tokens. It does not blame a setting.
  - All questions of one install share one budget, as long as the install's (180 s) and separate from it, so the longest wait doubles. They run through the install's own runner, so a timeout kills the tree the same way. The log says before it waits.
  - Asked only after the plan and the link checks pass, since asking runs the manager in the worktree. With an injected installer and no injected `ask`, nothing is asked.
- **One file check remains**, for yarn, in the folders above the worktree other than a home folder: `script-shell`, a `[section]` and a key with a quote, backslash, `;` or `#`. These choose what yarn runs, which no `config get` shows. A value is never parsed or shown. The reads go through the planner's gate, capped at 1 MiB.
- **Variables are withheld by a closed list** (`provision-npm-env.ts`); every other `npm_config_*` and `pnpm_config_*` name passes, in any case and with `-` or `_`. The environment is the owner's and a worker cannot set it: an allow list dropped ordinary names (`ignore_engines`, `platform`, `unsafe_perm`, `puppeteer_skip_download`) and changed installs that had worked. One log line per install lists what was withheld, names only.
- **yarn's own protection variables pass only with the protecting value** (`ignore_scripts=true`; Berry's `enable_scripts=false`, `enable_immutable_installs=true`, `enable_hardened_mode=true`, `checksum_behavior=throw`, `enable_network=false`). Any other value follows the rc-line rule. yarn 1 takes no notice of `npm_config_ignore_scripts`, even outside Loom.
- **The owner may choose programs**, in the environment or in their own file in a home folder (`script_shell`, `[env]`, `node_options`, `pnpmfile`): out of scope here.

## What asking covers

Run on Linux, the answer and the install side by side. Y: the answer shows the setting and the install acts on it. -: the answer is unset and the install stays inside.

| Source | yarn 1.22.22 | pnpm 9.15.4, 10.6.4 | pnpm 11.7.0 |
|---|---|---|---|
| user `.npmrc`, `userconfig` variable, `$PREFIX/etc/npmrc`, `DESTDIR`, `${VAR}` in a value, repo's `.npmrc` | Y | Y | - |
| `npm_config_prefix`, `prefix=` in the user file, `globalconfig` variable or line, pnpm's global rc, `${VAR}` in a key or path | - | Y | - |
| parent `.npmrc`, `.yarnrc` (parent, home, `PREFIX/etc`) | Y | - | - |
| pnpm `config.yaml` (`virtualStoreDir`) | - | - | Y |
| repo's `pnpm-workspace.yaml` | - | 9: -, **10.6.4: answer unset, install writes outside** | Y |
| `/dev/null` as userconfig | unset, works | unset, works | unset, works |

An unreadable home file, or an unset `${VAR}` in it, fails yarn's question and its install alike; pnpm ignores both.

On Windows, through the built provisioning code with pnpm 9.15.4, 10.6.4, 11.7.0 and yarn 1.22.22: each outside setting tried was refused, and each ordinary install matched the code before this change.

The reader was run with yarn 1.22.22 and 4.19.0, pnpm 9.15.9, 10.32.1 and 11.29.1, and npm 10.9, main against this change with `FORCE_COLOR` unset, 0, 1 and 3, on Linux and Windows. pnpm 10.32.1 does show `virtualStoreDir` from `pnpm-workspace.yaml`, so an outside one is refused; 10.6.4 does not.

Cost: 0.1 to 1.3 s a question. A pnpm that `package.json` names another version of downloads it at the question, as the install would. pnpm 9, 10.32.1 and 11 load `.pnpmfile.cjs` on `config get` (10.6.4 does not), and yarn runs a committed `yarn-path`; the install runs both too.

## What is withheld, and what its user loses

| Name | Lost |
|---|---|
| `global`, `location` | nothing for a worktree install: restated to the defaults |
| `modules_dir`, `virtual_store_dir` | a custom layout; the default folder is used |
| `yarn_offline_mirror`, `yarn_offline_mirror_pruning` | the offline mirror; packages come from the registry or cache |
| `dir`, `lockfile_dir`, `workspace_dir` | a relocated project; the default is used |

## Named gaps

- **pnpm 10.6.4 takes `virtualStoreDir` from the repository's `pnpm-workspace.yaml`, and `config get` does not show it.** That file is the repository's own, not a setting from outside.
- **yarn 1 creates the offline mirror folder while answering `config get`,** so a refused mirror outside can leave an empty folder. Without the question the install creates and fills it.
- pnpm 9 and 10 put an absolute `modules-dir` under the project, so it stays inside; it is refused all the same.
- `lockfile-dir` in a user file is not asked: in the runs it only failed the frozen install.
- Settings that were not tried. `store-dir` writes to the folder it names, as a cache does; it is not asked.
- A file that changes between the question and the install.
- Neither a question nor an install is killed when the daemon stops.
- Not run: macOS; corepack's shims; yarn's root-only file (`/usr/local/share`, needs root; the same process answers and installs); yarn before 1.22.
- A variable name with `/` or `:` in it does not survive `/bin/sh`, which the install runs through, on a system where that is dash.

## Do not

- Do not ask in another command shape, environment or folder than the install's, or through another runner. Do not add a colour or JSON variable to the question.
- Do not settle a question on the child's exit: wait until its output is closed.
- Do not read an answer that is not one plain path as a folder or as unset.
- Do not put an answer, a child's output, a file's line or a variable's value in a reason or a log.
- Do not copy a manager's config reader again, or add a setting that names a folder to the file check: ask.
- Do not drop a setting that switches a protection on or changes what is installed.
- Do not drop the restated `global` and `location` unless npm's files are checked instead.
