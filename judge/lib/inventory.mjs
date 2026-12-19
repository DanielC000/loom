// The reference route/tool inventory extracted from the frozen TS source (see traceability/extract-inventory.mjs).
import fs from "node:fs";
import path from "node:path";
import { JUDGE_ROOT } from "./daemon.mjs";

export const BOGUS_ID = "00000000-0000-4000-8000-000000000000";
export const inventory = (name) => fs.readFileSync(path.join(JUDGE_ROOT, "traceability", name), "utf8").trim().split("\n").slice(1).map((l) => l.replace(/\r$/, "").split("\t"));
export const concretePath = (p) => p.replace(/:[A-Za-z]+/g, BOGUS_ID);
