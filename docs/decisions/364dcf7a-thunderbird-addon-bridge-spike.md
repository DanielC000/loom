# 364dcf7a — agent mail through Thunderbird: a minimal Loom add-on that dials out, not thunderbird-mcp

**Status: Accepted: owner Request `7ab6aff3`, option C** (spike output, 2026-12-21).

**Follow-up cards:** `26797cda` (daemon bridge endpoint + `thunderbird` send transport), `d64bb951` (the minimal Loom add-on), `d9c9f0f7` (web pairing + identity picker).

Earlier owner decision (Request `88113413`, option B): keep SMTP (`20eee6b2`) and add a Thunderbird add-on bridge INSTEAD of Loom-side OAuth, spike first, looking at `TKasperczyk/thunderbird-mcp`. The full evidence report is filed by the manager into the vault.

## Decision

- **Build a minimal Loom-owned MailExtension (option C).** Use standard APIs only: `compose.beginNew` (with `identityId`, which needs `accountsRead`) followed by `compose.sendMessage` (TB 90+, permission `compose.send`), plus `compose.onAfterSend` (TB 105) for the result. It has **no listener**. The add-on DIALS OUT to a Loom loopback endpoint it was paired with by a human.
- **Loom remains the only policy point.** A send goes through the same send service as `20eee6b2`: the human-set `mailAccess.send` grant, recipient policy, rate limit, audit outcomes and "delivery unknown" semantics. `thunderbird` is a second transport beside SMTP. The add-on adds a Thunderbird-side identity allowlist (defence in depth) and an optional "review in Thunderbird" mode, in which the human clicks Send. That mode is a candidate implementation of `1f674279`.
- **Reads stay on `dd0f334b`'s in-daemon store reader.** The bridge carries send (and later drafts) only.
- **Loom-side OAuth is not built** while this route works. Thunderbird already holds the account's auth, OAuth included. SMTP stays for hosts without Thunderbird.

## Why not thunderbird-mcp (A: as-is, B: fork)

Read at commit `7aa257345dfdfe8f62064630d428bb859b0ce40e` (v0.11.0, MIT, active, 53 tools). The add-on is well built, sends only after a click by default (the global "Block skipReview" pref is on and fails closed), and its HTTP server binds loopback, checks the `Host` header and requires a bearer token on every request. It still fails Loom's trust model on structure, not quality:

- **There is a side door around any Loom gate.** The bearer token sits in a well-known per-user temp file (`<TmpD>/thunderbird-mcp/connection.json`, `extension/mcp_server/api.js:4544`). Any process running as the user can drive every enabled tool directly. That includes any Loom agent session with a shell, and every Loom session runs as that user. A Loom proxy exposing only `mail_send` would gate the front door only.
- **Scope is one global setting for all callers:** one account allowlist, one disabled-tool list, one skipReview switch. Loom cannot hand project X a narrower bridge than project Y.
- **It has full privileges and unreviewed updates.** It is an Experiment add-on, which Thunderbird's docs describe as having "full access to Thunderbird's core functions" and able to "bypass the WebExtension permission system entirely". It auto-updates unsigned builds from the maintainer's personal domain. Thunderbird has postponed (2026-06-25) deprecating Experiments on the Release channel "for an additional year", so A and B also carry a dated platform risk.
- **The surface is 50× what Loom needs.** It includes delete, empty-trash, filters (auto-forward), and attachments by file path. Its HIGH advisory GHSA-gw2f-8vxq-773r (2026-09-30, fixed) was an email prompt injection that created auto-forwarding filters and attached local files.
- A fork (B) means owning ~24K lines against an upstream that ships ~100+ commits a month, and re-owning its threat model. Removing the listener to fix the side door turns B into C with someone else's code.

## Do not

- Do not give the Loom add-on an `experiment_apis` entry, a listening socket, or any permission beyond `compose`, `compose.send`, `accountsRead` (and `compose.save` once drafts are in scope) without a fresh decision.
- Do not let the add-on decide WHETHER to send. It sends only a message Loom's send service has already authorized, and Loom audits every hand-off. The add-on's own allowlist may only NARROW.
- Do not make pairing, unpairing or the per-Profile identity choice reachable from any agent MCP tool. They are human-only REST/UI, the same trust class as `mailAccess` and Connections.
- Do not accept an add-on connection without a mutual challenge on the pairing secret (both sides prove the secret), so a process squatting Loom's port while the daemon is down cannot pose as Loom.
- Do not treat a Thunderbird-not-running or send-threw outcome as success, or silently queue it. It is a classified refusal or "delivery unknown", the same as SMTP's `smtp-timeout`.
- Do not route `loom-mail` reads through the bridge. Mail text that the add-on reports back (identity labels, errors) is untrusted data.

## Open (verify in the build cards, not assumed)

- Whether `compose.beginNew` + `sendMessage` shows a compose window briefly. The docs offer no hidden-compose parameter.
- Whether `compose.sendMessage` works on an OAuth2 Gmail/Microsoft 365 identity, and what happens when Thunderbird's OAuth session needs re-login. Prove this first: it is the reason for the bridge.
- Whether MV3's default `upgrade-insecure-requests` CSP affects `ws://127.0.0.1` (override the CSP, or ship MV2 for ESR).
- ATN signing and review for the add-on, and whether current Thunderbird enforces signatures. No primary source was found.
- Residual, accepted: a same-user process that reads Loom's pairing secret is inside the OS-user TCB, the same as Loom's existing `secret.key`.
