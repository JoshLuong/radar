// Alerts: rare or military aircraft near the board's airport, and emergency
// squawks (7500/7600/7700) anywhere in the world, from adsb.fi. Each aircraft
// alerts once per kind per SEEN_MS. Exposes window.FlightAlerts.start(onAlert).
(function () {
  "use strict";

  var POLL_MS = 60000, NEAR_NM = 100, SEEN_MS = 6 * 3600000;   // NEAR_NM: FlightAPI's shared area
  // ICAO type -> what an enthusiast calls it.
  var RARE = {
    A388: "A380", B741: "747", B742: "747", B743: "747", B744: "747", B748: "747-8", B74S: "747SP", B74R: "747",
    BLCF: "DREAMLIFTER", A124: "AN-124", A225: "AN-225", AN22: "AN-22", A3ST: "BELUGA", A337: "BELUGA XL",
    C5M: "C-5 GALAXY", C5: "C-5 GALAXY", CONC: "CONCORDE", B52: "B-52", U2: "U-2", E3TF: "AWACS", E3CF: "AWACS",
    B2: "B-2", A400: "A400M", IL76: "IL-76", IL96: "IL-96", A346: "A340-600", MD11: "MD-11", DC10: "DC-10"
  };
  // Spotter: an airliner (ADS-B category large/heavy, not military) whose straight-line
  // path passes within SPOT_NM of home in the next SPOT_LEAD_S, low enough to see
  // properly (under SPOT_MAX_FT then). Polled every SPOT_POLL_MS (adsb.fi rate-limits).
  var SPOT_CATS = { A3: 1, A4: 1, A5: 1 };
  var SPOT_NM = 1, SPOT_LEAD_S = 100, SPOT_MAX_FT = 6000, SPOT_RADIUS_NM = 25, SPOT_POLL_MS = 20000;
  var SQUAWK = { "7500": "HIJACK", "7600": "RADIO FAILURE", "7700": "GENERAL EMERGENCY" };
  // ADS-B's own emergency field says more than 7700 does (medical, fuel...).
  var EMERGENCY = { general: "GENERAL EMERGENCY", lifeguard: "MEDICAL EMERGENCY", minfuel: "MINIMUM FUEL", nordo: "RADIO FAILURE",
                    unlawful: "HIJACK", downed: "AIRCRAFT DOWN" };

  // Each emergency as one of the settings' kinds (SETTINGS > ALERTS > EMERGENCIES).
  var EM_OF_FIELD = { general: "general", lifeguard: "medical", minfuel: "fuel", nordo: "radio", unlawful: "hijack", downed: "downed" };
  var EM_OF_SQUAWK = { "7700": "general", "7600": "radio", "7500": "hijack" };
  function emKind(a) { return EM_OF_FIELD[a.emergency] || EM_OF_SQUAWK[a.squawk] || null; }
  function aircraft() { return (typeof window !== "undefined" && window.FlightAircraft) || (typeof require !== "undefined" ? require("./aircraft.js") : null); }
  // "SQUAWK 7700  ·  MEDICAL EMERGENCY" / "MINIMUM FUEL" / null, for {squawk, emergency} (the tracker panel too).
  function emergencyTitle(a) {
    var what = EMERGENCY[a.emergency] || SQUAWK[a.squawk];
    return what ? (SQUAWK[a.squawk] ? "SQUAWK " + a.squawk + "  ·  " : "") + what : null;
  }
  // adsb.fi aircraft -> {kind, title} | null. Emergencies only while airborne.
  function kindOf(a, near) {
    var em = emergencyTitle(a);
    if (em && a.alt_baro !== "ground" && a.alt_baro != null) return { kind: "emergency", sub: emKind(a), title: em };
    if (!near) return null;
    var FA = aircraft(), v = FA && FA.vip(a);
    if (v) return { kind: "vip", title: v.name, who: v.who };
    if (RARE[a.t]) return { kind: "rare", title: RARE[a.t] };
    if (a.dbFlags & 1) return { kind: "military", title: (FA ? FA.describe(a) : "MILITARY") + (a.t ? "  ·  " + (FA ? FA.typeName(a.t) : a.t) : "") };
    return null;
  }
  // New alerts from `list` (adsb.fi aircraft[]), each hex+kind at most once per SEEN_MS (`seen` is updated).
  // DISMISS mutes that aircraft (every kind) for MUTE_MS, kept in localStorage so a restart doesn't re-alert.
  var MUTE_MS = 30 * 60000, MUTE_KEY = "alertMute", mutes = {};
  try { mutes = JSON.parse(window.localStorage.getItem(MUTE_KEY)) || {}; } catch (e) {}
  function muted(hex, now) { return mutes[hex] > now; }
  function mute(hex, now) {
    Object.keys(mutes).forEach(function (h) { if (mutes[h] <= now) delete mutes[h]; });
    mutes[hex] = now + MUTE_MS;
    try { window.localStorage.setItem(MUTE_KEY, JSON.stringify(mutes)); } catch (e) {}
  }
  function fresh(list, near, seen, now) {
    Object.keys(seen).forEach(function (k) { if (now - seen[k] > SEEN_MS) delete seen[k]; });
    var out = [];
    (list || []).forEach(function (a) {
      var k = a.lat != null && kindOf(a, near);
      if (!k || !wanted(k) || (a.hex + k.kind) in seen || muted(a.hex, now)) return;
      seen[a.hex + k.kind] = now;
      out.push({ kind: k.kind, sub: k.sub, title: k.title, who: k.who || "", hex: a.hex, cs: (a.flight || "").trim(), type: a.t || "", reg: a.r || "",
                 lat: a.lat, lon: a.lon, alt: a.alt_baro === "ground" ? 0 : a.alt_baro });
    });
    return out;
  }

  // Closest approach to `home` flying straight on: {s: seconds until then, nm: miss distance, alt: ft then}.
  function cpa(a, home) {
    if (a.gs == null || a.track == null || a.lat == null) return null;
    var R = Math.PI / 180, k = Math.cos(home.lat * R);
    var x = (a.lon - home.lon) * 60 * k, y = (a.lat - home.lat) * 60;               // nm east/north of home
    var vx = a.gs * Math.sin(a.track * R) / 3600, vy = a.gs * Math.cos(a.track * R) / 3600;   // nm/s
    var v2 = vx * vx + vy * vy;
    if (!v2) return null;
    var s = -(x * vx + y * vy) / v2, cx = x + vx * s, cy = y + vy * s;
    return { s: s, nm: Math.sqrt(cx * cx + cy * cy), alt: a.alt_baro + (a.baro_rate || 0) * s / 60 };
  }
  // New spotter alerts from `list`, each aircraft once per SEEN_MS (`seen` is updated).
  function spots(list, home, seen, now) {
    var out = [], maxFt = opts.spotter.maxFt;
    (list || []).forEach(function (a) {
      if (a.alt_baro === "ground" || !SPOT_CATS[a.category] || (a.dbFlags & 1) || (a.hex + "spotter") in seen || muted(a.hex, now)) return;
      var c = cpa(a, home);
      if (!c || c.s <= 0 || c.s > SPOT_LEAD_S || c.nm > SPOT_NM || c.alt > maxFt) return;
      seen[a.hex + "spotter"] = now;
      out.push({ kind: "spotter", hex: a.hex, cs: (a.flight || "").trim(), type: a.t || "", reg: a.r || "",
                 lat: a.lat, lon: a.lon, alt: Math.max(0, Math.round(c.alt / 100) * 100), overAt: now - (a.seen || 0) * 1000 + c.s * 1000 });
    });
    return out;
  }

  // Settings (SETTINGS > ALERTS, persisted): each kind in a group on its own; a group with nothing on makes no calls.
  function load(k) { try { return JSON.parse(window.localStorage.getItem(k)); } catch (e) { return null; } }
  function save(k, v) { try { window.localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  var KINDS = {   // [key, label]
    special: [["military", "MILITARY"], ["vip", "VIP & STATE"], ["rare", "RARE TYPES"]],
    emergency: [["general", "GENERAL"], ["medical", "MEDICAL"], ["fuel", "LOW FUEL"], ["radio", "RADIO FAILURE"], ["hijack", "HIJACK"], ["downed", "AIRCRAFT DOWN"]]
  };
  var SPOT_FTS = [3000, 6000, 10000];
  function defaults() {
    var o = { spotter: { on: true, maxFt: SPOT_MAX_FT, clearOnly: false } };
    Object.keys(KINDS).forEach(function (g) { o[g] = {}; KINDS[g].forEach(function (k) { o[g][k[0]] = true; }); });
    return o;
  }
  var opts = defaults(), saved = load("alertOpts"), old = load("alertGroups");
  if (saved) Object.keys(opts).forEach(function (g) { Object.assign(opts[g], saved[g] || {}); });
  else if (old) {   // before per-kind settings: a group that was off stays off
    Object.keys(KINDS).forEach(function (g) { if (old[g] === false) KINDS[g].forEach(function (k) { opts[g][k[0]] = false; }); });
    if (old.spotter === false) opts.spotter.on = false;
  }
  // The quick menu's switch: off silences every kind without touching which are enabled.
  var power = true;
  try { power = window.localStorage.getItem("alertsOn") !== "0"; } catch (e) {}
  function setPower(v) { power = !!v; try { window.localStorage.setItem("alertsOn", power ? "1" : "0"); } catch (e) {} }
  function live(g) { return power && groupOn(g); }   // polled
  function groupOn(g) { return g === "spotter" ? opts.spotter.on : KINDS[g].some(function (k) { return opts[g][k[0]]; }); }
  function setGroup(g, v) {
    if (g === "spotter") opts.spotter.on = !!v; else KINDS[g].forEach(function (k) { opts[g][k[0]] = !!v; });
    save("alertOpts", opts);
  }
  function wanted(k) { return power && enabledKind(k); }
  function enabledKind(k) { return k.kind === "spotter" ? opts.spotter.on : k.kind === "emergency" ? !!opts.emergency[k.sub] : !!opts.special[k.kind]; }
  // Squawks worth asking for: 7700 carries general, medical, fuel and downed; 7600 radio; 7500 hijack.
  function squawksOn() {
    var e = opts.emergency, out = [];
    if (e.general || e.medical || e.fuel || e.downed) out.push("7700");
    if (e.radio) out.push("7600");
    if (e.hijack) out.push("7500");
    return out;
  }
  // CLEAR SKIES ONLY: home's sky from Open-Meteo (no key), at ~1km precision, checked every SKY_MS. WMO codes 0-2:
  // clear, mainly clear, partly cloudy.
  var SKY_MS = 30 * 60000, sky = null;   // {at, clear}
  function homeClear(home) {
    if (sky && Date.now() - sky.at < SKY_MS) return Promise.resolve(sky.clear);
    return fetch("https://api.open-meteo.com/v1/forecast?latitude=" + home.lat.toFixed(2) + "&longitude=" + home.lon.toFixed(2) + "&current=weather_code")
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (j) { sky = { at: Date.now(), clear: j.current.weather_code <= 2 }; return sky.clear; })
      .catch(function (e) { console.warn("home sky failed:", e); return true; });   // unknown: don't hold alerts back
  }
  var seen = {}, timer = null, spotTimer = null;
  function getHome() { return load("home") || (typeof window !== "undefined" && (window.FLIGHT_CONFIG || {}).home) || null; }
  function get(path) {   // through FlightAPI's paced adsb.fi queue
    return window.FlightAPI.adsb(path).catch(function (e) { console.warn("alerts " + path + " failed:", e); return []; });
  }
  function shared() { return window.FlightAPI.area().catch(function (e) { console.warn("alerts area failed:", e); return []; }); }
  // Nearby every POLL_MS from the shared area (no call of its own when the board or map just fetched);
  // emergencies worldwide one squawk code per poll in turn, so each every 3 POLL_MS.
  var sqkIdx = 0;
  function poll(onAlert) {
    if (document.hidden) return;
    var now = Date.now(), sq = power ? squawksOn() : [];
    (sq.length ? get("/v2/sqk/" + sq[sqkIdx++ % sq.length]) : Promise.resolve([])).then(function (r) {
      var em = fresh(r, false, seen, now);
      return (live("special") || live("emergency") ? shared() : Promise.resolve([])).then(function (ac) { em.concat(fresh(ac, true, seen, now)).forEach(onAlert); });   // emergencies first
    });
  }
  function spotPoll(onAlert) {
    var home = getHome();
    if (document.hidden || !live("spotter") || !home) return;
    // home inside the shared area (the usual case at YVR): no call of its own
    var ap = window.FlightAPI.airport(), k = Math.cos(home.lat * Math.PI / 180);
    var off = Math.sqrt(Math.pow((home.lat - ap.lat) * 60, 2) + Math.pow((home.lon - ap.lon) * 60 * k, 2));
    (opts.spotter.clearOnly ? homeClear(home) : Promise.resolve(true)).then(function (clear) {
      if (!clear) return [];   // can't see it through cloud: no call either
      return off + SPOT_RADIUS_NM <= window.FlightAPI.areaNm ? shared() : get("/v2/lat/" + home.lat + "/lon/" + home.lon + "/dist/" + SPOT_RADIUS_NM);
    }).then(function (ac) {
      spots(ac, home, seen, Date.now()).forEach(function (s) {
        var api = window.FlightAPI;
        (s.cs && api ? api.route(s.cs) : Promise.resolve(null)).then(function (r) { s.title = (r && r.iata) || s.cs || s.reg || s.hex.toUpperCase(); onAlert(s); });
      });
    });
  }
  function start(onAlert) {
    clearInterval(timer); clearInterval(spotTimer);
    poll(onAlert); timer = setInterval(function () { poll(onAlert); }, POLL_MS);
    spotPoll(onAlert); spotTimer = setInterval(function () { spotPoll(onAlert); }, SPOT_POLL_MS);
  }

  if (typeof window !== "undefined") window.FlightAlerts = { start: start, emergencyTitle: emergencyTitle, mute: function (hex) { mute(hex, Date.now()); },
                         home: getHome, setHome: function (h) { save("home", h); },
                         set: setGroup, isOn: function (g) { return g ? groupOn(g) : groupOn("special") || groupOn("emergency") || groupOn("spotter"); },   // no group: any on
                         wanted: wanted, power: setPower, powered: function () { return power; }, kinds: KINDS, spotFts: SPOT_FTS, opts: function () { return opts; },
                         setOpt: function (g, k, v) { opts[g][k] = v; save("alertOpts", opts); } };

  // Node self-check: `node js/alerts.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert"), s = {};
    var list = [{ hex: "a1", squawk: "7700", alt_baro: 35000, lat: 1, lon: 1, flight: "BAW286 " },
                { hex: "a2", squawk: "7700", alt_baro: "ground", lat: 1, lon: 1 },
                { hex: "a3", t: "A388", alt_baro: 9000, lat: 1, lon: 1 },
                { hex: "a4", t: "C295", dbFlags: 1, alt_baro: 2000, lat: 1, lon: 1 },
                { hex: "a5", t: "B738", alt_baro: 9000, lat: 1, lon: 1 }];
    var a = fresh(list, true, s, 0);
    assert.deepStrictEqual(a.map(function (x) { return x.hex + ":" + x.kind; }), ["a1:emergency", "a3:rare", "a4:military"]);
    assert.strictEqual(a[0].cs, "BAW286"); assert.strictEqual(a[0].title, "SQUAWK 7700  ·  GENERAL EMERGENCY");
    assert.strictEqual(kindOf({ squawk: "7700", emergency: "lifeguard", alt_baro: 9000 }, false).title, "SQUAWK 7700  ·  MEDICAL EMERGENCY");
    assert.strictEqual(kindOf({ squawk: "4521", emergency: "minfuel", alt_baro: 9000 }, true).title, "MINIMUM FUEL");
    assert.strictEqual(kindOf({ squawk: "4521", emergency: "none", alt_baro: 9000 }, false), null);
    assert.strictEqual(fresh(list, true, s, 1000).length, 0, "once per aircraft");
    assert.strictEqual(fresh(list, true, s, SEEN_MS + 2000).length, 3, "again after SEEN_MS");
    assert.strictEqual(fresh([list[2]], false, {}, 0).length, 0, "rare only near the airport");
    assert.strictEqual(a[2].title, "MILITARY  ·  C295", "no country block for a4");
    var m = fresh([{ hex: "ae6c1d", t: "C30J", dbFlags: 1, alt_baro: 2575, lat: 1, lon: 1, flight: "HRCLS30" },
                   { hex: "adfdf9", r: "92-9000", t: "B742", dbFlags: 1, alt_baro: 9000, lat: 1, lon: 1, flight: "AF1" }], true, {}, 0);
    assert.strictEqual(m[0].title, "US MILITARY  ·  C-130J SUPER HERCULES");
    assert.strictEqual(m[1].kind, "vip"); assert.strictEqual(m[1].who, "THE US PRESIDENT IS ABOARD");
    var home = { lat: 49.26, lon: -123.0 }, k = Math.cos(49.26 * Math.PI / 180);
    var west = { hex: "b1", flight: "ACA123", category: "A3", lat: 49.26, lon: -123.0 + 3 / (60 * k), track: 270, gs: 180, alt_baro: 3000, baro_rate: -600 };   // 3nm east, flying west at 3nm/min
    var c = cpa(west, home);
    assert.ok(Math.abs(c.s - 60) < 0.5 && c.nm < 0.01 && Math.abs(c.alt - 2400) < 5, JSON.stringify(c));
    var sp = spots([west, Object.assign({}, west, { hex: "b2", track: 90 }), Object.assign({}, west, { hex: "b3", lat: 49.26 + 2 / 60 }),
                    Object.assign({}, west, { hex: "b4", alt_baro: 9000 }), Object.assign({}, west, { hex: "b5", category: "A1" }),
                    Object.assign({}, west, { hex: "b6", dbFlags: 1 })], home, {}, 0);
    assert.deepStrictEqual(sp.map(function (x) { return x.hex; }), ["b1"], "away, 2nm off, high, light and military are skipped");
    assert.ok(Math.abs(sp[0].overAt - 60000) < 500 && sp[0].alt === 2400);
    assert.strictEqual(emKind({ squawk: "7700", emergency: "lifeguard" }), "medical");
    assert.strictEqual(emKind({ squawk: "7500" }), "hijack");
    opts.special.rare = false; opts.emergency.general = false;
    assert.deepStrictEqual(fresh(list, true, {}, 0).map(function (x) { return x.hex; }), ["a4"], "rare and general emergencies off");
    assert.deepStrictEqual(squawksOn(), ["7700", "7600", "7500"], "7700 still carries medical/fuel/downed");
    ["general", "medical", "fuel", "downed"].forEach(function (k) { opts.emergency[k] = false; });
    assert.deepStrictEqual(squawksOn(), ["7600", "7500"]);
    opts = defaults();
    opts.spotter.maxFt = 2000;
    assert.strictEqual(spots([west], home, {}, 0).length, 0, "2,400ft over home: above a 2,000ft limit");
    opts = defaults();
    mute("a3", 0);
    assert.deepStrictEqual(fresh(list, true, {}, 1000).map(function (x) { return x.hex; }), ["a1", "a4"], "dismissed: muted");
    assert.strictEqual(fresh(list, true, {}, MUTE_MS + 1).length, 3, "back after MUTE_MS");
    console.log("alerts.js self-check passed");
  }
})();
