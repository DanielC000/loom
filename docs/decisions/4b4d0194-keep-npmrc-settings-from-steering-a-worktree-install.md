# 4b4d0194: keep a setting from outside a worktree from steering its install

Scope: `git/provision-ask.ts`, `git/provision-workspace-yaml.ts`, `git/provision-npm-env.ts`, `git/provision-npmrc.ts`, `provisionEnv`, `installEnv` and `walk` (`git/provision-root.ts`), the questions and the withheld-names log line in `provisionWorktreeDeps`, and `scrub` (`git/provision-mask.ts`). Follows `4339f94a`.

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
  - pnpm: `modules-dir`, `virtual-store-dir`, `lockfile-dir` and `workspace-dir`, of every version. yarn: `yarn --version` first (2 or later reads no `.npmrc` and is asked nothing more), then `yarn-offline-mirror`; pruning does nothing without a mirror.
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
- **A cut answer is never read.** The runner keeps the last 4000 characters of stdout and says when more came; the install is then refused as too long. The kept end of a long value read as a plain folder inside.
- **stdout is decoded as a whole**, and the reader refuses U+2066 to U+2069 with the other direction controls.
- **The answered folder is read through the planner's gate** (`provision-reads.ts`), one walk after the other: at most two stalled reads daemon-wide, and none more for a folder already stalled. A healthy install waits for a place within the question budget. The gate's own message names a folder, which here can be the answer, so the question's reason is replaced by one naming only the key. The gate is shared by every worktree, so a flight carries what may be said of it apart from the folder reads are told apart by: a reader made to judge an answer gives a neutral label, and a stalled read, a full gate or a planner's timeout says only that, to any other walk too.
- **A question or check with no time left says it was not asked or not checked.**
- **One file check remains**, for yarn, in the folders above the worktree other than a home folder: `script-shell` (in any spelling with `-` and `_`, which the managers take for the same key), a `[section]` and a key with a quote, backslash, `;` or `#`. These choose what yarn runs, which no `config get` shows. A value is never parsed or shown. The reads go through the planner's gate, capped at 1 MiB.
- **Variables are withheld by a closed list** (`provision-npm-env.ts`); every other `npm_config_*` and `pnpm_config_*` name passes, in any case and with `-` or `_`. The environment is the owner's and a worker cannot set it: an allow list dropped ordinary names (`ignore_engines`, `platform`, `unsafe_perm`, `puppeteer_skip_download`) and changed installs that had worked. One log line per install lists what was withheld, names only.
- **yarn's own protection variables pass only with the protecting value** (`ignore_scripts=true`; Berry's `enable_scripts=false`, `enable_immutable_installs=true`, `enable_hardened_mode=true`, `checksum_behavior=throw`, `enable_network=false`). Any other value follows the rc-line rule. yarn 1 takes no notice of `npm_config_ignore_scripts`, even outside Loom.
- **The owner may choose programs**, in the environment or in their own file in a home folder (`script_shell`, `[env]`, `node_options`, `pnpmfile`): out of scope here.

## The workspace file (card `2f677d51`)

`lockfile-dir` names the project whose lockfile and `node_modules` pnpm takes as the ones to write. Run through `provisionWorktreeDeps` before this change, on a worktree with no dependencies, each logged OK while another project was rewritten: from the user's `.npmrc` on pnpm 9.15.9, 10.6.4 and 10.32.1; from the worktree's `pnpm-workspace.yaml` on 10.6.4, 10.32.1 and 11.7.0.

10.6.4 obeys `lockfileDir`, `virtualStoreDir` and `modulesDir` from that file and answers `config get` as if they were unset, or with the user file's value. Only the camelCase spellings are obeyed there. So the worktree's file is judged for each of the four folder keys (`workspaceDir` too, below), **whatever pnpm answered**:

- The key, in camel or kebab case and any letter case, is not mentioned: install. A mention is the whole key (no letter, digit, `-` or `_` on either side, so `virtualStoreDirMaxLength` is another setting), outside a full comment line.
- Mentioned once, as one top-level `key: value` line with a plain or quoted value (no escape, anchor, block scalar or `${`) and no indented line after it, which would continue the value: the folder is judged like an answer.
- Anything else refuses, naming the key and the file. A trailing comment that names a key refuses (accepted), as does the word anywhere else (a glob such as `tools/modules-dir/*`, an override of that name), so the reason says every other mention has to go. It names the camelCase key to write (`lockfileDir: value`): the kebab-case name, written in the file, sets nothing on 10.6.4 and 11.7.0. 9.15.9 takes neither `virtualStoreDir` nor `modulesDir` from the file, so there the advice sets nothing.
- No file, or a directory of that name: install. A file that cannot be read, or is over 1 MiB: refuse.

`workspaceDir` is the fourth key: asked (`config get workspace-dir`) and judged in the file, like the other three. 10.32.1 and 11.7.0 obey it as they obey `lockfileDir`: run before it was judged, a worktree with a dependency and another project installed from a different store, the install exited 1 and had by then deleted that project's `node_modules/.pnpm` and `.modules.yaml`. 9.15.9 and 10.6.4 did not obey it, and refuse an outside one all the same. An ordinary project answers `undefined` on all four.

The file alone was not enough (card `2dd7ff17`): 10.32.1 and 11.7.0 rewrite a key before reading it (`${VAR-default}` in it, or a YAML escape), so `workspace${ZZ-Dir}: ../../other` sets `workspaceDir` and is no mention in the text. Run through `provisionWorktreeDeps` while only the file was judged, both versions, with either spelling: a worktree with nothing to install logged OK and rewrote the other project's lockfile and `.modules.yaml`; with a dependency and the other project on another store, the install exited 1 after deleting its `node_modules/.pnpm`. Both answer `config get` with the outside folder, for this key and the other three, which is what refuses it. No other place-like field of pnpm's config changes anything outside: a review ran every one of them (143 to 168 names a version) on 10.6.4, 10.32.1 and 11.7.0; `storeDir`, `pnpmHomeDir` and `cacheDir` only add files of their own.

A `pnpm-workspace.yaml` above the worktree is not judged: with `--ignore-workspace`, 9.15.9, 10.6.4, 10.32.1 and 11.7.0 take nothing from it.

Not chosen: `--lockfile-dir=.` on the install kept it inside, but broke the frozen install of a `shared-workspace-lockfile=false` workspace on 9.15.9, 10.6.4 and 10.32.1. Refusing every unclear version would have refused ordinary workspaces.

No pnpm of the four obeys the older names `lockfileDirectory`, `lockfile-directory` or `shrinkwrapDirectory` from the file, nor `lockfile-directory` or `shrinkwrap-directory` from `.npmrc`.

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

The `pnpm-workspace.yaml` row is why that file is judged directly (above).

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

- **On 10.6.4, a key written with a YAML escape** (`"virtualStore\x44ir"`) is obeyed for `lockfileDir`, `virtualStoreDir` and `modulesDir`, is no mention in the text, and `config get` answers `undefined`. Run on Linux: an escaped `lockfileDir` on a worktree with nothing to install rewrote the other project; the other two keys made their folder outside. A `${VAR-default}` key has no effect on 10.6.4, and 9.15.9 obeyed neither form. 10.32.1 and 11.7.0 answer both forms, so they are refused there. Likewise, not run here: a real key after a string closed on a line that starts with `#`, inside a multi-line quoted value of a flow mapping, is no mention. Both are deliberate deceit by somebody who can already run commands there.
- **`workspace-dir=<another folder>` in the owner's own `~/.npmrc` is refused** on 9.15.9, 10.6.4 and 10.32.1, although such an install did no harm before it was asked; 11.7.0 does not report it and installs. Accepted as the safe side. Run by the reviews of card `2dd7ff17`: through Rust on Linux for all three, and on TypeScript for 10.6.4 and 10.32.1.
- `lockfileDir: ~` is YAML's null, and is refused as the home folder: the safe side.
- **A workspace member's own `.npmrc`, with `shared-workspace-lockfile=false`,** can lead outside through `modules-dir`, `virtual-store-dir` or `lockfile-dir` on pnpm 9 and 10. It is a file of the repository, with the trust of its package scripts (card `baba82bb`).
- `node-options` in a `.npmrc` above the worktree is not judged, although yarn hands it to scripts.
- **yarn 1 creates the offline mirror folder while answering `config get`,** so a refused mirror outside can leave an empty folder. Without the question the install creates and fills it.
- pnpm 9 and 10 put an absolute `modules-dir` under the project, so it stays inside; it is refused all the same.
- `storeDir`, `pnpmHomeDir` and `cacheDir` only add files outside, in the folder they name; none is judged.
- **`packages: ../../other` in the workspace file, with that project listed in the lockfile,** rewrites the other project's `node_modules` on all four pnpm versions above.
- **Two hung answered folders refuse every other install** until a read returns (accepted, as two hung folders do in `4339f94a`).
- Settings that were not tried.
- A file that changes between the question and the install.
- Neither a question nor an install is killed when the daemon stops.
- Not run: macOS; corepack's shims; yarn's root-only file (`/usr/local/share`, needs root; the same process answers and installs); yarn before 1.22.
- A variable name with `/` or `:` in it does not survive `/bin/sh`, which the install runs through, on a system where that is dash.

## Do not

- Do not ask in another command shape, environment or folder than the install's, or through another runner. Do not add a colour or JSON variable to the question.
- Do not settle a question on the child's exit: wait until its output is closed.
- Do not read an answer that is not one plain path as a folder or as unset, or any part of a cut one.
- Do not judge the workspace file only when pnpm answered nothing, widen its one accepted form, or add a YAML reader: positive form or refuse.
- Do not judge a pnpm folder setting in the file only: ask for it too, since a key pnpm rewrites is no mention in the text.
- Do not show the read gate's message for an answered folder, and in the gate say a flight's label, never its folder: reads are shared by every worktree.
- Do not put an answer, a child's output, a file's line or a variable's value in a reason or a log.
- Do not copy a manager's config reader again, or add a setting that names a folder to the file check: ask.
- Do not drop a setting that switches a protection on or changes what is installed.
- Do not drop the restated `global` and `location` unless npm's files are checked instead.
