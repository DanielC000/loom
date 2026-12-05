// run.mjs's argument front door, as a module of its own so that run.mjs can import it FIRST: ES imports execute in order, so an unknown flag or --help
// exits before any later import (the scenario inventory, the goldens, the daemon helpers) reads a file.
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

export const RUN_FLAGS = {
  value: ["--filter", "--scenario-id", "--coverage", "--jobs", "--shard", "--bail-file"],
  bool: ["--list", "--update-goldens", "--bail", "--skip-notes-check", "--mutant-run"],
  usage: "usage: node judge/run.mjs [--filter <substr>[,...] | --scenario-id <id>[,...]] [--list] [--update-goldens] [--bail] [--coverage <out.json>] [--jobs <n>] [--shard <i>/<n>] [--skip-notes-check] [--mutant-run] [--help]\nexit: 0 all selected scenarios green; 1 any red; 2 usage or harness error. With no arguments it runs every scenario (a full judge).",
};

refuseUnknownFlags(process.argv.slice(2), RUN_FLAGS);
