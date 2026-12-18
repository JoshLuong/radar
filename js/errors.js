// API errors, flashed top left for FLASH_MS in the clock's colour: "ADSB.FI · LIMIT REACHED". Every fetch is
// watched (wrapped once here); each message at most once per REPEAT_MS so a failing poll doesn't pin it up.
// Others report with FlightErrors.show(text).
(function () {
  "use strict";
  var FLASH_MS = 7000, REPEAT_MS = 60000, BUSY_HITS = 3, BUSY_MS = 60000;
  var SOURCES = [   // url part -> name
    ["adsb.fi", "ADSB.FI"], ["/adsb/", "ADSB.FI"], ["aerodatabox", "AERODATABOX"], ["/adb/", "AERODATABOX"],
    ["opensky", "OPENSKY"], ["open-meteo", "OPEN-METEO"], ["aviationweather", "AVIATIONWEATHER"], ["/awc/", "AVIATIONWEATHER"],
    ["yvr.ca", "YVR.CA"], ["/yvr", "YVR.CA"], ["adsbdb", "ADSBDB"], ["pelyr", "PELYR"], ["/pelyr/", "PELYR"],
    ["weather.gc.ca", "RADAR"], ["rainviewer", "RADAR"], ["photon", "PLACE SEARCH"]
  ];
  // -> the flash text for a failed call, or null when it isn't one (404: adsbdb/AeroDataBox "no such flight").
  function errText(url, status) {
    if (status === 404 || (status >= 200 && status < 400)) return null;
    var s = SOURCES.filter(function (x) { return String(url).indexOf(x[0]) >= 0; })[0];
    var name = s ? s[1] : String(url).replace(/^\w+:\/\/([^/]+).*$/, "$1").toUpperCase();
    var busy = name === "ADSB.FI" && status === 429;   // its limit is per second: one refusal, the next call goes through
    var what = status == null ? "UNREACHABLE" : busy ? "BUSY" : status === 429 ? "LIMIT REACHED" : status === 401 || status === 403 ? "ACCESS DENIED" : "ERROR " + status;
    return name + "  ·  " + what;
  }

  if (typeof window !== "undefined" && window.fetch) {
    var el = null, timer = null, last = {};
    var hits = {};   // text -> recent times, for the ones that only count when they keep happening
    var show = function (text) {
      var now = Date.now();
      if (!text) return;
      if (/BUSY$/.test(text)) {   // a one-off is normal (TV and laptop share the home IP): only BUSY_HITS in BUSY_MS
        hits[text] = (hits[text] || []).filter(function (t) { return now - t < BUSY_MS; }).concat([now]);
        if (hits[text].length < BUSY_HITS) return;
      }
      if (now - (last[text] || 0) < REPEAT_MS) return;
      last[text] = now;
      if (!el) { el = document.createElement("div"); el.id = "api-error"; document.body.appendChild(el); }
      el.textContent = text; el.style.display = "block";
      clearTimeout(timer); timer = setTimeout(function () { el.style.display = "none"; }, FLASH_MS);
    };
    var raw = window.fetch.bind(window);
    window.fetch = function (url) {
      return raw.apply(null, arguments).then(function (r) {   // x-adb-limit: our proxy is out on every AeroDataBox key (even when it still has an old copy)
        show(r.headers && r.headers.get && r.headers.get("x-adb-limit") ? "AERODATABOX  \u00b7  LIMIT REACHED" : errText(url, r.status)); return r; },
        function (e) { if (!e || e.name !== "AbortError") show(errText(url, null)); throw e; });
    };
    window.FlightErrors = { show: show, text: errText };
  }

  // Node self-check: `node js/errors.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert");
    assert.strictEqual(errText("https://opendata.adsb.fi/api/v2/hex/abc", 429), "ADSB.FI  ·  BUSY");
    assert.strictEqual(errText("https://opensky-network.org/api/tracks/all", 429), "OPENSKY  ·  LIMIT REACHED", "a daily quota: a real limit");
    assert.strictEqual(errText("http://localhost:3002/adb/flights/x", 503), "AERODATABOX  ·  ERROR 503");
    assert.strictEqual(errText("https://opensky-network.org/api/tracks/all", null), "OPENSKY  ·  UNREACHABLE");
    assert.strictEqual(errText("https://api.adsbdb.com/v0/callsign/X", 404), null, "unknown callsign: not an error");
    assert.strictEqual(errText("https://example.org/x", 500), "EXAMPLE.ORG  ·  ERROR 500");
    assert.strictEqual(errText("https://api.open-meteo.com/v1", 200), null);
    console.log("errors.js self-check passed");
  }
})();
