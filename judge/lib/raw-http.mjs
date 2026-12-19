import http from "node:http";

/** One HTTP request to a daemon with exactly the headers given (fetch will not let a scenario choose `Host`), the path sent as written. */
export function rawHttp(daemon, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: `127.0.0.1:${daemon.port}`, ...headers };
    if (body !== undefined) h["content-type"] = "application/json";
    const r = http.request({ host: "127.0.0.1", port: daemon.port, path, method, headers: h, agent: false }, (res) => {
      const ch = [];
      res.on("data", (d) => ch.push(d));
      res.on("end", () => {
        const text = Buffer.concat(ch).toString();
        let json;
        try { json = text ? JSON.parse(text) : null; } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on("error", reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
