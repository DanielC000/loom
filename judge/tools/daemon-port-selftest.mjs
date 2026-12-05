#!/usr/bin/env node
// Control for DaemonProcess.start's port retry: a daemon whose picked port is held by another process exits 1 with EADDRINUSE and is retried on a new port;
// the same daemon with NO retry budget (a second held port after the first) fails loudly, so the retry cannot hide a daemon that never starts.
import assert from "node:assert/strict";
import net from "node:net";
import { DaemonProcess, freePort } from "../lib/daemon.mjs";

const hold = async () => { const s = net.createServer((sock) => sock.destroy()); await new Promise((r) => s.listen(0, "127.0.0.1", r)); return s; };
const a = await hold(), b = await hold(), c = await hold();
const ports = (list) => { const q = [...list]; return async () => q.length ? q.shift() : freePort(); };

const retried = new DaemonProcess();
retried.pickPort = ports([a.address().port, b.address().port]);
await retried.start();
assert.notEqual(retried.port, a.address().port, "the daemon moved off the held port");
assert.equal((await fetch(`${retried.base}/api/version`)).ok, true, "and is serving on the new one");
await retried.stop();

const exhausted = new DaemonProcess();
exhausted.pickPort = ports([a.address().port, b.address().port, c.address().port]);
await assert.rejects(() => exhausted.start(), /daemon exited early/, "three held ports in a row is a real failure, not retried forever");
await exhausted.stop();
for (const s of [a, b, c]) s.close();
console.log("daemon-port selftest: ok");
