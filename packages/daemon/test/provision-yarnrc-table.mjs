import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The yarn rc allow list and its line parsing (card 4339f94a). The table is a copy of the Rust port's
// (`provision/tests.rs`, `the_literal_table_of_rc_lines`). The lines are literals on purpose: a table built
// from the accepted names would follow any mistake in them.
// Run: 1) pnpm build, 2) node packages/daemon/test/provision-yarnrc-table.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { yarnRcRefusal, isHarmlessYarnVariable } = await import("../dist/git/provision-yarnrc.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-yarnrc-"));

/** What the rc file `name` holding `text` answers for its own directory. */
async function refusal(name, text) {
  fs.writeFileSync(path.join(dir, name), text);
  const answer = await yarnRcRefusal(dir);
  fs.rmSync(path.join(dir, name));
  return answer;
}

const yarn1Accepted = [
  "registry \"https://registry.invalid/\"",
  "\"@scope:registry\" \"https://registry.invalid/\"",
  "\"//registry.invalid/:_authToken\" \"t\"",
  "\"//registry.invalid/:always-auth\" true",
  "always-auth true",
  "_authToken \"t\"",
  "_auth \"t\"",
  "_password \"t\"",
  "proxy \"http://proxy.invalid:8080\"",
  "https-proxy: \"http://proxy.invalid:8080\"",
  "strict-ssl false",
  "ca \"x\"",
  "cafile \"/etc/ssl/ca.pem\"",
  "cert \"x\"",
  "key \"x\"",
  "network-timeout 600000",
  "network-concurrency 4",
  "email a@b.invalid",
  "username someone",
  "lastUpdateCheck 1580389148099",
  "save-exact true",
  "save-prefix \"~\"",
  "init-author-name \"A B\"",
  "init-author-email a@b.invalid",
  "init-author-url \"https://b.invalid\"",
  "init-version 1.0.0",
  "init-license MIT",
  "init-private true",
  "version-tag-prefix \"v\"",
  "version-git-tag false",
  "version-commit-hooks false",
  "cache-folder \"C:\\\\cache\"",
  "global-folder \"/var/yarn\"  # a comment",
  // Not in the Rust table: an escaped quote does not end the value.
  "email \"a\\\"b\"",
];
const berryAccepted = [
  "npmRegistryServer: \"https://registry.invalid\"",
  "npmScopes:\n  scope:\n    npmAuthToken: t",
  "npmRegistries:\n  \"//registry.invalid\":\n    npmAuthToken: t",
  "npmAuthToken: t",
  "npmAuthIdent: \"a:b\"",
  "npmAlwaysAuth: true",
  "httpProxy: \"http://proxy.invalid\"",
  "httpsProxy: \"http://proxy.invalid\"",
  "httpTimeout: 60000",
  "httpRetry: 3",
  "httpsCaFilePath: /etc/ssl/ca.pem",
  "httpsCertFilePath: /c",
  "httpsKeyFilePath: /k",
  "enableStrictSsl: false",
  "unsafeHttpWhitelist:\n  - registry.invalid",
  "networkConcurrency: 4",
  "networkSettings:\n  \"*.invalid\":\n    enableNetwork: false",
  "enableTelemetry: false",
  "telemetryInterval: 7",
  "telemetryUserId: x",
  "lastUpdateCheck: 1580389148099",
  "cacheFolder: /var/cache",
  "globalFolder: /var/yarn",
  "enableGlobalCache: true",
  // Not in the Rust table: a single-quoted key.
  "'httpRetry': 3",
];
// The line, and the key the refusal names.
const yarn1Refused = [
  ["yarn-path \"../yarn.js\"", "yarn-path"],
  ["modules-folder \"../x\"", "modules-folder"],
  ["lockfile-folder \"../x\"", "lockfile-folder"],
  ["cwd \"../x\"", "cwd"],
  ["script-shell \"/x\"", "script-shell"],
  ["use-yarnrc \"/x\"", "use-yarnrc"],
  ["yarn-offline-mirror \"/x\"", "yarn-offline-mirror"],
  ["yarn-offline-mirror-pruning true", "yarn-offline-mirror-pruning"],
  ["--install.modules-folder \"../x\"", "--install.modules-folder"],
  ["\"--modules-folder\" \"../x\"", "--modules-folder"],
  ["--registry \"https://registry.invalid/\"", "--registry"],
  ["--add.save-exact true", "--add.save-exact"],
  ["\"//registry.invalid/:yarn-path\" \"x\"", "//registry.invalid/:yarn-path"],
  ["\"@scope:yarn-path\" \"x\"", "@scope:yarn-path"],
  ["never-heard-of-it true", "never-heard-of-it"],
];
const berryRefused = [
  ["yarnPath: .yarn/releases/yarn.cjs", "yarnPath"],
  ["plugins:\n  - path: x.cjs", "plugins"],
  ["installStatePath: ../x", "installStatePath"],
  ["virtualFolder: ../x", "virtualFolder"],
  ["pnpUnpluggedFolder: ../x", "pnpUnpluggedFolder"],
  ["pnpDataPath: ../x", "pnpDataPath"],
  ["lockfileFilename: x", "lockfileFilename"],
  ["pnpmStoreFolder: ../x", "pnpmStoreFolder"],
  ["injectEnvironmentFiles:\n  - .env", "injectEnvironmentFiles"],
  ["env:\n  NODE_OPTIONS: x", "env"],
  ["bstatePath: ../x", "bstatePath"],
  ["\"yarnPath\": x", "yarnPath"],
  ["neverHeardOfIt: 1", "neverHeardOfIt"],
];
const unparseable = [
  [".yarnrc", "registry"],
  [".yarnrc", "registry \"a\" yarn-path \"b\""],
  [".yarnrc", "registry, yarn-path \"b\""],
  [".yarnrc", "registry https://registry.invalid/"],
  [".yarnrc", "registry \"open"],
  [".yarnrc", "env:\n  NODE_OPTIONS \"x\""],
  [".yarnrc", "  yarn-path \"b\""],
  [".yarnrc.yml", "  yarnPath: b"],
  [".yarnrc.yml", "{yarnPath: b}"],
  [".yarnrc.yml", "httpRetry:3"],
  [".yarnrc.yml", "- yarnPath"],
  [".yarnrc.yml", "<<: *x"],
  // Not in the Rust table: JavaScript counts U+FEFF as whitespace, which would skip this line as nested.
  [".yarnrc.yml", "httpRetry: 3\n\ufeffyarnPath: b"],
  // Not in the Rust table, one per parsing rule: a space after the key, a backslash in a key, a space before
  // `#`, an indented line under a yarn 1 key, a comma ending a key.
  [".yarnrc", "\"registry\"\"x\""],
  [".yarnrc", "\"@a\\b:registry\" \"x\""],
  [".yarnrc.yml", "\"yarn\\x50ath\": x"],
  [".yarnrc", "registry \"a\"#x"],
  [".yarnrc", "registry \"a\"\n  yarn-path \"b\""],
  [".yarnrc", "registry, \"x\""],
];

try {
  for (const line of yarn1Accepted) {
    check(`.yarnrc accepts ${JSON.stringify(line)}`, (await refusal(".yarnrc", `${line}\n`)) === null);
  }
  for (const line of berryAccepted) {
    check(`.yarnrc.yml accepts ${JSON.stringify(line)}`, (await refusal(".yarnrc.yml", `# a comment\n\n${line}\n`)) === null);
  }
  for (const [name, rows] of [[".yarnrc", yarn1Refused], [".yarnrc.yml", berryRefused]]) {
    for (const [line, key] of rows) {
      const expected = `a ${name} above the worktree sets \`${key}\`, which is not a known-harmless setting`;
      check(`${name} refuses ${JSON.stringify(line)}`, (await refusal(name, `${line}\n`)) === expected);
    }
  }
  for (const [name, line] of unparseable) {
    const expected = `a ${name} above the worktree has a line that cannot be read as one setting`;
    check(`${name} cannot read ${JSON.stringify(line)}`, (await refusal(name, `${line}\n`)) === expected);
  }
  check("a bare CR ends a line", (await refusal(".yarnrc", "registry \"a\"\ryarn-path \"b\"\n"))?.includes("sets `yarn-path`") === true);

  for (const [name, line, key] of [[".yarnrc", "yarn-path \"x\"", "yarn-path"], [".yarnrc.yml", "yarnPath: x", "yarnPath"]]) {
    check(`${name}: a byte-order mark hides no first key`,
      (await refusal(name, `\ufeff${line}\n`))?.includes(`sets \`${key}\``) === true);
  }
  check("a byte-order mark before a harmless setting is accepted", (await refusal(".yarnrc", "\ufeffregistry \"a\"\n")) === null);

  // what a refusal shows of a key: no credential, no control character, 60 characters
  const shownKey = async (key) => /sets `(.*)`, which/s.exec((await refusal(".yarnrc", `"${key}" "x"\n`)) ?? "")?.[1];
  check("a refusal shows no URL credential", (await shownKey("//user:hunter2@registry.invalid/:yarn-path")) === "//***@registry.invalid/:yarn-path");
  check("a refusal shows no token value", (await shownKey("x_authToken=hunter2")) === "x_authToken=***");
  check("a refusal strips control characters", (await shownKey("a\u0007b\u0001c")) === "abc");
  // An escape sequence goes whole, not only its ESC (docs/decisions/9a7fe016).
  check("a refusal strips a whole escape sequence and keeps the letters around it", (await shownKey("e\u001b[31mf")) === "ef");
  check("a refusal caps the key at 60 characters", (await shownKey("k".repeat(100))) === "k".repeat(60));

  fs.writeFileSync(path.join(dir, ".yarnrc"), "# comment\n".repeat(120_000));
  check("an rc over the size cap refuses", (await yarnRcRefusal(dir)) === "a .yarnrc above the worktree cannot be read");
  fs.rmSync(path.join(dir, ".yarnrc"));
  fs.mkdirSync(path.join(dir, ".yarnrc"));
  check("an rc that is not a file refuses", (await yarnRcRefusal(dir)) === "a .yarnrc above the worktree cannot be read");
  fs.rmdirSync(path.join(dir, ".yarnrc"));

  const kept = ["CACHE_FOLDER", "NPM_AUTH_TOKEN", "registry", "HTTPS_PROXY", "ENABLE_TELEMETRY"];
  const dropped = ["PATH", "modules_folder", "PNPM_STORE_FOLDER", "INJECT_ENVIRONMENT_FILES", "Rc_Filename"];
  for (const rest of kept) check(`YARN_${rest} passes`, isHarmlessYarnVariable(rest));
  for (const rest of dropped) check(`YARN_${rest} is withheld`, !isHarmlessYarnVariable(rest));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
