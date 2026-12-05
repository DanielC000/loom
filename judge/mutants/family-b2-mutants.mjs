// Mutants for the reference sync's family B2 (card b7a9b32b): the Platform Lead's compute-host tools in the re-pinned tool-list goldens and the trust-boundary checks.
const HOSTS_FIND = "// Card 0e742b2a — SSH COMPUTE HOSTS.";
const HOSTS_OFF = 'const registerToolOnce = server.registerTool.bind(server);\n        server.registerTool = (name, ...rest) => (/^(host_|project_host_)/.test(name) ? undefined : registerToolOnce(name, ...rest));\n        // ';
const HOSTS_WHAT = "the Lead's ten compute-host tools (host_* and project_host_configure) are not registered";
const CONNECTIONS = "connections-store-no-tool-on-any-surface";
const CREATE = "mcp-lead-host-create-refuses-key-material";

export default [
  { id: "m4380-lead-host-tools-absent-from-the-non-dev-tool-list", file: "mcp/platform.js", filter: "contract-tools-list-platform", find: HOSTS_FIND, replace: HOSTS_OFF, what: HOSTS_WHAT },
  { id: "m4381-lead-host-tools-absent-from-the-dev-tool-list", file: "mcp/platform.js", filter: "contract-tools-list-platform-dev", find: HOSTS_FIND, replace: HOSTS_OFF, what: HOSTS_WHAT },
  { id: "m4382-lead-host-tools-absent-from-the-tool-names", file: "mcp/platform.js", filter: "mcp-platform-surface", find: HOSTS_FIND, replace: HOSTS_OFF, what: HOSTS_WHAT },
  { id: "m4383-lead-host-tools-absent-from-the-end-user-surface", file: "mcp/platform.js", filter: "mcp-end-user-lead-surface-is-the-dev-surface", find: HOSTS_FIND, replace: HOSTS_OFF, what: HOSTS_WHAT },
  {
    id: "m4384-host-doctor-registered-on-the-manager-and-worker-surface", file: "mcp/orchestration.js", filter: CONNECTIONS,
    find: 'server.registerTool("gate_queue", {\n        description: "',
    replace: 'server.registerTool("host_doctor", { description: "Check a compute host.", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "{}" }] }));\n    server.registerTool("gate_queue", {\n        description: "',
    what: "an allowlisted host tool is registered on a non-platform surface, with a description that does not say connection",
  },
  {
    id: "m4385-host-create-schema-is-not-strict", file: "mcp/platform.js", filter: CREATE,
    find: "inputSchema: strictShape({\n                name: z.string(), address: z.string(), port: z.number().int().optional(), user: z.string(), hostKeyFingerprint: z.string(),",
    replace: "inputSchema: z.object({\n                name: z.string(), address: z.string(), port: z.number().int().optional(), user: z.string(), hostKeyFingerprint: z.string(),",
    what: "host_create silently drops an unknown privateKey or passphrase argument instead of refusing it",
  },
  {
    id: "m4386-host-create-answer-carries-a-headerless-private-key", file: "hosts/store.js", filter: CREATE,
    find: "return { host: toHostView(db, row), publicKey };",
    replace: 'return { host: toHostView(db, row), publicKey, privateKey: "b3BlbnNzaC1rZXktdjEAAAAA" };',
    what: "host_create also answers a privateKey field holding base64 with no PEM header, which the header regex does not see",
  },
  {
    id: "m4387-host-view-carries-a-private-key-field", file: "hosts/store.js", filter: CREATE,
    find: "return { ...h, address: c?.host",
    replace: 'return { ...h, privateKey: "b3BlbnNzaC1rZXktdjEAAAAA", address: c?.host',
    what: "every host view (host_create's and host_list's rows) carries a privateKey field",
  },
  {
    id: "m4388-host-create-drops-its-dedicated-connection", file: "hosts/store.js", filter: CREATE,
    find: "return { host: toHostView(db, row), publicKey };",
    replace: "const view = toHostView(db, row);\n    deleteConnection(db, conn.id);\n    return { host: view, publicKey };",
    what: "host_create answers a host whose dedicated connection it has already deleted, so the connection list never gains it",
  },
];
