import crypto from "node:crypto";
import net from "node:net";

const maskedText = (str) => {
  const payload = Buffer.from(str, "utf8");
  let head;
  if (payload.length < 126) head = Buffer.from([0x81, 0x80 | payload.length]);
  else if (payload.length < 65536) head = Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 255]);
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
  const mask = crypto.randomBytes(4);
  return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
};

/**
 * A WebSocket client over a bare TCP socket that does its own handshake and its own masked frames and never answers a close frame, so a scenario can
 * stop reading (`pause`) or keep writing after the server asked it to close. Binary frames are counted, text frames kept, a close frame recorded.
 * `died` settles once, on the socket's first close, end or error. Rejects with `{status}` when the upgrade is answered with anything but 101.
 */
export function rawWs({ port, path, host = `127.0.0.1:${port}`, protocols, headers = {} }) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    const state = { binaryBytes: 0, texts: [], close: null };
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let diedResolve;
    const died = new Promise((r) => { diedResolve = r; });
    let diedWith = null;
    const settle = (why) => { if (diedWith === null) { diedWith = why; diedResolve(why); } };
    const refuseIfNotUpgraded = (why) => { if (!upgraded) reject(new Error(`the socket ${why} before the upgrade was answered`)); };
    sock.on("close", () => { settle("close"); refuseIfNotUpgraded("closed"); });
    sock.on("end", () => { settle("end"); refuseIfNotUpgraded("ended"); });
    sock.on("error", (e) => { settle(`error:${e.code ?? e.message}`); if (!upgraded) reject(e); });
    const pump = () => {
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 1) state.texts.push(payload.toString("utf8"));
        else if (op === 2) state.binaryBytes += payload.length;
        else if (op === 8) state.close = { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString("utf8") };
      }
    };
    sock.on("connect", () => {
      const lines = {
        Host: host, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), "Sec-WebSocket-Version": "13",
        ...(protocols ? { "Sec-WebSocket-Protocol": protocols.join(", ") } : {}), ...headers,
      };
      sock.write(`GET ${path} HTTP/1.1\r\n${Object.entries(lines).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const status = /^HTTP\/1\.1 (\d+)/.exec(buf.subarray(0, end).toString("utf8"))?.[1];
        if (status !== "101") { reject(Object.assign(new Error(`upgrade answered HTTP ${status}`), { status: Number(status) })); sock.destroy(); return; }
        upgraded = true;
        buf = buf.subarray(end + 4);
        resolve({
          sock, state, died,
          sendJson: (obj) => sock.write(maskedText(JSON.stringify(obj))),
          pause: () => sock.pause(),
          resume: () => sock.resume(),
          destroy: () => sock.destroy(),
        });
      }
      pump();
    });
  });
}
