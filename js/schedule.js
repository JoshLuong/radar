// Flight schedules for airports other than YVR, from AeroDataBox (RapidAPI,
// the user's free key: 400 units/month, hard cap). One call returns both
// directions over at most 12h, so a refresh is 1 call (2 units) covering [now-2h, now+10h].
// Results are cached per airport in localStorage and reused for FRESH_MS;
// calls are counted per month and stop at CAP so the hard limit is never hit.
// Rows come out in the same shape as api.js normalizeYvr, so the board merges
// them with live ADS-B exactly as it does YVR's.
// Exposes window.FlightSchedule.{get, usage}.
(function () {
  "use strict";

  // apiBase (web/config.js): the web build goes through proxy.js; localhost dev through dev-proxy.js; the TV calls the API itself.
  var apiBase = typeof window !== "undefined" && window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.apiBase != null ? window.FLIGHT_CONFIG.apiBase
    : typeof location !== "undefined" && location.hostname === "localhost" ? "http://localhost:3002" : null;
  function proxy(route, direct) { return apiBase != null ? apiBase + route : direct; }
  var HOST = "aerodatabox.p.rapidapi.com";
  var BASE = proxy("/adb", "https://" + HOST);
  // The TV asks the web app's shared copy first (one cache and budget for every device), and AeroDataBox itself only if that can't be reached.
  var SHARED = typeof window !== "undefined" && apiBase == null ? ((window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.sharedBase) || "https://radar-watch.netlify.app") : null;
  // onDirect: counts the call against the TV's own key, only when it is really made. The shared site answering about
  // AeroDataBox (x-adb-cache set: stale copy, budget, upstream failure) is an answer; only an unreachable site or a crash goes direct.
  function adbGet(path, key, f, onDirect, shared) {
    shared = shared !== undefined ? shared : SHARED;
    var direct = function () { if (onDirect && !onDirect()) return Promise.reject("budget"); return f(BASE + path, { headers: { "x-rapidapi-key": key, "x-rapidapi-host": HOST } }); };
    if (!shared) return direct();
    var answered = function (r) { return r.headers && r.headers.get && r.headers.get("x-adb-cache"); };
    return f(shared + "/adb" + path, { headers: { "x-radar": "tv" } }).then(function (r) { return r.status === 403 || (r.status >= 500 && !answered(r)) ? direct() : r; }, direct);
  }
  var FRESH_MS = 8 * 3600000,   // refetch before the 10h-ahead window runs out; live ADS-B covers in between
      BACK_MS = 2 * 3600000, AHEAD_MS = 10 * 3600000,
      RETRY_MS = 15 * 60000,
      LEFT_MS = 3 * 3600000;   // a copy with less of its window still ahead than this is refetched, whatever its age   // after any ask (an old shared copy, a failure): not again for this long
  // 2 units/call (confirmed from the rate-limit headers): 180 calls = 360 of the 400 units, leaving slack
  var CAP = 180, CALLS = 1;
  var DELAY_MS = 15 * 60000;

  // "2026-12-13 23:55-07:00" -> {naive: "2026-12-13T23:55:00", offsetMin: -420}
  function parseLocal(s) {
    var m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)(?::\d\d)?([+-])(\d\d):?(\d\d)$/.exec(s || "");
    if (!m) return null;
    return { naive: m[1] + "T" + m[2] + ":00", offsetMin: (m[3] === "-" ? -1 : 1) * (Number(m[4]) * 60 + Number(m[5])) };
  }
  function naiveMs(s) { return new Date(s + "Z").getTime(); }
  function hhmm(naive) { return naive ? naive.slice(11, 16) : ""; }
  function fmt(localMs) { return new Date(localMs).toISOString().slice(0, 16); }   // local-scale ms -> "YYYY-MM-DDTHH:mm"

  // AeroDataBox status -> board status ("" = ON TIME or DELAYED, from the revised time).
  var STATUS = {
    Expected: "", Unknown: "", EnRoute: "", CheckIn: "", Boarding: "BOARDING", GateClosed: "GATE CLOSED",
    Departed: "DEPARTED", Approaching: "", Arrived: "ARRIVED", Delayed: "DELAYED",
    Canceled: "CANCELLED", CanceledUncertain: "CANCELLED", Diverted: "DIVERTED"
  };

  // One AeroDataBox flight -> board row. `movement` is this airport's side;
  // movement.airport is the other end. The TIME column (and sort) shows the
  // revised time when there is one, and once departed/arrived the actual (runway) time.
  function normalizeAdb(f, dir) {
    var m = f.movement || {}, other = m.airport || {};
    var sch = parseLocal(m.scheduledTime && m.scheduledTime.local);
    var rev = parseLocal(m.revisedTime && m.revisedTime.local);
    var run = parseLocal(m.runwayTime && m.runwayTime.local);
    var st = STATUS[f.status] != null ? STATUS[f.status] : "";
    var done = st === "DEPARTED" || st === "ARRIVED";
    var shown = (done && run) || rev || sch;
    if (!st) st = sch && rev && naiveMs(rev.naive) - naiveMs(sch.naive) >= DELAY_MS ? "DELAYED" : "ON TIME";
    return {
      time: hhmm(shown && shown.naive),
      estimated: !done && rev && sch && rev.naive !== sch.naive ? hhmm(rev.naive) : "",
      flightNo: (f.number || "").replace(/\s+/g, ""),
      callSign: (f.callSign || "").replace(/\s+/g, "").toUpperCase(),   // matches live ADS-B when the radio callsign isn't the flight number (RYR58MR)
      carrier: (f.airline && f.airline.iata) || "",
      city: other.name || "",
      code: other.iata || "",
      gate: m.gate || "",
      status: st,
      dir: dir,
      _sched: (shown && shown.naive) || ""
    };
  }
  function rowsOf(list, dir) {
    var seen = {};   // AeroDataBox lists some flights twice (AC8721); the same number at the same time is one flight
    return (list || []).filter(function (f) { return f.codeshareStatus !== "IsCodeshared" && !f.isCargo; })
      .map(function (f) { return normalizeAdb(f, dir); })
      .filter(function (r) { var k = r.flightNo + "|" + r._sched; if (!r.flightNo || !r._sched || seen[k]) return false; return (seen[k] = true); })
      .sort(function (a, b) { return a._sched < b._sched ? -1 : a._sched > b._sched ? 1 : 0; });
  }
  function offsetOf(lists) {
    for (var i = 0; i < lists.length; i++) for (var j = 0; j < (lists[i] || []).length; j++) {
      var t = lists[i][j].movement && lists[i][j].movement.scheduledTime, p = t && parseLocal(t.local);
      if (p) return p.offsetMin;
    }
    return null;
  }
  function guessOffset(lon) { return Math.round(lon / 15) * 60; }

  // Monthly call counter; false (and no change) if `n` more would pass CAP.
  // Also stops when the account itself (per RapidAPI's last headers, until its
  // reset) is down to UNITS_FLOOR: it counts usage from outside the app too.
  var UNITS_PER_CALL = 2, UNITS_FLOOR = 20;
  // The first key with credit left (a backup key takes over when the main one runs out); -1, and the limit message, when none.
  function pick(st, nowUtc, keys, quiet) {   // quiet: the shared copy is still worth asking, so no limit message
    if (!keys.some(Boolean)) return -1;
    for (var i = 0; i < keys.length; i++) if (keys[i] && spend(st, CALLS, nowUtc, i, true, true)) return i;
    if (!quiet) capped(); return -1;
  }
  function keysOf(deps) { var c = (typeof window !== "undefined" && window.FLIGHT_CONFIG) || {}; return deps.key != null ? [deps.key] : [c.adbKey || "", c.adbKey2 || "", c.adbKey3 || ""]; }
  function capped() { if (typeof window !== "undefined" && window.FlightErrors) window.FlightErrors.show("AERODATABOX  \u00b7  MONTHLY LIMIT REACHED"); return false; }
  var viaServer = apiBase === "";   // the web build's own proxy.js keeps the budget; dev-proxy.js (localhost) forwards our key, so that is counted
  // i: which key (0 the main one, 1 and 2 the backups), each with its own count and RapidAPI balance.
  function spend(st, n, nowUtc, i, quiet, peek) {
    if (!st || viaServer) return true;
    var sfx = i ? "-" + i : "", out = quiet ? function () { return false; } : capped;
    var k = "adb:" + new Date(nowUtc).toISOString().slice(0, 7) + sfx, used = Number(st.getItem(k)) || 0;
    if (used + n > CAP) return out();
    var lim = null; try { lim = JSON.parse(st.getItem("adb:limits" + (i ? i + 1 : ""))); } catch (e) {}
    var left = lim && Number(lim["x-ratelimit-api-units-remaining"]);
    if (lim && lim._resetAt > nowUtc && left - n * UNITS_PER_CALL < UNITS_FLOOR) return out();
    if (!peek) st.setItem(k, String(used + n));
    return true;
  }
  // A record past its window (out of credit, or offline for a while): the same
  // flights at the same time of day, moved to the nearest day to now and marked
  // SCHEDULED. Most schedules repeat daily; live ADS-B still updates the movers.
  // shortcut: assumes a daily schedule (weekly-only flights may show on the wrong day).
  var DAY_MS = 86400000;
  function historical(rec, nowUtc) {
    var off = rec.offsetMin || 0, localNow = nowUtc + off * 60000;
    function project(rows) {
      var seen = {};
      return (rows || []).map(function (r) {
        var t = naiveMs(r._sched), tod = ((t % DAY_MS) + DAY_MS) % DAY_MS, base = Math.floor(localNow / DAY_MS) * DAY_MS;
        var best = [base - DAY_MS, base, base + DAY_MS].map(function (d) { return d + tod; })
          .sort(function (a, b) { return Math.abs(a - localNow) - Math.abs(b - localNow); })[0];
        var iso = new Date(best).toISOString().slice(0, 19);
        return Object.assign({}, r, { time: iso.slice(11, 16), estimated: "", status: "SCHEDULED", _sched: iso });
      }).filter(function (r) { if (seen[r.flightNo]) return false; seen[r.flightNo] = true; return true; })
        .sort(function (a, b) { return a._sched < b._sched ? -1 : a._sched > b._sched ? 1 : 0; });
    }
    return { fetchedAt: rec.fetchedAt, offsetMin: rec.offsetMin, historical: true, dep: project(rec.dep), arr: project(rec.arr) };
  }
  // The stale record as a stand-in: as-is while its window still covers now, else historical.
  function standIn(rec, nowUtc) { return !rec ? null : nowUtc - rec.fetchedAt < AHEAD_MS ? rec : historical(rec, nowUtc); }
  function readRec(st, iata) { try { return JSON.parse(st.getItem("sched:" + iata)); } catch (e) { return null; } }

  // -> Promise<{fetchedAt, offsetMin, dep: [row], arr: [row]} | null>. Fresh
  // cache: no call. Over budget, no key or a failed fetch: the stale cache
  // (or null, and the board runs on live data alone).
  var inflight = {}, triedAt = {}, held = {}, COV_MS = 7 * 86400000, covSet = null;
  // The airports AeroDataBox keeps schedules for, {ICAO: 1} (a free call, kept a week here and by proxy.js); null until known.
  function coverage(st, nowUtc, keys, f) {
    var key = keys.filter(Boolean)[0], rec = null;
    var setOf = function (items) { var o = {}; items.forEach(function (c) { o[c] = 1; }); return o; };
    if (!key) return Promise.resolve(covSet);
    try { rec = st && JSON.parse(st.getItem("adb:covered")); } catch (e) {}
    if (rec && nowUtc - rec.at < COV_MS) return Promise.resolve(covSet = covSet || setOf(rec.items));
    return adbGet("/health/services/feeds/FlightSchedules/airports", key, f).then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); }).then(function (j) {
      var items = (j && j.items) || [];
      if (!items.length) return covSet;
      if (st) { try { st.setItem("adb:covered", JSON.stringify({ at: nowUtc, items: items })); } catch (e) {} }
      return (covSet = setOf(items));
    }).catch(function () { return covSet; });
  }
  // Unknown airport, or can't tell yet: true.
  function covered(ap, st, nowUtc, keys, f) {
    if (!ap.icao) return Promise.resolve(true);
    return coverage(st, nowUtc, keys, f).then(function (set) { return !set || !!set[ap.icao]; });
  }
  function hasSchedule(icao) { return !icao || !covSet || !!covSet[icao]; }   // the map and the airport search offer only these
  // Refetch only when the copy runs short: under LEFT_MS of its window and under FULL flights still ahead either way,
  // or under MIN_LEFT_MS left whatever the count, or older than MAX_AGE_MS (delays, gates, cancellations). Same rule as proxy.js.
  var MAX_AGE_MS = 12 * 3600000, MIN_LEFT_MS = 3600000, FULL = 30;
  function aheadOf(rows, nowUtc, off) { return (rows || []).filter(function (r) { return r._sched && !/^CANCEL/.test(r.status) && naiveMs(r._sched) - off * 60000 > nowUtc; }).length; }
  function due(rec, nowUtc) {
    var age = nowUtc - rec.fetchedAt, left = rec.fetchedAt + AHEAD_MS - nowUtc, off = rec.offsetMin || 0;
    if (age >= MAX_AGE_MS || left < MIN_LEFT_MS) return true;
    return left < LEFT_MS && Math.min(aheadOf(rec.dep, nowUtc, off), aheadOf(rec.arr, nowUtc, off)) < FULL;
  }
  function get(ap, deps) {
    deps = deps || {};
    var st = deps.storage !== undefined ? deps.storage : store();
    var nowUtc = deps.now != null ? deps.now : Date.now();
    var keys = keysOf(deps), rec = st ? readRec(st, ap.iata) : null;
    if (rec && !due(rec, nowUtc)) return Promise.resolve(rec);
    if (inflight[ap.iata]) return inflight[ap.iata];
    if (nowUtc - (triedAt[ap.iata] || 0) < RETRY_MS) return Promise.resolve(standIn(rec || held[ap.iata] || null, nowUtc));
    triedAt[ap.iata] = nowUtc;
    var f = deps.fetch || fetch, shared = deps.shared !== undefined ? deps.shared : SHARED;
    var p = covered(ap, st, nowUtc, keys, f).then(function (ok) {   // an airport with no schedule feed would cost 2 units for nothing
    var ki = ok ? pick(st, nowUtc, keys, !!shared) : -1;
    if (!ok || (ki < 0 && !shared)) return standIn(rec, nowUtc);   // own keys spent: the shared copy costs this device nothing
    var off = rec && rec.offsetMin != null ? rec.offsetMin : guessOffset(ap.lon), localNow = nowUtc + off * 60000;
    var from = fmt(localNow - BACK_MS), to = fmt(localNow + AHEAD_MS);
    var path = "/flights/airports/iata/" + ap.iata + "/" + from + "/" + to +   // no direction: both in one response
      "?withLeg=false&withCancelled=true&withCodeshared=true&withCargo=false&withPrivate=false&withLocation=false";
    var at = nowUtc;   // behind proxy.js: when the shared copy was fetched, possibly hours ago
    return adbGet(path, keys[ki], f, function () { return ki >= 0 && spend(st, CALLS, nowUtc, ki); }, shared).then(function (r) {
      logLimits(r, st, ki); at = cachedAt(r, nowUtc);
      return r.ok ? r.json() : Promise.reject(r.status);
    }).then(function (res) {
      var dep = res.departures || [], arr = res.arrivals || [], o = offsetOf([dep, arr]);
      var out = { fetchedAt: at, offsetMin: o != null ? o : off, dep: rowsOf(dep, "dep"), arr: rowsOf(arr, "arr") };
      if (st) { try { st.setItem("sched:" + ap.iata, JSON.stringify(out)); } catch (e) {} }
      held[ap.iata] = out;   // in memory too: a full localStorage mustn't leave the throttle with nothing to show
      return standIn(out, nowUtc);   // a shared copy past its window is yesterday's: as a stand-in, not as today's
    });
    }).catch(function (e) { console.warn("AeroDataBox " + ap.iata + " failed:", e); return standIn(rec, nowUtc); })
      .then(function (v) { delete inflight[ap.iata]; return v; });
    inflight[ap.iata] = p;
    return p;
  }
  // One flight's two ends, for the tracker when the cached schedules lack its
  // departure or arrival: AeroDataBox Flight Status by callsign (TIER 2, 2 units,
  // same budget). Each end goes into that airport's cached schedule if we hold one,
  // and the answer is kept as flt:CALLSIGN for FRESH_MS.
  // -> Promise<{dep: row, arr: row} | null>; rows as normalizeAdb (+ at: that end's IATA).
  var PHASE_DEP = { Arrived: "Departed", Approaching: "Departed", EnRoute: "Departed", Diverted: "Departed" };
  var PHASE_ARR = { Departed: "EnRoute", CheckIn: "Expected", Boarding: "Expected", GateClosed: "Expected" };
  function posOf(ap) { var l = ap && ap.location; return l && l.lat != null ? { lat: l.lat, lon: l.lon } : null; }
  function utcOf(m) {   // best-known time of a movement, as real ms
    var p = parseLocal((m.runwayTime || m.revisedTime || m.scheduledTime || {}).local);
    return p ? naiveMs(p.naive) - p.offsetMin * 60000 : null;
  }
  // The leg under way now (departed, not yet landed, with some slack), else the one departing nearest now.
  var LEG_EARLY_MS = 30 * 60000, LEG_LATE_MS = 60 * 60000;
  function legNow(legs, now) {
    var on = legs.filter(function (l) { return l.dep.utc != null && l.arr.utc != null && l.dep.utc - LEG_EARLY_MS <= now && now <= l.arr.utc + LEG_LATE_MS; })[0];
    if (on) return on;
    var off = function (l) { return Math.abs((l.dep.utc != null ? l.dep.utc : naiveMs(l.dep._sched || l.arr._sched)) - now); };
    return legs.sort(function (x, y) { return off(x) - off(y); })[0] || null;
  }
  function legRows(f) {
    var d = f.departure || {}, a = f.arrival || {}, base = { number: f.number, callSign: f.callSign, airline: f.airline, codeshareStatus: f.codeshareStatus };
    var dep = normalizeAdb(Object.assign({}, base, { status: PHASE_DEP[f.status] || f.status, movement: Object.assign({}, d, { airport: a.airport }) }), "dep");
    var arr = normalizeAdb(Object.assign({}, base, { status: PHASE_ARR[f.status] || f.status, movement: Object.assign({}, a, { airport: d.airport }) }), "arr");
    dep.at = (d.airport && d.airport.iata) || ""; arr.at = (a.airport && a.airport.iata) || "";
    dep.pos = posOf(d.airport); arr.pos = posOf(a.airport); dep.utc = utcOf(d); arr.utc = utcOf(a);   // the tracker's line and leg choice
    return { dep: dep, arr: arr };
  }
  function upsert(st, iata, side, row) {
    var rec = iata && readRec(st, iata);
    if (!rec || !row._sched) return;
    var rows = (rec[side] || []).filter(function (r) { return r.flightNo !== row.flightNo; });
    var clean = Object.assign({}, row); delete clean.at;
    rows.push(clean);
    rec[side] = rows.sort(function (x, y) { return x._sched < y._sched ? -1 : x._sched > y._sched ? 1 : 0; });
    try { st.setItem("sched:" + iata, JSON.stringify(rec)); } catch (e) {}
  }
  // searchBy: "callsign" (the tracker's times) or "number" (finding a flight whose callsign it can't guess).
  function flightLegs(cs, origin, deps, searchBy) {
    searchBy = searchBy || "callsign";
    deps = deps || {};
    var st = deps.storage !== undefined ? deps.storage : store();
    var nowUtc = deps.now != null ? deps.now : Date.now();
    var keys = keysOf(deps), ck = "flt:" + cs, hit = null;   // a number and a callsign never collide (AC8151 vs JZA8151)
    try { hit = st && JSON.parse(st.getItem(ck)); } catch (e) {}
    if (hit && nowUtc - hit.at < FRESH_MS) return Promise.resolve(hit.legs);
    var shared = deps.shared !== undefined ? deps.shared : SHARED;
    var ki = cs ? pick(st, nowUtc, keys, !!shared) : -1;
    if (!cs || (ki < 0 && !shared)) return Promise.resolve(null);
    var f = deps.fetch || fetch;
    var at = nowUtc;
    return adbGet("/flights/" + searchBy + "/" + encodeURIComponent(cs) + "?withAircraftImage=false&withLocation=false&withFlightPlan=false", keys[ki], f, function () { return ki >= 0 && spend(st, CALLS, nowUtc, ki); }, shared).then(function (r) {
      logLimits(r, st, ki); at = cachedAt(r, nowUtc);
      return r.ok ? r.json() : Promise.reject(r.status);
    }).then(function (list) {
      list = Array.isArray(list) ? list : [list];
      var legs = list.map(legRows).filter(function (l) { return l.dep._sched || l.arr._sched; });
      // same callsign, several legs a day: the one from `origin`, else the one departing nearest now
      var best = legs.filter(function (l) { return origin && l.dep.at === origin; })[0] || legNow(legs, nowUtc);
      if (st) {
        if (best) { upsert(st, best.dep.at, "dep", best.dep); upsert(st, best.arr.at, "arr", best.arr); }
        var rec = JSON.stringify({ at: at, legs: best }), csKey = best && (best.dep.callSign || best.arr.callSign);
        try { st.setItem(ck, rec); if (csKey) st.setItem("flt:" + csKey, rec); } catch (e) {}   // found by number: the tracker asks by callsign next
      }
      return best;
    }).catch(function (e) { console.warn("AeroDataBox flight " + cs + " failed:", e); return null; });
  }

  function cachedAt(r, nowUtc) { var t = r.headers && r.headers.get ? Number(r.headers.get("x-cached-at")) : 0; return t > 0 && t <= nowUtc ? t : nowUtc; }
  // RapidAPI reports what's left of the plan on each response: keep the latest for checking units/call.
  function logLimits(r, st, i) {
    if (!r.headers || !r.headers.forEach) return;
    var seen = {};
    r.headers.forEach(function (v, k) { if (/ratelimit/i.test(k)) seen[k] = v; });
    if (!Object.keys(seen).length) return;
    var reset = Number(seen["x-ratelimit-api-units-reset"]);   // seconds until the monthly reset
    if (reset) seen._resetAt = Date.now() + reset * 1000;
    console.log("AeroDataBox limits:", JSON.stringify(seen));
    if (st) { try { st.setItem("adb:limits" + (i ? i + 1 : ""), JSON.stringify(seen)); } catch (e) {} }
  }
  function store() { try { return window.localStorage; } catch (e) { return null; } }
  function usage(nowUtc) {
    var st = store(), k = "adb:" + new Date(nowUtc || Date.now()).toISOString().slice(0, 7);
    return { calls: st ? Number(st.getItem(k)) || 0 : 0, cap: CAP, limits: st ? st.getItem("adb:limits") : null };
  }

  if (typeof window !== "undefined") window.FlightSchedule = { get: get, usage: usage, flightLegs: flightLegs, hasSchedule: hasSchedule };
  if (typeof window !== "undefined") setTimeout(function () { coverage(store(), Date.now(), keysOf({}), function (u, o) { return fetch(u, o); }); }, 0);   // so the map is filtered from the first draw

  // Node self-check: `node js/schedule.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert");
    assert.deepStrictEqual(parseLocal("2026-12-13 23:55-07:00"), { naive: "2026-12-13T23:55:00", offsetMin: -420 });
    assert.deepStrictEqual(parseLocal("2026-12-14 08:05+05:30"), { naive: "2026-12-14T08:05:00", offsetMin: 330 });
    var t = function (s) { return { local: s }; };
    var dep = { number: "AC 552", status: "Departed", codeshareStatus: "IsOperator", airline: { iata: "AC" },
      movement: { airport: { iata: "LAX", name: "Los Angeles" }, gate: "E78",
        scheduledTime: t("2026-12-13 12:20-07:00"), revisedTime: t("2026-12-13 12:19-07:00"), runwayTime: t("2026-12-13 12:38-07:00") } };
    var r = normalizeAdb(dep, "dep");
    assert.strictEqual(r.flightNo, "AC552"); assert.strictEqual(normalizeAdb({ number: "FR 7124", callSign: "RYR58MR" }, "dep").callSign, "RYR58MR"); assert.strictEqual(r.time, "12:38");          // departed: actual runway time
    assert.strictEqual(r.status, "DEPARTED"); assert.strictEqual(r.estimated, "");
    assert.strictEqual(r.city, "Los Angeles"); assert.strictEqual(r.code, "LAX"); assert.strictEqual(r._sched, "2026-12-13T12:38:00");
    var late = { number: "8P 109", status: "Expected", movement: { airport: { iata: "YYJ", name: "Victoria" },
      scheduledTime: t("2026-12-13 15:00-07:00"), revisedTime: t("2026-12-13 15:35-07:00") } };
    var rl = normalizeAdb(late, "dep");
    assert.strictEqual(rl.status, "DELAYED"); assert.strictEqual(rl.time, "15:35"); assert.strictEqual(rl._sched, "2026-12-13T15:35:00"); assert.strictEqual(rl.estimated, "15:35");
    var lg = function (d, a) { return { dep: { utc: d, _sched: "" }, arr: { utc: a } }; }, H1 = 3600000;
    assert.strictEqual(legNow([lg(10 * H1, 12 * H1), lg(5 * H1, 7 * H1)], 6 * H1).dep.utc, 5 * H1, "the leg in the air, not the next one");
    assert.strictEqual(legNow([lg(10 * H1, 12 * H1), lg(1 * H1, 3 * H1)], 8 * H1).dep.utc, 10 * H1, "between legs: departing nearest");
    assert.strictEqual(utcOf({ scheduledTime: { local: "2026-12-13 14:50-06:00" } }), Date.UTC(2026, 11, 13, 20, 50));
    assert.strictEqual(normalizeAdb({ number: "X1", status: "Expected", movement: { scheduledTime: t("2026-12-13 15:00-07:00"), revisedTime: t("2026-12-13 15:05-07:00") } }, "dep").status, "ON TIME");
    assert.strictEqual(normalizeAdb({ number: "X2", status: "Canceled", movement: { scheduledTime: t("2026-12-13 15:00-07:00") } }, "arr").status, "CANCELLED");
    var cs = { number: "UA 8000", status: "Expected", codeshareStatus: "IsCodeshared", movement: { scheduledTime: t("2026-12-13 16:00-07:00") } };
    assert.deepStrictEqual(rowsOf([late, cs, dep], "dep").map(function (x) { return x.flightNo; }), ["AC552", "8P109"]);   // codeshare dropped, sorted
    assert.strictEqual(offsetOf([[], [dep]]), -420);
    assert.strictEqual(guessOffset(-122.3), -480); assert.strictEqual(fmt(naiveMs("2026-12-13T10:05:00")), "2026-12-13T10:05");

    // Cache, budget, offset and failure paths against a fake store + fetch.
    var mem = {}, fakeSt = { getItem: function (k) { return k in mem ? mem[k] : null; }, setItem: function (k, v) { mem[k] = String(v); } };
    var calls = [], NOW = Date.UTC(2026, 11, 13, 20, 0);
    var okFetch = function (url) {
      calls.push(url);
      var body = { departures: [dep], arrivals: [] };
      return Promise.resolve({ ok: true, json: function () { return Promise.resolve(body); }, headers: { forEach: function () {} } });
    };
    var SEA = { iata: "SEA", lon: -122.3 };
    get(SEA, { storage: fakeSt, now: NOW, key: "k", fetch: okFetch }).then(function (a) {
      assert.strictEqual(calls.length, 1, "one call for both directions");
      assert.ok(/SEA\/2026-12-13T10:00\/2026-12-13T22:00\?with/.test(calls[0]), calls[0]);   // guessed UTC-8: now-2h .. now+10h
      assert.strictEqual(a.offsetMin, -420); assert.strictEqual(a.dep.length, 1);
      return get(SEA, { storage: fakeSt, now: NOW + 3600000, key: "k", fetch: okFetch });
    }).then(function (b) {
      assert.strictEqual(calls.length, 1, "fresh cache: no call");
      assert.strictEqual(b.dep[0].flightNo, "AC552");
      var failFetch = function () { calls.push("x"); return Promise.reject(503); };
      return get(SEA, { storage: fakeSt, now: NOW + 9 * 3600000, key: "k", fetch: failFetch });
    }).then(function (c) {
      assert.strictEqual(c.dep[0].flightNo, "AC552", "failed refresh: stale cache stands in");
      assert.strictEqual(mem["adb:2026-12"], "2");
      mem["adb:2026-12"] = String(CAP);
      return get({ iata: "YYC", lon: -114 }, { storage: fakeSt, now: NOW, key: "k", fetch: okFetch });
    }).then(function (d) {
      assert.strictEqual(d, null, "over budget, nothing cached: no call, live-only");
      assert.strictEqual(mem["adb:2026-12"], String(CAP));
      return get({ iata: "YYC", lon: -114 }, { storage: fakeSt, now: NOW, key: "", fetch: okFetch });
    }).then(function (e) {
      assert.strictEqual(e, null, "no key: no call");
      mem["adb:2026-12"] = "0";
      mem["adb:limits"] = JSON.stringify({ "x-ratelimit-api-units-remaining": "21", _resetAt: NOW + DAY_MS });
      assert.strictEqual(spend(fakeSt, 1, NOW), false, "account nearly out: stop");
      mem["adb:limits"] = JSON.stringify({ "x-ratelimit-api-units-remaining": "21", _resetAt: NOW - 1 });
      assert.strictEqual(spend(fakeSt, 1, NOW), true, "after the reset the old figure no longer counts");
      mem["adb:limits"] = JSON.stringify({ "x-ratelimit-api-units-remaining": "21", _resetAt: NOW + DAY_MS });
      assert.strictEqual(pick(fakeSt, NOW, ["a", "b"]), 1, "main key nearly out: the backup takes over");
      assert.strictEqual(pick(fakeSt, NOW, ["a", ""]), -1, "no backup: stop");
      mem["adb:limits"] = "";
      var covCalls = 0, covFetch = function (u) { covCalls++; return Promise.resolve({ ok: true, json: function () { return Promise.resolve({ count: 1, items: ["CYVR"] }); }, headers: { forEach: function () {} } }); };
      var YYJ = { iata: "YYJ", icao: "CYYJ", lon: -123.4 };
      return get(YYJ, { storage: fakeSt, now: NOW, key: "k", fetch: covFetch }).then(function (x) {
        assert.strictEqual(x, null, "no schedule feed there: no 2-unit call"); assert.strictEqual(covCalls, 1, "only the free coverage list was asked");
        return get(YYJ, { storage: fakeSt, now: NOW + 3600000, key: "k", fetch: covFetch });
      }).then(function () {
        assert.strictEqual(covCalls, 1, "the list is kept for a week");
        assert.ok(hasSchedule("CYVR") && !hasSchedule("CYYJ") && hasSchedule(""), "the map and search keep only covered airports");
      return get(SEA, { storage: fakeSt, now: NOW + 3 * DAY_MS, key: "", fetch: okFetch });   // 3 days on, no fetch possible
      });
    }).then(function (h) {
      assert.ok(h.historical);
      assert.strictEqual(h.dep[0].status, "SCHEDULED");
      assert.strictEqual(h.dep[0]._sched, "2026-12-16T12:38:00", "same time of day, nearest day to now (13:00 local)");
      var late = historical({ offsetMin: 0, dep: [{ flightNo: "Z1", time: "23:50", _sched: "2026-12-01T23:50:00" }], arr: [] }, Date.UTC(2026, 11, 13, 0, 20));
      assert.strictEqual(late.dep[0]._sched, "2026-12-12T23:50:00", "just after midnight: last night's 23:50, not tonight's");
      var legsMem = {}, lst = { getItem: function (k) { return k in legsMem ? legsMem[k] : null; }, setItem: function (k, v) { legsMem[k] = String(v); } };
      legsMem["sched:YVR"] = JSON.stringify({ fetchedAt: NOW, dep: [], arr: [{ flightNo: "AC551", _sched: "2026-12-13T09:00:00" }] });
      var flt = [{ number: "AC 551", callSign: "ACA551", status: "EnRoute", airline: { iata: "AC" },
        departure: { airport: { iata: "LAX", name: "Los Angeles" }, scheduledTime: t("2026-12-13 07:00-08:00"), runwayTime: t("2026-12-13 07:12-08:00") },
        arrival: { airport: { iata: "YVR", name: "Vancouver" }, scheduledTime: t("2026-12-13 09:50-08:00"), revisedTime: t("2026-12-13 09:41-08:00") } }];
      var fcalls = 0, fFetch = function (u) { fcalls++; return Promise.resolve({ ok: true, json: function () { return Promise.resolve(flt); }, headers: { forEach: function () {} } }); };
      return flightLegs("ACA551", "LAX", { storage: lst, now: NOW, key: "k", fetch: fFetch }).then(function (l) {
        assert.strictEqual(l.dep.status, "DEPARTED"); assert.strictEqual(l.dep.time, "07:12"); assert.strictEqual(l.dep.at, "LAX");
        assert.strictEqual(l.arr.time, "09:41"); assert.notStrictEqual(l.arr.status, "DEPARTED");
        var yvr = JSON.parse(legsMem["sched:YVR"]);
        assert.strictEqual(yvr.arr.length, 1); assert.strictEqual(yvr.arr[0].time, "09:41", "lookup updated YVR's cached arrival");
        assert.ok(!("sched:LAX" in legsMem), "no LAX schedule held: none invented");
        return flightLegs("ACA551", "LAX", { storage: lst, now: NOW + 60000, key: "k", fetch: fFetch });
      }).then(function () {
        assert.strictEqual(fcalls, 1, "second track of the same flight: cached");
        return flightLegs("AC551", null, { storage: lst, now: NOW, key: "k", fetch: fFetch }, "number").then(function () {
          assert.strictEqual(fcalls, 2); assert.ok("flt:AC551" in legsMem && "flt:ACA551" in legsMem);
        });
      }).then(function () {
        assert.strictEqual(rowsOf([dep, dep], "dep").length, 1, "listed twice: one row");
        var tries = 0, down = function () { tries++; return Promise.reject(503); }, DUB = { iata: "DUB", lon: -6.3 };
        return get(DUB, { storage: fakeSt, now: NOW, key: "k", fetch: down }).then(function () {
          return get(DUB, { storage: fakeSt, now: NOW + 60000, key: "k", fetch: down });
        }).then(function () {
          assert.strictEqual(tries, 1, "a failed fetch isn't retried every refresh");
          return get(DUB, { storage: fakeSt, now: NOW + RETRY_MS, key: "k", fetch: down });
        }).then(function () { assert.strictEqual(tries, 2, "retried after RETRY_MS"); });
      }).then(function () {
        var seenUrls = [], reply = function (status, tag) { return Promise.resolve({ ok: status === 200, status: status, json: function () { return Promise.resolve({ departures: [dep], arrivals: [] }); },
          headers: { forEach: function () {}, get: function (k) { return k === "x-adb-cache" ? tag : k === "x-cached-at" ? String(NOW - 9 * 3600000) : null; } } }); };
        var via = function (status, tag) { return function (u) { seenUrls.push(u); return /^https:\/\/shared/.test(u) ? reply(status, tag) : reply(200, null); }; };
        var sm = {}, sst = { getItem: function (k) { return k in sm ? sm[k] : null; }, setItem: function (k, v) { sm[k] = String(v); } };
        var o = { storage: sst, now: NOW, key: "k", shared: "https://shared" };
        return get({ iata: "AAA", lon: 0 }, Object.assign({ fetch: via(502, "fail") }, o)).then(function () {
          assert.strictEqual(seenUrls.length, 1, "the shared site answered (tagged): no direct call"); assert.ok(!sm["adb:2026-12"], "nothing counted");
          return get({ iata: "BBB", lon: 0 }, Object.assign({ fetch: via(503, null) }, o));
        }).then(function () {
          assert.ok(/aerodatabox/.test(seenUrls[2]), "the site itself broken: direct"); assert.strictEqual(sm["adb:2026-12"], "1", "and only that is counted");
          return get({ iata: "CCC", lon: 0 }, Object.assign({ fetch: via(200, "stale") }, o));
        }).then(function (c) {
          assert.ok(c && c.dep.length, "an old shared copy is shown");
          return get({ iata: "CCC", lon: 0 }, Object.assign({ fetch: via(200, "stale") }, o, { now: NOW + 60000 }));
        }).then(function () {
          assert.strictEqual(seenUrls.length, 4, "and not asked for again every refresh");
          sm["adb:2026-12"] = String(CAP);
          return get({ iata: "DDD", lon: 0 }, Object.assign({ fetch: via(200, "hit") }, o));
        }).then(function (d) { assert.ok(d && d.dep.length, "own budget spent: the shared copy still comes"); });
      }).then(function () {
        console.log("schedule.js self-check passed");
      });
    }).catch(function (e) { console.error(e); process.exit(1); });
  }
})();
