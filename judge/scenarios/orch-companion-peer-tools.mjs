// The loom-orchestration tools that exist only for a special seat: an enabled companion (chat_reply, notify_lead and the
// self-authored skill and memory stores) and a manager whose project the owner has linked to another (peer_*).
// Companion reminders are deferred by owner mark (see status.tsv) and so are not exercised here.
import { waitFor, wsCollect, wsProtocols } from "../lib/client.mjs";
import { occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const SKILL = (body) => `---\nname: greet\ndescription: say hello\n---\n${body}`;

const companion = async (c) => {
  const made = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
  if (made.status !== 201) throw new Error(`provision failed ${made.status}: ${made.text}`);
  const sid = made.json.sessionId;
  await waitFor(() => c.bootOf(sid), { what: "companion engine booted" });
  const mcp = c.mcp({ id: sid, boot: () => c.bootOf(sid) }, "loom-orchestration");
  await mcp.init();
  return { sid, mcp };
};

export default [
  S("orch-companion-surface-and-skills", "an enabled companion's orchestration mount carries the companion tools and no manager tools, and its self-authored skills create, refine in place, list, read and remove", ["chat_reply (surface)", "skill_author", "skill_list", "skill_read", "skill_remove"], async (c) => {
    const { mcp, sid } = await companion(c);
    const names = (await mcp.listTools()).map((t) => t.name).sort();
    c.eq("the companion surface", names, ["chat_reply", "memory_list", "memory_read", "memory_remove", "memory_write", "my_context", "notify_lead", "reminder_cancel", "reminder_create", "reminder_list", "skill_author", "skill_list", "skill_read", "skill_remove"]);
    const mgr = await c.manager();
    const mgrNames = (await mgr.orch.listTools()).map((t) => t.name);
    c.eq("a manager sees none of the companion-only tools", mgrNames.filter((n) => /^(chat_reply|skill_|memory_|reminder_|notify_lead)/.test(n)), []);

    c.eq("no skills yet", (await mcp.call("skill_list", {})).data, { skills: [] });
    const made = (await mcp.call("skill_author", { name: "greet", content: SKILL("body one") })).data;
    c.eq("authoring creates the skill and lists it with its description", made, { authored: "greet", skills: [{ name: "greet", description: "say hello" }] });
    c.eq("it reads back verbatim", (await mcp.call("skill_read", { name: "greet" })).data, { name: "greet", content: SKILL("body one") });
    const refined = (await mcp.call("skill_author", { name: "greet", content: SKILL("body two") })).data;
    c.eq("authoring the same name refines in place, still one skill", refined.skills, [{ name: "greet", description: "say hello" }]);
    c.eq("and the new content wins", (await mcp.call("skill_read", { name: "greet" })).data.content, SKILL("body two"));
    c.check("a name that is not a kebab slug is refused", /invalid skill name/.test((await mcp.call("skill_author", { name: "Bad Name!", content: "x" })).data.error ?? ""));
    c.check("reading a skill that does not exist is refused", /no skill/.test((await mcp.call("skill_read", { name: "nope" })).data.error ?? ""));
    const rest = (await c.api.get(`/api/companion/skills/${sid}`)).json;
    c.eq("REST sees the same skill the tool wrote", (rest.skills ?? rest).map((s) => s.name), ["greet"]);

    const other = await companion(c);
    c.eq("another companion's store is separate", (await other.mcp.call("skill_list", {})).data, { skills: [] });
    c.eq("removing returns the remaining list", (await mcp.call("skill_remove", { name: "greet" })).data, { removed: "greet", skills: [] });
    c.check("removing it again is refused", /no skill/.test((await mcp.call("skill_remove", { name: "greet" })).data.error ?? ""));
  }),

  S("orch-companion-memory", "a companion's durable memory writes, overwrites, lists, reads and removes entries in a store no other companion shares", ["memory_write (companion)", "memory_list (companion)", "memory_read (companion)", "memory_remove (companion)"], async (c) => {
    const { mcp } = await companion(c);
    c.eq("empty at first", (await mcp.call("memory_list", {})).data, { memories: [] });
    c.eq("a write lists the entry", (await mcp.call("memory_write", { name: "owner-likes", content: "tea" })).data, { authored: "owner-likes", memories: [{ name: "owner-likes", description: "", pinned: false }] });
    await mcp.call("memory_write", { name: "owner-likes", content: "coffee" });
    c.eq("rewriting the name overwrites, still one entry", (await mcp.call("memory_list", {})).data.memories.length, 1);
    c.eq("the read returns the latest content", (await mcp.call("memory_read", { name: "owner-likes" })).data, { name: "owner-likes", content: "coffee" });
    c.check("reading a missing entry is refused", /no memory/.test((await mcp.call("memory_read", { name: "nope" })).data.error ?? ""));
    c.check("a name that is not a slug is refused", !!(await mcp.call("memory_write", { name: "Bad Name!", content: "x" })).data.error);
    const other = await companion(c);
    c.eq("another companion does not see it", (await other.mcp.call("memory_list", {})).data, { memories: [] });
    c.eq("removing returns the remaining list", (await mcp.call("memory_remove", { name: "owner-likes" })).data, { removed: "owner-likes", memories: [] });
    c.check("removing it again is refused", /no memory/.test((await mcp.call("memory_remove", { name: "owner-likes" })).data.error ?? ""));
  }),

  S("orch-companion-chat-reply-and-notify-lead", "chat_reply reaches a connected in-app chat and says so when nobody is listening; notify_lead files a durable message for the lead", ["chat_reply", "notify_lead"], async (c) => {
    const { mcp, sid } = await companion(c);
    c.eq("with no chat open the reply has no target", (await mcp.call("chat_reply", { text: "anyone there?" })).data, { delivered: false, reason: "no-target" });
    c.check("a reply with no text is rejected", (await mcp.call("chat_reply", {})).isError);

    const url = `${c.daemon.wsBase}/ws/companion/${sid}`;
    let socket;
    const frames = [];
    const open = wsCollect(url, { protocols: wsProtocols(c.daemon.token), timeoutMs: 20000, onOpen: (ws) => { socket = ws; ws.addEventListener("message", (ev) => { try { frames.push(JSON.parse(ev.data)); } catch { /* binary */ } }); ws.send(JSON.stringify({ type: "chat", text: "owner says hi" })); } });
    await waitFor(async () => (await c.api.get(`/api/companion/messages/${sid}`)).json.messages.length > 0, { what: "the owner's chat message reached the companion" });
    const reply = await waitFor(async () => { const r = (await mcp.call("chat_reply", { text: "hello owner" })).data; return r.delivered ? r : null; }, { what: "reply delivered once the chat is connected" });
    c.eq("the reply is delivered to the open chat", reply.delivered, true);
    await waitFor(() => frames.some((f) => JSON.stringify(f).includes("hello owner")), { what: "reply frame on the socket" });
    c.eq("the socket received the reply text exactly once", frames.filter((f) => JSON.stringify(f).includes("hello owner")).length, 1);
    const log = (await c.api.get(`/api/companion/messages/${sid}`)).json.messages;
    c.check("and it is in the message log as the companion's", log.some((m) => m.text === "hello owner" && m.author !== "user"), JSON.stringify(log.map((m) => [m.author, m.text])));
    socket.close();
    await open;

    const note = (await mcp.call("notify_lead", { text: "judge: something the lead should see" })).data;
    c.check("notify_lead is accepted and returns a card id and a delivery state", !!note.taskId && /boarded|queued|delivered/.test(note.deliveryStatus), JSON.stringify(note));
    c.check("its text is required", (await mcp.call("notify_lead", {})).isError);
  }),

  S("orch-peer-message-tools", "peer tools appear only once the owner links two projects; a manager messages its linked peer, cannot reach an unlinked, unknown or own project, and reads delivery status only for its own messages", ["peer_message", "peer_list", "peer_message_status"], async (c) => {
    const a = await c.manager();
    const b = await c.manager();
    const peerTools = async (m) => (await m.listTools()).map((t) => t.name).filter((n) => /^peer_/.test(n));
    c.eq("without a link the manager has no peer tools", await peerTools(a.orch), []);
    c.status("the owner links the two projects", await c.api.post("/api/project-links", { projectA: a.p.id, projectB: b.p.id }), 201);
    const aOrch = c.mcp(a.sess, "loom-orchestration"); await aOrch.init();
    const bOrch = c.mcp(b.sess, "loom-orchestration"); await bOrch.init();
    const three = ["peer_message", "peer_list", "peer_message_status"];
    c.eq("with a link both managers get the three peer tools", [await peerTools(aOrch), await peerTools(bOrch)], [three, three]);
    c.eq("peer_list names the other project", [(await aOrch.call("peer_list", {})).data.peers, (await bOrch.call("peer_list", {})).data.peers], [[{ projectId: b.p.id, name: b.p.name }], [{ projectId: a.p.id, name: a.p.name }]]);

    const sent = (await aOrch.call("peer_message", { targetProjectId: b.p.id, text: "hello peer from the judge" })).data;
    c.eq("the message is addressed to the peer's manager session", [sent.targetSessionId, !!sent.msgId], [b.sess.id, true]);
    await waitFor(() => c.promptsOf(b.sess.id).some((p) => p.includes("hello peer from the judge")), { what: "the peer manager received the text", timeoutMs: 60000 });
    c.eq("the peer's engine got the message text exactly once, counted by occurrence", occurrencesOf(c.promptsOf(b.sess.id), "hello peer from the judge"), 1);
    const status = (await aOrch.call("peer_message_status", { msgId: sent.msgId })).data;
    c.eq("the sender can read its own message's state", [status.msgId, status.found], [sent.msgId, true]);
    c.eq("the receiver cannot read the sender's message status", (await bOrch.call("peer_message_status", { msgId: sent.msgId })).data.found, false);
    c.eq("an unknown message id is not found", (await aOrch.call("peer_message_status", { msgId: "no-such-msg" })).data.found, false);

    const third = await c.project();
    c.check("an unlinked project is refused", /not linked/.test((await aOrch.call("peer_message", { targetProjectId: third.id, text: "x" })).data.error ?? ""));
    c.check("an unknown project is refused", /not found/.test((await aOrch.call("peer_message", { targetProjectId: "no-such-project", text: "x" })).data.error ?? ""));
    c.check("its own project is refused", /own project/.test((await aOrch.call("peer_message", { targetProjectId: a.p.id, text: "x" })).data.error ?? ""));
  }),
];
