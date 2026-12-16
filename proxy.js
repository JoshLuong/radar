// Backend for the web build (netlify/functions/api.js): proxies the APIs a browser can't call directly
// (no CORS), adding the keys from env (ADB_KEY, PELYR_KEY) so they never reach the browser.
const ROUTES = [
  ["/adsb/", "https://opendata.adsb.fi/api/"],
  ["/pelyr/", "https://api.pelyr.com/", (env) => ({ authorization: "Bearer " + env.PELYR_KEY })],
  ["/adb/", "https://aerodatabox.p.rapidapi.com/", (env) => ({ "x-rapidapi-key": env.ADB_KEY, "x-rapidapi-host": "aerodatabox.p.rapidapi.com" })],
  ["/awc/", "https://aviationweather.gov/"],
  ["/opensky/", "https://opensky-network.org/api/"],
  ["/yvr", "https://www.yvr.ca/en/_api/Flights"],
];

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const r = ROUTES.find(([p]) => p.endsWith("/") ? u.pathname.startsWith(p) : u.pathname === p);
    if (!r) return new Response("no route", { status: 404 });
    const headers = { "user-agent": "window-seat", "x-requested-with": "XMLHttpRequest", ...(r[2] ? r[2](env) : {}) };
    const up = await fetch(r[1] + u.pathname.slice(r[0].length) + u.search, { method: req.method, headers });
    const out = new Headers({ "content-type": up.headers.get("content-type") || "application/json" });
    up.headers.forEach((v, k) => { if (/ratelimit/i.test(k)) out.set(k, v); });   // RapidAPI quota left
    return new Response(up.body, { status: up.status, headers: out });
  },
};
