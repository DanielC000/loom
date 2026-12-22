// LOCAL-ONLY mail fixture servers for the send-side tests (card 20eee6b2): an SMTP server (the smtp-server
// dev dependency) and a tiny scriptable IMAP server. Both bind 127.0.0.1 on an ephemeral port, speak TLS with
// the throwaway test cert, and record what they receive. Nothing here ever resolves a name or leaves the host.
import tls from "node:tls";
import { SMTPServer } from "smtp-server";
import { TEST_CERT, TEST_KEY } from "./_mail-test-tls.mjs";

export const USER = "fixture-user";
// Carries a double quote and a backslash on purpose: both mail clients must quote/escape credentials correctly.
export const PASSWORD = 'fixture-pa"ss\\9';

function listen(server) {
  // smtp-server wraps the real net/tls server in `.server`; a plain tls.Server has no such member.
  const raw = server.server ?? server;
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(raw.address().port)));
}

/**
 * @param {{ security?: "tls"|"starttls", hideStarttls?: boolean, builtinCert?: boolean, rejectRcpt?: (a: string) => boolean, dropAfterData?: boolean }} [o]
 * `builtinCert` serves smtp-server's OWN default certificate (which our client does not trust) instead of the test one.
 */
export async function startSmtpFixture(o = {}) {
  const messages = [];
  const authAttempts = [];
  let connections = 0;
  const server = new SMTPServer({
    secure: o.security === "tls",
    ...(o.builtinCert ? {} : { key: o.tls?.key ?? TEST_KEY, cert: o.tls?.cert ?? TEST_CERT }),
    // `noStarttls` removes STARTTLS entirely AND lets the server take a plaintext AUTH, so a client that
    // still sends credentials would be caught (authAttempts > 0), not hidden by the server's own safety.
    hideSTARTTLS: o.hideStarttls === true,
    authOptional: false,
    allowInsecureAuth: o.noStarttls === true,
    disabledCommands: o.noStarttls === true ? ["STARTTLS"] : [],
    logger: false,
    onConnect(_s, cb) { connections++; cb(); },
    onAuth(auth, _session, cb) {
      authAttempts.push({ username: auth.username });
      if (auth.username === USER && auth.password === PASSWORD) return cb(null, { user: auth.username });
      return cb(new Error("Invalid login"));
    },
    onMailFrom(address, _s, cb) { cb(); },
    onRcptTo(address, _s, cb) {
      if (o.rejectRcpt?.(address.address)) return cb(Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 }));
      cb();
    },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", () => {
        messages.push({ raw: Buffer.concat(chunks), from: session.envelope.mailFrom.address, to: session.envelope.rcptTo.map((r) => r.address) });
        // `dropAfterData`: the server HAS the whole message but the connection dies before the final 250 reaches
        // the client (the delivery-unknown case the client cannot distinguish from a refused connection by code).
        if (o.dropAfterData) { for (const c of server.connections) c._socket.destroy(); return; }
        cb();
      });
    },
  });
  // A client that aborts the TLS handshake (the refusal tests do) surfaces as a server-level 'error'.
  server.on("error", () => {});
  const port = await listen(server);
  return { port, messages, authAttempts, get connections() { return connections; }, close: () => new Promise((r) => server.close(r)) };
}

/**
 * A tiny IMAP server over implicit TLS. `behaviour` customises it:
 *   folders: [{ attrs: ["\\Sent"], name: "Sent Items" }, ...]   (LIST output)
 *   refuseAppend: true            -> APPEND answers NO
 *   greeting: string              -> replaces the greeting line
 *   onLine(line, sock) => bool    -> return true to take over (hostile-server scripts)
 */
export async function startImapFixture(behaviour = {}) {
  const folders = behaviour.folders ?? [
    { attrs: ["\\HasNoChildren"], name: "INBOX" },
    { attrs: ["\\HasNoChildren", "\\Sent"], name: "Sent" },
    { attrs: ["\\HasNoChildren", "\\Drafts"], name: "Drafts" },
  ];
  const commands = [];
  const rawLines = []; // every command line exactly as received (latin1), to assert nothing hostile reaches the wire
  const appended = [];
  const sockets = new Set();
  const server = tls.createServer({ key: behaviour.tls?.key ?? TEST_KEY, cert: behaviour.tls?.cert ?? TEST_CERT }, (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buf = Buffer.alloc(0);
    let literal = null; // { tag, folder, flags, need }
    sock.write(`${behaviour.greeting ?? "* OK fixture IMAP ready"}\r\n`);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (literal) {
          if (buf.length < literal.need + 2) return;
          appended.push({ folder: literal.folder, flags: literal.flags, bytes: buf.subarray(0, literal.need) });
          buf = buf.subarray(literal.need + 2);
          sock.write(`${literal.tag} OK APPEND completed\r\n`);
          literal = null;
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i < 0) return;
        const line = buf.subarray(0, i).toString("latin1");
        buf = buf.subarray(i + 2);
        const [tag, verb, ...rest] = line.split(" ");
        rawLines.push(line);
        commands.push(verb?.toUpperCase());
        if (behaviour.onLine?.(line, sock)) continue;
        const V = (verb ?? "").toUpperCase();
        if (V === "LOGIN") {
          const m = /^"((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/.exec(rest.join(" "));
          const ok = m && m[1].replace(/\\(.)/g, "$1") === USER && m[2].replace(/\\(.)/g, "$1") === PASSWORD;
          sock.write(ok ? `${tag} OK LOGIN completed\r\n` : `${tag} NO [AUTHENTICATIONFAILED] bad credentials\r\n`);
        } else if (V === "LIST") {
          for (const f of folders) sock.write(`* LIST (${f.attrs.join(" ")}) "/" "${f.name}"\r\n`);
          sock.write(`${tag} OK LIST completed\r\n`);
        } else if (V === "APPEND") {
          const m = /^"((?:[^"\\]|\\.)*)" \(([^)]*)\) \{(\d+)\}$/.exec(rest.join(" "));
          if (!m || behaviour.refuseAppend) { sock.write(`${tag} NO [CANNOT] append refused\r\n`); continue; }
          literal = { tag, folder: m[1].replace(/\\(.)/g, "$1"), flags: m[2], need: Number(m[3]) };
          sock.write("+ Ready for literal data\r\n");
        } else if (V === "LOGOUT") {
          sock.write(`* BYE bye\r\n${tag} OK LOGOUT completed\r\n`);
          sock.end();
        } else {
          sock.write(`${tag} BAD unsupported in fixture\r\n`);
        }
      }
    });
  });
  const port = await listen(server);
  return {
    port, commands, rawLines, appended,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

/** Resolves true when `socket` closes, false after `ms` — event-anchored, so a closed socket returns at once. */
export function closedWithin(socket, ms) {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve(true);
    const t = setTimeout(() => resolve(false), ms);
    socket.once("close", () => { clearTimeout(t); resolve(true); });
  });
}

/**
 * A TCP "tarpit": accepts the connection and never says a word (so a TLS client never completes its handshake).
 * `accepted` is the list of server-side sockets, to check the CLIENT really closed its end.
 */
export async function startTarpit() {
  const net = await import("node:net");
  const accepted = [];
  let onFirst;
  const firstAccepted = new Promise((r) => { onFirst = r; });
  // resume(): an unread socket never consumes the peer's FIN, so it would never emit 'close' — and the test
  // could not tell "the client closed its end" from "nobody looked".
  const server = net.createServer((s) => { accepted.push(s); s.on("error", () => {}); s.resume(); onFirst(s); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, accepted, firstAccepted, close: () => new Promise((r) => { for (const s of accepted) s.destroy(); server.close(() => r()); }) };
}

/**
 * An implicit-TLS SMTP server that accepts one message's DATA and then NEVER answers the final dot (a stalled /
 * drip-fed server that no socket timeout notices). `accepted` = server-side sockets; `dataComplete` counts
 * messages whose terminating dot arrived. It never replies 250 to a message, so it can never "deliver".
 */
export async function startStallingSmtp() {
  const accepted = [];
  let dataComplete = 0;
  let onFirst;
  const firstAccepted = new Promise((r) => { onFirst = r; });
  const server = tls.createServer({ key: TEST_KEY, cert: TEST_CERT }, (sock) => {
    accepted.push(sock);
    onFirst(sock);
    sock.on("error", () => {});
    let inData = false;
    let tail = "";
    sock.write("220 stall ESMTP\r\n");
    sock.on("data", (d) => {
      const text = d.toString("latin1");
      if (inData) {
        tail = (tail + text).slice(-5);
        if (tail.endsWith("\r\n.\r\n")) {
          dataComplete++;
          inData = false;
          // ...and never answer it, but DRIP one byte of a reply (no CRLF, so never a complete line) every 50ms:
          // the client's idle socket timeout keeps resetting, so only an overall deadline can end this.
          const iv = setInterval(() => { if (sock.destroyed) clearInterval(iv); else sock.write("2"); }, 50);
          sock.once("close", () => clearInterval(iv));
        }
        return;
      }
      for (const line of text.split("\r\n").filter(Boolean)) {
        const V = line.slice(0, 4).toUpperCase();
        if (V === "EHLO" || V === "HELO") sock.write("250-stall\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (V === "AUTH") sock.write("235 ok\r\n");
        else if (V === "MAIL" || V === "RCPT") sock.write("250 ok\r\n");
        else if (V === "DATA") { sock.write("354 go\r\n"); inData = true; tail = ""; }
        else if (V === "QUIT") sock.end("221 bye\r\n");
      }
    });
  });
  await listen(server);
  return { port: server.address().port, accepted, firstAccepted, get dataComplete() { return dataComplete; }, close: () => new Promise((r) => { for (const s of accepted) s.destroy(); server.close(() => r()); }) };
}
