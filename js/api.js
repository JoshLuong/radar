// FlightBoard data layer: YVR's own flight board (full scheduled + departed/
// arrived rows, with times/gates/status), enriched with live altitude from
// adsb.fi when an in-air aircraft matches a flight by number. Both free, no key.
// Exposes window.FlightAPI.{normalizeYvr, getBoard}.
(function () {
  "use strict";

  // No permissive CORS on these, so a browser can't call them directly.
  // apiBase (web/config.js): the web build goes through proxy.js; localhost dev through dev-proxy.js; the TV calls the API itself.
  var apiBase = typeof window !== "undefined" && window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.apiBase != null ? window.FLIGHT_CONFIG.apiBase
    : typeof location !== "undefined" && location.hostname === "localhost" ? "http://localhost:3002" : null;
  function proxy(route, direct) { return apiBase != null ? apiBase + route : direct; }
  var YVR_BASE  = proxy("/yvr", "https://www.yvr.ca/en/_api/Flights");
  // adsb.fi: the same readsb JSON as adsb.lol (whose keyless tier is 500 calls/day per home IP, gone in 2h),
  // about 1 call/s per IP, so every call goes through adsb(), spaced ADSB_GAP_MS apart.
  var ADSB_BASE = proxy("/adsb", "https://opendata.adsb.fi/api");
  var ADSB_GAP_MS = 1100, adsbNext = 0;
  function adsb(path) {   // -> Promise<aircraft[]>
    var now = Date.now(), at = Math.max(now, adsbNext);
    adsbNext = at + ADSB_GAP_MS;
    return new Promise(function (res) { setTimeout(res, at - now); })
      .then(function () { return fetch(ADSB_BASE + path); })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) { return (j && (j.aircraft || j.ac)) || []; });
  }
  var PELYR_BASE = proxy("/pelyr", "https://api.pelyr.com");
  // The TV asks the web app's shared copy first (one cache, and the free plan's 2 requests/min counted once), and Pelyr itself only if that can't be reached.
  var SHARED = typeof window !== "undefined" && apiBase == null ? ((window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.sharedBase) || "https://radar-watch.netlify.app") : null;
  var ADSBDB_BASE = "https://api.adsbdb.com/v0";   // sends CORS *, no proxy needed

  // The airport the board shows. YVR uses yvr.ca; any other uses AeroDataBox
  // (js/schedule.js). Picked on the map, remembered across restarts.
  var YVR = { iata: "YVR", icao: "CYVR", lat: 49.1947, lon: -123.1792, city: "VANCOUVER" };
  var active = loadActive() || YVR;
  function loadActive() {
    try { var a = JSON.parse(window.localStorage.getItem("airport")); return a && a.iata && a.lat != null ? a : null; } catch (e) { return null; }
  }
  function saveActive() { try { window.localStorage.setItem("airport", JSON.stringify(active)); } catch (e) {} }
  function isHome() { return active.iata === YVR.iata; }
  // Switching airport drops everything learned about the last one's flights.
  function setAirport(ap) {
    active = ap.iata === YVR.iata ? YVR : { iata: ap.iata, icao: ap.icao, lat: ap.lat, lon: ap.lon, city: ap.city, offsetMin: ap.offsetMin };
    saveActive();
    lastLive = null; landed = {}; onFinal = {}; tookOff = {}; exact = {}; yvrNos = {}; boardCodes = {}; codeAt = {};
  }

  // IATA -> city, from js/airports.js (OpenFlights data, ~6000 airports). Used
  // to name live rows that have no matching YVR board row. Falls back to the
  // raw code if airports.js didn't load or the code is unknown.
  var CITY_BY_IATA = (typeof window !== "undefined" && window.CITY_BY_IATA) || {};

  function cfg() {
    var c = (typeof window !== "undefined" && window.FLIGHT_CONFIG) || {};
    return {
      rows: c.rows || 10,
      distNm: c.distNm || 40,
      utcOffsetMin: c.utcOffsetMin != null ? c.utcOffsetMin : -420,
      pelyrKey: c.pelyrKey || "",
      yvrApi: c.yvrApi !== false   // web/config.js: yvr.ca blocks cloud servers, so YVR uses AeroDataBox there
    };
  }

  // Times live on one "Vancouver wall clock" scale, independent of the TV's
  // timezone: YVR's naive strings are read as if UTC, and "now" is the TV's
  // (network-synced) UTC clock shifted by the configured offset. getUTC*() on
  // these values gives Vancouver wall time.
  function naiveMs(s) { return new Date(s + "Z").getTime(); }
  function vanNowMs() { return Date.now() + cfg().utcOffsetMin * 60000; }   // the room's clock (day/night theme)
  // The active airport's wall clock: board times are local to it. Until its
  // schedule gives the real offset, guessed from longitude.
  function localOffsetMin() {
    if (isHome()) return cfg().utcOffsetMin;
    return active.offsetMin != null ? active.offsetMin : Math.round(active.lon / 15) * 60;
  }
  function localNowMs() { return Date.now() + localOffsetMin() * 60000; }

  // "2026-12-11T10:35:00" -> "10:35" (local wall time as given by YVR).
  function hhmm(t) {
    if (!t) return "";
    var m = /T(\d\d):(\d\d)/.exec(t);
    return m ? m[1] + ":" + m[2] : "";
  }

  // YVR flight object -> board row. dir from FlightType (D/A). Once a flight has
  // departed/arrived, YVR overloads FlightEstimatedTime to the ACTUAL time.
  // The TIME column (and the sort) follows it either way: latest estimate, then actual.
  function normalizeYvr(f) {
    f = f || {};
    var sched = f.FlightScheduledTime, est = f.FlightEstimatedTime;
    var st = (f.FlightStatus || "").toUpperCase();
    var done = st.indexOf("DEPART") === 0 || st.indexOf("ARRIV") === 0;
    var shownTime = est || sched;
    return {
      time: hhmm(shownTime),
      estimated: (!done && est && est !== sched) ? hhmm(est) : "",
      flightNo: f.FlightNumber || "",
      carrier: f.FlightCarrier || "",
      city: f.FlightCity || "",
      code: f.FlightAirportCode || "",   // other-end IATA, for codeshare matching
      gate: f.FlightGate || "",
      status: st,
      dir: f.FlightType === "A" ? "arr" : "dep",
      _sched: shownTime || ""            // sort key follows the shown time
    };
  }

  // Day window [today 00:00, tomorrow 00:00) on Vancouver's calendar, in the
  // naive format the feed filters on.
  function clockOf(ms) {   // Vancouver-scale ms -> "HH:MM"
    var d = new Date(ms);
    return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
  }

  function dayWindow(nowMs) {
    var d = new Date(nowMs);
    var day = function (x) {
      return x.getUTCFullYear() + "-" + String(x.getUTCMonth() + 1).padStart(2, "0") + "-" +
             String(x.getUTCDate()).padStart(2, "0") + "T00:00:00";
    };
    return { start: day(d), end: day(new Date(nowMs + 86400000)) };
  }

  function yvrFetch(type) {  // "D" or "A"
    var w = dayWindow(vanNowMs());
    var filter = "((FlightScheduledTime gt DateTime'" + w.start + "' and FlightScheduledTime lt DateTime'" + w.end +
      "' and FlightType eq '" + type + "') or (FlightEstimatedTime gt DateTime'" + w.start +
      "' and FlightEstimatedTime lt DateTime'" + w.end + "' and FlightType eq '" + type + "'))";
    var url = YVR_BASE + "?$filter=" + encodeURIComponent(filter) + "&$orderby=" + encodeURIComponent("FlightScheduledTime asc");
    return fetch(url, { headers: { "x-requested-with": "XMLHttpRequest" } })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) { return (yvrLast[type] = dropCodeshares(j.value || []).map(normalizeYvr)); })
      .catch(function (e) { console.warn("YVR " + type + " failed:", e); return yvrLast[type] || []; });   // a blip keeps the last good list, not an empty board
  }
  var yvrLast = {};

  // Build the set of aircraft airborne near YVR that are arriving at or
  // departing from YVR, via adsbdb callsign->route. Returns live rows with
  // altitude + phase, keyed by IATA flight number for merging with YVR rows.
  // adsbdb lookups are cached by callsign across refreshes.
  var routeCache = {};  // callsign -> {iata, origin, dest} | null (no route)

  // YVR lists a codeshare once per marketing carrier (UA369, AC3576, NH7394...
  // all one plane). Same time/airport/gate/aircraft = same flight; keep the
  // lowest FlightID, which is the operating carrier the live callsign matches.
  function dropCodeshares(raw) {
    var best = {};
    raw.forEach(function (v) {
      var k = [v.FlightScheduledTime, v.FlightAirportCode, v.FlightGate, v.FlightAircraftType].join("|");
      if (!best[k] || Number(v.FlightID) < Number(best[k].FlightID)) best[k] = v;
    });
    return raw.filter(function (v) {
      return best[[v.FlightScheduledTime, v.FlightAirportCode, v.FlightGate, v.FlightAircraftType].join("|")] === v;
    });
  }

  // A 404 is an answer (no route); anything else (429, network) is retried after RETRY_MS, not kept until reload.
  var RETRY_MS = 2 * 60000, retryAt = {};
  function noAnswer(cache, k) { return function (e) { if (e === 404) cache[k] = null; else retryAt[k] = Date.now() + RETRY_MS; return null; }; }
  function lookupRoute(cs) {
    if (cs in routeCache) return Promise.resolve(routeCache[cs]);
    if (retryAt[cs] > Date.now()) return Promise.resolve(null);
    if (!/^[A-Z0-9]{4,8}$/i.test(cs || "")) { routeCache[cs] = null; return Promise.resolve(null); }   // adsbdb answers 400 "invalid callsign" outside 4-8
    return fetch(ADSBDB_BASE + "/callsign/" + encodeURIComponent(cs))
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) {
        var fr = j && j.response && j.response.flightroute;
        var end = function (a) { return a ? { lat: a.latitude, lon: a.longitude, city: a.municipality || a.name || "" } : null; };
        routeCache[cs] = fr ? {
          iata: withAirline(fr.callsign_iata || "", fr.airline && fr.airline.iata),
          origin: (fr.origin && fr.origin.iata_code) || "",
          dest: (fr.destination && fr.destination.iata_code) || "",
          from: end(fr.origin), to: end(fr.destination),            // for the tracker
          airline: (fr.airline && fr.airline.name) || ""
        } : null;
        return routeCache[cs];
      })
      .catch(noAnswer(routeCache, cs));
  }

  // Some carriers fly on the registration as callsign (Pacific Coastal:
  // "CGPCW"), so there is no route to look up; the aircraft's operator is.
  // shortcut: only carriers seen doing this at YVR; add ICAO->IATA pairs as found.
  var OPERATOR_IATA = { PCO: "8P" };
  var operatorCache = {};
  function lookupOperator(reg) {
    if (reg in operatorCache) return Promise.resolve(operatorCache[reg]);
    if (retryAt["reg:" + reg] > Date.now()) return Promise.resolve(null);
    return fetch(ADSBDB_BASE + "/aircraft/" + encodeURIComponent(reg))
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) {
        var ac = j && j.response && j.response.aircraft;
        return (operatorCache[reg] = (ac && OPERATOR_IATA[ac.registered_owner_operator_flag_code]) || null);
      })
      .catch(function (e) { if (e === 404) operatorCache[reg] = null; else retryAt["reg:" + reg] = Date.now() + RETRY_MS; return null; });
  }

  function phaseOf(vr) {
    if (vr == null) return "";
    if (vr < -300) return "DESCEND";
    if (vr > 300) return "ASCEND";
    return "CRUISE";
  }

  // One aircraft on a YVR route -> its live {phase, alt}, or null to let the
  // YVR row show instead. Anything airborne shows its altitude; at/near zero
  // (baro reads around 0 or below on the runway) an arrival is ARRIVED.
  function liveState(a, isArr) {
    var dst = a.dst == null ? 9999 : a.dst;
    var down = a.alt_baro === "ground" || a.alt_baro < (isArr ? 100 : 1);   // departures: airborne as soon as > 0ft
    if (down) {
      var moving = a.alt_baro !== "ground" || (a.gs || 0) >= 5;   // rollout/taxi-in, not parked
      if (!moving || dst >= 5) return null;
      return { phase: isArr ? "ARRIVED" : "DEPARTING", alt: ktStr(a.gs), ground: true };   // rollout/taxi-in, taxi-out/takeoff roll
    }
    var vr = a.baro_rate == null ? 0 : a.baro_rate;
    return { phase: !isArr && a.alt_baro <= 500 ? "ASCEND" : phaseOf(vr), alt: ftStr(a.alt_baro), final: isArr && dst < 8 && a.alt_baro < 3000,
             climbOut: !isArr && a.alt_baro < 2000 && vr > 0 };
  }

  // Transponders often go quiet once a plane parks, minutes before YVR flips
  // it to ARRIVED, and YVR's receivers barely see ground traffic. So an arrival
  // last seen on short final that drops out counts as ARRIVED, and those rows
  // are remembered for a while instead of falling back to a stale ON TIME.
  var landed = {}, onFinal = {};
  var LANDED_KEEP_MS = 20 * 60000;
  function keepLanded(arr, now) {
    var live = {};
    arr.forEach(function (r) {
      live[r.flightNo] = true;
      if (r.phase !== "ARRIVED") return;
      var first = landed[r.flightNo] ? landed[r.flightNo].first : now;   // touchdown = first time seen down
      r.actualMs = first;
      landed[r.flightNo] = { row: r, at: now, first: first };
    });
    Object.keys(onFinal).forEach(function (k) {
      if (!live[k] && !landed[k]) {
        landed[k] = { row: Object.assign({}, onFinal[k], { phase: "ARRIVED", alt: "", actualMs: now }), at: now, first: now };
      }
    });
    onFinal = {};
    arr.forEach(function (r) { if (r._final) onFinal[r.flightNo] = r; });
    Object.keys(landed).forEach(function (k) {
      if (now - landed[k].at > LANDED_KEEP_MS) delete landed[k];
      else if (!live[k]) { var row = landed[k].row; arr.push(row._roll ? Object.assign({}, row, { alt: "", _roll: null }) : row); }   // gone quiet: speed unknown
    });
    return arr;
  }

  // Takeoff time = when a departure is first seen climbing out low, wound
  // back along its climb rate to 0ft. Joined later than that (already high),
  // there is no stamp and YVR's time stays.
  var tookOff = {};
  function stampTakeoffs(dep, now) {
    dep.forEach(function (r) {
      if (!(r.flightNo in tookOff) && r._climbOut) tookOff[r.flightNo] = now - sinceLiftoff(r._climb);
      if (tookOff[r.flightNo]) r.actualMs = tookOff[r.flightNo];
    });
    Object.keys(tookOff).forEach(function (k) { if (now - tookOff[k] > 3 * 3600000) delete tookOff[k]; });
    Object.keys(exact).forEach(function (k) { if (now - exact[k] > 3 * 3600000) delete exact[k]; });
    return dep;
  }
  function sinceLiftoff(cl) { return cl && cl.vr > 0 ? Math.min(120000, Math.max(0, cl.alt) / cl.vr * 60000) : 0; }

  // Exact touchdown/liftoff moments the board saw between refreshes (by
  // aircraft hex, Vancouver ms): they beat the refresh-time stamps.
  var exact = {};
  function markActual(hex, ms) { if (hex && !(exact[hex] <= ms)) exact[hex] = ms; }
  function applyExact(rows, done) {
    rows.forEach(function (r) {
      var e = r.hex && exact[r.hex];
      if (e && done(r) && !(r.actualMs <= e)) r.actualMs = e;
    });
    return rows;
  }

  // -> { dep: [liveRow], arr: [liveRow] }, liveRow keyed for merge.
  // adsb.fi rate-limits (429), and switching boards quickly would ask again
  // each time: a result under REUSE_MS old is reused, and on failure the last
  // good one (under STALE_MS) stands in, so live rows don't vanish.
  var REUSE_MS = 10000, STALE_MS = 3 * 60000, lastLive = null;
  function liveFlights() {
    var now = Date.now();
    if (lastLive && now - lastLive.at < REUSE_MS) return Promise.resolve(lastLive.data);
    return fetchLive().then(function (d) {
      if (d) lastLive = { at: Date.now(), data: d };
      else if (lastLive && Date.now() - lastLive.at < STALE_MS) return lastLive.data;
      return d;
    });
  }
  // One adsb.fi area fetch around the active airport serves the board, the
  // board's quick fixes, the map, the tracker (planes in it) and the alerts:
  // a result under AREA_REUSE_MS old is shared, and callers asking while one
  // is in flight wait for it. Each aircraft is stamped _at (fetch time).
  var AREA_NM = 100, AREA_REUSE_MS = 9000, area = null;   // {key, at, ac, p}

  // Where each aircraft has been, as far as we saw it (adsb.lol's own traces are for
  // browsers on its map, not apps): a point per TRAIL_STEP_NM, capped, for the tracker.
  var TRAIL_STEP_NM = 1.5, TRAIL_MAX = 150, TRAIL_MS = 45 * 60000, trails = {};   // hex -> {t, pts: [[lat, lon]...]}
  function addTrail(hex, lat, lon, now) {
    if (!hex || lat == null || lon == null) return;
    var tr = trails[hex] || (trails[hex] = { t: now, pts: [] }), last = tr.pts[tr.pts.length - 1];
    tr.t = now;
    if (last) {
      var dy = (lat - last[0]) * 60, dx = (lon - last[1]) * 60 * Math.cos(lat * Math.PI / 180);
      if (dx * dx + dy * dy < TRAIL_STEP_NM * TRAIL_STEP_NM) return;
    }
    tr.pts.push([lat, lon]);
    if (tr.pts.length > TRAIL_MAX) tr.pts.shift();
  }
  function pruneTrails(now) { Object.keys(trails).forEach(function (h) { if (now - trails[h].t > TRAIL_MS) delete trails[h]; }); }
  function areaAc() {
    var ap = active, key = ap.lat + "," + ap.lon;
    if (area && area.key === key) {
      if (area.p) return area.p;
      if (Date.now() - area.at < AREA_REUSE_MS) return Promise.resolve(area.ac);
    }
    var a = { key: key, at: 0, ac: null, p: null };
    a.p = adsb("/v2/lat/" + ap.lat + "/lon/" + ap.lon + "/dist/" + AREA_NM)
      .then(function (list) {
        var at = Date.now();
        a.ac = list; a.ac.forEach(function (x) { x._at = at; addTrail(x.hex, x.lat, x.lon, at); });
        pruneTrails(at);
        a.at = at; a.p = null; return a.ac;
      }, function (e) { if (area === a) area = null; throw e; });
    area = a;
    return a.p;
  }
  function within(nm) { return function (a) { return a.dst == null || a.dst <= nm; }; }
  function fetchLive() {
    var c = cfg();
    return areaAc()
      .then(function (ac) {
        var j = { ac: ac.filter(within(c.distNm)) };
        var air = (j.ac || []).filter(function (a) {
          // ground only while moving (rollout/taxi-in), not parked at a gate
          return (a.flight || "").trim() && a.alt_baro != null && (a.alt_baro !== "ground" || (a.gs || 0) >= 5);
        });
        return Promise.all(air.map(function (a) {
          var cs = (a.flight || "").trim();
          return lookupRoute(cs).then(function (route) {
            if (route || !a.r) return { a: a, cs: cs, route: route };
            return lookupOperator(a.r).then(function (carrier) { return { a: a, cs: cs, route: null, carrier: carrier }; });
          });
        }));
      })
      .catch(function (e) { console.warn("live flights failed:", e); return null; });
  }

  // Live aircraft -> {dep, arr} board rows. Direction comes from the route
  // database, but its routes go stale (ACA119 listed YYZ->YYC while flying
  // YYZ->YVR), so when it says "not YVR" and YVR's own list has that flight
  // number today, YVR's list wins. No route + known operator: climb/descent.
  // The route database also reuses a callsign across legs (Ryanair's RYR6MQ listed
  // DUB->X while flying X->DUB): a "departure" descending low is an arrival, and
  // that call sticks to the aircraft through landing, when the climb/descent is gone.
  var turned = {}, TURNED_KEEP_MS = 30 * 60000;

  // Go-arounds and holds, from each arrival's recent fixes (one per live fetch,
  // about a minute apart, so turns can't be followed: a hold is a plane that
  // stays put, high and level, for minutes).
  // shortcut: thresholds guessed from typical approaches/holds, tune on real ones.
  var GA_LOW_FT = 1500, GA_NEAR_NM = 8, GA_CLIMB_FT = 500, GA_WINDOW_MS = 5 * 60000;
  var HOLD_MIN_FT = 4000, HOLD_SPAN_MS = 6 * 60000, HOLD_WINDOW_MS = 9 * 60000, HOLD_RADIUS_NM = 7, HOLD_LEVEL_FT = 2000;
  var tracks = {};   // hex -> [{t, alt, vr, lat, lon, dst}]
  function remember(hex, f, now) {
    var h = tracks[hex] || (tracks[hex] = []);
    if (!h.length || f.t - h[h.length - 1].t >= 5000) h.push(f);
    while (h.length && now - h[0].t > HOLD_WINDOW_MS) h.shift();
    Object.keys(tracks).forEach(function (k) { var x = tracks[k]; if (!x.length || now - x[x.length - 1].t > HOLD_WINDOW_MS) delete tracks[k]; });
    return h;
  }
  // -> "GO AROUND" | "HOLDING" | null, from fixes oldest first (the last is now).
  function manoeuvre(h, now) {
    var cur = h[h.length - 1];
    if (!cur || cur.alt == null) return null;
    var low = null;
    h.forEach(function (f) { if (now - f.t <= GA_WINDOW_MS && f.alt < GA_LOW_FT && f.dst < GA_NEAR_NM && f.vr <= 0 && (!low || f.alt < low.alt)) low = f; });
    if (low && low !== cur && cur.alt >= low.alt + GA_CLIMB_FT && cur.vr > -300) return "GO AROUND";
    if (now - h[0].t < HOLD_SPAN_MS) return null;
    var lat = 0, lon = 0, lo = Infinity, hi = -Infinity;
    h.forEach(function (f) { lat += f.lat / h.length; lon += f.lon / h.length; lo = Math.min(lo, f.alt); hi = Math.max(hi, f.alt); });
    var k = Math.cos(lat * Math.PI / 180);
    var r = Math.max.apply(null, h.map(function (f) { var dy = (f.lat - lat) * 60, dx = (f.lon - lon) * 60 * k; return Math.sqrt(dx * dx + dy * dy); }));
    return lo >= HOLD_MIN_FT && hi - lo <= HOLD_LEVEL_FT && r <= HOLD_RADIUS_NM ? "HOLDING" : null;
  }
  // Same flight number under another carrier's code (adsbdb "QX2262", YVR lists "AS2262"): that listed number, or "".
  function sameNumber(no, nos) {
    var num = (no || "").replace(/^\D+/, "");
    if (!num) return "";
    return Object.keys(nos).filter(function (k) { return k !== no && k.slice(-num.length) === num && /\D$/.test(k.slice(0, -num.length)); })[0] || "";
  }
  // Route says elsewhere but the plane plainly isn't: low and descending, pointed at the airport, or climbing
  // straight out of it. "arr" | "dep" | "".
  var PATH_DEG = 30, PATH_FT = 8000, PATH_ARR_NM = 30, PATH_DEP_NM = 15;
  function pathOf(a, ap) {
    if (a.lat == null || a.track == null || !(a.alt_baro < PATH_FT) || !ap) return "";
    var k = Math.cos(ap.lat * Math.PI / 180), dx = (ap.lon - a.lon) * 60 * k, dy = (ap.lat - a.lat) * 60, nm = Math.sqrt(dx * dx + dy * dy);
    var toAp = Math.atan2(dx, dy) * 180 / Math.PI, off = Math.abs(((a.track - toAp) % 360 + 540) % 360 - 180);   // 0: heading straight at it
    var vr = a.baro_rate || 0;
    if (vr < -300 && nm <= PATH_ARR_NM && off <= PATH_DEG) return "arr";
    if (vr > 300 && nm <= PATH_DEP_NM && off >= 180 - PATH_DEG) return "dep";
    return "";
  }
  // The flight number people know ("AC123"), the radio callsign only when there's none. Board and map both use it.
  function codeOf(route, cs) { return route && /^\D/.test(route.iata) ? route.iata : cs || ""; }
  function withAirline(no, airline) { return /^\d/.test(no) && airline ? airline + no : no; }   // adsbdb "3328": airline lost
  // A schedule number that names a plane whose route says elsewhere: listed (that number, else the same number under
  // another carrier) within LATE_MS before to NEAR_AHEAD_MS after now -> {no, dt}, else null. nos: {flightNo: [_sched]}.
  var NEAR_AHEAD_MS = 60 * 60000, CRUISE_FT = 18000;
  function listedNear(nos, no, now) {
    var best = null;
    [no, sameNumber(no, nos)].forEach(function (k) {
      if (best || !k || !nos[k]) return;
      nos[k].forEach(function (t) {
        var dt = naiveMs(t) - now;
        if (dt >= -LATE_MS && dt <= NEAR_AHEAD_MS && (!best || Math.abs(dt) < best.dt)) best = { no: k, dt: Math.abs(dt) };
      });
    });
    return best;
  }
  function awayFrom(a, ap) {   // heading more than 90 degrees off the airport's bearing
    if (!ap || a.lat == null || a.track == null) return false;
    var k = Math.cos(ap.lat * Math.PI / 180), brg = Math.atan2((ap.lon - a.lon) * k, ap.lat - a.lat) * 180 / Math.PI;
    return Math.abs(((a.track - brg) % 360 + 540) % 360 - 180) > 90;
  }
  var portIdx = null;   // IATA -> [lat, lon], from the map's airport lists (loaded after this file)
  function portLL(iata) {
    if (!iata) return null;
    if (!portIdx && typeof window !== "undefined") {
      portIdx = {};
      [window.FLIGHT_FIELDS, window.FLIGHT_PORTS].forEach(function (l) { (l || []).forEach(function (p) { if (p[0]) portIdx[p[0]] = [p[2], p[3]]; }); });
      if (!Object.keys(portIdx).length) { portIdx = null; return null; }
    }
    return (portIdx && portIdx[iata]) || null;
  }
  // The data disagree (adsbdb's route names other airports: coded callsigns like RYR72BV often carry another day's route): the same
  // airline's row here with no listed callsign, near its time, whose other end lies the way the plane is (15+ nm out, within
  // BEARING_DEG) and that it's moving with: away from here for a departure, in towards here for an arrival. -> {side, no} | null
  var BEARING_DEG = 35, BEARING_NM = 15;
  function bearingFrom(ap, lat, lon) { return Math.atan2((lon - ap.lon) * Math.cos(ap.lat * Math.PI / 180), lat - ap.lat) * 180 / Math.PI; }
  function nearAngle(a, b, deg) { return Math.abs(((a - b) % 360 + 540) % 360 - 180) <= deg; }
  function sameWay(p, code, ap) {   // p: {lat, lon, dst}
    var to = portLL(code);
    return !!(to && ap && ap.lat != null && p.lat != null && p.dst >= BEARING_NM && nearAngle(bearingFrom(ap, p.lat, p.lon), bearingFrom(ap, to[0], to[1]), BEARING_DEG));
  }
  function placeBy(a, route, rows, nowMs, ap) {
    var al = route && /^([A-Z0-9]{2})/.exec(route.iata || ""), air = al && /[A-Z]/.test(al[1]) ? al[1] : "";
    if (!air || !rows || a.alt_baro === "ground" || cruising(a) || a.track == null) return null;
    var p = { lat: a.lat, lon: a.lon, dst: a.dst != null ? a.dst : ap && a.lat != null ? nmBetween(a, ap) : null }, away = awayFrom(a, ap), best = null;
    ["dep", "arr"].forEach(function (side) {
      if ((side === "dep") !== away) return;
      (rows[side] || []).forEach(function (r) {
        var t = r._sched ? naiveMs(r._sched) : NaN, dt = t - nowMs;
        if (!(t === t) || r.callSign || !r.code || r.flightNo.indexOf(air) !== 0 || /^(CANCEL|ARRIV)/.test(r.status)) return;
        if (side === "dep" ? dt > 30 * 60000 || dt < -90 * 60000 : dt > 2 * 3600000 || dt < -60 * 60000) return;
        if (!sameWay(p, r.code, ap)) return;
        if (!best || Math.abs(dt) < best.dt) best = { side: side, no: r.flightNo, dt: Math.abs(dt) };
      });
    });
    return best;
  }
  function cruising(a) { return a.alt_baro >= CRUISE_FT && Math.abs(a.baro_rate || 0) < 500; }   // high and level: passing over
  function classify(resolved, depNos, arrNos, iata, now, rows) {   // rows: {dep, arr}, this airport's schedule (for placeBy)
    var dep = [], arr = [];
    Object.keys(turned).forEach(function (k) { if (now - turned[k] > TURNED_KEEP_MS) delete turned[k]; });
    resolved.forEach(function (x) {
      var route = x.route, isDep, isArr, vr0 = x.a.baro_rate || 0, viaYvr = false, hint = "", hd = null, ha = null;
      if (route) {
        isDep = route.origin === iata; isArr = route.dest === iata;
        if (!isDep && !isArr && route.iata) {
          hd = listedNear(depNos, route.iata, now); ha = listedNear(arrNos, route.iata, now); var pa = pathOf(x.a, active);
          if (cruising(x.a)) hd = ha = null;
          if (hd && ha) { isArr = pa ? pa === "arr" : ha.dt !== hd.dt ? ha.dt < hd.dt : vr0 < 0; isDep = !isArr; }
          else { isDep = !!hd; isArr = !!ha; }
          hint = isArr ? ha && ha.no : isDep ? hd && hd.no : "";
          if (!isDep && !isArr) { isArr = pa === "arr"; isDep = pa === "dep"; }
          if (!isDep && !isArr) { var pb = placeBy(x.a, route, rows, now, active); if (pb) { isDep = pb.side === "dep"; isArr = !isDep; hint = pb.no; } }
          viaYvr = true;
        }
        // The route database often has the plane's next leg (ROU1815 taxiing in from Cancún, listed YYZ->YQB): when the
        // schedule has that number only the other way round, due now, and the plane can be moving that way, the schedule wins.
        if (!viaYvr && isDep !== isArr && route.iata) {
          var mine = listedNear(isDep ? depNos : arrNos, route.iata, now), other = listedNear(isDep ? arrNos : depNos, route.iata, now);
          var down = x.a.alt_baro === "ground";
          if (!mine && other && (down || (isDep ? vr0 < -300 : vr0 > 300))) { isDep = !isDep; isArr = !isArr; hint = other.no; viaYvr = true; }
        }
      } else if (x.carrier) {
        isArr = vr0 < -250; isDep = vr0 > 250;
      }
      var leaving = x.a.alt_baro !== "ground" && awayFrom(x.a, active) && (vr0 > 1000 || (vr0 > -300 && x.a.alt_baro >= 10000 && (x.a.dst || 0) > 25));   // downwind legs and holds are nearer and lower
      if (isArr && !isDep && leaving) { isArr = false; isDep = true; viaYvr = true; hint = (listedNear(depNos, (route && route.iata) || "", now) || {}).no || ""; }   // GFA165 climbing out: its next leg
      var tk = x.a.hex + " " + x.cs;
      if (route && isDep && !isArr && x.a.alt_baro < 10000 && vr0 < -500) turned[tk] = now;
      if (route && tk in turned && (isDep || isArr)) { isDep = false; isArr = true; turned[tk] = now; }
      if (viaYvr && (hd || ha)) hint = isArr ? (ha && ha.no) || "" : isDep ? (hd && hd.no) || "" : "";   // after a turn, the arrival's number
      if (!isDep && !isArr) return;
      var st = liveState(x.a, isArr);
      if (!st) return;
      if (isArr && !st.ground && x.a.lat != null) {
        var mv = manoeuvre(remember(x.a.hex, { t: (x.a._at || now) - (x.a.seen || 0) * 1000, alt: x.a.alt_baro, vr: vr0, lat: x.a.lat, lon: x.a.lon, dst: x.a.dst == null ? 9999 : x.a.dst }, now), now);
        if (mv) { st.phase = mv; st.final = false; if (mv === "GO AROUND") st.alt = ""; }   // GO AROUND fills the status tiles
      }
      (isDep ? dep : arr).push({
        iata: route ? route.iata : "",              // merge key
        flightNo: codeOf(route, x.cs),
        cs: x.cs,
        hex: x.a.hex,
        dir: isDep ? "dep" : "arr",
        dst: x.a.dst, lat: x.a.lat, lon: x.a.lon,
        place: route && !viaYvr ? (route.origin === iata ? route.dest : route.origin) : "",
        hint: hint || "",                           // the schedule number classify placed it by (route said elsewhere)
        carrier: x.carrier || "",
        alt: st.alt,
        phase: st.phase,
        live: true,
        _final: st.final,
        _climbOut: st.climbOut,
        _roll: st.ground ? { gs: x.a.gs || 0, t: (x.a._at || Date.now()) - (x.a.seen || 0) * 1000, hex: x.a.hex, phase: st.phase } : null,
        _climb: st.alt && !st.ground ? { alt: x.a.alt_baro, vr: vr0, gs: x.a.gs, t: (x.a._at || Date.now()) - (x.a.seen || 0) * 1000, phase: st.phase, hex: x.a.hex } : null
      });
    });
    return { dep: applyExact(stampTakeoffs(dep, now), function (r) { return !r._roll; }),
             arr: applyExact(keepLanded(arr, now), function (r) { return r.phase === "ARRIVED"; }) };
  }

  // Merge: live rows first (enriched with YVR city/time/gate where the IATA
  // flight number matches), then fill with YVR rows not already shown live.
  // Takeoffs/touchdowns the board saw live, by schedule flight number: once the
  // plane leaves ADS-B range its schedule row (fetched up to 8h ago for other
  // airports) shows what happened instead of a stale ON TIME.
  var seenDone = {}, SEEN_KEEP_MS = 3 * 3600000;
  try { seenDone = JSON.parse(window.localStorage.getItem("seenDone")) || {}; } catch (e) {}   // kept across reloads
  function seenKey(ap, dir, no) { return ap + ":" + (dir || "") + ":" + no; }   // a through flight's two legs, and each airport, apart
  function saveSeen() { try { window.localStorage.setItem("seenDone", JSON.stringify(seenDone)); } catch (e) {} }
  function mergeColumn(liveRows, yvrRows, n, nowMs, opts) {
    Object.keys(seenDone).forEach(function (k) { if (nowMs - seenDone[k].ms > SEEN_KEEP_MS) delete seenDone[k]; });
    var yvrByNo = {};
    var yvrByCs = {};
    var nearer = function (o, k, y) { if (!o[k] || Math.abs(naiveMs(y._sched || "") - nowMs) < Math.abs(naiveMs(o[k]._sched || "") - nowMs)) o[k] = y; };   // two legs, one number: the one nearest now
    yvrRows.forEach(function (y) { if (y.flightNo) nearer(yvrByNo, y.flightNo, y); if (y.callSign) nearer(yvrByCs, y.callSign, y); });
    // Every (plane, schedule row) pair that could be the same flight, scored best first; then paired in that order, each
    // plane and each row at most once, so a fuzzy match can't take a row another plane matches exactly.
    //  0 radio callsign the schedule lists, 1 exact flight number, 2 the number classify placed it by,
    //  3 digit suffix (adsbdb dropped or swapped the carrier: "610" -> "F8610") from the same airline or the same other end,
    //  4 same airline to the same other end (Aer Lingus flies EI126 as "EI1MN"), 5 another airline to the same other end
    //  within CODESHARE_MS (Jazz "QK320" for Air Canada "AC8320"), 6 registration callsign: that carrier's row nearest now.
    var CODESHARE_MS = 30 * 60000, NEAR_MS = 90 * 60000;
    // 4.5: the data disagree (no listed callsign, adsbdb's route says elsewhere): same airline, near its time, out the way that row's other end lies (placeBy).
    function candidates(lr) {
      var settled = function (y) {   // the schedule says that leg is done. Its DEPARTED is off the gate: a plane taxiing out still takes a recent one
        return lr._roll ? lr.phase === "DEPARTING" && /^DEPART/.test(y.status) && !(Math.abs(naiveMs(y._sched || "") - nowMs) < NEAR_MS) : lr.phase !== "ARRIVED" && /^ARRIV/.test(y.status);
      };
      var out = [], add = function (y, k) { if (y && y.flightNo && !settled(y)) out.push({ y: y, k: k }); };
      add(lr.cs && yvrByCs[lr.cs], 0);
      add(yvrByNo[lr.iata], 1);
      if (lr.hint) add(yvrByNo[lr.hint], 2);
      var m = /^([A-Z0-9]{2})\d/.exec(lr.iata || ""), al = m && /[A-Z]/.test(m[1]) ? m[1] : "";   // "4N540": 4N; "610": none
      var num = al ? lr.iata.slice(2) : (lr.iata || "").replace(/^\D+/, "");
      yvrRows.forEach(function (r) {
        if (!r.flightNo) return;
        var same = !!al && r.flightNo.indexOf(al) === 0, t = r._sched ? naiveMs(r._sched) : NaN, dt = t === t ? Math.abs(t - nowMs) / 1e9 : 0.5;   // untimed: after any timed one
        if (num && r.flightNo !== lr.iata && r.flightNo.slice(-num.length) === num && /\D/.test(r.flightNo.slice(0, -num.length) || " ")
            && (!al || same || (lr.place ? r.code === lr.place : Math.abs(t - nowMs) < CODESHARE_MS))) add(r, 3 + dt);   // Jazz "QK840" for "AC8840", route unknown: near its time
        if (lr.place && r.code === lr.place && t === t) {
          var waiting = t < nowMs && !/^(DEPART|ARRIV|CANCEL)/.test(r.status);
          if (same && Math.abs(t - nowMs) < (waiting ? LATE_MS : NEAR_MS)) add(r, 4 + dt);
          else if (!same && !r.callSign && Math.abs(t - nowMs) < CODESHARE_MS) add(r, 5 + dt);   // a listed callsign would have matched at 0
        }
        if (same && !r.callSign && r.code && r.code !== lr.place && t === t && !lr._roll && t - nowMs < (lr.dir === "arr" ? 2 * 3600000 : CODESHARE_MS) && nowMs - t < NEAR_MS
            && sameWay(lr, r.code, active)) add(r, 4.5 + dt);
        if (lr.carrier && r.flightNo.indexOf(lr.carrier) === 0 && Math.abs(t - nowMs) < NEAR_MS) add(r, 6 + dt);
      });
      return out;
    }
    var pairs = [];
    liveRows.forEach(function (lr, i) { candidates(lr).forEach(function (c) { pairs.push({ i: i, y: c.y, k: c.k }); }); });
    pairs.sort(function (a, b) { return a.k - b.k; });
    var matchOf = {}, claimed = {};
    pairs.forEach(function (p) { if (!(p.i in matchOf) && !claimed[p.y.flightNo]) { matchOf[p.i] = p.y; claimed[p.y.flightNo] = true; } });

    // Format live rows; each keeps a time sort key so the whole column can be
    // ordered chronologically (like a real board), not split into blocks.
    var shown = {}, live = [], ap = (opts && opts.ap) || active.iata;
    // No row to give it a time: an estimate from ADS-B. Up from here at ~2000 ft/min; inbound at its ground speed.
    var CLIMB_FPM = 2000;
    function guessMs(lr) {
      var c = lr._climb;
      if (lr.dir === "dep" && c && c.alt > 0) return nowMs - Math.min(30, c.alt / CLIMB_FPM) * 60000;
      if (lr.dir === "arr" && c && c.gs > 50 && lr.dst != null) return nowMs + Math.min(90, lr.dst / c.gs * 60) * 60000;
      return nowMs;
    }
    liveRows.forEach(function (lr, i) {
      var y = matchOf[i] || null;
      if (!y && (lr.carrier || lr.hint)) return;   // registration callsign we can't place, or placed by a number no row now takes: skip
      var no = y ? y.flightNo : lr.flightNo;   // prefer the schedule's proper flight number
      if (!y && (claimed[no] || shown[no])) no = lr.cs || no;   // another plane has that number: this one keeps its callsign
      var sk = seenKey(ap, y && y.dir, no);
      if (y && lr.actualMs) seenDone[sk] = { ms: lr.actualMs, arr: lr.phase === "ARRIVED" };
      else if (y && y.dir === "dep" && !lr._roll && !seenDone[sk]) seenDone[sk] = { ms: nowMs, arr: false };   // seen airborne: it left, whenever
      live.push({
        time: lr.actualMs ? clockOf(lr.actualMs) : y ? y.time : clockOf(guessMs(lr)),   // actual touchdown/takeoff if seen
        flightNo: no,
        city: (y ? y.city || y.code : CITY_BY_IATA[lr.place] || lr.place) || "UNKNOWN",  // name if known, else code
        status: lr._roll ? rollStatus(lr._roll) : ((lr.phase || "") + " " + (lr.alt || "")).trim(),   // live: phase + altitude (on the ground: speed)
        _live: true,
        _climb: lr._climb || null,   // lets the board tick the altitude between refreshes
        _roll: lr._roll || null,     // departure on the ground: the board polls its ground speed
        _hex: lr.hex,                // the map labels this aircraft with the board's code
        _ms: lr.actualMs || ((y && y._sched) ? naiveMs(y._sched) : guessMs(lr))
      });
      shown[no] = true;
    });

    // YVR filler rows (already arrived/departed + upcoming), with sort key.
    var filler = windowNow(yvrRows, n, nowMs, opts).filter(function (r) { return !shown[r.flightNo]; })
      .map(function (r) {
        var d = seenDone[seenKey(ap, r.dir, r.flightNo)];
        if (d && d.arr === (r.dir === "arr") && r.status !== "DEPARTED" && r.status !== "ARRIVED")
          return { time: clockOf(d.ms), flightNo: r.flightNo, city: r.city, status: d.arr ? "ARRIVED" : "DEPARTED", _live: false, _ms: d.ms };
        var gate = r.status === "BOARDING" || r.status === "GATE CLOSED";   // the copy's word when fetched: past due, only ADS-B says it's still here
        var open = !r.status || r.status === "ON TIME" || gate, late = open && isLate(r, nowMs) && (!gate || r._unknown === false);   // past its time and not gone
        var mute = open && !late && !!r._sched && nowMs - naiveMs(r._sched) >= DELAYED_MS;   // past due, nothing to say it's still here or gone: no stale ON TIME
        return { time: r.time, flightNo: r.flightNo, city: r.city || r.code || "UNKNOWN", status: late ? "DELAYED" : mute ? "" : r.status,
                 _live: false, _ms: r._sched ? naiveMs(r._sched) : 0 };
      });

    // Live flights always get a row; YVR filler takes what's left, nearest to
    // now first. Then one chronological order for the whole column.
    var byTime = function (a, b) { return a._ms - b._ms; };
    var gone = 0;   // landed rows: only the 2 latest, the rest of the board is for what's coming
    live.sort(byTime);
    for (var i = live.length - 1; i >= 0; i--) if (/^ARRIVED/.test(live[i].status) && ++gone > 2) live.splice(i, 1);
    var nLate = filler.filter(function (r) { return lateNow(r, nowMs); }).length;   // delayed rows come before live ones
    var keep = live.slice(0, Math.max(0, n - nLate));
    filler.sort(function (a, b) { return (lateNow(b, nowMs) - lateNow(a, nowMs)) || Math.abs(a._ms - nowMs) - Math.abs(b._ms - nowMs); });
    return keep.concat(filler.slice(0, n - keep.length)).sort(byTime);
  }

  // The rows worth showing "now", in this order of priority: flights 15+ minutes past their time that haven't left or
  // landed (delayed), then upcoming, then gone (DEPARTED/ARRIVED) rows for context. Under DELAYED_MS a flight is
  // probably just gone, and past LATE_MS too (a schedule can be hours old and not know). Every late row stays, in time order with the rest.
  // o.back (ms): with no late rows, keep every gone row that recent.
  var DELAYED_MS = 15 * 60000, LATE_MS = 2 * 3600000, UPCOMING_MIN = 4;   // delayed: 15 minutes to 2 hours past its time
  function lateNow(r, nowMs) { var ago = nowMs - r._ms; return !r._live && r.status === "DELAYED" && ago >= DELAYED_MS && ago <= LATE_MS ? 1 : 0; }   // a board row (mergeColumn's output)
  function windowNow(rows, n, nowMs, o) {
    o = o || {};
    var byTime = function (a, b) { return a._sched < b._sched ? -1 : a._sched > b._sched ? 1 : 0; };
    var gone = [], late = [], coming = [];
    rows.slice().sort(byTime).forEach(function (r) {
      var t = r._sched ? naiveMs(r._sched) : NaN, ago = nowMs - t;
      if (!r._sched || /^(DEPART|ARRIV|CANCEL)/.test(r.status)) gone.push(r);   // cancelled: settled, never late
      else if (ago <= 0) coming.push(r);
      else if (ago >= DELAYED_MS && ago <= LATE_MS && r.status !== "SCHEDULED" && !r._unknown) late.push(r);   // SCHEDULED: a stand-in schedule that knows nothing of today
      else gone.push(r);
    });
    gone = gone.filter(function (r) { return r._sched && naiveMs(r._sched) <= nowMs; });   // a gone row from the future (left early) is no context
    var open = late.concat(coming), g = Math.min(gone.length, Math.max(1, n - open.length));
    if (o.back != null && !late.length) { gone = gone.filter(function (r) { return nowMs - naiveMs(r._sched) <= o.back; }); g = gone.length; }
    return open.slice(0, Math.max(0, n - g)).concat(g ? gone.slice(-g) : []).sort(byTime);
  }

  // A very busy airport (more than a page of flights between PAGE_BACK_MS ago and BUSY_AHEAD_MS ahead), or one with more delayed flights
  // than a page leaves room for, gets time slots of `n` rows: every delayed flight, then up to MAX_PAGES of what's
  // next, MAX_PAGES at most in all (a delayed-free board starts PAGE_BACK_MS back). The board flips through them.
  var BUSY_AHEAD_MS = 30 * 60000, PAGE_BACK_MS = 10 * 60000, MAX_PAGES = 3, PAGED_KEEP_MS = 10 * 60000, pagedAt = {};
  function pagesOf(live, yvr, n, nowMs, keep) {   // keep: paged a moment ago; one plane more or less doesn't fold it back
    var all = mergeColumn(live, yvr, n * MAX_PAGES, nowMs, { back: PAGE_BACK_MS });   // at most MAX_PAGES: delayed first, then live, then the nearest to come; in time order
    var near = all.filter(function (r) { return r._ms >= nowMs - PAGE_BACK_MS && r._ms <= nowMs + BUSY_AHEAD_MS; }).length;   // one page can't hold the next half hour
    var late = all.filter(function (r) { return lateNow(r, nowMs); }).length;
    if (!keep && near <= n && late <= n - UPCOMING_MIN) return [mergeColumn(live, yvr, n, nowMs)];
    var pages = [];
    for (var i = 0; i < all.length; i += n) pages.push(all.slice(i, i + n));
    if (pages.length > 1 && pages[pages.length - 1].length < 3) pages.pop();   // a stub of a page isn't worth a flip
    return pages;
  }

  // Live status at `now` from the last fix, carried along the vertical rate:
  // "DESCEND 2275FT" a few seconds later reads "DESCEND 2200FT". 25ft steps
  // (ADS-B's own), never below 0.
  // Altitudes under 100 are padded to 3 places so a countdown keeps "FT" in
  // the same tiles: only the digits flip ("100FT" -> " 75FT").
  function ftStr(alt) { return String(alt).padStart(3, " ") + "FT"; }
  function liveStatus(cl, now) {
    if (cl.phase === "GO AROUND") return cl.phase;
    var alt = cl.alt + cl.vr * Math.max(0, now - cl.t) / 60000;
    return cl.phase + " " + ftStr(Math.max(0, Math.round(alt / 25) * 25));
  }

  // On the ground: "TAXIING  18KT", "TAKEOFF 120KT", "ARRIVED 120KT";
  // plain phase while the speed isn't known yet. With an acceleration (kt/s)
  // the speed is carried along it for up to 15s past the fix, capped near liftoff.
  var ROLL_MAX_KT = 180;
  function ktStr(gs) { return String(Math.round(gs || 0)).padStart(3, " ") + "KT"; }
  function rollStatus(roll, now) {
    var gs = roll.gs;
    if (gs != null && roll.acc > 0 && now != null) gs = Math.max(gs, Math.min(ROLL_MAX_KT, gs + roll.acc * Math.min(15000, Math.max(0, now - roll.t)) / 1000));
    return groundWord(roll.phase, gs) + (gs == null ? "" : " " + ktStr(gs));
  }
  var TAKEOFF_KT = 40;   // a departure on the ground: TAXIING, then TAKEOFF on its roll (internally both DEPARTING)
  function groundWord(phase, gs) { return phase === "DEPARTING" ? (gs >= TAKEOFF_KT ? "TAKEOFF" : "TAXIING") : phase; }

  // Fresh altitude fixes for everything in the area, by ICAO hex: one request
  // however many planes the board is watching. -> {hex: {ground, alt, vr, gs, t}}
  function freshFixes() {
    return areaAc()
      .then(function (ac) {
        var out = {};
        ac.forEach(function (a) {
          if (!a.hex || a.alt_baro == null) return;
          out[a.hex] = { ground: a.alt_baro === "ground", alt: a.alt_baro === "ground" ? 0 : a.alt_baro,
                         vr: a.baro_rate || 0, gs: a.gs || 0, t: a._at - (a.seen || 0) * 1000 };
        });
        return out;
      });
  }

  // Delayed or gone? A schedule can be hours old, so flights past their time are looked up on ADS-B by callsign (one
  // batched request): airborne = DEPARTED (an arrival on the ground = ARRIVED). Parked or not found says nothing: the transponder may be off, or the flight
  // flies under another operator's callsign (AC8466 is Jazz, JZA8466).
  var LATE_CHECK_MAX = 200, CHECK_REUSE_MS = 45000, lateAt = { key: "", at: 0, p: null };
  function callsignOf(r) {
    if (r.callSign) return r.callSign;
    var m = /^([A-Z0-9]{2})(\d{1,4})$/.exec(r.flightNo || ""), icao = m && airlineIcao[m[1]];
    return icao ? icao + m[2] : "";
  }
  function callsignsOf(r) {   // and zero-padded to 3 digits: Saudia flies SV62 as SVA062
    var c = callsignOf(r), m = /^([A-Z]{3})(\d{1,2})$/.exec(c);
    return c ? (m ? [c, m[1] + ("00" + m[2]).slice(-3)] : [c]) : [];
  }
  // Past its time and not marked gone: worth an ADS-B look. A row the schedule can't speak for (_unknown: its time came after
  // the copy was fetched) only counts as late once something shows it's still there.
  function pastDue(r, nowMs) { var ago = nowMs - naiveMs(r._sched || ""); return !!r._sched && !/^(DEPART|ARRIV|SCHEDULED|CANCEL)/.test(r.status) && ago >= DELAYED_MS && ago <= LATE_MS; }
  function isLate(r, nowMs) { return pastDue(r, nowMs) && !r._unknown; }
  function seenLate(rows, nowMs) {   // -> Promise<{callsign: aircraft}>
    var late = rows.filter(function (r) { return pastDue(r, nowMs); }).slice(-LATE_CHECK_MAX), airlines = {};
    late.forEach(function (r) { var m = /^([A-Z0-9]{2})\d{1,4}$/.exec(r.flightNo || ""); if (m && !r.callSign) airlines[m[1]] = true; });
    return Promise.all(Object.keys(airlines).map(icaoOf)).then(function () {
      var list = [].concat.apply([], late.map(callsignsOf)).filter(function (c, i, all) { return c && all.indexOf(c) === i; }), key = list.join(",");
      if (!list.length) return {};
      if (lateAt.key === key && (lateAt.p || Date.now() - lateAt.at < CHECK_REUSE_MS)) return lateAt.p || lateAt.found;
      var p = adsb("/v2/callsign/" + key).then(function (ac) {
        var out = {}; ac.forEach(function (a) { var c = (a.flight || "").trim(); if (c) out[c] = a; });
        lateAt = { key: key, at: Date.now(), p: null, found: out }; return out;
      }).catch(function () { lateAt = { key: "", at: 0, p: null }; return {}; });
      lateAt = { key: key, at: 0, p: p };
      return p;
    });
  }
  // Where the plane is says what happened, given the airport `ap`: on the ground here, or (for an arrival) still
  // somewhere else = still to come, so late; a departure gone from here = departed. A plane farther off than it could
  // have flown since its time is another leg under the same callsign, and says nothing. No position: the old rule.
  var HERE_NM = 5, REACH_KT = 600, REACH_PAD_NM = 50, TOWARDS_DEG = 45;
  function towards(a, ap) {
    if (a.track == null) return false;
    var k = Math.cos(ap.lat * Math.PI / 180), brg = Math.atan2((ap.lon - a.lon) * k, ap.lat - a.lat) * 180 / Math.PI;
    return Math.abs(((a.track - brg) % 360 + 540) % 360 - 180) <= TOWARDS_DEG;
  }
  function checkLate(rows, seen, isArr, nowMs, ap) {
    return rows.map(function (r) {
      var a = pastDue(r, nowMs) && callsignsOf(r).map(function (c) { return seen[c]; }).filter(Boolean)[0];
      if (!a) return r;
      var onGround = a.alt_baro === "ground", d = ap && a.lat != null ? nmBetween(a, ap) : null;
      var late = Object.assign({}, r, { _unknown: false }), mark = function (st) { return Object.assign({}, r, { status: st }); };
      if (d == null) {
        if (isArr) return onGround ? mark("ARRIVED") : r;
        return onGround ? late : mark("DEPARTED");   // parked: it's still there
      }
      var here = d <= HERE_NM, reach = d <= REACH_PAD_NM + REACH_KT * (nowMs - naiveMs(r._sched)) / 3600000;
      if (isArr) return onGround ? (here ? mark("ARRIVED") : late) : towards(a, ap) ? late : r;   // parked elsewhere: not left; flying away: another leg
      if (onGround && here) return late;
      return reach ? mark("DEPARTED") : r;
    });
  }
  // Callsign -> aircraft from the area fetch the board already has (parked ones too, which the live rows leave out).
  function areaSeen() {
    var ac = area && area.key === active.lat + "," + active.lon && area.ac;   // what liveFlights already fetched: no call of its own
    var out = {}; (ac || []).forEach(function (a) { var c = (a.flight || "").trim(); if (c) out[c] = a; });
    return Promise.resolve(out);
  }

  var yvrNos = {};      // today's YVR flight numbers from the last board fetch (the map uses them too)
  var boardCodes = {}, codeAt = {};  // aircraft hex -> flight number as shown on the board, and when
  try { var bc = JSON.parse(window.localStorage.getItem("boardCodes")) || {}; if (bc.ap === active.iata) { boardCodes = bc.codes || {}; codeAt = bc.at || {}; } } catch (e) {}   // kept across reloads
  // Schedule rows [dep, arr] for the active airport: yvr.ca at home, else
  // AeroDataBox (cached; empty when unavailable, so the board runs on live data).
  // The copy can't know what happened to a flight due after it was fetched: such a row needs evidence to be called delayed.
  function unknownAfter(rows, rec) {
    if (!rec.fetchedAt || rec.offsetMin == null) return rows || [];
    var at = rec.fetchedAt + rec.offsetMin * 60000;
    return (rows || []).map(function (r) { return r._sched && naiveMs(r._sched) > at ? Object.assign({}, r, { _unknown: true }) : r; });
  }
  function scheduleRows(ap) {
    if (ap.iata === YVR.iata && cfg().yvrApi) return Promise.all([yvrFetch("D"), yvrFetch("A")]);
    var src = typeof window !== "undefined" && window.FlightSchedule;
    return (src ? src.get(ap) : Promise.resolve(null)).then(function (rec) {
      if (!rec) return [[], []];
      if (ap === active && rec.offsetMin != null && active.offsetMin !== rec.offsetMin) { active.offsetMin = rec.offsetMin; saveActive(); }
      return [unknownAfter(rec.dep, rec), unknownAfter(rec.arr, rec)];
    });
  }
  function getBoard() {
    var c = cfg(), ap = active;
    return Promise.all([scheduleRows(ap), liveFlights()])
      .then(function (res) {
        var rows = res[0][0].concat(res[0][1]);
        return Promise.all([areaSeen(), seenLate(rows, localNowMs()).catch(function () { return {}; })])
          .then(function (s2) { return [res, Object.assign(s2[0], s2[1])]; });
      })
      .then(function (both) {
        var res = both[0], seen = both[1];
        if (ap !== active) return Promise.reject("airport changed");   // switched mid-fetch: drop it
        var nowMs = localNowMs(), depYvr = checkLate(res[0][0], seen, false, nowMs, ap), arrYvr = checkLate(res[0][1], seen, true, nowMs, ap);
        res = [depYvr, arrYvr, res[1]];
        var nos = function (rows) { var o = {}; rows.forEach(function (r) { if (r.flightNo && r._sched && !/^CANCEL/.test(r.status)) (o[r.flightNo] = o[r.flightNo] || []).push(r._sched); }); return o; };
        var dn = nos(depYvr), an = nos(arrYvr);
        heldRows[ap.iata] = { dep: depYvr, arr: arrYvr };   // the tracker reads YVR's (not in localStorage) from here
        yvrNos = Object.assign({}, dn, an);
        var live = res[2] ? classify(res[2], dn, an, ap.iata, nowMs, { dep: depYvr, arr: arrYvr }) : { dep: [], arr: [] };
        var kept = function (k) { return Date.now() - (pagedAt[ap.iata + k] || 0) < PAGED_KEEP_MS; };
        var dp = pagesOf(live.dep, depYvr, c.rows, nowMs, kept("dep")), ap2 = pagesOf(live.arr, arrYvr, c.rows, nowMs, kept("arr"));
        if (dp.length > 1) pagedAt[ap.iata + "dep"] = Date.now();
        if (ap2.length > 1) pagedAt[ap.iata + "arr"] = Date.now();
        saveSeen();
        var board = { departures: dp[0], arrivals: ap2[0], depPages: dp, arrPages: ap2 };
        var t = Date.now();   // a plane keeps the board's number after it leaves the board's range (the map labels it)
        Object.keys(codeAt).forEach(function (h) { if (t - codeAt[h] > SEEN_KEEP_MS) { delete codeAt[h]; delete boardCodes[h]; } });
        [].concat.apply([], dp.concat(ap2)).forEach(function (r) { if (r._hex) { boardCodes[r._hex] = r.flightNo; codeAt[r._hex] = t; } });
        try { window.localStorage.setItem("boardCodes", JSON.stringify({ ap: ap.iata, codes: boardCodes, at: codeAt })); } catch (e) {}
        return board;
      });
  }

  // Everything airborne around the airport, for the map: position, motion,
  // a label (IATA flight number when known, else callsign/registration), and
  // whether it's a YVR flight. Routes come from the same cache as the board.
  var MAP_NM = 75;
  // Ships from Pelyr's AIS API, filtered hard: the port and English Bay hold
  // hundreds of tugs, barges and small craft. Kept: BC Ferries (by name),
  // other passenger ships 100m+ (cruise), cargo/tankers 150m+; all only while
  // under way (MIN_SOG), so docked, moored and anchored ships drop out. AIS type 60-69 passenger,
  // 70-79 cargo, 80-89 tanker; nav_status 5 = moored.
  var BC_FERRY = /^(COASTAL (RENAISSANCE|INSPIRATION|CELEBRATION)|SPIRIT OF |QUEEN OF |SALISH |ISLAND (DISCOVERY|AURORA|GWAWIS|KWIGWIS|NAGALIS|KWIXWELH|SKY)|BOWEN QUEEN|MAYNE QUEEN|SKEENA QUEEN|QUADRA QUEEN|QUINSAM|KAHLOKE|KLITSA|MALASPINA SKY|NORTHERN (EXPEDITION|ADVENTURE|SEA WOLF))/;
  var MIN_SOG = 1;   // knots: anchored ships swing at ~0.1-0.5; below this they're parked
  function shipKind(type, len, name, navStatus, sog) {
    if (!(sog >= MIN_SOG)) return null;   // moving ships only: the port and anchorages are dense
    var passenger = type >= 60 && type <= 69;
    if (passenger && len >= 80 && BC_FERRY.test(name)) return "ferry";
    if (passenger && len >= 100) return "cruise";
    if (navStatus === 5 || len < 150) return null;
    if (type >= 80 && type <= 89) return "tanker";
    if (type >= 70 && type <= 79) return "cargo";
    return null;
  }
  function toShip(v) {
    var p = v.position, st = v.static || {};
    if (!p || p.lat == null || p.lon == null) return null;
    var name = (st.name || "").trim(), len = st.length || 0;
    var kind = shipKind(st.type || 0, len, name, p.nav_status, p.sog);
    if (!kind) return null;
    var hdg = p.heading != null && p.heading < 360 ? p.heading : p.cog;   // 511 = no heading
    return {
      mmsi: v.mmsi, lat: p.lat, lon: p.lon, sog: p.sog || 0, cog: p.cog, heading: hdg,
      t: p.ts ? Date.parse(p.ts) : Date.now(), kind: kind, length: len, name: name
    };
  }
  function getShips(box) {
    var key = cfg().pelyrKey;
    if (!key) return Promise.resolve([]);
    // Snapped outward to 0.1 deg, so devices looking at nearly the same place share one copy.
    var snap = [Math.floor(box.west * 10), Math.floor(box.south * 10), Math.ceil(box.east * 10), Math.ceil(box.north * 10)].map(function (v) { return (v / 10).toFixed(1); }).join(",");
    var path = "/v1/vessels?bbox=" + snap + "&max=1000";
    var direct = function () { return fetch(PELYR_BASE + path, { headers: { Authorization: "Bearer " + key } }); };
    return (SHARED ? fetch(SHARED + "/pelyr" + path, { headers: { "x-radar": "tv" } }).then(function (r) { return r.status === 403 || r.status >= 500 ? direct() : r; }, direct) : direct())
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) { return (j.vessels || []).map(toShip).filter(Boolean); });
  }

  // Radio callsign: ICAO prefix -> the airline's spoken name ("ACA119" ->
  // "AIR CANADA 119"). Unknown prefixes/registrations stay as transmitted.
  var TELEPHONY = {
    ACA: "AIR CANADA", JZA: "JAZZ", ROU: "ROUGE", WJA: "WESTJET", WEN: "ENCORE", SWG: "SUNWING",
    FLE: "FLAIR", TSC: "AIR TRANSAT", PCO: "PASCO", CJT: "CARGOJET", UAL: "UNITED", AAL: "AMERICAN",
    DAL: "DELTA", ASA: "ALASKA", QXE: "HORIZON", SKW: "SKYWEST", JBU: "JETBLUE", SWA: "SOUTHWEST",
    HAL: "HAWAIIAN", AMX: "AEROMEXICO", BAW: "SPEEDBIRD", AFR: "AIRFRANS", KLM: "KLM", DLH: "LUFTHANSA",
    CPA: "CATHAY", CCA: "AIR CHINA", CES: "CHINA EASTERN", CSN: "CHINA SOUTHERN", EVA: "EVA",
    CAL: "DYNASTY", JAL: "JAPAN AIR", ANA: "ALL NIPPON", KAL: "KOREAN AIR", AAR: "ASIANA",
    PAL: "PHILIPPINE", QFA: "QANTAS", ANZ: "NEW ZEALAND", FJI: "PACIFIC", UAE: "EMIRATES",
    THY: "TURKISH", SIA: "SINGAPORE", AIC: "AIR INDIA", FDX: "FEDEX", UPS: "UPS"
  };
  function spokenCallsign(cs) {
    var m = /^([A-Z]{3})(\d\w*)$/.exec(cs || "");
    return m && TELEPHONY[m[1]] ? TELEPHONY[m[1]] + " " + m[2] : (cs || "");
  }

  // The map's traffic is whatever is around the view's centre (panned, tracking,
  // a far emergency): the shared airport area when it covers the view, else a
  // fetch around the centre, kept in `far` so trackFix finds the tracked plane there.
  var MAX_NM = 250;   // adsb.fi's largest radius
  var far = null;   // {at, ac}
  function aroundAc(at, nm) {
    return adsb("/v2/lat/" + at.lat.toFixed(3) + "/lon/" + at.lon.toFixed(3) + "/dist/" + Math.ceil(nm))
      .then(function (ac) {
        var t = Date.now();
        ac.forEach(function (x) { x._at = t; addTrail(x.hex, x.lat, x.lon, t); });
        far = { at: t, ac: ac };
        return ac;
      });
  }
  function nmBetween(a, b) {
    var dy = (a.lat - b.lat) * 60, dx = (a.lon - b.lon) * 60 * Math.cos(b.lat * Math.PI / 180);
    return Math.sqrt(dx * dx + dy * dy);
  }
  function inArea(c, nm, ap) { return nmBetween(c, ap) + nm <= AREA_NM; }
  // Ground traffic must have an identifiable flight on this airport's schedule.
  function scheduledGroundIndex(rows) {
    var byCall = {}, byNo = {};
    (rows || []).forEach(function (r) {
      if (!r.flightNo || /^CANCEL/.test(r.status || "")) return;
      var no = r.flightNo.toUpperCase(); byNo[no] = no; byCall[no] = no;
      callsignsOf(r).forEach(function (cs) { byCall[cs.toUpperCase()] = no; });
    });
    return { calls: byCall, numbers: byNo };
  }
  function scheduledGround(a, index, ap, assigned) {
    if (!ap || a.lat == null || a.lon == null || nmBetween(a, ap) > 5) return "";
    var cs = (a.flight || "").trim().toUpperCase();
    return index.calls[cs] || (assigned && index.numbers[String(assigned).toUpperCase()]) || "";
  }
  // c: the view's centre, nm: radius that covers the screen.
  function getTraffic(c, nm) {
    var ap = active;
    nm = Math.min(nm || MAP_NM, MAX_NM); c = c || ap;
    return (inArea(c, nm, ap) ? areaAc() : aroundAc(c, nm))
      .then(function (all) {
        var schedule = heldRows[ap.iata] || {}, groundIndex = scheduledGroundIndex((schedule.dep || []).concat(schedule.arr || []));
        // everything, parked too (parked: on the ground below 5 kt)
        var ac = all.filter(function (a) {
          return a.lat != null && a.lon != null && nmBetween(a, c) <= nm &&
            !/^B/.test(a.category || "") &&
            (a.alt_baro !== "ground" || scheduledGround(a, groundIndex, ap, Date.now() - codeAt[a.hex] <= SEEN_KEEP_MS ? boardCodes[a.hex] : ""));
        });
        return Promise.all(ac.map(function (a) {
          var cs = (a.flight || "").trim();
          var scheduledNo = a.alt_baro === "ground" ? scheduledGround(a, groundIndex, ap, Date.now() - codeAt[a.hex] <= SEEN_KEEP_MS ? boardCodes[a.hex] : "") : "";
          // routes (one adsbdb call per new callsign) only near the centre: a region view holds hundreds
          var still = a.alt_baro === "ground" && (a.gs || 0) < 5;   // parked: no new route lookups, a big apron would be hundreds
          return (cs && !still && nmBetween(a, c) <= MAP_NM ? lookupRoute(cs) : Promise.resolve(routeCache[cs] || null)).then(function (route) {
            return {
              lat: a.lat, lon: a.lon, track: a.track != null ? a.track : a.true_heading != null ? a.true_heading : a.mag_heading, gs: a.gs, cat: a.category, type: a.t, hex: a.hex, cs: cs, mil: !!(a.dbFlags & 1), vr: a.baro_rate || 0,
              alt: a.alt_baro === "ground" ? 0 : a.alt_baro, ground: a.alt_baro === "ground",   // the map's shadows and touchdowns
              parked: still,   // its heading stands in for the track it hasn't got
              t: a._at - (a.seen_pos || 0) * 1000,     // when this position was true
              // the board's code for the same plane wins, so map and board agree
              label: scheduledNo || (boardCodes[a.hex] !== cs && boardCodes[a.hex]) || schedNo(route) || codeOf(route, cs) || a.r || "",   // the board's number, unless that's only the callsign
              callsign: spokenCallsign(cs),
              yvr: !!boardCodes[a.hex] || (!!route && (route.origin === ap.iata || route.dest === ap.iata || !!yvrNos[route.iata]
                || (nmBetween(a, ap) <= cfg().distNm && !!placeBy(a, route, heldRows[ap.iata], localNowMs(), ap))))   // as the board would place it
            };
          });
        }));
      });
  }

  // Flight tracker. A typed code -> the callsigns worth trying, best first:
  //  - the schedule's own callsign for that flight number (AeroDataBox lists it;
  //    Ryanair's FR7124 flies as RYR58MR),
  //  - IATA flight "AC123" with the airline's ICAO prefix (adsbdb): ACA123,
  //  - the text as typed (a callsign already: "RYR58MR", "WJA516").
  var IATA_FLIGHT = /^([A-Z0-9]{2})(\d{1,4})([A-Z]?)$/;
  function scheduledCallsign(q, storage) {
    var found = "";
    try {
      for (var i = 0; storage && i < storage.length && !found; i++) {
        var k = storage.key(i);
        if (k.indexOf("sched:") !== 0) continue;
        var rec = JSON.parse(storage.getItem(k)) || {};
        (rec.dep || []).concat(rec.arr || []).forEach(function (r) { if (!found && r.flightNo === q && r.callSign) found = r.callSign; });
      }
    } catch (e) {}
    return found;
  }
  var airlineIcao = {};
  function icaoOf(iata) {
    if (iata in airlineIcao) return Promise.resolve(airlineIcao[iata]);
    return fetch(ADSBDB_BASE + "/airline/" + encodeURIComponent(iata))
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) { var a = (j && j.response || []).filter(function (x) { return x.icao; })[0]; return (airlineIcao[iata] = a ? a.icao : ""); })
      .catch(function () { return ""; });
  }
  function trackCandidates(q, storage) {
    q = (q || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    var m = IATA_FLIGHT.exec(q) || /^([A-Z0-9]{2})(\d{1,3})([A-Z]{2,3})$/.exec(q), sc = scheduledCallsign(q, storage);   // or a lettered code: EI1MN -> EIN1MN
    return (m ? icaoOf(m[1]) : Promise.resolve("")).then(function (icao) {
      var list = [sc, icao && m ? icao + String(Number(m[2])) + m[3] : "", q];
      return list.filter(function (c, i) { return c && list.indexOf(c) === i; });
    });
  }
  // Tracked flight's departure + arrival rows: the schedules we already hold first
  // (the board's, then any cached airport); one AeroDataBox lookup only when an end is missing.
  var heldRows = {};
  function heldSchedules(storage) {
    var all = Object.assign({}, heldRows);
    try {
      for (var i = 0; storage && i < storage.length; i++) {
        var k = storage.key(i);
        if (k.indexOf("sched:") === 0 && !all[k.slice(6)]) all[k.slice(6)] = JSON.parse(storage.getItem(k)) || {};
      }
    } catch (e) {}
    return all;
  }
  // A route code that isn't a flight number (Aer Lingus flies EI126 as "EI1MN", BA92 as "BA5CA") -> that airline's flight
  // on that route in a schedule we hold, the one nearest now; "" if none. Map, tracker and search use it, as the board does.
  var schedIdx = null;
  function schedIndex() {
    if (schedIdx && Date.now() - schedIdx.at < 60000) return schedIdx.by;
    var st = null; try { st = window.localStorage; } catch (e) {}
    var held = heldSchedules(st), by = {};
    var add = function (from, to, r, off) {
      if (!r.flightNo || !r._sched || /^CANCEL/.test(r.status)) return;
      var k = from + "-" + to + "-" + r.flightNo.slice(0, 2);
      (by[k] = by[k] || []).push({ no: r.flightNo, ms: naiveMs(r._sched), off: off });
    };
    Object.keys(held).forEach(function (ap) {
      var rec = held[ap] || {}, off = ap === active.iata ? null : rec.offsetMin;
      (rec.dep || []).forEach(function (r) { if (r.code) add(ap, r.code, r, off); });
      (rec.arr || []).forEach(function (r) { if (r.code) add(r.code, ap, r, off); });
    });
    try {   // single flights looked up by number (another airport's): their departure row, with its UTC time
      for (var i = 0; st && i < st.length; i++) {
        var k = st.key(i), l = k.indexOf("flt:") === 0 && (JSON.parse(st.getItem(k)) || {}).legs;
        if (l && l.dep && l.arr && l.dep.at && l.arr.at && l.dep.utc) add(l.dep.at, l.arr.at, l.dep, (naiveMs(l.dep._sched) - l.dep.utc) / 60000);
      }
    } catch (e) {}
    schedIdx = { at: Date.now(), by: by };
    return by;
  }
  function schedNo(route) {
    var code = (route && route.iata) || "";
    if (!/[A-Z]/.test(code.slice(2)) || !route.origin || !route.dest) return "";
    var best = "", bestDt = 12 * 3600000;
    (schedIndex()[route.origin + "-" + route.dest + "-" + code.slice(0, 2)] || []).forEach(function (r) {
      var now = r.off == null ? localNowMs() : Date.now() + r.off * 60000, dt = Math.abs(r.ms - now);
      if (dt < bestDt) { bestDt = dt; best = r.no; }
    });
    return best;
  }
  function findEnds(names, cs, route, held) {
    var hit = function (r) { return (r.flightNo && names.indexOf(r.flightNo) >= 0) || (cs && r.callSign === cs); };
    var pick = function (side, at) {
      var ports = at ? [at] : Object.keys(held);
      for (var i = 0; i < ports.length; i++) {
        var rows = (held[ports[i]] || {})[side] || [], r = rows.filter(hit)[0];
        if (r) return Object.assign({ at: ports[i] }, r);
      }
      return null;
    };
    return { dep: pick("dep", route && route.origin), arr: pick("arr", route && route.dest) };
  }
  // A plane at an airport (on the ground there, or low beside it) is that airport's flight, whatever adsbdb's route says
  // (it often has the next leg): its row in that airport's schedule, the arrival or departure due nearest now. Same
  // number, callsign, or the same digits (AC1815 flies as ROU1815). -> {dep, arr} with the far end from its row, or null.
  var AT_BACK_MS = 3 * 3600000, AT_AHEAD_MS = 3 * 3600000;
  function endsAt(at, names, cs, held, nowMs) {
    var rec = held[at];
    if (!rec) return null;
    var digits = names.map(function (n) { return (/^[A-Z0-9]{2}(\d+)$/.exec(n) || [])[1]; }).filter(Boolean);
    var exact = function (r) { return (r.flightNo && names.indexOf(r.flightNo) >= 0) || (cs && r.callSign === cs); };
    var hit = function (r) { return exact(r) || digits.indexOf((/^[A-Z0-9]{2}(\d+)$/.exec(r.flightNo || "") || [])[1]) >= 0; };
    var best = null;
    ["arr", "dep"].forEach(function (side) {
      (rec[side] || []).forEach(function (r) {
        if (!r._sched || !hit(r) || /^CANCEL/.test(r.status)) return;
        var dt = naiveMs(r._sched) - nowMs;
        if (dt < -AT_BACK_MS || dt > AT_AHEAD_MS) return;
        var k = Math.abs(dt) + (exact(r) ? 0 : 1e12);   // the same number beats the same digits
        if (!best || k < best.dt) best = { side: side, r: r, dt: k };
      });
    });
    if (!best) return null;
    var here = Object.assign({ at: at }, best.r), far = (held[best.r.code] || {})[best.side === "arr" ? "dep" : "arr"] || [];
    var there = far.filter(function (r) { return r.flightNo === best.r.flightNo; })[0];
    there = there ? Object.assign({ at: best.r.code }, there) : { at: best.r.code, flightNo: best.r.flightNo, city: "" };
    return best.side === "arr" ? { dep: there, arr: here } : { dep: here, arr: there };
  }
  function flightTimes(query, route, cs, at) {
    var st = null; try { st = window.localStorage; } catch (e) {}
    var names = [query, route && route.iata].filter(Boolean), held = heldSchedules(st);
    var here = at && endsAt(at, names, cs, held, at === active.iata ? localNowMs() : held[at] && held[at].offsetMin != null ? Date.now() + held[at].offsetMin * 60000 : localNowMs());
    if (here) return Promise.resolve(here);
    var ends = findEnds(names, cs, route, held);
    if ((ends.dep && ends.arr) || !window.FlightSchedule) return Promise.resolve(ends);
    return window.FlightSchedule.flightLegs(cs, route && route.origin).then(function (l) {
      return { dep: ends.dep || (l && l.dep), arr: ends.arr || (l && l.arr) };
    });
  }

  // Registrations typed without the dash: the dash goes after the 1- or 2-character country prefix
  // (C-FXYK, VH-OQA); N-numbers have none.
  function regForms(q) { return /^[A-Z0-9]{4,7}$/.test(q) ? [q, q[0] + "-" + q.slice(1), q.slice(0, 2) + "-" + q.slice(2)] : []; }
  // First of `tries` ([kind, value]) with a live position on adsb.fi -> {hex, cs} | null.
  // Every try failing (not just finding nothing) -> {error: status|null}, so the finder can say why.
  function firstLive(tries) {
    var i = 0, ok = 0, err, cs = [], placed = false;
    // every callsign in one request (adsb.fi takes a comma list), where the first one was; the earliest listed wins
    tries = tries.filter(function (t) {
      if (t[0] !== "callsign") return true;
      if (cs.indexOf(t[1]) < 0) cs.push(t[1]);
      return !placed && (placed = true);
    }).map(function (t) { return t[0] === "callsign" ? ["callsign", cs] : t; });
    function next() {
      if (i >= tries.length) return Promise.resolve(!ok && tries.length ? { error: err } : null);
      var t = tries[i++], many = Array.isArray(t[1]);
      return adsb("/v2/" + t[0] + "/" + (many ? t[1].map(encodeURIComponent).join(",") : encodeURIComponent(t[1])))
        .then(function (list) {
          ok++;
          var rank = function (x) { return many ? t[1].indexOf((x.flight || "").trim()) : 0; };
          var a = list.filter(function (x) { return x.lat != null && rank(x) >= 0; }).sort(function (x, y) { return (rank(x) - rank(y)) || ((x.seen_pos || 0) - (y.seen_pos || 0)); })[0];
          return a ? { hex: a.hex, cs: (a.flight || "").trim() || (many ? t[1][0] : t[1]) } : next();
        }, function (e) { err = typeof e === "number" ? e : null; return next(); });
    }
    return next();
  }
  // Where a flight should be `ago` ms after its departure time, at a typical 450 kt along the great circle a -> b (clamped to the ends).
  function alongRoute(a, b, ago) {
    var R = Math.PI / 180, p1 = a.lat * R, l1 = a.lon * R, p2 = b.lat * R, l2 = b.lon * R;
    var d = 2 * Math.asin(Math.sqrt(Math.pow(Math.sin((p2 - p1) / 2), 2) + Math.cos(p1) * Math.cos(p2) * Math.pow(Math.sin((l2 - l1) / 2), 2)));
    var f = d ? Math.max(0, Math.min(1, (ago / 3600000) * 450 / (d * 3440))) : 0;   // 3440 nm: the earth's radius
    if (!d) return { lat: a.lat, lon: a.lon };
    var A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    var x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2), y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2), z = A * Math.sin(p1) + B * Math.sin(p2);
    return { lat: Math.atan2(z, Math.sqrt(x * x + y * y)) / R, lon: Math.atan2(y, x) / R };
  }
  // A flight number whose plane flies under another code (EI126 as EIN1MN), found from its schedule row: that airline's
  // planes where it should be now (and at its departure airport, if it's late leaving) whose route is this flight's.
  function heldLeg(q, storage) {   // this flight in a schedule we hold -> {from, to, ago | left} | null
    var held = heldSchedules(storage), leg = null;
    Object.keys(held).some(function (ap) {
      var rec = held[ap] || {}, now = ap === active.iata ? localNowMs() : rec.offsetMin != null ? Date.now() + rec.offsetMin * 60000 : null;
      var d = (rec.dep || []).filter(function (r) { return r.flightNo === q && r.code; })[0], a = !d && (rec.arr || []).filter(function (r) { return r.flightNo === q && r.code; })[0];
      if (d) leg = { from: ap, to: d.code, ago: now != null && d._sched ? now - naiveMs(d._sched) : 0 };
      else if (a) leg = { from: a.code, to: ap, left: now != null && a._sched ? naiveMs(a._sched) - now : null };
      return !!leg;
    });
    return leg;
  }
  var ROUTE_LOOKS = 4;   // adsb.fi area calls at most per search
  function routeSearch(q, leg) {
    var m = IATA_FLIGHT.exec(q);
    var P = window.FLIGHT_PORTS || [], port = function (c) { var p = P.filter(function (x) { return x[0] === c; })[0]; return p ? { lat: p[2], lon: p[3] } : null; };
    var a = leg && port(leg.from), b = leg && port(leg.to);
    if (!m || !a || !b) return Promise.resolve(null);
    return icaoOf(m[1]).then(function (icao) {
      if (!icao) return null;
      var total = nmBetween(a, b), ago = leg.left != null ? Math.max(0, total / 450 * 3600000 - leg.left) : Math.max(0, leg.ago || 0);
      // where it should be by now first; it may have left late, so then back along the way from its airport
      var spots = [alongRoute(a, b, ago)];
      for (var k = 0; spots.length < ROUTE_LOOKS && k * 400 < nmBetween(spots[0], a) - 200; k++) spots.push(alongRoute(a, b, k * 400 / 450 * 3600000));
      var look = function (i) {
        if (i >= spots.length) return Promise.resolve(null);
        return aroundAc(spots[i], MAX_NM).then(function (ac) {
          var mine = ac.filter(function (x) { return (x.flight || "").trim().indexOf(icao) === 0 && x.lat != null; });
          return Promise.all(mine.map(function (x) { return lookupRoute((x.flight || "").trim()).then(function (r) { return r && r.origin === leg.from && r.dest === leg.to ? x : null; }); }));
        }).then(function (hits) {
          var x = hits && hits.filter(Boolean)[0];
          return x ? { hex: x.hex, cs: (x.flight || "").trim(), query: q } : look(i + 1);
        }, function () { return look(i + 1); });
      };
      return look(0);
    });
  }
  // -> Promise<{hex, cs, query} | null>. Free first: callsigns, then registration. Last,
  // for a flight number whose callsign can't be guessed (AC8151 is Jazz, JZA8151):
  // AeroDataBox by number (2 units), its times kept for the tracker.
  function findFlight(q) {
    var st = null; try { st = window.localStorage; } catch (e) {}
    q = (q || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    var out = function (hit) { return hit && hit.error !== undefined ? hit : hit ? { hex: hit.hex, cs: hit.cs, query: q } : null; };
    // The code shown everywhere is the board's (or the schedule's) number, whatever was typed: EIN1MN -> EI126.
    var named = function (h) {
      if (!h || h.error !== undefined || h.scheduled) return h;
      schedIdx = null;   // a flight just looked up by number counts
      return lookupRoute(h.cs).then(function (route) { return Object.assign({}, h, { query: (boardCodes[h.hex] !== h.cs && boardCodes[h.hex]) || schedNo(route) || h.query }); });
    };
    // Planes we know fly under that number with another code: on the board, or their route matches its schedule row.
    var known = Object.keys(boardCodes).filter(function (h) { return boardCodes[h] === q; }).map(function (h) { return ["hex", h]; })
      .concat(Object.keys(routeCache).filter(function (c) { return schedNo(routeCache[c]) === q; }).map(function (c) { return ["callsign", c]; }));
    var searched = false;   // looked along its route already
    return trackCandidates(q, st).then(function (cands) {
      var m = IATA_FLIGHT.exec(q), regs = m && airlineIcao[m[1]] ? [] : regForms(q);   // an airline's flight number isn't a registration
      return firstLive(known.concat(cands.map(function (c) { return ["callsign", c]; })).concat(regs.map(function (r) { return ["registration", r]; })));
    }).then(function (hit) {
      var leg = (hit && hit.error === undefined) || !IATA_FLIGHT.test(q) ? null : heldLeg(q, st);
      searched = !!leg;
      return leg ? routeSearch(q, leg).then(function (h) { return h || hit; }, function () { return hit; }) : hit;
    }).then(function (hit) {
      if ((hit && hit.error === undefined) || !IATA_FLIGHT.test(q) || !window.FlightSchedule) return out(hit);
      return window.FlightSchedule.flightLegs(q, null, null, "number").then(function (l) {
        var cs = l && (l.dep.callSign || l.arr.callSign), sched = l && { scheduled: l, query: q };   // not live: its schedule, with no position
        var live = cs ? firstLive([["callsign", cs]]).then(out) : Promise.resolve(hit);   // no callsign to try: adsb.fi's failure, if that's what it was
        // no schedule of ours had it (another airport's flight): along the leg AeroDataBox gave
        var leg = l && !searched && l.dep.at && l.arr.at && l.dep.utc ? { from: l.dep.at, to: l.arr.at, ago: Date.now() - l.dep.utc } : null;
        return live.then(function (h) { return h && h.error === undefined ? h : leg ? routeSearch(q, leg).then(function (r) { return r || h; }) : h; })
          .then(function (h) { return h && h.error === undefined ? h : sched || h; });
      });
    }).then(named);
  }
  // Latest fix for one aircraft by hex, anywhere -> {lat, lon, track, gs, alt, vr, ground, type, reg, squawk, cs, t} | null.
  // In the shared area (fresh): no call of its own.
  // What a plane has flown this flight, from takeoff where OpenSky's receivers caught it (free; ~4 of the
  // anonymous 400 credits a day per call). -> [[ms, lat, lon, ft]], [] on failure.
  var OPENSKY_BASE = proxy("/opensky", "https://opensky-network.org/api"), FLOWN_MS = 10 * 60000, flown = {};
  function flownPath(hex) {
    var c = flown[hex];
    if (c && Date.now() - c.at < FLOWN_MS) return Promise.resolve(c.pts);
    return fetch(OPENSKY_BASE + "/tracks/all?icao24=" + encodeURIComponent(hex) + "&time=0")
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) {
        var pts = ((j && j.path) || []).filter(function (p) { return p[1] != null && p[2] != null; })
          .map(function (p) { return [p[0] * 1000, p[1], p[2], p[3] == null ? null : p[3] * 3.281]; });
        flown[hex] = { at: Date.now(), pts: pts };
        return pts;
      })
      .catch(function (e) { console.warn("flown path " + hex + " failed:", e); return []; });
  }
  function trackFix(hex) {
    var fresh = function (c) { return c && c.ac && !c.p && Date.now() - c.at < AREA_REUSE_MS ? c.ac.filter(function (x) { return x.hex === hex && x.lat != null; })[0] : null; };
    var near = fresh(area) || fresh(far);
    return (near ? Promise.resolve([near]) : adsb("/v2/hex/" + encodeURIComponent(hex))
      .then(function (list) { list.forEach(function (x) { x._at = Date.now(); addTrail(x.hex, x.lat, x.lon, x._at); }); return list; }))
      .then(function (list) {
        var a = list[0];
        if (!a || a.lat == null) return null;
        return { lat: a.lat, lon: a.lon, track: a.track, gs: a.gs, alt: a.alt_baro === "ground" ? 0 : a.alt_baro, ground: a.alt_baro === "ground",
                 vr: a.baro_rate, type: a.t || "", reg: a.r || "", squawk: a.squawk || "", emergency: a.emergency || "", cs: (a.flight || "").trim(), cat: a.category, hex: a.hex, dbFlags: a.dbFlags || 0,
                 t: a._at - (a.seen_pos || 0) * 1000 };
      })
      .catch(function (e) { console.warn("track fix failed:", e); return null; });
  }

  if (typeof window !== "undefined") {
    window.FlightAPI = { base: proxy, normalizeYvr: normalizeYvr, getBoard: getBoard, getTraffic: getTraffic, getShips: getShips, liveStatus: liveStatus, rollStatus: rollStatus, sinceLiftoff: sinceLiftoff, markActual: markActual, clockOf: clockOf, freshFixes: freshFixes,
      nowMs: localNowMs, roomNowMs: vanNowMs, airport: function () { return active; }, setAirport: setAirport, isHome: isHome,
      findFlight: findFlight, trackFix: trackFix, flown: flownPath, route: lookupRoute, flightTimes: flightTimes, area: areaAc, areaNm: AREA_NM, adsb: adsb, trail: function (hex) { return trails[hex] ? trails[hex].pts : []; } };
  }

  // Node self-check: `node js/api.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert");
    var kv = { "sched:DUB": JSON.stringify({ dep: [{ flightNo: "FR7124", callSign: "RYR58MR" }], arr: [] }), other: "x" };
    var fakeStore = { length: 2, key: function (i) { return Object.keys(kv)[i]; }, getItem: function (k) { return kv[k]; } };
    assert.strictEqual(scheduledCallsign("FR7124", fakeStore), "RYR58MR");
    var held = { YVR: { dep: [], arr: [{ flightNo: "AC551", time: "09:41" }] }, LAX: { dep: [{ flightNo: "XX1", callSign: "ACA551", time: "07:12" }], arr: [] } };
    var ends = findEnds(["AC551"], "ACA551", { origin: "LAX", dest: "YVR" }, held);
    assert.strictEqual(ends.dep.time, "07:12"); assert.strictEqual(ends.arr.time, "09:41"); assert.strictEqual(ends.arr.at, "YVR");
    assert.strictEqual(findEnds(["AC551"], "", { origin: "LAX", dest: "YVR" }, held).dep, null, "LAX row only matches by callsign");
    airlineIcao.AC = "ACA"; airlineIcao.FR = "RYR";
    trackCandidates("ac 0123", fakeStore).then(function (c) { assert.deepStrictEqual(c, ["ACA123", "AC0123"]); });
    trackCandidates("FR7124", fakeStore).then(function (c) { assert.deepStrictEqual(c, ["RYR58MR", "RYR7124", "FR7124"]); });
    assert.deepStrictEqual(regForms("CFXYK"), ["CFXYK", "C-FXYK", "CF-XYK"]); assert.deepStrictEqual(regForms("AC8151X1"), []);
    trackCandidates("WJA516", fakeStore).then(function (c) { assert.deepStrictEqual(c, ["WJA516"]); });
    var dep = normalizeYvr({
      FlightScheduledTime: "2026-12-11T10:35:00", FlightEstimatedTime: "2026-12-11T10:45:00",
      FlightNumber: "WS1852", FlightCarrier: "WS", FlightCity: "Maui",
      FlightGate: "E79", FlightStatus: "Departed", FlightType: "D"
    });
    assert.strictEqual(dep.time, "10:45");      // departed -> actual (est) time, not sched
    assert.strictEqual(dep.estimated, "");      // done flights don't also show an ETA
    assert.strictEqual(dep.flightNo, "WS1852");
    assert.strictEqual(dep.city, "Maui");
    assert.strictEqual(dep.gate, "E79");
    assert.strictEqual(dep.status, "DEPARTED");
    assert.strictEqual(dep.dir, "dep");

    // Not-yet-departed flight with a later estimate: show sched as time + the ETA.
    var upcoming = normalizeYvr({
      FlightScheduledTime: "2026-12-11T14:00:00", FlightEstimatedTime: "2026-12-11T14:20:00",
      FlightNumber: "AC100", FlightStatus: "Delayed", FlightType: "D"
    });
    assert.strictEqual(upcoming.time, "14:20"); assert.strictEqual(upcoming._sched, "2026-12-11T14:20:00");
    assert.strictEqual(upcoming.estimated, "14:20");

    var arr = normalizeYvr({
      FlightScheduledTime: "2026-12-11T11:00:00", FlightEstimatedTime: "2026-12-11T11:00:00",
      FlightNumber: "AC8", FlightCity: "Sydney", FlightStatus: "On Time", FlightType: "A"
    });
    assert.strictEqual(arr.estimated, "");          // est==sched -> blank
    assert.strictEqual(arr.status, "ON TIME");
    assert.strictEqual(arr.dir, "arr");

    // mergeColumn: live rows enriched from YVR, whole column sorted by time.
    CITY_BY_IATA.YLW = "Kelowna";   // airports.js isn't loaded under node
    var NOW = naiveMs("2026-12-11T17:12:00");   // fixed Vancouver wall clock
    var iso = function (offMin) { return new Date(NOW + offMin * 60000).toISOString().slice(0, 19); };
    var live = [
      { iata: "AC306", flightNo: "AC306", place: "YUL", alt: "3775FT", phase: "ASCEND" },
      { iata: "4N540", flightNo: "4N540", place: "YLW", alt: "400FT", phase: "DESCEND" }
    ];
    var yvrRows = [
      { time: "T-10", flightNo: "AC306", city: "Montréal", status: "DEPARTED", code: "YUL", _sched: iso(-10) },
      { time: "T+30", flightNo: "WS700", city: "Calgary", status: "BOARDING", code: "YYC", _sched: iso(30) }
    ];
    var merged = mergeColumn(live, yvrRows, 10, NOW);
    var byNo = {}; merged.forEach(function (r) { byNo[r.flightNo] = r; });
    // AC306 enriched from its YVR row; 4N540 unmatched -> city from map, no time
    assert.strictEqual(byNo["AC306"].status, "ASCEND 3775FT");
    assert.strictEqual(byNo["AC306"].city, "Montréal");
    assert.strictEqual(byNo["AC306"].time, "T-10");
    assert.strictEqual(byNo["4N540"].status, "DESCEND 400FT");
    assert.strictEqual(byNo["4N540"].city, "Kelowna");
    // chronological order: AC306 (T-10) before 4N540 (now) before WS700 (T+30)
    assert.deepStrictEqual(merged.map(function (r) { return r.flightNo; }), ["AC306", "4N540", "WS700"]);
    assert.strictEqual(merged.filter(function (r) { return r.flightNo === "AC306"; }).length, 1);  // no dup

    // digit-suffix fallback: adsbdb dropped the carrier ("610"); should match
    // YVR "F8610" by trailing digits and adopt the proper number + time.
    var live2 = [{ iata: "610", flightNo: "610", place: "YYZ", alt: "2000FT", phase: "ASCEND" }];
    var yvr2 = [{ time: "13:00", flightNo: "F8610", city: "Toronto", status: "DEPARTED", _sched: "2026-12-11T13:00:00" }];
    var m2 = mergeColumn(live2, yvr2, 10, NOW);
    assert.strictEqual(m2[0].flightNo, "F8610");          // adopted YVR number
    assert.strictEqual(m2[0].time, "13:00");              // got the time
    assert.strictEqual(m2[0].city, "Toronto");
    assert.strictEqual(m2.filter(function (r) { return /610/.test(r.flightNo); }).length, 1);  // no dup

    // codeshare fallback: live "QK320" from YQQ can't match by number; pair it
    // with the YVR "AC8320" from YQQ scheduled nearest now (same airport code).
    var nowIso = iso(5);
    var live3 = [{ iata: "QK777", flightNo: "QK777", place: "YQQ", alt: "5000FT", phase: "DESCEND" }];
    var yvr3 = [{ time: "13:22", flightNo: "AC8320", city: "Comox", code: "YQQ", status: "DELAYED", _sched: nowIso }];
    var m3 = mergeColumn(live3, yvr3, 10, NOW);
    assert.strictEqual(m3[0].flightNo, "AC8320");         // adopted via city+time
    assert.strictEqual(m3[0].city, "Comox");
    assert.strictEqual(m3[0].time, "13:22");
    assert.strictEqual(m3.length, 1);                     // AC8320 not re-added as filler

    // windowNow centers on current time: shows recent-past + upcoming, not day start.
    var mk = function (offsetMin) { return { _sched: iso(offsetMin), flightNo: "F" + offsetMin, status: "" }; };
    var day = [mk(-300), mk(-200), mk(-100), mk(-20), mk(-5), mk(10), mk(60), mk(120)];
    var win = windowNow(day, 10, NOW);
    // every flight 15+ minutes past its time and not gone stays, in time order; -5 is the one gone row for context
    assert.deepStrictEqual(win.map(function (r) { return r.flightNo; }), ["F-300", "F-200", "F-100", "F-20", "F-5", "F10", "F60", "F120"]);

    // Past its time and not departed: stays on the board, DELAYED once 15+ minutes late; departed ones go first.
    var busy = [{ flightNo: "OLD", status: "DEPARTED", _sched: iso(-10) }, { flightNo: "EI126", status: "ON TIME", _sched: iso(-25), dir: "dep" }];
    for (var u = 0; u < 12; u++) busy.push({ flightNo: "U" + u, status: "ON TIME", _sched: iso(5 + u * 3) });
    var bm = mergeColumn([], busy, 10, NOW);
    assert.strictEqual(bm.length, 10);
    assert.strictEqual(bm.filter(function (r) { return r.flightNo === "EI126"; })[0].status, "DELAYED");
    assert.strictEqual(bm.filter(function (r) { return r.status === "DEPARTED"; }).length, 1, "busy: one gone row");
    assert.strictEqual(bm.filter(function (r) { return r.flightNo === "U8"; }).length, 0, "the rest of the board is what's next");

    // Live rows (planes in the air) never push a delayed flight off the board.
    var lv = []; for (var l1 = 0; l1 < 12; l1++) lv.push({ flightNo: "V" + l1, phase: "ASCEND", alt: "3000FT", place: "JFK", hex: "h" + l1, actualMs: NOW - (l1 + 1) * 30000 });
    var lm = pagesOf(lv, [{ flightNo: "EI126", status: "ON TIME", _sched: iso(-80), dir: "dep" }], 10, NOW)[0];
    assert.ok(lm.some(function (r) { return r.flightNo === "EI126" && r.status === "DELAYED"; }), "delayed beats live rows: " + lm.map(function (r) { return r.flightNo; }));
    assert.strictEqual(lm.length, 10);

    // A code that isn't the flight number (Aer Lingus EI126 flies as EI1MN): the same airline's delayed row to that city, not another airline's.
    var ln = mergeColumn([{ iata: "EI1MN", flightNo: "EI1MN", place: "DUB", phase: "ASCEND", alt: "21000FT", hex: "4cae33" }],
      [{ flightNo: "EI126", code: "DUB", status: "ON TIME", _sched: iso(-105), dir: "dep" }, { flightNo: "AC800", code: "DUB", status: "ON TIME", _sched: iso(38), dir: "dep" }], 10, NOW);
    assert.strictEqual(ln.filter(function (r) { return r._live; })[0].flightNo, "EI126");
    assert.deepStrictEqual(callsignsOf({ flightNo: "SV62", callSign: "SVA62" }), ["SVA62", "SVA062"]);
    var nowIso = function (m) { return new Date(localNowMs() + m * 60000).toISOString().slice(0, 19); };
    heldRows.XXA = { dep: [{ flightNo: "EI126", code: "DUB", status: "ON TIME", _sched: nowIso(-100) }, { flightNo: "AC800", code: "DUB", _sched: nowIso(40) }], arr: [] };
    schedIdx = null;
    assert.strictEqual(schedNo({ iata: "EI1MN", origin: "XXA", dest: "DUB" }), "EI126", "map, tracker and search name it as the board does");
    assert.strictEqual(schedNo({ iata: "AC800", origin: "XXA", dest: "DUB" }), "", "a real flight number stays as it is");
    delete heldRows.XXA; schedIdx = null;
    var yyz = { lat: 43.68, lon: -79.63 }, dub = { lat: 53.42, lon: -6.27 }, hr = alongRoute(yyz, dub, 3600000);
    assert.ok(Math.abs(nmBetween(hr, yyz) - 450) < 30, "an hour out: ~450 nm along: " + nmBetween(hr, yyz));
    assert.ok(nmBetween(alongRoute(yyz, dub, 0), yyz) < 1 && nmBetween(alongRoute(yyz, dub, 99 * 3600000), dub) < 1, "clamped to the ends");

    // Busy: 20 flights within 10 minutes of now pages the board, first page from 10 minutes back; quiet stays one page.
    var rush = []; for (var z = 0; z < 40; z++) rush.push({ flightNo: "R" + z, status: "ON TIME", _sched: iso(-12 + z) });
    var rp = pagesOf([], rush, 10, NOW);
    assert.ok(rp.length > 1 && rp.every(function (pg) { return pg.length <= 10; }), "busy airport pages: " + rp.length);
    assert.strictEqual(rp[0][0].flightNo, "R2", "first page starts 10 minutes back");   // -10
    assert.strictEqual(pagesOf([], rush.filter(function (r, k) { return k % 4 === 0; }), 10, NOW).length, 1);

    // Many delayed flights: they come first and spill onto the next page, where the upcoming ones follow.
    var lates = []; for (var y = 0; y < 8; y++) lates.push({ flightNo: "L" + y, status: "ON TIME", _sched: iso(-29 + y * 2) });
    for (var w2 = 0; w2 < 6; w2++) lates.push({ flightNo: "N" + w2, status: "ON TIME", _sched: iso(3 + w2 * 5) });
    var lp = pagesOf([], lates, 10, NOW);
    assert.ok(lp.length > 1, "late flights overflow to a second page");
    assert.deepStrictEqual(lp[0].slice(0, 8).map(function (r) { return r.flightNo; }), ["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7"]);
    assert.ok(lp[0].concat(lp[1] || []).some(function (r) { return r.flightNo === "N5"; }), "upcoming follow the delayed");

    // Late flights are looked up on ADS-B: airborne = departed; parked or not found stays delayed.
    airlineIcao.EI = "EIN"; airlineIcao.AC = "ACA";
    assert.strictEqual(callsignOf({ flightNo: "EI126" }), "EIN126"); assert.strictEqual(callsignOf({ flightNo: "ZZ9" }), ""); assert.strictEqual(callsignOf({ flightNo: "AC8466", callSign: "JZA8466" }), "JZA8466");
    var groundRows = scheduledGroundIndex([{ flightNo: "EI126" }, { flightNo: "AC8466", callSign: "JZA8466" }, { flightNo: "AC9", status: "CANCELLED" }]);
    var groundAp = { lat: 49.2, lon: -123.18 }, groundPlane = { lat: 49.2, lon: -123.18, flight: "JZA8466" };
    assert.strictEqual(scheduledGround(groundPlane, groundRows, groundAp, ""), "AC8466", "operator callsign matches schedule");
    assert.strictEqual(scheduledGround(Object.assign({}, groundPlane, { flight: "EIN126" }), groundRows, groundAp, ""), "EI126", "derived callsign matches schedule");
    assert.strictEqual(scheduledGround(Object.assign({}, groundPlane, { flight: "DAL126" }), groundRows, groundAp, ""), "", "number alone does not match");
    assert.strictEqual(scheduledGround(Object.assign({}, groundPlane, { flight: "" }), groundRows, groundAp, "EI126"), "EI126", "board assignment matches schedule");
    assert.strictEqual(scheduledGround(Object.assign({}, groundPlane, { flight: "ACA9" }), groundRows, groundAp, ""), "", "cancelled flight excluded");
    assert.strictEqual(scheduledGround(Object.assign({}, groundPlane, { lat: 50 }), groundRows, groundAp, ""), "", "ground aircraft at another airport excluded");
    var lr = [{ flightNo: "EI126", status: "ON TIME", _sched: iso(-26) }, { flightNo: "AC1", status: "ON TIME", _sched: iso(-20) }, { flightNo: "AC2", status: "ON TIME", _sched: iso(-5) }];
    var ck = checkLate(lr, { ACA1: { alt_baro: 31000 }, EIN126: { alt_baro: "ground" }, ACA2: { alt_baro: 100 } }, false, NOW);
    assert.strictEqual(ck[0].status, "ON TIME", "parked stays as it was"); assert.strictEqual(ck[1].status, "DEPARTED"); assert.strictEqual(ck[2].status, "ON TIME", "under 15 minutes isn't checked");
    assert.strictEqual(checkLate([lr[1]], { ACA1: { alt_baro: "ground" } }, true, NOW)[0].status, "ARRIVED");
    // A stand-in schedule (out of AeroDataBox credit: yesterday's, all SCHEDULED) says nothing of who left: not delayed.
    var standin = []; for (var sm = -600; sm < 600; sm += 6) standin.push({ flightNo: "S" + sm, status: "SCHEDULED", _sched: iso(sm) });
    assert.strictEqual(pagesOf([], standin, 10, NOW).length, 1, "stand-in rows don't page");

    // A stale schedule (hours old) makes every flight since look late; past 2 hours they are treated as gone.
    var stale = []; for (var st2 = -600; st2 < 0; st2 += 5) stale.push({ flightNo: "T" + st2, status: "ON TIME", _sched: iso(st2) });
    for (var st3 = 5; st3 < 200; st3 += 10) stale.push({ flightNo: "U" + st3, status: "ON TIME", _sched: iso(st3) });
    assert.ok(pagesOf([], stale, 10, NOW).length <= 8, "a day-old schedule doesn't page by the dozen");

    // A flight whose time came after the schedule copy was fetched can't be called delayed without evidence (parked).
    var unk = [{ flightNo: "K1", status: "ON TIME", _sched: iso(-30), _unknown: true }, { flightNo: "K2", status: "ON TIME", _sched: iso(-31) }, { flightNo: "K3", status: "ON TIME", _sched: iso(20) }];
    var um = mergeColumn([], unk, 10, NOW);
    assert.strictEqual(um.filter(function (r) { return r.flightNo === "K1"; })[0].status, "", "no evidence: not marked delayed, nor on time");
    var rec = { fetchedAt: Date.UTC(2026, 11, 11, 23, 0), offsetMin: -420 };   // 16:00 local
    assert.deepStrictEqual(unknownAfter([{ _sched: "2026-12-11T15:50:00" }, { _sched: "2026-12-11T16:10:00" }], rec).map(function (r) { return !!r._unknown; }), [false, true]);
    assert.strictEqual(um.filter(function (r) { return r.flightNo === "K2"; })[0].status, "DELAYED");
    assert.strictEqual(checkLate([{ flightNo: "AC1", status: "ON TIME", _sched: iso(-30), _unknown: true }], { ACA1: { alt_baro: "ground" } }, false, NOW)[0]._unknown, false, "parked: evidence");

    // No cap on delayed flights: all of them, in time order, then what's next.
    var dl = []; for (var q2 = 0; q2 < 14; q2++) dl.push({ flightNo: "D" + q2, status: "ON TIME", _sched: iso(-70 + q2 * 3) });
    for (var q3 = 0; q3 < 12; q3++) dl.push({ flightNo: "E" + q3, status: "ON TIME", _sched: iso(2 + q3 * 4) });
    var many = []; for (var mq = 0; mq < 20; mq++) many.push({ flightNo: "M" + mq, status: "ON TIME", _sched: iso(-100 + mq * 4) });
    for (var mf = 0; mf < 40; mf++) many.push({ flightNo: "F" + mf, status: "ON TIME", _sched: iso(1 + mf) });
    var mp = pagesOf([], many, 10, NOW), mall = [].concat.apply([], mp);
    assert.ok(mp.length <= 3, "never more than 3 pages, however many are delayed");
    assert.strictEqual(mall.filter(function (r) { return r.status === "DELAYED"; }).length, 20, "every delayed flight kept");
    assert.ok(mall.every(function (r, k) { return !k || mall[k - 1]._ms <= r._ms; }), "in time order across pages");
    var dpg = pagesOf([], dl, 10, NOW), dnos = [].concat.apply([], dpg).map(function (r) { return r.flightNo; });
    for (var q4 = 0; q4 < 14; q4++) assert.ok(dnos.indexOf("D" + q4) >= 0, "delayed D" + q4 + " shown, even an hour late");
    assert.ok(dnos.indexOf("E0") > dnos.indexOf("D13"), "on-time flights follow in their slot");

    var cs = function (no, id, gate) {
      return { FlightNumber: no, FlightID: id, FlightScheduledTime: "2026-12-11T17:19:00",
               FlightAirportCode: "SFO", FlightGate: gate, FlightAircraftType: "7M9" };
    };
    assert.deepStrictEqual(dropCodeshares([cs("AC3576", "71", "E77"), cs("UA369", "70", "E77"), cs("NZ9873", "74", "E77"), cs("AS1", "80", "E78")])
      .map(function (v) { return v.FlightNumber; }), ["UA369", "AS1"]);

    assert.deepStrictEqual(liveState({ alt_baro: 4775, baro_rate: -64, dst: 21, gs: 221 }, true), { phase: "CRUISE", alt: "4775FT", final: false, climbOut: false });
    assert.deepStrictEqual(liveState({ alt_baro: 2400, baro_rate: -1117, dst: 8 }, true), { phase: "DESCEND", alt: "2400FT", final: false, climbOut: false });
    assert.deepStrictEqual(liveState({ alt_baro: 3000, baro_rate: 2000, dst: 5 }, false), { phase: "ASCEND", alt: "3000FT", final: false, climbOut: false });
    assert.deepStrictEqual(liveState({ alt_baro: -175, dst: 0.7, gs: 138 }, true), { phase: "ARRIVED", alt: "138KT", ground: true });
    assert.deepStrictEqual(liveState({ alt_baro: "ground", dst: 1, gs: 60 }, true), { phase: "ARRIVED", alt: " 60KT", ground: true });
    assert.strictEqual(liveState({ alt_baro: "ground", dst: 1, gs: 0 }, true), null);      // parked
    assert.strictEqual(liveState({ alt_baro: 11425, baro_rate: -1664, dst: 18 }, true).phase, "DESCEND");
    assert.strictEqual(liveState({ alt_baro: 21000, baro_rate: 0, dst: 37 }, true).alt, "21000FT");     // any alt shows
    assert.strictEqual(liveState({ alt_baro: 16550, baro_rate: -1664, dst: 55 }, true).phase, "DESCEND");
    assert.strictEqual(liveState({ alt_baro: 300, baro_rate: 1500, dst: 2, gs: 150 }, false).alt, "300FT");  // just took off
    assert.deepStrictEqual(liveState({ alt_baro: "ground", dst: 0.5, gs: 140 }, false), { phase: "DEPARTING", alt: "140KT", ground: true });   // takeoff roll
    assert.deepStrictEqual(liveState({ alt_baro: 0, dst: 0.8, gs: 15 }, false), { phase: "DEPARTING", alt: " 15KT", ground: true });         // taxiing out
    assert.strictEqual(liveState({ alt_baro: 25, baro_rate: 0, dst: 0.5, gs: 160 }, false).phase, "ASCEND");   // > 0ft: off the ground
    assert.strictEqual(rollStatus({ gs: 145, phase: "DEPARTING" }), "TAKEOFF 145KT");
    assert.strictEqual(rollStatus({ gs: 12, phase: "DEPARTING" }), "TAXIING  12KT");
    assert.strictEqual(rollStatus({ gs: 145, phase: "DEPARTING" }).length, 13);
    assert.strictEqual(rollStatus({ gs: 0, phase: "ARRIVED" }), "ARRIVED   0KT");
    assert.strictEqual(rollStatus({ gs: null, phase: "ARRIVED" }), "ARRIVED");
    assert.strictEqual(rollStatus({ gs: 60, acc: 5, t: 0, phase: "DEPARTING" }, 4000), "TAKEOFF  80KT");   // speeding up between fixes
    assert.strictEqual(rollStatus({ gs: 150, acc: 5, t: 0, phase: "DEPARTING" }, 60000), "TAKEOFF 180KT"); // capped
    var R = classify([{ a: { alt_baro: "ground", gs: 20, dst: 1, hex: "abc" }, cs: "ACA1", route: { origin: "YVR", dest: "YYZ", iata: "AC1" } }], {}, {}, "YVR", 0).dep[0];
    assert.strictEqual(R._roll.hex, "abc");
    assert.strictEqual(R._climb, null);
    assert.strictEqual(liveState({ alt_baro: "ground", dst: 0.8, gs: 0 }, false), null);                            // parked: YVR's status
    assert.strictEqual(mergeColumn([{ iata: "AC115", flightNo: "AC115", place: "YYZ", phase: "ARRIVED", alt: "" }], [], 10, NOW)[0].status, "ARRIVED");

    var L1 = { flightNo: "AC115", iata: "AC115", phase: "ARRIVED", alt: "" };
    assert.strictEqual(keepLanded([L1], 0).length, 1);
    assert.deepStrictEqual(keepLanded([], 10 * 60000), [L1]);          // gone quiet: still shown
    assert.deepStrictEqual(keepLanded([], 21 * 60000), []);            // expired
    var F = { flightNo: "PR116", phase: "DESCEND", alt: "800FT", _final: true };
    keepLanded([F], 30 * 60000);
    var gone = keepLanded([], 31 * 60000);                             // dropped out on short final
    assert.strictEqual(gone.length, 1);
    assert.strictEqual(gone[0].phase, "ARRIVED");
    assert.deepStrictEqual(keepLanded([{ flightNo: "X1", phase: "DESCEND", alt: "9000FT", _final: false }], 32 * 60000).map(function (r) { return r.flightNo; }), ["X1", "PR116"]);
    assert.strictEqual(keepLanded([], 33 * 60000).length, 1);           // X1 wasn't on final: not landed
    var Q = { flightNo: "WS9", phase: "ARRIVED", alt: " 40KT", _roll: { gs: 40, phase: "ARRIVED" } };
    keepLanded([Q], 1e12);
    var q = keepLanded([], 1e12 + 60000).filter(function (r) { return r.flightNo === "WS9"; })[0];
    assert.strictEqual(q.alt, ""); assert.strictEqual(q._roll, null);          // quiet: no stale speed
    assert.strictEqual(liveState({ alt_baro: 800, baro_rate: -700, dst: 3 }, true).final, true);
    assert.strictEqual(liveState({ alt_baro: 800, baro_rate: -700, dst: 3 }, false).final, false);
    assert.strictEqual(mergeColumn([L1], [{ flightNo: "AC115", status: "ARRIVED", _sched: iso(0) }], 10, NOW)[0].status, "ARRIVED");

    // Actual times: touchdown = first time seen down (kept on later sightings), takeoff = first low climb.
    var T0 = naiveMs("2026-12-11T19:31:00");
    var A1 = { flightNo: "WS713", phase: "ARRIVED", alt: "" };
    keepLanded([A1], T0);
    var A2 = { flightNo: "WS713", phase: "ARRIVED", alt: "" };
    keepLanded([A2], T0 + 120000);
    assert.strictEqual(A2.actualMs, T0);
    assert.strictEqual(mergeColumn([A2], [{ flightNo: "WS713", time: "19:45", status: "ON TIME", _sched: iso(0) }], 10, NOW)[0].time, "19:31");
    var D1 = { flightNo: "AC246", _climbOut: true }, D2 = { flightNo: "AC246", _climbOut: false };
    stampTakeoffs([D1], T0); stampTakeoffs([D2], T0 + 60000);
    assert.strictEqual(D2.actualMs, T0);
    var D4 = { flightNo: "AC250", _climbOut: true, _climb: { alt: 500, vr: 2000 } };
    stampTakeoffs([D4], T0);
    assert.strictEqual(D4.actualMs, T0 - 15000);                          // 500ft at 2000fpm: lifted off 15s earlier
    markActual("h1", T0 + 5000); markActual("h1", T0 + 9000);
    var E1 = applyExact([{ hex: "h1", actualMs: T0 + 60000 }, { hex: "h1", _roll: {} }], function (r) { return !r._roll; });
    assert.strictEqual(E1[0].actualMs, T0 + 5000);                        // earliest exact moment wins over the refresh stamp
    assert.strictEqual(E1[1].actualMs, undefined);                        // still on the ground: no time yet
    assert.strictEqual(spokenCallsign("ACA119"), "AIR CANADA 119");
    assert.strictEqual(spokenCallsign("WJA1852"), "WESTJET 1852");
    assert.strictEqual(spokenCallsign("CGHAS"), "CGHAS");                  // registration: as transmitted
    assert.strictEqual(spokenCallsign("XYZ12"), "XYZ12");
    var D3 = { flightNo: "AC999", _climbOut: false };
    stampTakeoffs([D3], T0);
    assert.strictEqual(D3.actualMs, undefined);                           // first seen high: no stamp
    assert.strictEqual(liveState({ alt_baro: 1200, baro_rate: 2000, dst: 2 }, false).climbOut, true);

    var cl = { alt: 2275, vr: -768, t: 0, phase: "DESCEND" };
    assert.strictEqual(liveStatus(cl, 0), "DESCEND 2275FT");
    assert.strictEqual(liveStatus(cl, 10000), "DESCEND 2150FT");          // 2275 - 128 = 2147 -> 2150
    assert.strictEqual(liveStatus(cl, 600000), "DESCEND   0FT");          // never below 0; FT stays put
    assert.strictEqual(liveStatus({ alt: 75, vr: 0, t: 0, phase: "DESCEND" }, 0).length, liveStatus({ alt: 100, vr: 0, t: 0, phase: "DESCEND" }, 0).length);
    assert.strictEqual(liveStatus({ alt: 3000, vr: 1500, t: 0, phase: "ASCEND" }, 4000), "ASCEND 3100FT");

    // Stale route (ACA119 "YYZ->YYC") but YVR lists AC119 as an arrival: arrival.
    var stale = { a: { alt_baro: 2750, baro_rate: -768, dst: 11.6 }, cs: "ACA119", route: { iata: "AC119", origin: "YYZ", dest: "YYC" } };
    var rev = { a: { alt_baro: 4000, baro_rate: -900, dst: 12, hex: "4ca" }, cs: "RYR6MQ", route: { origin: "DUB", dest: "STN", iata: "FR6MQ" } };
    var rc = classify([rev], {}, {}, "DUB", 0);
    assert.strictEqual(rc.dep.length, 0); assert.strictEqual(rc.arr[0].place, "STN");   // descending into DUB: arrival from STN
    var rolled = Object.assign({}, rev, { a: { alt_baro: "ground", gs: 40, dst: 0.5, hex: "4ca" } });
    assert.strictEqual(classify([rolled], {}, {}, "DUB", 60000).arr[0].phase, "ARRIVED");   // still an arrival once down
    var outb = { a: { alt_baro: 4000, baro_rate: 1800, dst: 8, hex: "4cb" }, cs: "RYR1", route: { origin: "DUB", dest: "STN", iata: "FR1" } };
    assert.strictEqual(classify([outb], {}, {}, "DUB", 0).dep.length, 1);
    var cl = classify([stale], {}, { AC119: ["2026-12-11T20:40:00"] }, "YVR", T0 + 3600000);
    assert.strictEqual(cl.arr.length, 1); assert.strictEqual(cl.arr[0].alt, "2750FT"); assert.strictEqual(cl.arr[0].place, "");
    assert.strictEqual(classify([stale], {}, {}, "YVR", T0 + 3600000).arr.length, 0);              // not on YVR's lists: not ours
    assert.strictEqual(withAirline("3328", "WS"), "WS3328"); assert.strictEqual(withAirline("AC1", "AC"), "AC1");
    assert.strictEqual(codeOf({ iata: "3328" }, "WJA3328"), "WJA3328"); assert.strictEqual(codeOf({ iata: "AC1" }, "ACA1"), "AC1");
    var qx = { a: { alt_baro: 3500, baro_rate: -900, lat: 49.0, lon: -123.0, track: 330, hex: "qx1" }, cs: "QXE2262", route: { iata: "QX2262", origin: "RDM", dest: "SEA" } };
    assert.strictEqual(sameNumber("QX2262", { AS2262: true, AS262: true }), "AS2262");
    assert.strictEqual(sameNumber("QX2262", { AS12262: true }), "");
    assert.strictEqual(classify([qx], {}, { AS2262: ["1970-01-01T00:10:00"] }, "YVR", 0).arr[0].iata, "QX2262", "AS-numbered on YVR's list");
    assert.strictEqual(classify([qx], {}, {}, "YVR", 0).arr.length, 1, "unlisted, but descending toward YVR");
    assert.strictEqual(classify([Object.assign({}, qx, { a: Object.assign({}, qx.a, { track: 150 }) })], {}, {}, "YVR", 0).arr.length, 0, "heading away");
    assert.strictEqual(pathOf({ alt_baro: 3000, baro_rate: 1500, lat: 49.25, lon: -123.0, track: 90 }, { lat: 49.195, lon: -123.18 }), "dep");
    var both = classify([stale], { AC119: ["2026-12-11T21:30:00"] }, { AC119: ["2026-12-11T20:40:00"] }, "YVR", T0 + 3600000);   // through flight: the leg due now
    assert.strictEqual(both.arr.length, 1); assert.strictEqual(both.dep.length, 0);

    // Registration callsign + operator: pairs with that carrier's row nearest now.
    var early = [{ flightNo: "EI110", time: "14:00", city: "Boston", status: "ON TIME", dir: "dep", _sched: iso(20) }];
    mergeColumn([{ iata: "EI110", flightNo: "EI110", phase: "ASCEND", alt: "900FT", actualMs: NOW - 5 * 60000 }], early, 10, NOW);
    var gone = mergeColumn([], early, 10, NOW + 30 * 60000)[0];   // out of ADS-B range now
    assert.strictEqual(gone.status, "DEPARTED"); assert.strictEqual(gone.time, clockOf(NOW - 5 * 60000));
    assert.strictEqual(mergeColumn([], [Object.assign({}, early[0], { dir: "arr" })], 10, NOW)[0].status, "ON TIME");   // other column untouched
    var byCs = mergeColumn([{ iata: "FR58MR", flightNo: "FR58MR", cs: "RYR58MR", phase: "ASCEND", alt: "900FT" }],
      [{ flightNo: "FR7124", callSign: "RYR58MR", time: "16:05", city: "Stansted", status: "ON TIME", dir: "dep", _sched: iso(0) }], 10, NOW)[0];
    assert.strictEqual(byCs.flightNo, "FR7124"); assert.strictEqual(byCs.time, "16:05");
    var delayed = [-120, -110, -100, -90, -80, -70].map(function (m, i) { return { flightNo: "P" + i, status: "DEPARTED", _sched: iso(m) }; });
    delayed.splice(1, 0, { flightNo: "LATE", status: "DELAYED", _sched: iso(180) });   // listed in scheduled order, estimate far later
    delayed.push({ flightNo: "SOON", status: "ON TIME", _sched: iso(15) });
    var w = windowNow(delayed, 4, NOW).map(function (r) { return r.flightNo; });
    assert.deepStrictEqual(w, ["P4", "P5", "SOON", "LATE"], "a late estimate doesn't drag the window back: " + w);
    var pc = mergeColumn([{ iata: "", flightNo: "CGPCW", place: "", carrier: "8P", phase: "DESCEND", alt: "4300FT" }],
      [{ flightNo: "8P210", city: "Powell River", status: "ARRIVED", _sched: iso(-120) },
       { flightNo: "8P218", city: "Powell River", status: "DELAYED", _sched: iso(-7) },
       { flightNo: "AC100", city: "Toronto", status: "ON TIME", _sched: iso(-5) }], 10, NOW);
    var pcRow = pc.filter(function (r) { return r.flightNo === "8P218"; })[0];
    assert.strictEqual(pcRow.status, "DESCEND 4300FT");
    assert.ok(!pc.some(function (r) { return r.flightNo === "CGPCW"; }));
    assert.strictEqual(mergeColumn([{ iata: "", flightNo: "CGXYZ", place: "", carrier: "8P", phase: "DESCEND", alt: "1FT" }], [], 10, NOW).length, 0);

    // Live rows are never pushed off by earlier filler.
    var many = []; for (var q = 0; q < 12; q++) many.push({ flightNo: "Y" + q, status: "ON TIME", _sched: iso(-30 + q * 5) });
    many.push({ flightNo: "PR116", city: "Manila", status: "ON TIME", _sched: iso(90) });
    var mp = mergeColumn([{ iata: "PR116", flightNo: "PR116", place: "MNL", phase: "DESCEND", alt: "4400FT" }], many, 10, NOW);
    assert.strictEqual(mp.length, 10);
    assert.strictEqual(mp[9].flightNo, "PR116");                       // kept, sorted last by time
    assert.ok(mp.some(function (r) { return r.flightNo === "Y0"; }), "delayed filler is kept");
    assert.ok(!mp.some(function (r) { return r.flightNo === "Y11"; }), "filler farthest from now dropped first");

    // Vancouver clock: 01:12 UTC on Dec 12 is 18:12 Dec 11 at UTC-7, whatever the host zone.
    var van = new Date(Date.UTC(2026, 11, 12, 1, 12) - 420 * 60000);
    assert.strictEqual(van.getUTCHours() + ":" + van.getUTCMinutes(), "18:12");
    assert.deepStrictEqual(dayWindow(van.getTime()), { start: "2026-12-11T00:00:00", end: "2026-12-12T00:00:00" });
    var cargo = toShip({ mmsi: 1, position: { lat: 49.3, lon: -123.2, sog: 7.2, cog: 255, heading: 100, nav_status: 1, ts: "2026-12-12T20:00:00Z" },
                         static: { name: "DAIWAN ELEGANCE ", type: 70, length: 174 } });
    assert.strictEqual(cargo.kind, "cargo"); assert.strictEqual(cargo.heading, 100); assert.strictEqual(cargo.name, "DAIWAN ELEGANCE");
    var pos = function (ns) { return { lat: 49, lon: -123, heading: 511, cog: 40, nav_status: ns }; };
    pos = function (ns) { return { lat: 49, lon: -123, heading: 511, cog: 40, nav_status: ns, sog: 15 }; };
    assert.strictEqual(toShip({ mmsi: 2, position: pos(0), static: { name: "SPIRIT OF BC", type: 60, length: 167 } }).heading, 40, "511 = no heading: use course");
    assert.strictEqual(shipKind(60, 167, "SPIRIT OF BC", 0, 18), "ferry");
    assert.strictEqual(shipKind(60, 16, "SALISH SEA", 0, 10), null, "small 'Salish' boat isn't a ferry");
    assert.strictEqual(shipKind(60, 171, "ISABELLE X", 0, 12), "cruise");
    assert.strictEqual(shipKind(80, 250, "TORM GAURI", 5, 0), null, "moored: dropped");
    assert.strictEqual(shipKind(80, 250, "COPENHAGEN STAR", 0, 13.5), "tanker");
    assert.strictEqual(shipKind(80, 113, "SEASPAN LIONS", 0, 9), null, "small tanker dropped");
    assert.strictEqual(shipKind(31, 95, "TUG", 0, 8), null);
    assert.strictEqual(shipKind(60, 167, "SPIRIT OF BC", 5, 0), null, "docked ferry hidden");
    assert.strictEqual(shipKind(70, 229, "HEBEI QINHUANGDAO", 1, 0.3), null, "anchored, swinging: hidden");
    assert.strictEqual(toShip({ mmsi: 5, position: pos(0) }), null, "no static yet: unknown, dropped");
    var M = 60000, ga = [{ t: 0, alt: 2400, vr: -700, dst: 7 }, { t: M, alt: 900, vr: -700, dst: 3 }, { t: 2 * M, alt: 1800, vr: 1500, dst: 2 }];
    assert.strictEqual(manoeuvre(ga, 2 * M), "GO AROUND");
    assert.strictEqual(manoeuvre(ga.slice(0, 2), M), null, "still descending");
    assert.strictEqual(manoeuvre([{ t: 0, alt: 900, vr: -700, dst: 30 }, { t: M, alt: 1800, vr: 1500, dst: 30 }], M), null, "low but far: not an approach");
    var hold = [0, 1, 2, 3, 4, 5, 6, 7].map(function (i) { return { t: i * M, alt: 8000, vr: 0, dst: 25, lat: 49.4 + 0.05 * (i % 2), lon: -122.6 + 0.08 * (i % 4 > 1 ? 1 : 0) }; });
    assert.strictEqual(manoeuvre(hold, 7 * M), "HOLDING");
    assert.strictEqual(manoeuvre(hold.slice(0, 5), 4 * M), null, "too short to tell");
    var cruise = hold.map(function (f, i) { return Object.assign({}, f, { lon: -122.6 + 0.07 * i }); });   // 4nm a minute, straight on
    assert.strictEqual(manoeuvre(cruise, 7 * M), null);
    assert.strictEqual(liveStatus({ phase: "GO AROUND", alt: 1800, vr: 1500, t: 0 }, 0), "GO AROUND");
    addTrail("t1", 49, -123, 0); addTrail("t1", 49, -123.01, 1); addTrail("t1", 49, -123.05, 2); addTrail("t1", 49.1, -123.05, 3);
    assert.deepStrictEqual(trails.t1.pts, [[49, -123], [49, -123.05], [49.1, -123.05]], "a point per 1.5nm");
    pruneTrails(TRAIL_MS + 10); assert.ok(!trails.t1, "dropped once quiet");
    var yvr = { lat: 49.19, lon: -123.18 };
    assert.strictEqual(inArea({ lat: 49.2, lon: -123.2 }, 40, yvr), true, "local view: shared area");
    assert.strictEqual(inArea({ lat: 49.2, lon: -123.2 }, 170, yvr), false, "region view outgrows it");
    assert.strictEqual(inArea({ lat: 52.1, lon: -3 }, 40, yvr), false, "far away");
    // Audit repros (Dublin, YYZ): overflights, another airline's number, first come first served, one number on two planes.
    var DUB = "2026-12-11T", over = function (cs, iata, o, d, alt) { return { a: { alt_baro: alt, baro_rate: 0, dst: 30, hex: cs }, cs: cs, route: { iata: iata, origin: o, dest: d } }; };
    var t0 = naiveMs(DUB + "05:47:00");
    assert.strictEqual(classify([over("DAL256", "DL256", "BOS", "AMS", 39000)], {}, { FR256: [DUB + "08:05:00"] }, "DUB", t0).arr.length, 0, "DAL256 overflight isn't FR256");
    assert.strictEqual(classify([over("TOM143", "BY143", "VRA", "MAN", 37000)], {}, { FR143: [DUB + "05:50:00"] }, "DUB", t0).arr.length, 0, "cruising over: not an arrival");
    assert.strictEqual(classify([over("DAL10", "DL10", "MSP", "LHR", 36000)], { DL10: [DUB + "05:40:00"] }, {}, "DUB", t0).dep.length, 0, "DAL10 overflight isn't a departure");
    assert.strictEqual(classify([over("ACA9", "AC9", "YYZ", "YYC", 9000)], {}, { AC9: [DUB + "09:30:00"] }, "DUB", t0).arr.length, 0, "listed, but hours away");
    var lowArr = over("ACA9", "AC9", "YYZ", "YYC", 9000);
    assert.strictEqual(classify([lowArr], {}, { AC9: [DUB + "06:00:00"] }, "DUB", t0).arr[0].hint, "AC9", "listed and due: stale route, still ours");
    var yyz = [{ flightNo: "AC118", code: "YUL", status: "ON TIME", dir: "dep", callSign: "ACA118", _sched: iso(0) },
               { flightNo: "AC120", code: "YUL", status: "ON TIME", dir: "dep", callSign: "ACA120", _sched: iso(20) }];
    var fc = mergeColumn([{ iata: "5X999", flightNo: "5X999", cs: "UPS999", place: "YUL", phase: "ASCEND", alt: "3000FT", hex: "c1" },
                          { iata: "AC118", flightNo: "AC118", cs: "ACA118", place: "YUL", phase: "ASCEND", alt: "2000FT", hex: "c2" }], yyz, 10, NOW);
    var byHex = {}; fc.forEach(function (r) { if (r._hex) byHex[r._hex] = r.flightNo; });
    assert.deepStrictEqual(byHex, { c1: "5X999", c2: "AC118" }, "the cargo plane takes nobody's flight");
    assert.strictEqual(fc.filter(function (r) { return r.flightNo === "AC120"; })[0]._live, false, "AC120 stays a schedule row");
    var ws = mergeColumn([{ iata: "UA1123", flightNo: "UA1123", cs: "UAL1123", place: "ANC", phase: "DESCEND", alt: "5000FT", hex: "u1" }],
                         [{ flightNo: "WS1123", code: "YYC", status: "ON TIME", dir: "arr", _sched: iso(10) }], 10, NOW);
    assert.strictEqual(ws.filter(function (r) { return r._hex === "u1"; })[0].flightNo, "UA1123", "another airline's number doesn't take WS1123");
    var two = mergeColumn([{ iata: "AC8", flightNo: "AC8", cs: "ACA8", phase: "DESCEND", alt: "5000FT", hex: "p1" },
                           { iata: "AC8", flightNo: "AC8", cs: "ACA8X", phase: "DESCEND", alt: "9000FT", hex: "p2" }], [], 10, NOW);
    assert.deepStrictEqual(two.map(function (r) { return r.flightNo; }).sort(), ["AC8", "ACA8X"], "one number, two planes: the second keeps its callsign");
    var exactWins = mergeColumn([{ iata: "EI1MN", flightNo: "EI1MN", place: "BOS", phase: "ASCEND", alt: "3000FT", hex: "e1" },
                                 { iata: "EI126", flightNo: "EI126", place: "BOS", phase: "ASCEND", alt: "2000FT", hex: "e2" }],
                                [{ flightNo: "EI126", code: "BOS", status: "ON TIME", dir: "dep", _sched: iso(-5) }], 10, NOW);
    assert.strictEqual(exactWins.filter(function (r) { return r._hex === "e2"; })[0].flightNo, "EI126", "an exact number beats a route guess, whatever the order");
    var cx = mergeColumn([], [{ flightNo: "X9", status: "CANCELLED", _sched: iso(-40) }], 10, NOW)[0];
    assert.ok(cx.status === "CANCELLED" && !isLate({ flightNo: "X9", status: "CANCELLED", _sched: iso(-40) }, NOW), "cancelled is never late");
    var taxiIn = { a: { alt_baro: "ground", gs: 16, dst: 0.8, hex: "r1" }, cs: "ROU1815", route: { iata: "RV1815", origin: "YYZ", dest: "YQB" } };
    var yz = naiveMs("2026-12-18T01:27:00"), ti = classify([taxiIn], {}, { AC1815: ["2026-12-18T01:25:00"] }, "YYZ", yz);
    assert.ok(ti.dep.length === 0 && ti.arr[0].hint === "AC1815", "the next leg's route doesn't make a taxiing arrival a departure");
    assert.strictEqual(classify([taxiIn], { RV1815: ["2026-12-18T01:40:00"] }, { AC1815: ["2026-12-18T01:25:00"] }, "YYZ", yz).dep.length, 1, "listed both ways: the route stands");
    heldRows.YYZ = { dep: [{ flightNo: "AC1816", code: "YQB", _sched: iso(20) }], arr: [{ flightNo: "AC1815", code: "CUN", city: "Cancún", time: "01:25", _sched: iso(-3) }] };
    var ea = endsAt("YYZ", ["RV1815"], "ROU1815", heldRows, NOW);
    assert.ok(ea && ea.arr.at === "YYZ" && ea.arr.flightNo === "AC1815" && ea.dep.at === "CUN", "taxiing in at YYZ: the Cancún arrival, not adsbdb's next leg");
    assert.strictEqual(endsAt("YYZ", ["DL5066"], "", heldRows, NOW), null, "not this airport's flight: nothing");
    delete heldRows.YYZ;
    var gf = { a: { alt_baro: 19375, baro_rate: 2200, dst: 40, lat: 1.7, lon: 103.6, track: 320, hex: "gf" }, cs: "GFA165", route: { iata: "GF165", origin: "BAH", dest: "SIN" } };
    var sinAp = active; active = { iata: "SIN", lat: 1.35, lon: 103.99 };
    var gc = classify([gf], {}, { GF165: [iso(-110)] }, "SIN", NOW); active = sinAp;
    active = { iata: "SIN", lat: 1.35, lon: 103.99 };
    var lvl = classify([Object.assign({}, gf, { a: Object.assign({}, gf.a, { baro_rate: 0, alt_baro: 22000, dst: 45, hex: "gf2" }) })], {}, { GF165: [iso(-110)] }, "SIN", NOW);
    var dw = classify([{ a: { alt_baro: 4000, baro_rate: 0, dst: 12, lat: 1.45, lon: 104.1, track: 40, hex: "dw" }, cs: "SIA1", route: { iata: "SQ1", origin: "SFO", dest: "SIN" } }], {}, {}, "SIN", NOW);
    active = sinAp;
    assert.ok(lvl.dep.some(function (r) { return r.hex === "gf2"; }), "level at 22,000 ft heading away: leaving");
    assert.ok(dw.arr.some(function (r) { return r.hex === "dw"; }), "a downwind leg at 4,000 ft is still an arrival");
    var mine = function (l) { return l.filter(function (r) { return r.hex === "gf"; }).length; };
    assert.ok(mine(gc.arr) === 0 && mine(gc.dep) === 1, "climbing away from SIN: not the arrival it landed as");
    assert.strictEqual(mergeColumn([{ iata: "GF165", flightNo: "GF165", phase: "DESCEND", alt: "9000FT", hex: "g2" }], [{ flightNo: "GF165", status: "ARRIVED", dir: "arr", _sched: iso(-110) }], 10, NOW)
      .filter(function (r) { return r._hex === "g2"; })[0].time, clockOf(NOW), "an airborne plane doesn't take a row that already landed");
    var hub = []; for (var hb = 0; hb < 24; hb++) hub.push({ flightNo: "H" + hb, status: "ON TIME", _sched: iso(-8 + hb * 2) });
    assert.ok(pagesOf([], hub, 10, NOW).length > 1, "a 10-row page covering under half an hour: paged");
    var taxi = function (no, hex) { return { iata: no, flightNo: no, phase: "DEPARTING", alt: " 9KT", _roll: { gs: 9, phase: "DEPARTING" }, hex: hex }; };
    assert.strictEqual(mergeColumn([taxi("AC1048", "t1")], [{ flightNo: "AC1048", time: "09:24", status: "DEPARTED", dir: "dep", _sched: iso(-20) }], 10, NOW)
      .filter(function (r) { return r._hex === "t1"; })[0].time, "09:24", "off the gate 20 min ago, still taxiing: its row");
    assert.strictEqual(mergeColumn([taxi("AC1048", "t2")], [{ flightNo: "AC1048", time: "05:00", status: "DEPARTED", dir: "dep", _sched: iso(-240) }], 10, NOW)
      .filter(function (r) { return r._hex === "t2"; })[0].time, clockOf(NOW), "a row that left hours ago isn't this taxi");
    assert.strictEqual(mergeColumn([taxi("QK840", "t3")], [{ flightNo: "AC8840", callSign: "ACA8840", time: "09:35", status: "BOARDING", dir: "dep", _sched: iso(-9) }], 10, NOW)
      .filter(function (r) { return r._hex === "t3"; })[0].flightNo, "AC8840", "Jazz QK840 is Air Canada's AC8840");
    var up = { iata: "", flightNo: "EI1TV", cs: "EIN1TV", dir: "dep", phase: "ASCEND", alt: "20000FT", hex: "u1", _climb: { alt: 20000, vr: 1500, gs: 400 } };
    var inb = { iata: "", flightNo: "EI1WM", cs: "EIN1WM", dir: "arr", phase: "DESCEND", alt: "9000FT", hex: "u2", dst: 40, _climb: { alt: 9000, vr: -1500, gs: 240 } };
    var guessed = mergeColumn([up, inb], [], 10, NOW);
    assert.deepStrictEqual(guessed.map(function (r) { return r.time; }), [clockOf(NOW - 10 * 60000), clockOf(NOW + 10 * 60000)], "no row: took off ~10 min ago, lands in ~10");
    var gc2 = mergeColumn([], [{ flightNo: "FR552", status: "GATE CLOSED", dir: "dep", _sched: iso(-50) }, { flightNo: "EI564", status: "GATE CLOSED", dir: "dep", _sched: iso(-35), _unknown: false },
      { flightNo: "EI137", status: "BOARDING", dir: "dep", _sched: iso(5) }], 10, NOW).map(function (r) { return r.status; });
    assert.deepStrictEqual(gc2, ["", "DELAYED", "BOARDING"], "GATE CLOSED 50 min on: blank unless ADS-B says it's still here");
    // Coded callsigns, adsbdb wrong (today's DUB): the plane out the way the row's other end lies takes it.
    var dubAp = active; active = { iata: "DUB", lat: 53.4213, lon: -6.2701 };
    portIdx = { MAN: [53.354, -2.275], IST: [41.275, 28.752], BCN: [41.297, 2.078], PFO: [34.718, 32.486], NCE: [43.658, 7.216], BIO: [43.301, -2.911] };
    var dubRows = [{ flightNo: "TK1978", code: "IST", city: "Istanbul", time: "16:35", status: "GATE CLOSED", dir: "dep", _sched: iso(-50) },
      { flightNo: "EI564", code: "BCN", city: "Barcelona", time: "16:45", status: "GATE CLOSED", dir: "dep", _sched: iso(-40) }];
    var thy = { iata: "TK2YX", flightNo: "TK2YX", cs: "THY2YX", dir: "dep", place: "BIO", phase: "ASCEND", alt: "27600FT", hex: "thy", lat: 53.411, lon: -3.594, dst: 96, _climb: { alt: 27600, vr: 768 } };
    var ein = { iata: "EI5TG", flightNo: "EI5TG", cs: "EIN5TG", dir: "dep", place: "NCE", phase: "ASCEND", alt: "28600FT", hex: "ein", lat: 52.223, lon: -5.248, dst: 78, _climb: { alt: 28600, vr: 832 } };
    var dm = mergeColumn([thy, ein], dubRows, 10, NOW, { ap: "DUB" });
    assert.deepStrictEqual(dm.filter(function (r) { return r._hex; }).map(function (r) { return r.flightNo + " " + r.time; }), ["TK1978 16:35", "EI564 16:45"], "heading the way of IST / BCN: those rows");
    var west = Object.assign({}, thy, { hex: "w", lat: 53.6, lon: -8.9, dst: 95 });
    assert.ok(mergeColumn([west], dubRows.slice(0, 1), 10, NOW, { ap: "DUB" })[0].flightNo !== "TK1978", "out west of Dublin: not the Istanbul flight");
    var listed = [Object.assign({}, dubRows[0], { callSign: "THY7AB" })];
    assert.ok(mergeColumn([thy], listed, 10, NOW, { ap: "DUB" }).every(function (r) { return r.flightNo !== "TK1978" || !r._hex; }), "a row with its own callsign isn't taken by direction");
    var thyA = { alt_baro: 27600, baro_rate: 768, lat: 53.411, lon: -3.594, track: 90, dst: 96, hex: "thy2" };
    var tc = classify([{ a: thyA, cs: "THY2YX", route: { iata: "TK2YX", origin: "IST", dest: "BIO" } }], {}, {}, "DUB", NOW, { dep: dubRows, arr: [] });
    assert.strictEqual(tc.dep.length && tc.dep[0].hint, "TK1978", "route says IST-BIO, flying east out of Dublin: placed by TK1978");
    var inbound = classify([{ a: Object.assign({}, thyA, { track: 270, baro_rate: -900, alt_baro: 16000, hex: "thy3" }), cs: "THY2YX", route: { iata: "TK2YX", origin: "IST", dest: "BIO" } }], {}, {}, "DUB", NOW, { dep: dubRows, arr: [] });
    assert.ok(inbound.dep.concat(inbound.arr).every(function (r) { return r.hex !== "thy3"; }), "heading in: not the departure");
    assert.ok(classify([{ a: Object.assign({}, thyA, { alt_baro: 37000, baro_rate: 0, hex: "thy4" }), cs: "THY2YX", route: { iata: "TK2YX", origin: "IST", dest: "BIO" } }], {}, {}, "DUB", NOW, { dep: dubRows, arr: [] }).dep
      .every(function (r) { return r.hex !== "thy4"; }), "cruising over: not ours");
    portIdx = null; active = dubAp;
    var calm = hub.filter(function (r, k) { return k % 3 === 0; });
    assert.strictEqual(pagesOf([], calm, 10, NOW).length, 1);
    assert.ok(pagesOf([], hub, 10, NOW, true).length > 1 && pagesOf([], hub.slice(0, 15), 10, NOW, true).length > 1, "paged a moment ago: stays paged");
    // Position decides what a found callsign means.
    var here = { lat: 53.42, lon: -6.27 }, due = [{ flightNo: "EI1", callSign: "EIN1", status: "ON TIME", _sched: iso(-30) }];
    var at = function (lat, lon, alt) { return { EIN1: { lat: lat, lon: lon, alt_baro: alt } }; };
    assert.strictEqual(checkLate(due, at(53.421, -6.27, "ground"), false, NOW, here)[0]._unknown, false, "parked here: still here, late");
    assert.strictEqual(checkLate(due, at(53.6, -6.0, 12000), false, NOW, here)[0].status, "DEPARTED", "climbing away: departed");
    assert.strictEqual(checkLate(due, at(40.6, -73.8, 35000), false, NOW, here)[0].status, "ON TIME", "over the Atlantic 30 min after its time: another leg");
    assert.strictEqual(checkLate(due, at(53.421, -6.27, "ground"), true, NOW, here)[0].status, "ARRIVED", "an arrival down here");
    var away = { EIN1: { lat: 52, lon: -9, alt_baro: 30000, track: 250 } }, toward = { EIN1: { lat: 52, lon: -9, alt_baro: 30000, track: 60 } };
    assert.strictEqual(checkLate(due, away, true, NOW, here)[0]._unknown, undefined, "flying away from us: its next leg, says nothing");
    assert.strictEqual(checkLate(due, toward, true, NOW, here)[0]._unknown, false, "inbound: still to come, late");
    var tdep = { a: { alt_baro: 6000, baro_rate: -900, dst: 15, hex: "tt" }, cs: "RYR9", route: { iata: "FR9", origin: "STN", dest: "BCN" } };
    var turnedArr = classify([tdep], { FR9: [DUB + "05:40:00"] }, {}, "DUB", t0).arr[0];
    assert.ok(turnedArr && turnedArr.hint === "", "a turned plane is an arrival, without the departure's number");
    var inbound = checkLate(due, at(51.47, -0.45, "ground"), true, NOW, here)[0];
    assert.ok(inbound.status === "ON TIME" && inbound._unknown === false, "an arrival still at its origin: late, with evidence");
    // Departed memory is per airport and direction: a switch, or a through flight's other leg, doesn't inherit it.
    var leg = [{ flightNo: "WN1234", time: "10:00", status: "ON TIME", dir: "dep", _sched: iso(10) }];
    mergeColumn([{ iata: "WN1234", flightNo: "WN1234", phase: "ASCEND", alt: "900FT", actualMs: NOW - 60000 }], leg, 10, NOW, { ap: "AAA" });
    assert.strictEqual(mergeColumn([], leg, 10, NOW + 20 * 60000, { ap: "AAA" })[0].status, "DEPARTED");
    assert.strictEqual(mergeColumn([], [Object.assign({}, leg[0], { _sched: iso(30) })], 10, NOW + 20 * 60000, { ap: "BBB" })[0].status, "ON TIME", "another airport's WN1234");
    console.log("api.js self-check passed");
  }
})();
