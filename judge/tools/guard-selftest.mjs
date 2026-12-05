#!/usr/bin/env node
// Negative control for the runner's hermeticity guard: the predicate must flag an enabled companion holding a bot token and nothing else.
import assert from "node:assert/strict";
import { companionLeaks } from "../lib/teardown.mjs";

const configs = [
  { sessionId: "tok-enabled", tokenConfigured: true },
  { sessionId: "tok-disabled", tokenConfigured: true },
  { sessionId: "inapp-enabled", tokenConfigured: false },
];
const statuses = [
  { sessionId: "tok-enabled", enabled: true },
  { sessionId: "tok-disabled", enabled: false },
  { sessionId: "inapp-enabled", enabled: true },
];
assert.deepEqual(companionLeaks(configs, statuses), ["tok-enabled"], "known-bad list must be flagged exactly");
assert.deepEqual(companionLeaks(configs.slice(1), statuses.slice(1)), [], "a disabled token holder and an in-app companion are clean");
assert.deepEqual(companionLeaks(undefined, undefined), [], "no data is clean");
console.log("guard-selftest OK: flags enabled+token only");
