import { recordWs } from "./coverage.mjs";

/**
 * A long-lived WebSocket that keeps every frame, so a scenario can take a cursor BEFORE triggering an action and then wait for a frame that
 * arrived strictly after it (a frame already buffered can never satisfy that wait). JSON text frames are parsed; binary frames become `{binary}`.
 */
export class Feed {
  constructor(url, protocols) {
    this.url = url;
    this.frames = [];
    this.closed = null;
    this.opened = false;
    this.ws = null;
    this.protocols = protocols;
  }

  async open(timeoutMs = 10000) {
    recordWs(this.url);
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, this.protocols);
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => reject(new Error(`ws ${this.url} did not open within ${timeoutMs}ms`)), timeoutMs);
      ws.onopen = () => { this.opened = true; clearTimeout(timer); resolve(); };
      ws.onerror = () => { if (!this.opened) { clearTimeout(timer); reject(new Error(`ws ${this.url} refused the upgrade`)); } };
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") { try { this.frames.push(JSON.parse(ev.data)); } catch { this.frames.push(ev.data); } }
        else this.frames.push({ binary: Buffer.from(ev.data).toString("utf8") });
      };
      ws.onclose = (ev) => { this.closed = { code: ev.code, reason: ev.reason }; };
    });
    return this;
  }

  /** The next index a new frame will get: take it before the triggering action. */
  mark() { return this.frames.length; }

  /** Wait for a frame at index >= `from` matching `pred`; returns it. */
  async next(pred, { from = 0, timeoutMs = 15000, what = "frame", soft = false } = {}) {
    const t0 = Date.now();
    for (;;) {
      const hit = this.frames.slice(from).find(pred);
      if (hit !== undefined) return hit;
      if (Date.now() - t0 > timeoutMs) {
        if (soft) return undefined;
        throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(this.frames.slice(from)).slice(0, 400)}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Like `next`, but a frame that never comes is a failed check (not a thrown timeout); returns `{}` then so the caller's later checks fail too. */
  async expect(c, label, pred, opts = {}) {
    const hit = await this.next(pred, { ...opts, soft: true });
    c.check(label, hit !== undefined, `no matching frame; got ${JSON.stringify(this.frames.slice(opts.from ?? 0)).slice(0, 300)}`);
    return hit ?? {};
  }

  /** The server closing the socket as a check: the close `{code, reason}` must equal `expected`; a socket that stays open is a failed check. */
  async expectClosed(c, label, expected, timeoutMs = 10000) {
    const t0 = Date.now();
    while (!this.closed && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 50));
    c.eq(label, this.closed, expected);
  }

  /** Wait until the server closes the socket and return `{code, reason}`. */
  async untilClosed(timeoutMs = 10000) {
    const t0 = Date.now();
    while (!this.closed) {
      if (Date.now() - t0 > timeoutMs) throw new Error("socket did not close");
      await new Promise((r) => setTimeout(r, 50));
    }
    return this.closed;
  }

  send(obj) { this.ws.send(typeof obj === "string" ? obj : JSON.stringify(obj)); }
  close() { try { this.ws?.close(); } catch { /* already closed */ } }
}

/**
 * Same surface as `Feed`, over a hand-rolled RFC 6455 client on `node:http`, because the built-in WebSocket cannot set `Host` and a remote-class
 * listener decides on it. `refused` holds `{status, json}` when the upgrade is answered with a plain HTTP response instead of 101.
 */
export class HostFeed extends Feed {
  constructor(url, { host, protocols, headers = {} }) {
    super(url, protocols);
    this.host = host;
    this.extraHeaders = headers;
    this.refused = null;
    this.sock = null;
  }

  async open(timeoutMs = 10000) {
    const { default: net } = await import("node:net");
    const { randomBytes } = await import("node:crypto");
    recordWs(this.url);
    const u = new URL(this.url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { sock.destroy(); reject(new Error(`ws ${this.url} did not answer within ${timeoutMs}ms`)); }, timeoutMs);
      const headers = {
        Host: this.host, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "x-forwarded-proto": "http", ...(this.protocols ? { "Sec-WebSocket-Protocol": this.protocols.join(", ") } : {}), ...this.extraHeaders,
      };
      for (const k of Object.keys(headers)) if (headers[k] === null) delete headers[k];
      const sock = net.connect(Number(u.port), u.hostname, () => {
        sock.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      });
      let buf = Buffer.alloc(0);
      let upgraded = false;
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
          if (op === 1) { const t = payload.toString("utf8"); try { this.frames.push(JSON.parse(t)); } catch { this.frames.push(t); } }
          else if (op === 2) this.frames.push({ binary: payload.toString("utf8") });
          else if (op === 8) { this.closed = { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString("utf8") }; sock.end(); }
        }
      };
      const settleRefusal = () => {
        const head = buf.toString("utf8");
        const status = Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0);
        const text = head.slice(head.indexOf("\r\n\r\n") + 4);
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        this.refused = { status, json, text };
        sock.destroy();
        clearTimeout(timer);
        reject(new Error(`ws ${u.pathname} refused: HTTP ${status} ${text.slice(0, 120)}`));
      };
      sock.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        if (!upgraded) {
          const end = buf.indexOf("\r\n\r\n");
          if (end < 0) return;
          const head = buf.subarray(0, end).toString("utf8");
          if (/^HTTP\/1\.1 101/.test(head)) {
            upgraded = true;
            this.sock = sock;
            this.opened = true;
            this.negotiated = /^sec-websocket-protocol: (.*)$/im.exec(head)?.[1]?.trim() ?? null;
            buf = buf.subarray(end + 4);
            clearTimeout(timer);
            resolve();
          } else {
            const m = /^content-length: (\d+)/im.exec(head);
            const need = end + 4 + (m ? Number(m[1]) : 0);
            if (buf.length >= need) settleRefusal();
            return;
          }
        }
        pump();
      });
      sock.on("close", () => { if (upgraded) this.closed ??= { code: 1006, reason: "" }; else if (!this.refused) { clearTimeout(timer); reject(new Error(`ws ${u.pathname}: connection closed before any answer`)); } });
      sock.on("error", (e) => { if (upgraded) this.closed ??= { code: 1006, reason: "" }; else if (!this.refused) { clearTimeout(timer); reject(e); } });
      this.pump = pump;
    });
    this.pump();
    return this;
  }

  send(obj) {
    const data = Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj));
    const mask = Buffer.from([1, 2, 3, 4]);
    const head = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length]) : Buffer.from([0x81, 0x80 | 126, data.length >> 8, data.length & 255]);
    this.sock.write(Buffer.concat([head, mask, Buffer.from(data.map((b, i) => b ^ mask[i % 4]))]));
  }

  close() { try { this.sock?.destroy(); } catch { /* already closed */ } }
}
