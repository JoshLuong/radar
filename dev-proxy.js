// Local dev CORS proxy for adsb.fi + YVR's flight board — ONLY for
// `npx serve` preview (neither sends permissive CORS). Not used on the TV.
// Run:  node dev-proxy.js   (listens on :3002)
//   /adsb/*  -> https://opendata.adsb.fi/api/*
//   /yvr?... -> https://www.yvr.ca/en/_api/Flights?...
//   /pelyr/* -> https://api.pelyr.com/*   (Authorization header passed through)
//   /adb/*   -> https://aerodatabox.p.rapidapi.com/*   (x-rapidapi-* headers passed through)
//   /awc/*   -> https://aviationweather.gov/*
//   /opensky/* -> https://opensky-network.org/api/*
var http = require("http");
var https = require("https");
var url = require("url");

http.createServer(function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "authorization,content-type,x-requested-with,x-rapidapi-key,x-rapidapi-host");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  var parsed = url.parse(req.url);
  var target;
  if (parsed.pathname.indexOf("/adsb/") === 0) {
    target = "https://opendata.adsb.fi/api" + parsed.pathname.slice("/adsb".length) + (parsed.search || "");
  } else if (parsed.pathname.indexOf("/pelyr/") === 0) {
    target = "https://api.pelyr.com" + parsed.pathname.slice("/pelyr".length) + (parsed.search || "");
  } else if (parsed.pathname.indexOf("/adb/") === 0) {
    target = "https://aerodatabox.p.rapidapi.com" + parsed.pathname.slice("/adb".length) + (parsed.search || "");
  } else if (parsed.pathname.indexOf("/awc/") === 0) {
    target = "https://aviationweather.gov" + parsed.pathname.slice("/awc".length) + (parsed.search || "");
  } else if (parsed.pathname.indexOf("/opensky/") === 0) {
    target = "https://opensky-network.org/api" + parsed.pathname.slice("/opensky".length) + (parsed.search || "");
  } else if (parsed.pathname === "/yvr") {
    target = "https://www.yvr.ca/en/_api/Flights" + (parsed.search || "");
  } else {
    res.writeHead(404); return res.end("no route");
  }

  var opts = url.parse(target);
  opts.method = req.method;
  opts.headers = { "user-agent": "flightboard-dev", "x-requested-with": "XMLHttpRequest" };
  if (req.headers.authorization) opts.headers.authorization = req.headers.authorization;
  ["x-rapidapi-key", "x-rapidapi-host"].forEach(function (h) { if (req.headers[h]) opts.headers[h] = req.headers[h]; });

  var proxyReq = https.request(opts, function (up) {
    var out = { "content-type": up.headers["content-type"] || "application/json" };
    Object.keys(up.headers).forEach(function (h) { if (/ratelimit/i.test(h)) out[h] = up.headers[h]; });   // RapidAPI quota left
    if (Object.keys(out).length > 1) out["access-control-expose-headers"] = Object.keys(out).slice(1).join(",");
    res.writeHead(up.statusCode, out);
    up.pipe(res);
  });
  proxyReq.on("error", function (e) { res.writeHead(502); res.end(String(e)); });
  req.pipe(proxyReq);
}).listen(3002, function () { console.log("flightboard dev proxy on http://localhost:3002 (/adsb, /yvr, /pelyr, /adb)"); });
