#!/usr/bin/env node
// Selftest of lib/notes.mjs: notes are counted by tag occurrence, so notes coalesced into one turn still count one each.
import { notesOf, occurrencesOf } from "../lib/notes.mjs";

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

if (failed) { console.error(`${failed} notes selftest check(s) failed`); process.exit(1); }
