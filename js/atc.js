// Live YVR Tower audio (LiveATC.net feed "CYVR Tower", cyvr1_twr). Off by
// default; OK on the remote toggles it on any screen. Personal use only.
// On the TV it plays through Samsung's AVPlay, a native player separate from
// the browser's media, so the keepalive <video> (the only thing that holds off
// the screensaver) is never disturbed. AVPlay has no volume of its own: the
// radio follows the TV volume. Elsewhere (desktop dev) a plain Audio() plays it.
(function () {
  "use strict";

  // LiveATC mounts for the active airport: js/atcfeeds.js lists the major hubs'
  // tower/approach feeds, best first ([] = no feed there). Other airports try the
  // usual names in turn until one connects.
  // shortcut: ~980 of the 1,149 large airports looked up on LiveATC (regenerate with /tmp/atc-work), the rest guessed.
  var FEEDS = "https://d.liveatc.net/";
  var mounts = ["cyvr1_twr"], mi = 0, played = false, unavailable = false;
  function mountsFor(icao, table) {
    var c = (icao || "").toUpperCase(), known = (table || window.FLIGHT_ATC_FEEDS || {})[c], l = c.toLowerCase();
    if (c === "CYVR") return ["cyvr1_twr"];
    return known ? known.slice() : [l + "_twr", l + "1_twr", l + "2_twr", l + "_app", l + "1_app"];
  }
  var VOLUME = 0.3;          // browser fallback only
  var RETRY_MS = 5000;       // streams drop; reconnect while still on

  var on = false, audio = null, retryTimer = null;
  function av() { return window.webapis && window.webapis.avplay; }

  // A mount that never connected: try the next; out of names, the radio has no feed here.
  // Every name failed: N/A for now, but feeds come back, so look again after RECHECK_MS.
  var RECHECK_MS = 5 * 60000, recheckTimer = null;
  function nextMount() {
    stop(true);
    if (++mi < mounts.length) { start(); return; }
    unavailable = true; clearTimeout(retryTimer); retryTimer = null;
    clearTimeout(recheckTimer);
    recheckTimer = setTimeout(function () { mi = 0; played = false; unavailable = false; if (on && !document.hidden) start(); }, RECHECK_MS);
  }
  function failed() { if (played) { stop(true); retry(); } else nextMount(); }
  function radioVolume() { return Math.min(1, VOLUME * (window.FlapSound ? window.FlapSound.gain("radio") : 1)); }   // SETTINGS > VOLUME
  function start() {
    if (unavailable) return;
    var STREAM = FEEDS + mounts[mi];
    var avp = av();
    if (avp) {
      try {
        try { avp.stop(); avp.close(); } catch (e) {}
        avp.open(STREAM);
        avp.setListener({
          onstreamcompleted: function () { stop(true); retry(); },
          onerror: failed
        });
        avp.prepareAsync(function () { played = true; avp.play(); }, failed);
      } catch (e) { failed(); }
      return;
    }
    if (!audio) {
      audio = new Audio();
      audio.preload = "none";
      audio.addEventListener("error", function () { if (audio.getAttribute("src")) failed(); });   // not the empty src stop() leaves
      audio.addEventListener("ended", retry);
      audio.addEventListener("playing", function () { played = true; });
    }
    audio.volume = radioVolume();
    audio.src = STREAM + "?nocache=" + Date.now();   // fresh connection: a live stream can't resume
    var p = audio.play();
    if (p && p.catch) p.catch(function (e) {
      if (e && e.name === "AbortError") return;   // our own stop/restart cut it short, not a dead feed
      console.warn("ATC: play failed:", e); failed();
    });
  }
  // keepRetry: stop the player but leave a pending reconnect alone.
  function stop(keepRetry) {
    if (!keepRetry) { clearTimeout(retryTimer); retryTimer = null; }
    var avp = av();
    if (avp) { try { avp.stop(); avp.close(); } catch (e) {} return; }
    if (!audio) return;
    audio.pause();
    audio.removeAttribute("src"); audio.load();      // drop the network stream, not just mute it
  }
  function retry() {
    if (!on || document.hidden || retryTimer) return;
    retryTimer = setTimeout(function () { retryTimer = null; if (on && !document.hidden) start(); }, RETRY_MS);
  }

  // Brief on/off badge, bottom right; gone after FLASH_MS so it can't burn in.
  var FLASH_MS = 2000, badge = null, badgeTimer = null;
  var WAVES = '<path d="M12 14a2 2 0 1 0 0.01 0M8 10a6 6 0 0 0 0 8M16 10a6 6 0 0 1 0 8M5 7a10 10 0 0 0 0 14M19 7a10 10 0 0 1 0 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';
  var SLASH = '<path d="M4 4l16 20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
  function icon(isOn) { return '<svg viewBox="0 0 24 28" width="44" height="52">' + WAVES + (isOn ? "" : SLASH) + "</svg>"; }
  function flash() {
    if (!badge) { badge = document.createElement("div"); badge.id = "atc-badge"; document.body.appendChild(badge); }
    badge.innerHTML = icon(on && !unavailable) + "<span>" + (unavailable ? "N/A" : on ? "ON" : "OFF") + "</span>";
    badge.style.display = "flex";
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(function () { badge.style.display = "none"; }, FLASH_MS);
  }

  function toggle(quiet) {   // quiet: the map menu shows the state itself
    if (unavailable) { if (!quiet) flash(); return; }   // no feed here: show N/A, nothing to toggle
    on = !on;
    if (!quiet) flash();
    if (on && !document.hidden) start(); else stop();
  }

  // Leaving the app stops the stream; coming back resumes it if it was on.
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", function () {
    if (!on) return;
    if (document.hidden) stop(); else start();
  });

  // ICAO of the closest airport (FlightPorts) with a known LiveATC feed to lat/lon, or null.
  function nearest(lat, lon, ports, table) {
    table = table || window.FLIGHT_ATC_FEEDS || {};
    var R = Math.PI / 180, best = null, bd = Infinity;
    (ports || (window.FlightPorts ? window.FlightPorts() : [])).forEach(function (p) {
      if (!(table[p.icao] || []).length) return;
      var d = Math.acos(Math.min(1, Math.sin(lat * R) * Math.sin(p.lat * R) + Math.cos(lat * R) * Math.cos(p.lat * R) * Math.cos((lon - p.lon) * R)));
      if (d < bd) { bd = d; best = p.icao; }
    });
    return best;
  }

  // Airport switched: its tower feed (if any) replaces the current one.
  var feedIcao = "CYVR";
  function setAirport(icao) {
    var m = mountsFor(icao);
    feedIcao = (icao || "").toUpperCase();
    if (m.join() === mounts.join()) return;
    var wasOn = on && !document.hidden;
    if (wasOn) stop();
    clearTimeout(recheckTimer);
    mounts = m; mi = 0; played = false; unavailable = !m.length;
    if (wasOn) start();
  }

  // Feed kind from a LiveATC mount name ("eham_twr_18r36l" -> TOWER).
  function feedKind(mount) {
    var m = mount || "";
    return /twr/.test(m) ? "TOWER" : /app|dep/.test(m) ? "APPROACH" : /gnd/.test(m) ? "GROUND" : /ctr|center|cntr/.test(m) ? "CENTER" : "";
  }
  // What the radio is on: {icao, kind, state: OFF | CONNECTING | LIVE | NO FEED}.
  function current() {
    return { icao: feedIcao, kind: feedKind(mounts[mi]),
             state: unavailable ? "NO FEED" : !on ? "OFF" : played ? "LIVE" : "CONNECTING" };
  }

  if (typeof window !== "undefined") window.FlightATC = { current: current, toggle: toggle, isOn: function () { return on; }, icon: icon, setAirport: setAirport, nearest: nearest,
                       available: function () { return !unavailable; },
                       volume: function () { if (audio) audio.volume = radioVolume(); },
                       hasVolume: function () { return !av(); } };   // the TV's player follows only the TV's own volume

  // Node self-check: `node js/atc.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert"), t = { EIDW: ["eidw8", "eidw82"], OMDB: [] };
    var P = [{ icao: "EGLL", lat: 51.47, lon: -0.45 }, { icao: "EIDW", lat: 53.42, lon: -6.27 }, { icao: "EHAM", lat: 52.31, lon: 4.76 }];
    assert.strictEqual(nearest(51.5, -0.5, P, { EGLL: [], EIDW: ["eidw8"], EHAM: ["eham_twr"] }), "EHAM", "skips airports with no feed");
    assert.strictEqual(nearest(52, 4, P, { EIDW: ["eidw8"], EHAM: ["eham_twr"] }), "EHAM");
    assert.strictEqual(nearest(0, 0, P, {}), null);
    assert.strictEqual(feedKind("eham_twr_18r36l"), "TOWER"); assert.strictEqual(feedKind("cyyz1_dep_128800"), "APPROACH"); assert.strictEqual(feedKind("eidw8"), "");
    assert.deepStrictEqual(mountsFor("EIDW", t), ["eidw8", "eidw82"]);
    assert.deepStrictEqual(mountsFor("OMDB", t), []);
    assert.deepStrictEqual(mountsFor("CYVR", t), ["cyvr1_twr"]);
    assert.strictEqual(mountsFor("KPDX", t)[0], "kpdx_twr");
    console.log("atc.js self-check passed");
  }
})();
