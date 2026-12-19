// Writes src/seed_text.json from this repo's reference copy of the TS seeders (setup/seed.ts, platform/seed.ts):
//   node crates/loom-contract/tests/gen-seed-text.mjs          write it
//   node crates/loom-contract/tests/gen-seed-text.mjs --check  exit 1 when the committed file differs from what the source gives
// Regenerate it whenever a prompt, a prior value or the checklist changes. The Rust seeders embed the file (`seed_text.rs`), so no prompt
// is ever copied by hand. The seed files import the daemon, so they are not loaded: each constant's literal is cut out of the source
// text and evaluated alone.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.join(here, "../../../packages/daemon/src", rel), "utf8");
const target = path.join(here, "../src/seed_text.json");

// Index just past the closing delimiter of the literal that starts at `i` (a template literal or a bracketed expression).
function literalEnd(src, i) {
  const open = src[i];
  if (open === "`" || open === '"' || open === "'") {
    for (let j = i + 1; j < src.length; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === open) return j + 1;
    }
    throw new Error("unterminated string or template literal");
  }
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === "/" && src[j + 1] === "/") j = src.indexOf("\n", j);
    else if (c === "/" && src[j + 1] === "*") j = src.indexOf("*/", j) + 1;
    else if (c === '"' || c === "'" || c === "`") j = literalEnd(src, j) - 1;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  throw new Error("unterminated bracket");
}

function constant(src, name, scope = {}) {
  const decl = src.search(new RegExp(`const ${name}\\b`));
  if (decl < 0) throw new Error(`${name} not found`);
  let i = src.indexOf("=", decl) + 1;
  while (/\s/.test(src[i])) i++;
  const text = src.slice(i, literalEnd(src, i));
  return new Function(...Object.keys(scope), `return ${text}`)(...Object.values(scope));
}

const setup = read("setup/seed.ts");
const platform = read("platform/seed.ts");

const pair = (src, current, prior) => ({ current: constant(src, current), prior: constant(src, prior) });

const leadPrompt = constant(platform, "PLATFORM_LEAD_PROMPT");
const auditPrompt = constant(platform, "PLATFORM_AUDIT_PROMPT");
const leadPrior = constant(platform, "PLATFORM_LEAD_PROMPT_PRIOR_VALUES");
const auditPrior = constant(platform, "PLATFORM_AUDIT_PROMPT_PRIOR_VALUES");
const scope = {
  PLATFORM_LEAD_PROMPT: leadPrompt,
  PLATFORM_AUDIT_PROMPT: auditPrompt,
  PLATFORM_LEAD_PROMPT_PRIOR_VALUES: leadPrior,
  PLATFORM_AUDIT_PROMPT_PRIOR_VALUES: auditPrior,
  PLATFORM_LEAD_PROMPT_PHASE_NOTE: constant(platform, "PLATFORM_LEAD_PROMPT_PHASE_NOTE"),
  PLATFORM_AUDIT_PROMPT_PHASE_NOTE: constant(platform, "PLATFORM_AUDIT_PROMPT_PHASE_NOTE"),
};

const out = {
  setup: {
    assistant: pair(setup, "SETUP_ASSISTANT_PROMPT", "SETUP_ASSISTANT_PROMPT_PRIOR_VALUES"),
    lead: pair(setup, "PLATFORM_LEAD_OPERATOR_PROMPT", "PLATFORM_LEAD_OPERATOR_PROMPT_PRIOR_VALUES"),
    auditor: pair(setup, "WORKSPACE_AUDITOR_PROMPT", "WORKSPACE_AUDITOR_PROMPT_PRIOR_VALUES"),
    companion: pair(setup, "COMPANION_PROMPT", "COMPANION_PROMPT_PRIOR_VALUES"),
    checklist: constant(setup, "SETUP_CHECKLIST"),
  },
  platform: {
    lead: { current: leadPrompt, prior: leadPrior },
    audit: { current: auditPrompt, prior: auditPrior },
    migrationKey: constant(platform, "PLATFORM_PROMPT_MIGRATION_KEY"),
    agents: constant(platform, "PLATFORM_AGENTS", scope),
    refresh: constant(platform, "PLATFORM_PROMPT_REFRESH", scope),
  },
};

const text = `${JSON.stringify(out, null, 1)}\n`;
if (process.argv.includes("--check")) {
  const same = readFileSync(target, "utf8").replaceAll("\r\n", "\n") === text;
  console.log(same ? "seed_text.json is current" : "seed_text.json differs from the reference source");
  process.exit(same ? 0 : 1);
}
writeFileSync(target, text);
console.log(`wrote ${target}`);
