#!/usr/bin/env node
// Selftest of lib/notes.mjs: notes are counted by tag occurrence, so notes coalesced into one turn still count one each.
import { brokenSpawnNoticeCount, neverStartedAges, notesOf, occurrencesOf } from "../lib/notes.mjs";

let failed = 0;
const t = (name, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) failed++; };

const SEP = "\n\n────────\n\n";
const A = "[loom:a-note]";
const B = "[loom:b-note]";
const turnsOf = (prompts, tag) => prompts.filter((p) => p.includes(tag)).length; // what the scenarios counted before

const twoInOneTurn = [`${A} first${SEP}${B} between${SEP}${A} second`];
const split = notesOf(twoInOneTurn, A);
t("two notes of one tag joined in one turn count two, where counting turns would say one", split.length === 2 && turnsOf(twoInOneTurn, A) === 1);
t("each note runs from its own tag onwards", split[0].startsWith(`${A} first`) && split[1] === `${A} second`);
t("a note of a different tag between them is not counted, and rides inside the first note", notesOf(twoInOneTurn, B).length === 1 && split[0].includes(B));
t("notes spread over separate turns count the same as when coalesced", notesOf([`${A} one`, `x ${A} two`], A).length === 2);
t("a turn without the tag counts nothing", notesOf(["plain", `${B} other`], A).length === 0);
t("an empty list counts nothing", notesOf([], A).length === 0);
t("a duplicated note in one turn is counted twice", notesOf([`${A} same${SEP}${A} same`], A).length === 2);

const dup = [`hello peer${SEP}hello peer`];
t("a message duplicated into one turn counts two by occurrence, where counting turns says one", occurrencesOf(dup, "hello peer") === 2 && dup.filter((p) => p.includes("hello peer")).length === 1);
t("occurrences add up across turns and a text that is absent counts nothing", occurrencesOf(["x hello peer", "hello peer y"], "hello peer") === 2 && occurrencesOf(["plain"], "hello peer") === 0 && occurrencesOf([], "hello peer") === 0);

const W = "448e512c-523c-46cf-875b-6e2d398a40a8";
const never = (age, id = W) => `[loom:worker-spawn-broken] worker ${id} (task t1) went idle WITHOUT ever starting a turn (${age}): cause`;
const young = neverStartedAges([never("~22s since this pty last (re)started")], W);
t("a notice reporting ~22s (the m8701 text) reads as 22, under the 60 s holdoff", young.length === 1 && young[0] === 22 && !(young[0] >= 60));
t("a notice reporting ~60s reads as 60 and passes the holdoff comparison", neverStartedAges([never("~60s since this pty last (re)started")], W)[0] >= 60);
const unknown = neverStartedAges([never("elapsed time unknown (not live in this process)")], W);
t("a never-started notice with no parseable age reads NaN, so the holdoff comparison fails loud", unknown.length === 1 && Number.isNaN(unknown[0]) && !(unknown[0] >= 60));
t("a notice of another worker, another tag or another wording is not read", neverStartedAges([never("~70s since this pty last (re)started", "other"), "[loom:worker-idle] worker " + W + " went idle WITHOUT ever starting a turn (~70s since this pty last", `[loom:worker-spawn-broken] worker ${W} turn-1 kickoff could NOT be confirmed`], W).length === 0);
t("two notices coalesced into one turn are read as two", neverStartedAges([never("~22s since this pty last (re)started") + SEP + never("~61s since this pty last (re)started")], W).join() === "22,61");

const esc = (id) => `[loom:worker-spawn-broken] worker ${id} (task t1)'s turn-1 kickoff could NOT be confirmed delivered`;
t("two kickoff-escalation notices riding one turn count two, where counting turns that start with the tag says one", brokenSpawnNoticeCount([esc(W) + SEP + esc(W)], W) === 2 && [esc(W) + SEP + esc(W)].filter((p) => p.startsWith("[loom:worker-spawn-broken]")).length === 1);
t("a notice after a restart note in the same turn is counted, one for another worker or another tag is not", brokenSpawnNoticeCount(["[loom:daemon-restarted] x" + SEP + esc(W), esc("other"), "[loom:worker-idle] worker " + W + " x"], W) === 1);

if (failed) { console.error(`${failed} notes selftest check(s) failed`); process.exit(1); }
