import http from "node:http";
import net from "node:net";

/**
 * A real reverse proxy in front of one local port, the shape `tailscale serve` has: plain HTTP in, forwarded to `targetPort`. `mutate(headers)` rewrites
 * the request headers (Host, X-Forwarded-*) before they are forwarded; upgrades are piped raw so a real WebSocket client can go through it.
 */
export function reverseProxy(targetPort, mutate = (h) => h) {
  const srv = http.createServer((cReq, cRes) => {
    const headers = mutate({ ...cReq.headers });
    const up = http.request({ host: "127.0.0.1", port: targetPort, method: cReq.method, path: cReq.url, headers, agent: false }, (uRes) => { cRes.writeHead(uRes.statusCode ?? 502, uRes.headers); uRes.pipe(cRes); });
    up.on("error", () => { cRes.writeHead(502); cRes.end(); });
    cReq.pipe(up);
  });
  const upgraded = new Set();
  srv.on("upgrade", (cReq, cSock, head) => {
    upgraded.add(cSock);
    cSock.once("close", () => upgraded.delete(cSock));
    const headers = mutate({ ...cReq.headers });
    const up = net.connect(targetPort, "127.0.0.1", () => {
      up.write(`${cReq.method} ${cReq.url} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (head?.length) up.write(head);
      up.pipe(cSock);
      cSock.pipe(up);
    });
    upgraded.add(up);
    up.once("close", () => upgraded.delete(up));
    up.on("error", () => cSock.destroy());
    cSock.on("error", () => up.destroy());
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({
    port: srv.address().port,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); for (const s of upgraded) s.destroy(); srv.close(() => r()); }),
  })));
}
