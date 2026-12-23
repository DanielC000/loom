// Shared setup for the agent mail-send tests (card 20eee6b2): a real Db in the caller's LOOM_HOME, one project, one
// profile+agent+session per call, a `mail` connection pointing at the LOCAL smtp/imap fixtures (127.0.0.1, never a
// real host), and a MailSendService wired with the fixtures' trust anchor. The caller must have set LOOM_HOME first
// (useOwnLoomHome) and import this module AFTER that.
import path from "node:path";
import { Db, serializeMailAccess } from "../dist/db.js";
import { MailSendService } from "../dist/mail/send.js";
import { MailService } from "../dist/mail/access.js";
import { TEST_CERT } from "./_mail-test-tls.mjs";
import { USER, PASSWORD } from "./_mail-net-fixtures.mjs";

export const FROM = "owner@example.test";
export const GRANT = (over = {}) => ({
  connectionId: "", mode: "send", recipients: { addresses: ["alice@example.test"], domains: ["corp.test"] },
  maxPerHour: 10, maxPerHourProfile: 30, maxRecipientsPerMail: 5, ...over,
});

let worlds = 0;
export function makeWorld(opts = {}) {
  // One database FILE per world (inside the test's own LOOM_HOME), so a test can build several isolated worlds.
  const db = new Db(path.join(process.env.LOOM_HOME, `world-${++worlds}.db`));
  const now = new Date().toISOString();
  db.insertProject({ id: "pm", name: "M", repoPath: "/r", vaultPath: "/r", config: {}, createdAt: now, archivedAt: null });
  let n = 0;
  const addConnection = (smtp, imap, over = {}) => db.createConnection({
    name: `mail${++n}`, host: "127.0.0.1", authScheme: "mail", secretBlob: "unused-the-test-injects-the-password",
    mailConfig: JSON.stringify({
      smtpPort: smtp?.port ?? 1, smtpSecurity: "tls", imapPort: imap?.port ?? 1, user: USER, fromAddress: FROM, fromName: "Owner",
      credential: { kind: "password" }, saveSentCopy: true, ...over,
    }),
  });
  const addSession = (sid, profileId, grant) => {
    if (!db.getProfile(profileId)) db.insertProfile({ id: profileId, name: profileId, role: null, description: "", allowDelta: [], skills: null, model: null, icon: null });
    if (!db.getAgent?.(`ag-${profileId}`)) db.insertAgent({ id: `ag-${profileId}`, projectId: "pm", name: profileId, startupPrompt: "", position: n++, profileId });
    const mailAccess = grant ? (grant.folders ? grant : { folders: [], send: grant }) : null;
    // Card 86102d1e: insertSession now clamps a row's pin to its agent's profile, so the profile has to carry this
    // session's grant. A raw write on purpose: updateProfile would also narrow the sibling sessions already inserted.
    if (mailAccess) db.db.prepare("UPDATE profiles SET mail_access = ? WHERE id = ?").run(serializeMailAccess(mailAccess), profileId);
    db.insertSession({ id: sid, projectId: "pm", agentId: `ag-${profileId}`, engineSessionId: null, title: null, cwd: "/r", processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", mailAccess });
    return sid;
  };
  const mail = opts.mail ?? new MailService({ findProfileDir: async () => null });
  const service = (extra = {}) => new MailSendService({ db, mail, trustedCa: TEST_CERT, getPassword: () => PASSWORD, ...extra });
  return { db, addConnection, addSession, service, mail };
}

export const mailInput = (over = {}) => ({ to: ["alice@example.test"], subject: "hello", text: "line one", ...over });
