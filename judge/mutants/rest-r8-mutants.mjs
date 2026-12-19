// Mutants for the REST/WS/CLI/hook B1 mapping, round 8 (scenarios/b1-rest-r8-*.mjs), ids m3000-m3029 only. Each is killed by the scenario of its filter, by a check, never by a golden or a boot failure.
const PW = "skills/permissionWidening.js";
const INJECT = "skills/inject.js";
const REPOS = "projects/repos.js";
const GW = "gateway/server.js";
const HOST = "pty/host.js";
const H = "hook-engine-session-rotation";
const T = "rest-retained-worktrees-leave-out";

const W = "rest-skill-permission-widening";
const R = "rest-released-skills";
const K = "rest-repos-registry-refuses";
const P = "rest-bundled-profile-state";

export default [
  { id: "m3000-control-identity-rest-r8-scenarios", control: true, file: "index.js", find: "", replace: "", filter: `${W},${P},${R},${K},${H},${T}`, what: "no change; the round 8 scenarios must stay green" },
  { id: "m3001-profile-boot-backfill-overwrites-a-stored-base", file: "profiles/seed.js", filter: P, find: "if (db.getProfileBaseSnapshot(p.id) != null)\n            continue; // already snapshotted — never clobber", replace: "if (false)\n            continue;", what: "a boot overwrites a bundled profile's stored base snapshot with the shipped fields" },

  { id: "m3002-widening-misses-allowed-tools", file: PW, filter: W, find: 'if (keys.includes("allowed-tools"))', replace: "if (false)", what: "an allowed-tools frontmatter key is never reported" },
  { id: "m3003-widening-ignores-flow-mapping-keys", file: PW, filter: W, find: 'if (block == null || !block.includes("{"))', replace: "if (true)", what: "keys inside a flow mapping are never labeled" },
  { id: "m3004-widening-inline-shell-ignores-the-backtick-lookbehind", file: PW, filter: W, find: "export const INLINE_SHELL_RE = /(?<!`)!`[^`\\n]+`/;", replace: "export const INLINE_SHELL_RE = /!`[^`\\n]+`/;", what: "prose with two code spans around a bang is flagged as inline shell" },
  { id: "m3005-widening-fenced-shell-needs-a-line-start", file: PW, filter: W, find: "export const FENCED_SHELL_RE = /```!/;", replace: "export const FENCED_SHELL_RE = /^```!/m;", what: "an indented, quoted or mid-line fenced shell trigger is not reported" },
  { id: "m3006-widening-field-is-an-empty-array-when-clean", file: PW, filter: W, find: "return found.length ? { permissionWidening: found } : {};", replace: "return { permissionWidening: found };", what: "a clean skill carries an empty permissionWidening array" },
  { id: "m3007-widening-leading-byte-order-mark-is-never-split", file: PW, filter: W, find: "const hasBom = content.startsWith(BOM);", replace: "const hasBom = false;", what: "a byte-order-marked skill's frontmatter is invisible to the detector" },
  { id: "m3008-widening-single-read-omits-the-field", file: GW, filter: W, find: "return { ...s, ...permissionWideningField(s.content) };", replace: "return { ...s };", what: "GET /api/skills/:name never carries permissionWidening" },
  { id: "m3009-widening-list-omits-the-field", file: "skills/store.js", filter: W, find: "...permissionWideningField(content),", replace: "", what: "GET /api/skills never carries permissionWidening" },

  { id: "m3010-released-readopt-ignores-a-stale-fingerprint", file: INJECT, filter: R, find: "if (currentFp !== expectedFingerprint) {", replace: "if (false) {", what: "a readopt with a wrong fingerprint overwrites the hand-edited copy" },
  { id: "m3011-released-readopt-overwrites-a-git-tracked-copy", file: INJECT, filter: R, find: 'if (tracked === "tracked") {', replace: "if (false) {", what: "a readopt of a git-tracked copy is not refused" },
  { id: "m3012-released-readopt-overwrites-an-unverifiable-copy", file: INJECT, filter: R, find: 'if (tracked === "unknown") {', replace: "if (false) {", what: "a readopt whose tracked state cannot be read is not refused" },
  { id: "m3013-released-diff-marks-every-file-as-differing", file: INJECT, filter: R, find: "return { path: relPath, differs: onDisk !== store };", replace: "return { path: relPath, differs: true };", what: "every file of the released diff reports differs" },
  { id: "m3014-released-file-diff-serves-any-path", file: INJECT, filter: R, find: "if (!known.has(relPath))", replace: "if (false)", what: "the file diff serves a path that is not one of the skill's files" },
  { id: "m3015-released-routes-follow-a-claude-junction-out", file: INJECT, filter: R, find: "if (escaped) {\n        console.log(`[skills] refusing ${action}:", replace: "if (false) {\n        console.log(`[skills] refusing ${action}:", what: "the released list reads the release record through a .claude junction out of the working directory" },
  { id: "m3016-released-readopt-leaves-the-skill-listed", file: INJECT, filter: R, find: "fingerprintsFile.released.delete(name);\n    fingerprintsFile.lastPlaced.set(name, [fp]);", replace: "fingerprintsFile.lastPlaced.set(name, [fp]);", what: "a readopted skill stays in the released list" },
  { id: "m3017-released-readopt-never-copies-the-store-text", file: INJECT, filter: R, find: "if (!copySkillAtomic(src, dest)) {", replace: "if (false) {", what: "a readopt answers 200 and leaves the hand edit on disk" },

  { id: "m3018-repos-rebind-omitting-repos-skips-the-registry-check", file: GW, filter: K, find: "else if ((repoPath !== undefined || vaultPath !== undefined) && p.repos.length > 0) {", replace: "else if ((repoPath !== undefined || vaultPath !== undefined) && p.repos.length > 100000) {", what: "a repoPath or vaultPath rebind that omits repos is never checked against the stored registry" },
  { id: "m3019-repos-paths-are-compared-uncanonicalized", file: REPOS, filter: K, find: "return fs.realpathSync.native(p);", replace: "return p;", what: "differently spelled paths of one directory are compared as written" },
  { id: "m3020-repos-registry-edit-ignores-a-live-worktree-session", file: GW, filter: K, find: "const liveCheck = checkLiveWorktreeSessions(deps.db, id);", replace: "const liveCheck = { ok: true };", what: "a registry edit is allowed beside a live worktree session" },
  { id: "m3021-repos-stored-stale-shaped-key-is-no-longer-grandfathered", file: REPOS, filter: K, find: "if (STALE_ASIDE_SUFFIX_RE.test(key) && !opts.existingKeys?.has(key)) {", replace: "if (STALE_ASIDE_SUFFIX_RE.test(key)) {", what: "a stored stale-shaped key blocks every later rebind and echo" },
  { id: "m3022-repos-stored-case-pair-is-no-longer-grandfathered", file: REPOS, filter: K, find: "const bothPreexisting = !!opts.existingKeys?.has(key) && !!opts.existingKeys?.has(foldPartner);", replace: "const bothPreexisting = false;", what: "a stored case-only-distinct pair blocks every later rebind and echo" },
  { id: "m3023-repos-keys-are-not-case-folded", file: REPOS, filter: K, find: "const keyFold = key.toLowerCase();", replace: "const keyFold = key;", what: "case-only-distinct keys are accepted" },

  { id: "m3024-hook-session-start-keeps-the-first-engine-id-for-ever", file: HOST, filter: H, find: "typeof hook.session_id === \"string\" && hook.session_id.toLowerCase() !== (live.engineSessionId ?? \"\").toLowerCase()", replace: "typeof hook.session_id === \"string\" && !live.engineSessionId", what: "a second SessionStart with another engine session id is discarded" },
  { id: "m3025-hook-session-start-repeat-of-the-same-id-rotates", file: HOST, filter: H, find: "typeof hook.session_id === \"string\" && hook.session_id.toLowerCase() !== (live.engineSessionId ?? \"\").toLowerCase()", replace: "typeof hook.session_id === \"string\"", what: "a repeat SessionStart with the tracked id files a rotation" },
  { id: "m3026-hook-session-start-live-id-never-moves", file: HOST, filter: H, find: "live.engineSessionId = id;\n        this.events.onEngineSessionId(sessionId, id, previousEngineId);", replace: "if (!previousEngineId) live.engineSessionId = id;\n        this.events.onEngineSessionId(sessionId, id, previousEngineId);", what: "after a rotation the live session keeps the first engine session id and so keeps reading its transcript" },
  { id: "m3027-hook-rotation-event-swaps-the-old-and-new-ids", file: "sessions/service.js", filter: H, find: "detail: { previousEngineSessionId: previousEngineId, newEngineSessionId: newEngineId },", replace: "detail: { previousEngineSessionId: newEngineId, newEngineSessionId: previousEngineId },", what: "the rotation event names the ids the wrong way round" },
  { id: "m3028-retained-redirected-worktree-is-not-marked-as-refused", file: "sessions/service.js", filter: T, find: "...(result.verificationRefused ? { verificationRefused: true, refusalDetail: result.refusalDetail } : {}),", replace: "...({}),", what: "a retained worktree whose probe was refused carries no refusal marker or detail" },
  { id: "m3029-retained-nothing-protects-a-live-workers-worktree", file: "sessions/service.js", filter: T, find: "const reason = protectedSessionIds.has(s.id) ? \"restart-or-crash-recovery\" : isLive ? \"live\" : isParked ? \"parked-open-card\" : null;", replace: "const reason = null;", what: "neither the boot's protected set nor a session being live protects its worktree from the boot pass" },
];
