// B1 pty round 2: a credential a human answered reaches the environment of the project's next session (TS test credential-sessionenv-spawn), read from the fake engine's probe variables
// (the daemon hands it every JUDGE_PROBE_* name it was given). The secret is compared in the scenario and never put in a label or a message.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const stop = async (c, id) => { await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }); await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: `${id} stopped` }); };

export default [
  S("pty-answered-credential-reaches-the-next-session-of-its-project-and-not-after-revoke-or-in-another-project", "a credential a human answered for an env-var name reaches the environment of the next session its project starts under exactly that name and value, a session of another project does not get it, a project sessionEnv entry of the same name as a second credential wins over that credential, and after a credential is revoked a new session no longer has it while the other one stays", ["question_ask", "POST /api/questions/:id/answer", "POST /api/credentials/:id/revoke", "PATCH /api/projects/:id/config"], async (c) => {
    const NAME = "JUDGE_PROBE_CRED";
    const NAME_OVERRIDDEN = "JUDGE_PROBE_CRED_TWO";
    const NAME_ROTATED = "JUDGE_PROBE_CRED_ROTATED";
    const NAME_PENDING = "JUDGE_PROBE_CRED_PENDING";
    const SECRET = `judge-secret-${c.uniq("v")}`;
    const SECRET_TWO = `judge-secret-${c.uniq("w")}`;
    const mgr = await c.manager();
    const provide = async (envVar, secret) => {
      const ask = (await mgr.orch.call("question_ask", { title: `need ${envVar}`, body: "judge body", type: "credential", envVar })).data;
      c.check(`(setup) the ask for ${envVar} is filed`, typeof ask.questionId === "string", JSON.stringify(ask));
      c.status(`(setup) a human answers the ask for ${envVar}`, await c.api.post(`/api/questions/${ask.questionId}/answer`, { secret }), 200);
    };
    await provide(NAME, SECRET);
    await provide(NAME_OVERRIDDEN, SECRET_TWO);
    await provide(NAME_ROTATED, "judge-old-value");
    await provide(NAME_ROTATED, "judge-new-value");
    const pending = (await mgr.orch.call("question_ask", { title: `need ${NAME_PENDING}`, body: "judge body", type: "credential", envVar: NAME_PENDING })).data;
    c.check("(setup) an ask nobody answers is filed", typeof pending.questionId === "string", JSON.stringify(pending));

    const startPlain = async (project) => {
      const sess = await c.startSession((await c.agent(project.id)).id);
      const boot = await waitFor(() => c.bootOf(sess.id), { what: "the engine boot" });
      return { sess, boot };
    };
    const first = await startPlain(mgr.p);
    c.check("a new session of the project has each credential under its declared name with the exact value", first.boot.probeEnv[NAME] === SECRET && first.boot.probeEnv[NAME_OVERRIDDEN] === SECRET_TWO, `names: ${Object.keys(first.boot.probeEnv)}`);
    c.eq("a name answered twice carries the most recent answer", first.boot.probeEnv[NAME_ROTATED], "judge-new-value");
    c.check("an ask that is still pending puts nothing in the environment", !(NAME_PENDING in first.boot.probeEnv), `names: ${Object.keys(first.boot.probeEnv)}`);
    await stop(c, first.sess.id);

    const listed = (await c.api.get(`/api/projects/${mgr.p.id}/delivered-credentials`)).json;
    const flags = (name) => listed.filter((d) => (d.envVar ?? d.credentialEnvVar) === name).map((d) => [d.deliverable, d.effective]);
    c.check("the project's delivery list says each answered name is deliverable and effective, and does not list the pending one", flags(NAME).length === 1 && flags(NAME)[0].join() === "true,true" && flags(NAME_ROTATED).some((f) => f.join() === "true,true") && flags(NAME_PENDING).length === 0, JSON.stringify(listed.map((d) => [d.envVar ?? d.credentialEnvVar, d.deliverable, d.effective])));

    const other = await c.project();
    const foreign = await startPlain(other);
    c.check("a session of another project has neither", !(NAME in foreign.boot.probeEnv) && !(NAME_OVERRIDDEN in foreign.boot.probeEnv), `names: ${Object.keys(foreign.boot.probeEnv)}`);
    await stop(c, foreign.sess.id);

    c.status("(setup) the project's own sessionEnv sets the second name", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { config: { sessionEnv: { [NAME_OVERRIDDEN]: "deliberate-human-override" } } }), 200);
    const overridden = await startPlain(mgr.p);
    c.eq("the project's own sessionEnv entry wins over the stored credential of that name, which leaves the other one alone", [overridden.boot.probeEnv[NAME_OVERRIDDEN], overridden.boot.probeEnv[NAME] === SECRET], ["deliberate-human-override", true]);
    await stop(c, overridden.sess.id);

    const delivered = (await c.api.get(`/api/projects/${mgr.p.id}/delivered-credentials`)).json;
    const row = delivered.find((d) => d.envVar === NAME || d.credentialEnvVar === NAME);
    c.check("(setup) the delivery is listed for the project", !!row, JSON.stringify(delivered).slice(0, 300).replace(SECRET, "<secret>").replace(SECRET_TWO, "<secret>"));
    c.status("(setup) the first credential is revoked", await c.api.post(`/api/credentials/${row?.id}/revoke`, {}), 200);
    const after = await startPlain(mgr.p);
    c.check("a session started after the revoke no longer has the revoked credential, and still has the other name", !(NAME in after.boot.probeEnv) && NAME_OVERRIDDEN in after.boot.probeEnv, `names: ${Object.keys(after.boot.probeEnv)}`);
  }, { own: true }),
];
