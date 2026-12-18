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
// one copy per airport (any window) or per flight, TTL below. Each key is used until AeroDataBox says it's out; then the next.
// env.cache = { get(key), set(key, value) } (Netlify Blobs in the function, a file in dev-web.mjs).
// An airport's copy is refetched only when it runs short (same rule as js/schedule.js): under LEFT of its window still ahead and under
// FULL flights ahead either way, or under MIN_LEFT ahead whatever the count, or older than AP_TTL. The client asks for now-2h .. now+10h, BACK behind.
const LEFT = 3 * 3600e3, MIN_LEFT = 3600e3, FULL = 30, AP_TTL = 12 * 3600e3, BACK = 2 * 3600e3;
const aheadTimes = (body) => { try { const j = JSON.parse(body), t = (l) => (l || []).filter((f) => !/^Cancel/.test(f.status || "")).map((f) => Date.parse(((f.movement || {}).scheduledTime || {}).utc || "")).filter((x) => x === x); return { dep: t(j.departures), arr: t(j.arrivals) }; } catch (e) { return null; } };
const runsShort = (e, now) => {
  if (!e.until) return false;
  const left = e.until - now;
  if (left < MIN_LEFT) return true;
  if (left >= LEFT) return false;
  if (!e.ahead) return true;   // an older entry: no counts kept
  return Math.min(...["dep", "arr"].map((d) => e.ahead[d].filter((t) => t > now).length)) < FULL;
};
const TTL = 8 * 3600e3, FREE_TTL = 7 * 24 * 3600e3, MISS_TTL = 3600e3, STALE = 48 * 3600e3, UNITS = 2;
const ADB = ROUTES.find(([p]) => p === "/adb/");
const PEL = ROUTES.find(([p]) => p === "/pelyr/"), PEL_TTL = 60e3, PEL_STALE = 15 * 60e3, PEL_PER_MIN = 2;   // Pelyr free plan: 2 requests a minute for the whole account
const CORS = { "access-control-allow-origin": "*", "access-control-expose-headers": "*" };

// Our own answer about upstream (budget, failure): the TV reads x-adb-cache as "the shared site answered" and doesn't spend its own key.
function answer(status, body, how, type = "application/json") { return new Response(body, { status, headers: { "content-type": type, "x-adb-cache": how } }); }
// -> Response, or { failed: "timeout" | "network" }. A timeout may have reached (and been charged by) the API; a network error didn't.
async function upstream(url, init) { try { return await fetch(url, { ...init, signal: AbortSignal.timeout(10e3) }); } catch (e) { return { failed: e && e.name === "TimeoutError" ? "timeout" : "network" }; } }
function reply(e, how) {
  const h = new Headers({ "content-type": e.type, "x-cached-at": String(e.at), "x-adb-cache": how });
  for (const [k, v] of Object.entries(e.rl || {})) h.set(k, v);
  return new Response(e.status === 204 ? null : e.body, { status: e.status, headers: h });
}
// Only our own pages and the TV app, which says so (a speed bump: the budgets below are the real protection).
function ours(req, u) {
  const from = req.headers.get("origin") || req.headers.get("referer") || "";
  return req.headers.get("sec-fetch-site") === "same-origin" || from.startsWith(u.origin) || req.headers.get("x-radar") === "tv";
}
// Ships: one copy per (snapped) box for a minute, and at most PEL_PER_MIN upstream calls a minute across all boxes; over that, the last copy.
async function pelyr(req, env, u) {
  if (!ours(req, u)) return new Response("forbidden", { status: 403 });
  const key = "pel:" + u.pathname + u.search, now = Date.now(), hit = await env.cache.get(key);
  if (hit && now - hit.at < PEL_TTL) return reply(hit, "hit");
  const old = hit && now - hit.at < PEL_STALE ? () => reply(hit, "stale") : null;
  const recent = ((await env.cache.get("pel-calls")) || []).filter((t) => now - t < 60e3);
  if (recent.length >= PEL_PER_MIN) return old ? old() : new Response('{"error":"rate"}', { status: 429, headers: { "content-type": "application/json" } });
  await env.cache.set("pel-calls", [...recent, now]);
  const up = await upstream(PEL[1] + u.pathname.slice(PEL[0].length) + u.search, { headers: { "user-agent": "window-seat", ...PEL[2](env) } });
  if (up.failed) return old ? old() : answer(502, '{"error":"upstream"}', "fail");
  if (up.ok) {
    const e = { at: now, status: 200, type: up.headers.get("content-type") || "application/json", body: await up.text() };
    await env.cache.set(key, e);
    return reply(e, "miss");
  }
  return old ? old() : new Response(await up.text(), { status: up.status, headers: { "content-type": up.headers.get("content-type") || "application/json" } });
}
async function adb(req, env, u) {
  if (!ours(req, u)) return new Response("forbidden", { status: 403 });
  const free = u.pathname.startsWith("/adb/health/");   // AeroDataBox's free tier (airport coverage): no units, kept a week
  const ap = /^\/adb\/flights\/airports\/(?:iata|icao)\/([A-Za-z0-9]+)\//.exec(u.pathname);
  const key = ap ? "ap:" + ap[1].toUpperCase() : "p:" + u.pathname + u.search, now = Date.now();
  const hit = await env.cache.get(key), fresh = hit && now - hit.at < hit.ttl && !runsShort(hit, now);
  if (fresh) return reply(hit, "hit");
  const stale = hit && now - hit.at < STALE ? () => reply(hit, "stale") : null;
  const b = (await env.cache.get("budget")) || {};
  b.keys = b.keys || [];
  // The main key, then the backups (ADB_KEY2, ADB_KEY3) once the main one is out of credit.
  const keys = [env.ADB_KEY, env.ADB_KEY2 || env.ADB_KEY_2, env.ADB_KEY3 || env.ADB_KEY_3].filter(Boolean)   // ADB_KEY_2/_3 spellings accepted too;
  let failed = null, unreachable = false, out = 0;
  for (let i = 0; i < keys.length; i++) {
    const s = b.keys[i] || (b.keys[i] = {});
    if (!free && s.resetAt > now && s.left < UNITS) { out++; continue; }   // known to be out until its monthly reset
    const up = await upstream(ADB[1] + u.pathname.slice(ADB[0].length) + u.search, { headers: { "user-agent": "window-seat", ...ADB[2]({ ADB_KEY: keys[i] }) } });
    if (up.failed) { unreachable = true; break; }
    if (up.headers.has("x-ratelimit-api-units-remaining")) { s.left = Number(up.headers.get("x-ratelimit-api-units-remaining")); s.resetAt = now + Number(up.headers.get("x-ratelimit-api-units-reset")) * 1000; }
    else if (up.status === 429) { s.left = 0; s.resetAt = now + 3600e3; }   // out of credit: try the other key
    await env.cache.set("budget", b);
    if (up.ok || up.status === 404) {
      const rl = {}; up.headers.forEach((v, k) => { if (/ratelimit/i.test(k)) rl[k] = v; });
      const w = ap && /\/([0-9T:-]{16})\/([0-9T:-]{16})(?:\?|$)/.exec(u.pathname + u.search), span = w ? Date.parse(w[2] + "Z") - Date.parse(w[1] + "Z") : NaN;
      const body = await up.text();
      const e = { at: now, ttl: up.ok ? (free ? FREE_TTL : ap ? AP_TTL : TTL) : MISS_TTL, status: up.status, type: up.headers.get("content-type") || "application/json", body, rl, until: span > 0 ? now + span - BACK : null };
      if (ap && up.ok) e.ahead = aheadTimes(body);
      await env.cache.set(key, e);
      return reply(e, "miss");
    }
    failed = up;
    if (up.status !== 429) break;   // not about credit: another key wouldn't help
    out++;
  }
  const limit = keys.length > 0 && out === keys.length;   // every key is out: the board flashes LIMIT REACHED (errors.js)
  if (stale) { const r = stale(); r.headers.set("x-adb-budget", JSON.stringify(b.keys.slice(0, keys.length).map((k) => k.left ?? null))); if (limit) r.headers.set("x-adb-limit", "1"); return r; }   // why it's stale: account left per key
  if (failed) { const r = answer(failed.status >= 500 ? 502 : failed.status, await failed.text(), "fail", failed.headers.get("content-type") || "application/json"); if (limit) r.headers.set("x-adb-limit", "1"); return r; }
  if (unreachable) return answer(502, '{"error":"upstream"}', "fail");
  const r = answer(429, '{"error":"budget"}', "budget"); r.headers.set("x-adb-limit", "1"); return r;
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
    const shared = env.cache && (u.pathname.startsWith("/adb/") ? adb : u.pathname.startsWith("/pelyr/") ? pelyr : null);
    if (shared) {   // the TV (another origin) reads these too
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-headers": "*", "access-control-allow-methods": "GET" } });
      const res = await shared(req, env, u);
      for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
      return res;
    }
    const r = ROUTES.find(([p]) => p.endsWith("/") ? u.pathname.startsWith(p) : u.pathname === p);
    if (!r) return new Response("no route", { status: 404 });
    const headers = { "user-agent": "window-seat", "x-requested-with": "XMLHttpRequest", ...(r[2] ? r[2](env) : {}) };
    const up = await upstream(r[1] + u.pathname.slice(r[0].length) + u.search, { method: req.method, headers });
    if (up.failed) return new Response('{"error":"upstream"}', { status: 502, headers: { "content-type": "application/json" } });
    const out = new Headers({ "content-type": up.headers.get("content-type") || "application/json" });
    up.headers.forEach((v, k) => { if (/ratelimit/i.test(k)) out.set(k, v); });   // RapidAPI quota left
    return new Response(up.body, { status: up.status, headers: out });
  },
};
