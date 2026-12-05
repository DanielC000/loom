// Shared by the skill store boot scenarios: planting skill directories into a stopped daemon's home and booting it over a judge-owned LOOM_ASSET_SKILLS directory.
import fs from "node:fs";
import path from "node:path";

export const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
export const readOr = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };
export const norm = (s) => String(s).replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n").replace(/\n+$/, "");
export const doc = (name, body) => `---\nname: ${name}\ndescription: ${name} desc\n---\n\n# ${name}\n\n${body}\n`;

export const paths = (c) => ({ store: path.join(c.daemon.loomHome, "skills"), base: path.join(c.daemon.loomHome, "skill-base"), assets: path.join(c.daemon.root, "assets") });
/** Stops the daemon, lets `plant` write into its home, boots it again with LOOM_ASSET_SKILLS set to the judge's asset directory (or unset when `assets` is null). */
export async function bootOver(c, { assets, plant }) {
  await c.daemon.stop({ keep: true });
  if (assets) c.daemon.extraEnv.LOOM_ASSET_SKILLS = assets; else delete c.daemon.extraEnv.LOOM_ASSET_SKILLS;
  plant?.();
  await c.daemon.start();
}
export const listing = async (c) => (await c.api.get("/api/skills")).json;
export const skill = async (c, name) => (await c.api.get(`/api/skills/${name}`)).json;
export const stateOf = (list, name) => { const s = list.find((x) => x.name === name); return s ? { customized: s.customized, updateAvailable: s.updateAvailable } : undefined; };

