// Seeded random command sequences: a tiny PRNG, the seed list (env-overridable for replay), a coverage-guided driver and
// an invariant collector. A sequence is `steps` commands drawn from a seed; which commands may run comes from the model
// alone, so the command list of a seed is the same on every run. After every command the scenario asserts invariants
// through `Run.inv`. One check is emitted per (seed, invariant): green when it held on every step, red with the first
// violating step, the command trace and the exact replay command otherwise. A seed also fails when any declared command
// kind never ran.

/** mulberry32: a 32-bit seeded generator, identical on every platform. */
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    chance: (p) => next() < p,
    pick(list) { return list[Math.floor(next() * list.length)]; },
    /** `weights` is `[[item, weight], ...]` */
    weighted(weights) {
      let r = next() * weights.reduce((s, [, w]) => s + w, 0);
      for (const [item, w] of weights) { r -= w; if (r < 0) return item; }
      return weights.at(-1)[0];
    },
    shuffle(list) {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
      return out;
    },
  };
}

/** The recorded seeds, or the comma-separated `JUDGE_SEQ_SEEDS` to replay exactly those. */
export function seedsFor(recorded) {
  const env = process.env.JUDGE_SEQ_SEEDS;
  return env ? env.split(",").map((s) => Number(s.trim())) : recorded;
}


export class Run {
  constructor(c, scenarioId, domain, seed) {
    this.c = c;
    this.scenarioId = scenarioId;
    this.domain = domain;
    this.seed = seed;
    this.trace = [];
    this.kinds = new Map();
    this.kind = null;
    this.invs = new Map();
    this.failed = null;
  }

  get replay() { return `JUDGE_SEQ_SEEDS=${this.seed} node judge/run.mjs --filter ${this.scenarioId} --jobs 1`; }

  /** Name the command about to run; it heads the trace every later violation prints. */
  step(desc, kind = this.kind) {
    this.kind = kind;
    this.kinds.set(kind, (this.kinds.get(kind) ?? 0) + 1);
    this.trace.push(`${kind}: ${desc}`);
  }

  /**
   * Run at least `steps` commands, and keep going until every kind has run, up to `cap` commands. `cmds` is
   * `{ kind: { w, when(), run() } }`: `when` is a pure function of the model, `w` the base weight (number or function). A
   * kind that has not run yet is `boost` times likelier to be drawn while the model allows it. Each command calls
   * `run.step(description)` itself. `after` runs the per-step checks.
   */
  async drive(g, cmds, steps, after, { cap = steps, boost = 8 } = {}) {
    for (let i = 0; !this.failed; i++) {
      const covered = Object.keys(cmds).every((k) => this.kinds.has(k));
      if (i >= steps && (covered || i >= cap)) break;
      const open = Object.entries(cmds).filter(([, c]) => c.when());
      if (!open.length) break;
      const kind = g.weighted(open.map(([k, c]) => [k, (typeof c.w === "function" ? c.w() : c.w) * (this.kinds.has(k) ? 1 : boost)]));
      this.kind = kind;
      await cmds[kind].run();
      await after();
    }
  }

  inv(name, cond, detail) {
    const e = this.invs.get(name) ?? { held: 0, total: 0, first: null };
    e.total++;
    if (cond) e.held++;
    else if (!e.first) e.first = { step: this.trace.length, cmd: this.trace.at(-1), detail: typeof detail === "string" ? detail : JSON.stringify(detail) };
    this.invs.set(name, e);
    if (!cond && !this.failed) this.failed = name;
    return !!cond;
  }

  mix() {
    return [...this.kinds].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}x${v}`).join(" ");
  }

  /** `kinds` is every command kind the scenario claims; each must have run at least once. */
  finish(kinds, minCommands = 1) {
    if (process.env.JUDGE_SEQ_TRACE) console.log(`[${this.domain} seed ${this.seed}] ${this.trace.join(" ; ")}`);
    const missing = kinds.filter((k) => !this.kinds.has(k));
    this.c.check(`${this.domain} seed ${this.seed}: ran ${this.trace.length} commands covering all ${kinds.length} kinds (${this.mix()})`, this.failed || (this.trace.length >= minCommands && !missing.length), `never ran: ${missing.join(", ") || "-"}; ${this.trace.length} commands; replay: ${this.replay}`);
    for (const [name, e] of this.invs) {
      const label = `${this.domain} seed ${this.seed}: ${name} (held ${e.held}/${e.total} steps)`;
      const detail = e.first && `first violated at step ${e.first.step} (${e.first.cmd}): ${String(e.first.detail).slice(0, 1200)} | trace: ${this.trace.slice(-12).join(" ; ")} | replay: ${this.replay}`;
      this.c.check(label, !e.first, detail);
    }
  }
}
