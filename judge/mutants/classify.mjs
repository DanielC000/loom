// Reason class and recorded text of one mutant-run chunk, for the independent runner. The kill rule is verdict.mjs's, shared.
import { mutantVerdict } from "./verdict.mjs";

const BOOT = /daemon not ready|daemon exited early/;
const SLOW = /timed out waiting|still pending after/;
const PATH = /(?:file:\/\/\/)?[A-Za-z]:[\\/][^\s|)'"]*|\/(?:home|Users)\/[^\s|)'"]*/g;

export function scrubText(text, cap = 200) {
  if (text == null) return null;
  const home = (p) => {
    const at = p.search(/[\\/](?:judge|packages)[\\/]/);
    return at < 0 ? "<path>" : `<repo>${p.slice(at).replace(/\\/g, "/")}`;
  };
  return text.replace(PATH, home).slice(0, cap);
}

// The check label (before " -- ") is kept whole so a long label still compares equal across runs; only the detail after it is cut.
export function scrubCheck(check) {
  if (check == null) return null;
  const at = check.indexOf(" -- ");
  if (at < 0) return scrubText(check, Infinity);
  return `${scrubText(check.slice(0, at), Infinity)} -- ${scrubText(check.slice(at + 4))}`;
}

export function classify(stdout) {
  const v = mutantVerdict({ status: 1, stdout, mutant: {} });
  if (v.class === "no-scenario-result") return null;
  const text = `${v.check ?? ""} | ${v.error ?? ""}`;
  let cls = "other";
  if (v.killed) cls = "assertion";
  else if (v.class === "inconclusive-teardown") cls = v.class;
  else if (BOOT.test(text)) cls = "boot-failure";
  else if (SLOW.test(text)) cls = "timeout";
  return { class: cls, scenario: v.scenario, check: scrubCheck(v.check), error: scrubText(v.error) };
}
