import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import { freePort } from "./daemon.mjs";
import { CERT, KEY } from "../fixtures/remote-tls-pair.mjs";

export const REMOTE_BIND = "127.0.0.2";

/** Writes the throwaway pair into `dir` and returns the paths the platform config names. */
export function writeTlsPair(dir) {
  const certPath = path.join(dir, "remote-cert.pem");
  const keyPath = path.join(dir, "remote-key.pem");
  fs.writeFileSync(certPath, CERT);
  fs.writeFileSync(keyPath, KEY);
  return { certPath, keyPath };
}

/** One request over TLS or plain HTTP, settled by the socket's own events: `{ status, text, json }`, or `{ status: 0, error }` when no HTTP response came back. */
export function remoteReq(scheme, host, port, method, urlPath, headers = {}) {
  return new Promise((resolve) => {
    const mod = scheme === "https" ? https : http;
    const r = mod.request({ host, port, method, path: urlPath, headers: { connection: "close", ...headers }, agent: false, rejectUnauthorized: false, timeout: 15000 }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => {
        const text = Buffer.concat(parts).toString();
        let json; try { json = text ? JSON.parse(text) : null; } catch { json = undefined; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on("error", (e) => resolve({ status: 0, error: e.code ?? e.message }));
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.end();
  });
}

/** A WebSocket upgrade over TLS, read only as far as the HTTP status line: `101` when the server switched protocols, the refusal status otherwise, 0 when no response came. */
export function wssUpgradeStatus(host, port, urlPath, protocols) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host, port, rejectUnauthorized: false });
    let buf = "";
    let done = false;
    const finish = (v) => { if (!done) { done = true; sock.destroy(); resolve(v); } };
    sock.on("secureConnect", () => {
      sock.write([`GET ${urlPath} HTTP/1.1`, `Host: ${host}:${port}`, "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...(protocols ? [`Sec-WebSocket-Protocol: ${protocols.join(", ")}`] : []), "", ""].join("\r\n"));
    });
    sock.on("data", (d) => { buf += d.toString("latin1"); const m = /^HTTP\/1\.1 (\d{3})/.exec(buf); if (m) finish(Number(m[1])); });
    sock.on("error", () => finish(0));
    sock.on("close", () => finish(0));
  });
}

/** Whether a TCP connection to host:port is refused (nothing listens there). */
export function refused(host, port) {
  return new Promise((resolve) => {
    const s = tls.connect({ host, port, rejectUnauthorized: false });
    s.on("secureConnect", () => { s.destroy(); resolve(false); });
    s.on("error", (e) => resolve(e.code === "ECONNREFUSED"));
  });
}

export { freePort };
