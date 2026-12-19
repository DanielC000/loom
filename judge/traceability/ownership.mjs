// The route, MCP tool and fixture ownership tables of docs/port-order.md section 7, parsed into lookups. The tables are the only source of ownership.

export const stepNumber = (s) => Number(/^P8-(\d+)$/.exec(s)?.[1] ?? NaN);
export const DROPPED = "dropped";
export const EXTERNAL = "external";

const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const ticked = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

function section7(md) {
  const at = md.search(/^## 7\./m);
  if (at < 0) throw new Error("port-order.md has no section 7");
  return md.slice(at).split("\n").map((l) => l.replace(/\r$/, ""));
}

function tables(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("|") || !/^\|[\s:|-]+\|$/.test(lines[i + 1] ?? "")) continue;
    const header = cells(lines[i]);
    const rows = [];
    let j = i + 2;
    while (j < lines.length && lines[j].startsWith("|")) rows.push({ line: lines[j], cells: cells(lines[j++]) });
    out.push({ header, rows });
    i = j;
  }
  return out;
}

function owner(cell, line) {
  const o = ticked(cell)[0];
  if (o !== DROPPED && o !== EXTERNAL && !Number.isFinite(stepNumber(o))) throw new Error(`section 7 row has no owner of the form \`P8-n\`, \`${DROPPED}\` or \`${EXTERNAL}\`: ${line}`);
  return o;
}

export function parseOwnership(md) {
  const found = tables(section7(md));
  const pick = (first) => {
    const t = found.filter((x) => x.header[0] === first);
    if (t.length !== 1) throw new Error(`section 7 needs exactly one table headed "${first}", found ${t.length}`);
    return t[0];
  };
  const pickOptional = (first) => found.filter((x) => x.header[0] === first).flatMap((x) => x.rows);
  const routes = pick("Route pattern").rows.flatMap((r) => {
    const patterns = ticked(r.cells[0]);
    if (!patterns.length) throw new Error(`route row names no pattern: ${r.line}`);
    return patterns.map((p) => ({ pattern: p, segs: p.split("/").slice(1), owner: owner(r.cells[1], r.line) }));
  });
  const tools = pick("MCP router").rows.map((r) => {
    const [router] = ticked(r.cells[0]);
    const names = ticked(r.cells[1]);
    if (!router || !names.length) throw new Error(`tool row needs a router and tools (or \`*\`): ${r.line}`);
    return { router, tools: names.includes("*") ? "*" : new Set(names), owner: owner(r.cells[2], r.line) };
  });
  const fixtures = pick("Fixture").rows.map((r) => {
    const [at] = ticked(r.cells[1]);
    if (!at) throw new Error(`fixture row names nothing it is defined at: ${r.line}`);
    const kind = at.includes("#") ? "unit" : at.endsWith(".mjs") && at.includes("/") ? "file" : "literal";
    return { kind, at, owner: owner(r.cells[2], r.line), mounts: ticked(r.cells[3] ?? ""), opaque: /^opaque$/.test((r.cells[3] ?? "").trim()) };
  });
  const prunes = pickOptional("Sweep").flatMap((r) => {
    const [scenario] = ticked(r.cells[0]);
    const [route] = ticked(r.cells[1]);
    const scope = r.cells[2];
    if (!scenario || !route || !/^[A-Z]\d\d/.test(scope)) throw new Error(`sweep prune row needs a scenario, a "METHOD /path" and a scope mark (P06, T03, ...): ${r.line}`);
    return [{ scenario, route, scope }];
  });
  const overrides = new Map(pickOptional("Scenario").map((r) => {
    const [id] = ticked(r.cells[0]);
    if (!id || !r.cells[2]) throw new Error(`scenario override row needs an id and a reason: ${r.line}`);
    return [id, { owner: owner(r.cells[1], r.line), why: r.cells[2] }];
  }));
  const pathResolutions = new Map(pickOptional("Path text").map((r) => {
    const [text] = ticked(r.cells[0]);
    const routes = ticked(r.cells[1]);
    if (!text || !routes.length || !r.cells[2]) throw new Error(`path resolution row needs a path text, its routes and a reason: ${r.line}`);
    return [text, routes];
  }));
  const bodyKeys = pickOptional("Body key").map((r) => {
    const [key] = ticked(r.cells[0]);
    if (!key || !/^[A-Z]\d\d/.test(r.cells[2])) throw new Error(`body key row needs a key and a scope mark: ${r.line}`);
    return { key, owner: owner(r.cells[1], r.line), scope: r.cells[2] };
  });
  return { routes, tools, fixtures, prunes, overrides, bodyKeys, pathResolutions };
}

/** The table row that owns an inventory route (`/api/projects/:id/git/log`): the most literal segments win, an exact-length pattern beats a `*` one. */
export function ownerOfRoute(table, route) {
  const segs = route.split("/").slice(1);
  let best = null;
  for (const row of table.routes) {
    const score = matchScore(row.segs, segs);
    if (score && (!best || score > best.score)) best = { row, score };
  }
  return best?.row ?? null;
}

function matchScore(pattern, segs) {
  const wild = pattern[pattern.length - 1] === "*";
  const fixed = wild ? pattern.slice(0, -1) : pattern;
  if (wild ? segs.length < fixed.length : segs.length !== fixed.length) return 0;
  let literal = 0;
  for (let k = 0; k < fixed.length; k++) {
    if (fixed[k].startsWith(":")) continue;
    if (fixed[k] !== segs[k]) return 0;
    literal++;
  }
  return literal * 2 + (wild ? 0 : 1) + 1;
}

/** The owner of `tool` called through `router`: a row naming the tool beats the router's `*` row. */
export function ownerOfTool(table, router, tool) {
  const rows = table.tools.filter((r) => r.router === router);
  const named = rows.find((r) => r.tools !== "*" && r.tools.has(tool));
  return (named ?? rows.find((r) => r.tools === "*"))?.owner ?? null;
}
