// Backend for the web build (netlify/functions/api.js): proxies the APIs a browser can't call directly
// (no CORS), adding the keys from env (ADB_KEY, PELYR_KEY) so they never reach the browser.
const ROUTES = [
  ["/adsb/", "https://opendata.adsb.fi/api/"],
  ["/pelyr/", "https://api.pelyr.com/", (env) => ({ authorization: "Bearer " + env.PELYR_KEY })],
  ["/adb/", "https://aerodatabox.p.rapidapi.com/", (env) => ({ "x-rapidapi-key": env.ADB_KEY, "x-rapidapi-host": "aerodatabox.p.rapidapi.com" })],
  ["/awc/", "https://aviationweather.gov/"],
  ["/opensky/", "https://opensky-network.org/api/"],
];

// AeroDataBox is a 400-unit/month account (2 per call) shared by every visitor, so its answers are kept for all of them:
// one copy per airport (any window) or per flight, TTL below, plus a daily spend cap and a floor on the account's own balance.
// env.cache = { get(key), set(key, value) } (Netlify Blobs in the function, a file in dev-web.mjs).
const TTL = 8 * 3600e3, FREE_TTL = 7 * 24 * 3600e3, MISS_TTL = 3600e3, STALE = 48 * 3600e3, UNITS = 2, DAY_UNITS = 12, FLOOR = 10;
const ADB = ROUTES.find(([p]) => p === "/adb/");
const CORS = { "access-control-allow-origin": "*", "access-control-expose-headers": "*" };

function reply(e, how) {
  const h = new Headers({ "content-type": e.type, "x-cached-at": String(e.at), "x-adb-cache": how });
  for (const [k, v] of Object.entries(e.rl || {})) h.set(k, v);
  return new Response(e.status === 204 ? null : e.body, { status: e.status, headers: h });
}
async function adb(req, env, u) {
  // Only our own pages and the TV app, which says so (a speed bump: the daily cap below is the real protection).
  const from = req.headers.get("origin") || req.headers.get("referer") || "";
  if (req.headers.get("sec-fetch-site") !== "same-origin" && !from.startsWith(u.origin) && req.headers.get("x-radar") !== "tv") return new Response("forbidden", { status: 403 });
  const free = u.pathname.startsWith("/adb/health/");   // AeroDataBox's free tier (airport coverage): no units, no daily budget, kept a week
  const ap = /^\/adb\/flights\/airports\/(?:iata|icao)\/([A-Za-z0-9]+)\//.exec(u.pathname);
  const key = ap ? "ap:" + ap[1].toUpperCase() : "p:" + u.pathname + u.search, now = Date.now();
  const hit = await env.cache.get(key), fresh = hit && now - hit.at < hit.ttl;
  if (fresh) return reply(hit, "hit");
  const stale = hit && now - hit.at < STALE ? () => reply(hit, "stale") : null;
  const day = new Date(now).toISOString().slice(0, 10);
  let b = (await env.cache.get("budget")) || {};
  if (b.day !== day) b = { day, keys: (b.keys || []).map((k) => ({ left: k.left, resetAt: k.resetAt, spent: 0 })) };   // a new day: spend resets, the account's balance is kept
  // The main key, then the backups (ADB_KEY2, ADB_KEY3) once the main one is spent for the day or its account is nearly out.
  const keys = [env.ADB_KEY, env.ADB_KEY2 || env.ADB_KEY_2, env.ADB_KEY3 || env.ADB_KEY_3].filter(Boolean)   // ADB_KEY_2/_3 spellings accepted too;
  let failed = null;
  for (let i = 0; i < keys.length; i++) {
    const s = b.keys[i] || (b.keys[i] = { spent: 0 });
    if (!free && (s.spent + UNITS > DAY_UNITS || (s.resetAt > now && s.left - UNITS < FLOOR))) continue;   // shortcut: read-modify-write, not atomic; a burst may overshoot by a call or two
    if (!free) { s.spent += UNITS; await env.cache.set("budget", b); }
    const up = await fetch(ADB[1] + u.pathname.slice(ADB[0].length) + u.search, { headers: { "user-agent": "window-seat", ...ADB[2]({ ADB_KEY: keys[i] }) } });
    if (up.headers.has("x-ratelimit-api-units-remaining")) { s.left = Number(up.headers.get("x-ratelimit-api-units-remaining")); s.resetAt = now + Number(up.headers.get("x-ratelimit-api-units-reset")) * 1000; }
    else if (up.status === 429) { s.left = 0; s.resetAt = now + 3600e3; }   // out of credit: try the other key
    await env.cache.set("budget", b);
    if (up.ok || up.status === 404) {
      const rl = {}; up.headers.forEach((v, k) => { if (/ratelimit/i.test(k)) rl[k] = v; });
      const e = { at: now, ttl: up.ok ? (free ? FREE_TTL : TTL) : MISS_TTL, status: up.status, type: up.headers.get("content-type") || "application/json", body: await up.text(), rl };
      await env.cache.set(key, e);
      return reply(e, "miss");
    }
    failed = up;
    if (up.status !== 429) break;   // not about credit: another key wouldn't help
  }
  if (stale) return stale();
  return failed ? new Response(await failed.text(), { status: failed.status, headers: { "content-type": failed.headers.get("content-type") || "application/json" } })
    : new Response('{"error":"budget"}', { status: 429, headers: { "content-type": "application/json" } });
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname.startsWith("/track/")) {   // the app, with this flight in the link preview
      const cs = u.pathname.slice(7).replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 12);
      let page = await (await fetch(u.origin + "/index.html")).text();
      if (cs) page = page.replace("<title>RADAR</title>", "<title>" + cs + " \u00b7 RADAR</title>")
        .replace(/(property="og:title" content=")[^"]*/, "$1" + cs + " \u00b7 RADAR").replace(/(property="og:description" content=")[^"]*/, "$1Follow " + cs + " live on the map.")
        .replace("</head>", '<meta property="og:url" content="' + u.origin + "/track/" + cs + '"></head>');
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
    }
    if (u.pathname.startsWith("/adb/") && env.cache) {   // the TV (another origin) reads it too
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-headers": "*", "access-control-allow-methods": "GET" } });
      const res = await adb(req, env, u);
      for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
      return res;
    }
    const r = ROUTES.find(([p]) => p.endsWith("/") ? u.pathname.startsWith(p) : u.pathname === p);
    if (!r) return new Response("no route", { status: 404 });
    const headers = { "user-agent": "window-seat", "x-requested-with": "XMLHttpRequest", ...(r[2] ? r[2](env) : {}) };
    const up = await fetch(r[1] + u.pathname.slice(r[0].length) + u.search, { method: req.method, headers });
    const out = new Headers({ "content-type": up.headers.get("content-type") || "application/json" });
    up.headers.forEach((v, k) => { if (/ratelimit/i.test(k)) out.set(k, v); });   // RapidAPI quota left
    return new Response(up.body, { status: up.status, headers: out });
  },
};
