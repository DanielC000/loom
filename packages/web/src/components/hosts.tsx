// Compute hosts UI (card 0e742b2a): Settings → Hosts (register / test / doctor / remove, plus each host's named jobs, card 652104d7)
// and the per-project enablement panel (extra leg / offload / jobs) under the project's Merge gate settings. Human-only: every control here calls the loopback REST routes.
// A host's private key is never shown or read back; creating one with the daemon-generated key shows ONLY the public line.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ComputeHostView, type HostDoctorReport, type HostJobView, type ProjectHostRole } from "../lib/api";
import { color, font, fs, radius } from "../theme";
import { Badge, Button, Input, Panel, SectionLabel } from "./ui";
import { errorText } from "../lib/loopbackCredential";

const lbl = { fontSize: fs.sm, color: color.text3 } as const;
const row = { display: "flex", gap: 8, flexWrap: "wrap" as const, alignItems: "flex-end" };

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label style={{ display: "flex", flexDirection: "column", gap: 4 }}><span style={lbl}>{label}</span>{children}</label>;
}

function DoctorReportView({ report }: { report: HostDoctorReport }) {
  return (
    <div data-testid="host-doctor-report" style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
      <div style={{ fontSize: fs.sm, color: report.ok ? color.text2 : color.attnText }}>{report.ok ? "Host is ready to run." : "A FAIL blocks this host from running."}</div>
      {report.checks.map((c) => (
        <div key={c.id} style={{ display: "flex", gap: 8, fontSize: fs.sm }}>
          <Badge tone={c.status === "PASS" ? "live" : c.status === "WARN" ? "attn" : "danger"}>{c.status}</Badge>
          <span>{c.message}{c.fix ? <span style={{ color: color.text3 }}> — {c.fix}</span> : null}</span>
        </div>
      ))}
    </div>
  );
}

function HostRow({ host }: { host: ComputeHostView }) {
  const qc = useQueryClient();
  const [report, setReport] = useState<HostDoctorReport | null>(null);
  const doctor = useMutation({ meta: { inlineError: true }, mutationFn: () => api.doctorHost(host.id), onSuccess: setReport });
  const remove = useMutation({ meta: { inlineError: true }, mutationFn: () => api.deleteHost(host.id), onSuccess: () => qc.invalidateQueries({ queryKey: ["hosts"] }) });
  return (
    <Panel>
      <div data-testid={`host-row-${host.name}`} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
          <strong>{host.name}</strong>
          <span style={{ display: "flex", gap: 6 }}>
            <Button onClick={() => doctor.mutate()} disabled={doctor.isPending}>{doctor.isPending ? "Checking…" : "Doctor"}</Button>
            <Button onClick={() => { if (window.confirm(`Remove host "${host.name}"? Runs on it end host-lost.`)) remove.mutate(); }}>Remove</Button>
          </span>
        </div>
        <div style={{ fontSize: fs.sm, color: color.text3 }}>
          {host.user}@{host.address}:{host.port} · {host.osFamily} · {host.lanes} lane{host.lanes === 1 ? "" : "s"} · RAM floor {host.ramFloorMb} MB · pinned {host.hostKeyFingerprint.slice(0, 20)}…
        </div>
        {doctor.isError && <div style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(doctor.error)}</div>}
        {remove.isError && <div style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(remove.error)}</div>}
        {report && <DoctorReportView report={report} />}
        <HostJobs host={host} />
      </div>
    </Panel>
  );
}

// ── Named jobs (card 652104d7) ───────────────────────────────────────────────────────────────────────────────────────────
// The job table fac2ad30 added: a human writes the command; a worker can only call it BY NAME with the integers declared here.
// Validation is the daemon's own validateJobInput, shown verbatim; this form parses nothing it could silently "fix". Nothing on this
// page runs a job: there is deliberately no Run control.

const JOB_ARGS_MAX = 8; // mirrors daemon hosts/types.ts JOB_ARGS_MAX (the server enforces it; this only disables "Add arg").
const mono = { fontFamily: font.mono, fontSize: fs.mono } as const;
const argEnv = (name: string) => `$LOOM_ARG_${name.toUpperCase()}`;
const fmtTimeout = (s: number) => (s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);
// An integer literal is sent as a number; anything else reaches the server as typed, so ITS message names the problem.
const intOrRaw = (s: string): unknown => (/^-?\d+$/.test(s.trim()) ? Number(s.trim()) : s);

type ArgDraft = { name: string; min: string; max: string; def: string };

function JobForm({ hostId, job, existingNames, onDone }: { hostId: string; job: HostJobView | null; existingNames: string[]; onDone: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(job?.name ?? "");
  const [description, setDescription] = useState(job?.description ?? "");
  const [timeoutSec, setTimeoutSec] = useState(String(job?.timeoutSec ?? 1800));
  const [command, setCommand] = useState(job?.command ?? "");
  const [args, setArgs] = useState<ArgDraft[]>(
    (job?.args ?? []).map((a) => ({ name: a.name, min: String(a.min), max: String(a.max), def: a.default === null ? "" : String(a.default) })),
  );
  const setArg = (i: number, k: keyof ArgDraft) => (e: { target: { value: string } }) => setArgs(args.map((a, j) => (j === i ? { ...a, [k]: e.target.value } : a)));
  const save = useMutation({
    meta: { inlineError: true },
    mutationFn: () => api.putHostJob(hostId, {
      name: name.trim(), description, command,
      args: args.map((a) => ({ name: a.name.trim(), min: intOrRaw(a.min), max: intOrRaw(a.max), default: a.def.trim() === "" ? null : intOrRaw(a.def) })),
      timeoutSec: intOrRaw(timeoutSec),
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["host-jobs", hostId] }); onDone(); },
  });
  const replaces = !job && existingNames.includes(name.trim());
  return (
    <div data-testid="host-job-form" style={{ display: "flex", flexDirection: "column", gap: 10, padding: "10px 0", borderTop: `1px solid ${color.line}` }}>
      <div style={row}>
        <Field label="Job name">
          <Input aria-label="Job name" mono value={name} onChange={(e) => setName(e.target.value)} readOnly={!!job} placeholder="linux-tests" style={{ width: 200 }} />
        </Field>
        <Field label="Timeout (seconds)"><Input aria-label="Job timeout" mono style={{ width: 110 }} value={timeoutSec} onChange={(e) => setTimeoutSec(e.target.value)} /></Field>
        <div style={{ flex: "1 1 240px" }}>
          <Field label="Description (shown to workers)"><Input aria-label="Job description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Run the Linux test suite" /></Field>
        </div>
      </div>
      {job && <span style={lbl}>The name is the job's identity. To rename, add a new job and remove this one.</span>}
      {replaces && <span data-testid="host-job-replace-note" style={{ fontSize: fs.sm, color: color.attnText }}>A job named "{name.trim()}" already exists on this host. Saving replaces it.</span>}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={lbl}>Integer args. A worker can pass only these, each within its bounds; your command reads each one as an env var.</span>
        {args.map((a, i) => (
          <div key={i} data-testid={`host-job-arg-${i}`} style={row}>
            <Field label="Arg name"><Input aria-label={`Arg ${i + 1} name`} mono style={{ width: 140 }} value={a.name} onChange={setArg(i, "name")} placeholder="shard" /></Field>
            <Field label="Min"><Input aria-label={`Arg ${i + 1} min`} mono style={{ width: 90 }} value={a.min} onChange={setArg(i, "min")} /></Field>
            <Field label="Max"><Input aria-label={`Arg ${i + 1} max`} mono style={{ width: 90 }} value={a.max} onChange={setArg(i, "max")} /></Field>
            <Field label="Default"><Input aria-label={`Arg ${i + 1} default`} mono style={{ width: 90 }} value={a.def} onChange={setArg(i, "def")} placeholder="required" /></Field>
            <Button variant="ghost" aria-label={`Remove arg ${i + 1}`} onClick={() => setArgs(args.filter((_, j) => j !== i))}>Remove</Button>
            {a.name.trim() && <code style={{ ...mono, color: color.text3, paddingBottom: 7 }}>{argEnv(a.name.trim())}</code>}
          </div>
        ))}
        <div>
          <Button onClick={() => setArgs([...args, { name: "", min: "", max: "", def: "" }])} disabled={args.length >= JOB_ARGS_MAX}>Add arg</Button>
        </div>
      </div>

      <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <span style={lbl}>Command. Runs on this host exactly as written, against the calling worker's committed branch tip. Saving never runs it.</span>
        <textarea
          aria-label="Job command" className="loom-field" value={command} onChange={(e) => setCommand(e.target.value)} rows={6} wrap="off"
          spellCheck={false} autoComplete="off" placeholder={'pnpm install --frozen-lockfile && pnpm test -- --shard="$LOOM_ARG_SHARD"'}
          style={{ ...mono, width: "100%", boxSizing: "border-box", padding: 8, lineHeight: 1.5, resize: "vertical" }}
        />
      </label>
      {save.isError && <div data-testid="host-job-error" style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(save.error)}</div>}
      <div style={row}>
        <Button variant="primary" onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending ? "Saving…" : job ? "Save job" : replaces ? "Replace job" : "Add job"}</Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}

function JobRow({ hostId, job, onEdit }: { hostId: string; job: HostJobView; onEdit: () => void }) {
  const qc = useQueryClient();
  const remove = useMutation({
    meta: { inlineError: true },
    mutationFn: () => api.deleteHostJob(hostId, job.name),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["host-jobs", hostId] }),
  });
  return (
    <div data-testid={`host-job-${job.name}`} style={{ display: "flex", flexDirection: "column", gap: 6, padding: "10px 0", borderTop: `1px solid ${color.line}` }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}>
          <code style={{ ...mono, fontWeight: 600, color: color.text }}>{job.name}</code>
          <span style={{ fontSize: fs.sm, color: color.text3 }}>timeout {fmtTimeout(job.timeoutSec)} · {job.args.length === 0 ? "no args" : `${job.args.length} arg${job.args.length === 1 ? "" : "s"}`}</span>
        </span>
        <span style={{ display: "flex", gap: 6 }}>
          <Button onClick={onEdit}>Edit</Button>
          <Button onClick={() => { if (window.confirm(`Remove job "${job.name}" from this host?\n\nWorkers can no longer run it; a run already in progress is not stopped.`)) remove.mutate(); }} disabled={remove.isPending}>Remove</Button>
        </span>
      </div>
      {job.description && <div style={{ fontSize: fs.sm, color: color.text2 }}>{job.description}</div>}
      {job.args.length > 0 && (
        <div style={{ display: "flex", columnGap: 20, rowGap: 4, flexWrap: "wrap" }}>
          {job.args.map((a) => (
            <code key={a.name} style={{ ...mono, color: color.text2 }}>
              {argEnv(a.name)} <span style={{ color: color.text3 }}>{a.min}..{a.max}{a.default === null ? ", required" : `, default ${a.default}`}</span>
            </code>
          ))}
        </div>
      )}
      <pre data-testid={`host-job-command-${job.name}`} style={{ ...mono, margin: 0, padding: 8, background: color.inset, border: `1px solid ${color.line}`, borderRadius: radius.sm, maxHeight: 180, overflow: "auto", whiteSpace: "pre", lineHeight: 1.5 }}>{job.command}</pre>
      {remove.isError && <div style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(remove.error)}</div>}
    </div>
  );
}

function HostJobs({ host }: { host: ComputeHostView }) {
  // null = nothing open; "" = the add form; a job name = that job's edit form (it replaces the row in place).
  const [editing, setEditing] = useState<string | null>(null);
  const { data, isLoading, isError, error } = useQuery({ queryKey: ["host-jobs", host.id], queryFn: ({ signal }) => api.hostJobs(host.id, signal) });
  const jobs = data ?? [];
  const names = jobs.map((j) => j.name);
  return (
    <div data-testid={`host-jobs-${host.name}`} style={{ display: "flex", flexDirection: "column", marginTop: 6 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "baseline", justifyContent: "space-between", paddingBottom: 6 }}>
        <span style={{ fontSize: fs.body, fontWeight: 600 }}>Named jobs{data ? <span style={{ color: color.text3, fontWeight: 400 }}> ({jobs.length})</span> : null}</span>
        {editing === null && <Button onClick={() => setEditing("")}>New job</Button>}
      </div>
      {isLoading && <div style={lbl}>Loading…</div>}
      {isError && <div style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(error)}</div>}
      {data && jobs.length === 0 && editing !== "" && (
        <div data-testid="host-jobs-empty" style={{ ...lbl, lineHeight: 1.5 }}>
          A named job is a command you write that workers can run on this host by name, passing only the integers you declare. Workers see a host's jobs once a project enables it for jobs under its Merge gate settings.
        </div>
      )}
      {jobs.map((j) => (editing === j.name
        ? <JobForm key={j.id} hostId={host.id} job={j} existingNames={names} onDone={() => setEditing(null)} />
        : <JobRow key={j.id} hostId={host.id} job={j} onEdit={() => setEditing(j.name)} />))}
      {editing === "" && <JobForm hostId={host.id} job={null} existingNames={names} onDone={() => setEditing(null)} />}
    </div>
  );
}

function AddHost({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const [d, setD] = useState({ name: "", address: "", port: "22", user: "", lanes: "1", ramFloorMb: "2048", workDir: "", privateKey: "", passphrase: "" });
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [created, setCreated] = useState<{ publicKey: string | null; name: string } | null>(null);
  const set = (k: keyof typeof d) => (e: { target: { value: string } }) => { setD({ ...d, [k]: e.target.value }); if (k === "address" || k === "port") { setFingerprint(null); setConfirmed(false); } };
  const probe = useMutation({ meta: { inlineError: true }, mutationFn: () => api.probeHostKey({ address: d.address.trim(), port: Number(d.port) }), onSuccess: (r) => { setFingerprint(r.fingerprint); setConfirmed(false); } });
  const create = useMutation({
    meta: { inlineError: true }, gcTime: 0,
    mutationFn: () => api.createHost({
      name: d.name.trim(), address: d.address.trim(), port: Number(d.port), user: d.user.trim(), hostKeyFingerprint: fingerprint!,
      lanes: Number(d.lanes), ramFloorMb: Number(d.ramFloorMb), workDir: d.workDir.trim() || null,
      ...(d.privateKey.trim() ? { privateKey: d.privateKey, ...(d.passphrase ? { passphrase: d.passphrase } : {}) } : {}),
    }),
    onSuccess: (r) => { setCreated({ publicKey: r.publicKey, name: r.host.name }); setD({ ...d, privateKey: "", passphrase: "" }); create.reset(); qc.invalidateQueries({ queryKey: ["hosts"] }); },
  });
  if (created) {
    return (
      <Panel>
        <div data-testid="host-created" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong>Host "{created.name}" registered.</strong>
          {created.publicKey ? (
            <>
              <span style={lbl}>Append this public key to the dedicated remote user's <code>~/.ssh/authorized_keys</code>, then run Doctor. The private key never leaves this daemon.</span>
              <textarea readOnly data-testid="host-public-key" value={created.publicKey} rows={3} style={{ width: "100%", fontFamily: "monospace", fontSize: fs.sm }} />
            </>
          ) : <span style={lbl}>The key you pasted was stored and is not shown again. Run Doctor to verify the host.</span>}
          <div><Button onClick={onDone}>Done</Button></div>
        </div>
      </Panel>
    );
  }
  const ready = !!fingerprint && confirmed && d.name.trim() && d.user.trim() && d.address.trim();
  return (
    <Panel>
      <div data-testid="host-add-form" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={row}>
          <Field label="Name"><Input aria-label="Host name" value={d.name} onChange={set("name")} placeholder="linux-box" /></Field>
          <Field label="Address"><Input aria-label="Host address" value={d.address} onChange={set("address")} placeholder="192.168.1.20" /></Field>
          <Field label="Port"><Input aria-label="Host port" style={{ width: 80 }} value={d.port} onChange={set("port")} /></Field>
          <Field label="User (dedicated, least-privileged)"><Input aria-label="Host user" value={d.user} onChange={set("user")} placeholder="loomrun" /></Field>
        </div>
        <div style={row}>
          <Field label="Lanes"><Input aria-label="Host lanes" style={{ width: 70 }} value={d.lanes} onChange={set("lanes")} /></Field>
          <Field label="RAM floor (MB)"><Input aria-label="Host RAM floor" style={{ width: 110 }} value={d.ramFloorMb} onChange={set("ramFloorMb")} /></Field>
          <Field label="Work dir (optional)"><Input aria-label="Host work dir" mono value={d.workDir} onChange={set("workDir")} placeholder="~/.loom-hosts" /></Field>
        </div>
        <div style={row}>
          <Button onClick={() => probe.mutate()} disabled={!d.address.trim() || probe.isPending}>{probe.isPending ? "Connecting…" : "Test connection / fetch host key"}</Button>
          {probe.isError && <span style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(probe.error)}</span>}
        </div>
        {fingerprint && (
          <div data-testid="host-fingerprint" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={lbl}>The host presented this key. Confirm it matches your machine (<code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>); it becomes the pin.</span>
            <code>{fingerprint}</code>
            <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: fs.sm }}>
              <input type="checkbox" aria-label="Confirm host key" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> This fingerprint matches my machine
            </label>
          </div>
        )}
        <details>
          <summary style={lbl}>I already have a private key (optional — otherwise Loom generates one and shows only the public key)</summary>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
            <textarea aria-label="Existing private key" value={d.privateKey} onChange={set("privateKey")} rows={4} autoComplete="off" spellCheck={false} style={{ fontFamily: "monospace", fontSize: fs.sm }} />
            <Input aria-label="Key passphrase" type="password" autoComplete="off" value={d.passphrase} onChange={set("passphrase")} placeholder="passphrase (used once, never stored)" />
          </div>
        </details>
        {create.isError && <div style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(create.error)}</div>}
        <div style={row}>
          <Button onClick={() => create.mutate()} disabled={!ready || create.isPending}>{create.isPending ? "Registering…" : "Register host"}</Button>
          <Button onClick={onDone}>Cancel</Button>
        </div>
      </div>
    </Panel>
  );
}

export function HostsPanel() {
  const [adding, setAdding] = useState(false);
  const { data, isLoading, isError, error } = useQuery({ queryKey: ["hosts"], queryFn: ({ signal }) => api.hosts(signal) });
  return (
    <div data-testid="hosts-panel" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Panel>
        <p style={{ color: color.text3, fontSize: fs.sm, margin: 0, lineHeight: 1.5 }}>
          Compute hosts are ssh machines that run a project's gate command for it — as an extra OS leg, or taking a worker's <code>run_gate</code> self-check.
          Enabling a host for a project <strong>sends that project's tracked source (committed files only) to that machine</strong> and runs its build and test code there.
          Use a dedicated least-privileged user. Hosts are off for every project until you enable them below.
        </p>
      </Panel>
      {isLoading && <div style={lbl}>Loading…</div>}
      {isError && <div style={{ color: color.attnText }}>{errorText(error)}</div>}
      {(data ?? []).map((h) => <HostRow key={h.id} host={h} />)}
      {data && data.length === 0 && !adding && (
        <Panel><div data-testid="hosts-empty" style={lbl}>Add a machine to run tests on — for example a Linux box, so a Windows-only gate is not the only verdict.</div></Panel>
      )}
      {adding ? <AddHost onDone={() => setAdding(false)} /> : <div><Button onClick={() => setAdding(true)}>Add host</Button></div>}
    </div>
  );
}

/** Per-project enablement under Merge gate. Enabling is the deliberate act: it states what it does and needs a confirm. */
export function ProjectHostsPanel({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const hosts = useQuery({ queryKey: ["hosts"], queryFn: ({ signal }) => api.hosts(signal) });
  const settings = useQuery({ queryKey: ["project-hosts", projectId], queryFn: ({ signal }) => api.projectHosts(projectId, signal) });
  const save = useMutation({
    meta: { inlineError: true },
    mutationFn: (b: { hostId: string; role: ProjectHostRole; enabled: boolean; required?: boolean }) => api.setProjectHost(projectId, b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["project-hosts", projectId] }),
  });
  const list = hosts.data ?? [];
  if (list.length === 0) return null;
  const on = (hostId: string, role: string) => settings.data?.find((s) => s.hostId === hostId && s.role === role);
  const what: Record<ProjectHostRole, string> = { "extra-leg": "an extra gate leg", offload: "the run_gate offload target", jobs: "a named-jobs host" };
  const flip = (h: ComputeHostView, role: ProjectHostRole, enabled: boolean) => {
    const runs = role === "jobs" ? "lets this project's workers run the host's named jobs on it" : "runs its build and test code there";
    if (enabled && !window.confirm(`Enable "${h.name}" as ${what[role]} for this project?\n\nThis sends the project's tracked source to ${h.address} and ${runs}.`)) return;
    save.mutate({ hostId: h.id, role, enabled, ...(role === "extra-leg" && enabled ? { required: false } : {}) });
  };
  return (
    <div data-testid="project-hosts" style={{ marginTop: 12 }}>
      <SectionLabel style={{ margin: "0 0 8px" }}>Compute hosts</SectionLabel>
      {list.map((h) => {
        const leg = on(h.id, "extra-leg"); const off = on(h.id, "offload"); const jobs = on(h.id, "jobs");
        return (
          <div key={h.id} data-testid={`project-host-${h.name}`} style={{ display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap", padding: "4px 0" }}>
            <strong style={{ minWidth: 120 }}>{h.name}</strong>
            <label style={{ fontSize: fs.sm }}><input type="checkbox" aria-label={`${h.name} extra leg`} checked={!!leg} onChange={(e) => flip(h, "extra-leg", e.target.checked)} /> also run the gate here (extra leg)</label>
            {leg && (
              <label style={{ fontSize: fs.sm }}><input type="checkbox" aria-label={`${h.name} required`} checked={leg.required} onChange={(e) => save.mutate({ hostId: h.id, role: "extra-leg", enabled: true, required: e.target.checked })} /> required (a failing, lost or busy leg refuses the landing)</label>
            )}
            <label style={{ fontSize: fs.sm }}><input type="checkbox" aria-label={`${h.name} offload`} checked={!!off} onChange={(e) => flip(h, "offload", e.target.checked)} /> run worker self-checks here (offload)</label>
            <label style={{ fontSize: fs.sm }}><input type="checkbox" aria-label={`${h.name} jobs`} checked={!!jobs} onChange={(e) => flip(h, "jobs", e.target.checked)} /> let workers run this host's named jobs (jobs)</label>
          </div>
        );
      })}
      {save.isError && <div style={{ color: color.attnText, fontSize: fs.sm }}>{errorText(save.error)}</div>}
    </div>
  );
}
