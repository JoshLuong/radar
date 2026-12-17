// Backend for the web build (netlify/functions/api.js): proxies the APIs a browser can't call directly
// (no CORS), adding the keys from env (ADB_KEY, PELYR_KEY) so they never reach the browser.
const ROUTES = [
  ["/adsb/", "https://opendata.adsb.fi/api/"],
  ["/pelyr/", "https://api.pelyr.com/", (env) => ({ authorization: "Bearer " + env.PELYR_KEY })],
  ["/adb/", "https://aerodatabox.p.rapidapi.com/", (env) => ({ "x-rapidapi-key": env.ADB_KEY, "x-rapidapi-host": "aerodatabox.p.rapidapi.com" })],
  ["/awc/", "https://aviationweather.gov/"],
  ["/opensky/", "https://opensky-network.org/api/"],
];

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
    const r = ROUTES.find(([p]) => p.endsWith("/") ? u.pathname.startsWith(p) : u.pathname === p);
    if (!r) return new Response("no route", { status: 404 });
    const headers = { "user-agent": "window-seat", "x-requested-with": "XMLHttpRequest", ...(r[2] ? r[2](env) : {}) };
    const up = await fetch(r[1] + u.pathname.slice(r[0].length) + u.search, { method: req.method, headers });
    const out = new Headers({ "content-type": up.headers.get("content-type") || "application/json" });
    up.headers.forEach((v, k) => { if (/ratelimit/i.test(k)) out.set(k, v); });   // RapidAPI quota left
    return new Response(up.body, { status: up.status, headers: out });
  },
};
