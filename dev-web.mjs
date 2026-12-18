// Local run of the web build for a phone on the same wifi: node dev-web.mjs  (after ./build_web.sh)
// Serves dist/web and proxy.js (keys from .env: PELYR_KEY, ADB_KEY) on :8080.
import http from "http"; import fs from "fs"; import path from "path"; import os from "os";
import proxy from "./proxy.js";
const env = Object.fromEntries((fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : "").split("\n").map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const root = path.resolve("dist/web"), PORT = 8080;
const cacheFile = path.join(os.tmpdir(), "radar-adb-cache.json");   // survives restarts, so testing doesn't re-buy schedules
const db = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {};
env.cache = { get: async (k) => db[k] || null, set: async (k, v) => { db[k] = v; fs.writeFileSync(cacheFile, JSON.stringify(db)); } };
const types = { html: "text/html", js: "text/javascript", css: "text/css", png: "image/png", webmanifest: "application/manifest+json", wav: "audio/wav", mp4: "video/mp4" };
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (/^\/(adsb|pelyr|adb|awc|opensky|track)\//.test(u.pathname)) {
    const r = await proxy.fetch(new Request("http://" + req.headers.host + req.url, { headers: req.headers }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers)); return res.end(Buffer.from(await r.arrayBuffer()));
  }
  const f = path.join(root, u.pathname === "/" ? "index.html" : u.pathname);
  if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); return res.end("not found"); }
  res.writeHead(200, { "content-type": types[f.split(".").pop()] || "application/octet-stream" }); fs.createReadStream(f).pipe(res);
}).listen(PORT, "0.0.0.0", () => {
  console.log("http://localhost:" + PORT);
  for (const list of Object.values(os.networkInterfaces())) for (const i of list) if (i.family === "IPv4" && !i.internal) console.log("phone: http://" + i.address + ":" + PORT);
});
