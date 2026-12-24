// index.ts wires the first-prompt record, which no fixture can show (card 96c8bd32): a source-text check.
import fs from "node:fs";

const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"} - ${name}`);
  if (!cond) failures++;
};

check("the host events of the record are wired", /\.\.\.firstPromptHostEvents\(\(\): SessionService => sessions\),/.test(code));
check("the restart intent is adopted as soon as it is read",
  /const restartIntent = readRestartIntent\(\);\s*if \(restartIntent\) sessions\.adoptRestartIntent\(restartIntent\);/.test(code));
process.exit(failures === 0 ? 0 : 1);
