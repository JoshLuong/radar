// FlightBoard renderer: the whole tile grid is ONE <canvas> driven by ONE
// requestAnimationFrame loop, drawing pre-rendered glyphs from an atlas.
// Why not DOM: ~4,200 nodes with per-step text changes + a setTimeout chain per
// tile choked the Tizen TV (measured ~18fps at 8x CPU throttle; this design ran
// all 460 tiles flipping at once at ~37fps). Data comes from js/api.js.
(function () {
  "use strict";

  var COLS = [
    { key: "time",     label: "TIME",   w: 5 },
    { key: "flightNo", label: "FLIGHT", w: 7 },
    { key: "city",     label: "CITY",   w: 16 },
    { key: "status",   label: "STATUS", w: 15 }   // longest: "DESCEND 38000FT"
  ];
  if (typeof window !== "undefined" && window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.cityTiles) COLS[2].w = window.FLIGHT_CONFIG.cityTiles;   // web phones: a narrower board
  var ALPHABET = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-./:";
  var L = ALPHABET.length;

  // Geometry matches the old CSS board exactly (34x52 tile, 2px side margin,
  // 16px column gap, 8px row gap) so header labels still line up.
  var TW = 34, TH = 52, PITCH = 38, COL_GAP = 16, ROW_GAP = 8;

  var STEP_MS = 160;        // one character flip
  var MIN_STEPS = 3, MAX_STEPS = 8;   // per-tile random riffle length (scatter)
  var OPEN_STEPS = [8, 14];           // the first flip at launch: one long riffle in from blank
  var BLANK_STEPS = 2;      // clearing to blank: short riffle
  var START_JITTER_MS = 400;          // random per-tile start, so tiles land independently

  var FG = "#846900";
  // Brightness follows the room's light at home base (YVR), wherever the board
  // is: a clear day brightest, a cloudy one in between, after sunset the OLED-safe night.
  // Each level: brightness on everything, and the map outlines' extra lift (2.6x night in all, by day).
  var THEMES = { night: { k: 0.8, lift: 0.8 }, cloudy: { k: 1.15, lift: 1.17 }, day: { k: 1.6, lift: 1.63 }, sunny: { k: 1.8, lift: 1.83 } };   // sunny: under SUNNY_CLOUD %
  var FADE_MS = 20000;   // keep in step with the filter transition in style.css
  var DAY_FROM_H = 7, DAY_TO_H = 19;               // Vancouver wall clock, until the sky is known
  var SUNNY_CLOUD = 20;
  function skyUrl(h) {   // at HOME (SETTINGS) when set, else YVR; free, no key
    h = h || { lat: 49.1947, lon: -123.1792 };
    return "https://api.open-meteo.com/v1/forecast?latitude=" + h.lat.toFixed(2) + "&longitude=" + h.lon.toFixed(2) +
      "&current=cloud_cover,weather_code&daily=sunrise,sunset&timezone=America%2FVancouver&forecast_days=1";
  }
  var SKY_MS = 30 * 60000, CLOUD_STALE_MS = 3 * 3600000;
  function minOfDay(iso) { var m = /T(\d\d):(\d\d)/.exec(iso || ""); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }
  // Open-Meteo -> {rise, set (minutes of the day), cloudy, at}. Clear = WMO 0/1 under 30% cloud.
  function skyOf(j, at) {
    var d = j.daily || {}, c = j.current || {};
    return { rise: minOfDay(d.sunrise && d.sunrise[0]), set: minOfDay(d.sunset && d.sunset[0]),
             cloudy: !(c.weather_code <= 1 && c.cloud_cover < 30), sunny: c.weather_code <= 1 && c.cloud_cover < SUNNY_CLOUD, at: at };
  }
  function nearest(list, v) { var b = 0; list.forEach(function (x, i) { if (Math.abs(x - v) < Math.abs(list[b] - v)) b = i; }); return b; }
  function themeAt(vanMs, sky) {
    var t = new Date(vanMs), m = t.getUTCHours() * 60 + t.getUTCMinutes();
    var up = sky && sky.rise != null && sky.set != null ? m >= sky.rise && m < sky.set : m >= DAY_FROM_H * 60 && m < DAY_TO_H * 60;
    if (!up) return "night";
    if (!sky || Date.now() - sky.at >= CLOUD_STALE_MS) return "day";
    return sky.cloudy ? "cloudy" : sky.sunny ? "sunny" : "day";
  }

  // Tiles carry plain letters only, as real Solari boards do: fold accents
  // (MONTRÉAL -> MONTREAL) and letters NFD can't split (ß, Ø, Æ, Ł…).
  var FOLD = { "ß": "SS", "Ø": "O", "Æ": "AE", "Œ": "OE", "Ł": "L", "Đ": "D", "Ð": "D", "Þ": "TH", "İ": "I", "ı": "I" };
  function plain(s) {
    s = String(s).toUpperCase().replace(/[ßØÆŒŁĐÐÞİı]/g, function (c) { return FOLD[c]; });
    return s.normalize ? s.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : s;
  }
  function pad(s, n) {
    s = plain(s == null ? "" : s).slice(0, n);
    while (s.length < n) s += " ";
    return s;
  }
  function ringIndex(ch) { var i = ALPHABET.indexOf(ch); return i < 0 ? 0 : i; }

  // The sequence of ring indices a tile shows to go from curIdx to targetIdx.
  // Real chars: a random-length run ending on the target, starting at
  // (target - steps), so tiles heading to the same letter pass different glyphs
  // instead of marching through the alphabet in unison. Blank: short riffle
  // forward from the current glyph, ending on blank. [] = nothing to do.
  function planFlip(curIdx, targetIdx, rand, span) {
    if (curIdx === targetIdx) return [];
    var seq = [], k;
    if (targetIdx === 0) {
      for (k = 1; k < BLANK_STEPS; k++) seq.push((curIdx + k) % L);
      seq.push(0);
      return seq;
    }
    var lo = span ? span[0] : MIN_STEPS, hi = span ? span[1] : MAX_STEPS;
    var steps = lo + ((rand() * (hi - lo + 1)) | 0);
    for (k = 1; k <= steps; k++) seq.push((targetIdx - steps + k + L * 10) % L);
    return seq;
  }

  // Tile top-left positions within the grid, row-major, plus grid size.
  function layout(rows) {
    var xs = [], x = 0;
    COLS.forEach(function (col, ci) {
      for (var i = 0; i < col.w; i++) xs.push(x + i * PITCH + 2);
      x += col.w * PITCH + (ci < COLS.length - 1 ? COL_GAP : 0);
    });
    var tiles = [];
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < xs.length; c++) tiles.push({ x: xs[c], y: r * (TH + ROW_GAP), row: r });
    }
    return { tiles: tiles, perRow: xs.length, width: x, height: rows * TH + (rows - 1) * ROW_GAP };
  }

  // Row values -> one character per tile, row-major.
  function rowChars(flight) {
    var s = "";
    COLS.forEach(function (col) { s += pad(flight ? flight[col.key] : "", col.w); });
    return s;
  }

  // ---- Browser-only below -------------------------------------------------
  function Board(canvas, rows) {
    var lay = layout(rows);
    var dpr = window.devicePixelRatio || 1;      // crisp on desktop; 1 on the TV
    canvas.width = lay.width * dpr; canvas.height = lay.height * dpr;
    canvas.style.width = lay.width + "px"; canvas.style.height = lay.height + "px";
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var atlas = buildAtlas(dpr);
    var tiles = lay.tiles.map(function (t) {
      return { x: t.x, y: t.y, row: t.row, cur: 0, from: 0, seq: null, startAt: 0 };
    });
    var active = [], running = false;

    function cell(i, sx, sy, sh, dx, dy, dh) {   // copy part of glyph i from the atlas
      ctx.drawImage(atlas, (i * TW + sx) * dpr, sy * dpr, TW * dpr, sh * dpr, dx, dy, TW, dh);
    }
    function drawStatic(t) {
      ctx.clearRect(t.x, t.y, TW, TH);
      cell(t.cur, 0, 0, TH, t.x, t.y, TH);
    }
    // One frame of a flip from glyph a to b at progress p (0..1): new top and
    // old bottom stay put; the moving leaf is the old top folding down to the
    // seam, then the new bottom opening from it, darkened as it turns edge-on.
    function drawFlip(t, a, b, p) {
      var hh = TH / 2;
      ctx.clearRect(t.x, t.y, TW, TH);
      cell(b, 0, 0, hh, t.x, t.y, hh);
      cell(a, 0, hh, hh, t.x, t.y + hh, hh);
      var h, shade;
      if (p < 0.5) {
        h = hh * (1 - p * 2); shade = p * 2;
        if (h > 0.5) { cell(a, 0, 0, hh, t.x, t.y + hh - h, h); shadeRect(t.x, t.y + hh - h, h, shade); }
      } else {
        h = hh * (p * 2 - 1); shade = 1 - (p * 2 - 1);
        if (h > 0.5) { cell(b, 0, hh, hh, t.x, t.y + hh, h); shadeRect(t.x, t.y + hh, h, shade); }
      }
    }
    function shadeRect(x, y, h, s) {
      ctx.fillStyle = "rgba(0,0,0," + (0.55 * s).toFixed(3) + ")";
      ctx.fillRect(x, y, TW, h);
    }

    function frame(now) {
      var still = [];
      for (var i = 0; i < active.length; i++) {
        var t = active[i];
        if (!t.seq) continue;                      // cancelled by a newer show()
        var el = now - t.startAt;
        if (el < 0) { still.push(t); continue; }
        var step = Math.floor(el / STEP_MS);
        if (step >= t.seq.length) {               // landed
          t.cur = t.seq[t.seq.length - 1]; t.seq = null;
          drawStatic(t);
          continue;
        }
        var a = step === 0 ? t.from : t.seq[step - 1];
        drawFlip(t, a, t.seq[step], (el - step * STEP_MS) / STEP_MS);
        still.push(t);
      }
      active = still;
      if (active.length) requestAnimationFrame(frame); else running = false;
    }
    function shownGlyph(t, now) {
      var el = now - t.startAt;
      if (el < 0) return t.from;
      var step = Math.min(Math.floor(el / STEP_MS), t.seq.length);
      return step === 0 ? t.from : t.seq[step - 1];
    }
    function kick() { if (!running && active.length) { running = true; requestAnimationFrame(frame); } }

    // Flip the board to new rows. Returns, per row that changes, its sound
    // window {row, startMs, endMs, tiles, ends: each tile's landing} relative to now.
    function show(flights, span) {   // span: [min, max] riffle steps instead of the usual
      var now = performance.now(), windows = {};

      active = active.filter(function (t) { return t.seq; });
      for (var r = 0; r < rows; r++) {
        var chars = rowChars(flights[r]);
        for (var c = 0; c < lay.perRow; c++) {
          var t = tiles[r * lay.perRow + c];
          var target = ringIndex(chars[c]);
          if (t.seq && t.target === target) continue;   // already flipping to this: leave it be
          if (t.seq) t.cur = shownGlyph(t, now);  // interrupted: restart from what's on screen
          var visible = t.cur;
          var seq = planFlip(visible, target, Math.random, span);
          if (t.seq && !seq.length) { t.seq = null; drawStatic(t); }
          if (!seq.length) continue;
          if (!t.seq) active.push(t);
          t.from = visible; t.seq = seq; t.target = target;
          t.startAt = now + Math.random() * START_JITTER_MS;
          var end = t.startAt + seq.length * STEP_MS - now;
          var w = windows[r] || (windows[r] = { row: r, startMs: Infinity, endMs: 0, tiles: 0, ends: [] });
          w.startMs = Math.min(w.startMs, t.startAt - now); w.endMs = Math.max(w.endMs, end); w.tiles++;
          w.ends.push(end);
        }
      }
      kick();
      return Object.keys(windows).map(function (k) { return windows[k]; });
    }

    // Instantly blank every tile (used under the OLED blackout).
    function clear() {
      active = []; running = false;
      tiles.forEach(function (t) { t.seq = null; t.cur = 0; });
      ctx.clearRect(0, 0, lay.width, lay.height);
      tiles.forEach(drawStatic);
    }

    // New glyph colour: redraw the atlas; settled tiles repaint now, flipping ones on their next frame.

    tiles.forEach(drawStatic);
    return { show: show, clear: clear, tiles: tiles };
  }

  // Each ring glyph drawn once: dark tile, amber glyph, black seam. Frames only
  // copy from this, never draw text.
  function buildAtlas(dpr) {
    var a = document.createElement("canvas");
    a.width = L * TW * dpr; a.height = TH * dpr;
    var g = a.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.font = "800 40px 'Helvetica Neue', Arial, sans-serif";
    g.textAlign = "center"; g.textBaseline = "middle";
    for (var i = 0; i < L; i++) {
      var x = i * TW, hh = TH / 2;
      g.save();
      roundRect(g, x, 0, TW, TH, 4); g.clip();   // wide glyphs (W, M) stay inside their tile
      // Each half is a separate flap: lit from above, so the top flap is a touch
      // lighter and both fade darker toward the split.
      var top = g.createLinearGradient(0, 0, 0, hh);
      top.addColorStop(0, "#191919"); top.addColorStop(1, "#111111");
      g.fillStyle = top; g.fillRect(x, 0, TW, hh);
      var bot = g.createLinearGradient(0, hh, 0, TH);
      bot.addColorStop(0, "#0d0d0d"); bot.addColorStop(1, "#121212");
      g.fillStyle = bot; g.fillRect(x, hh, TW, hh);
      g.fillStyle = FG; g.fillText(ALPHABET[i], x + TW / 2, hh + 2);
      // The split: a clear 3px gap between flaps, with a faint highlight on the
      // bottom flap's top edge so it reads as two plates, not a drawn line.
      g.fillStyle = "#000"; g.fillRect(x, hh - 1.5, TW, 3);
      g.fillStyle = "rgba(255,255,255,0.04)"; g.fillRect(x, hh + 1.5, TW, 1);
      // Hinge pins at each end of the split, as on a real Solari module.
      g.fillStyle = "#000"; g.fillRect(x, hh - 3, 3, 6); g.fillRect(x + TW - 3, hh - 3, 3, 6);
      g.restore();
    }
    return a;
  }
  function roundRect(g, x, y, w, h, r) {   // ctx.roundRect isn't on older Tizen engines
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }

  function buildHeader(container) {
    var hrow = document.createElement("div");
    hrow.className = "row header";
    COLS.forEach(function (col) {
      var c = document.createElement("div");
      c.className = "col label";
      c.textContent = col.label;
      c.style.width = (col.w * PITCH) + "px";
      hrow.appendChild(c);
    });
    container.insertBefore(hrow, container.firstChild);
  }

  // Integer points along x=ax*sin(t), y=ay*sin(2t), each 1px from the last
  // (8-neighbour), starting and ending at the centre.
  function driftPath(ax, ay) {
    var pts = [[0, 0]];
    for (var i = 1; i <= 4000; i++) {
      var t = i / 4000 * 2 * Math.PI;
      var p = [Math.round(ax * Math.sin(t)), Math.round(ay * Math.sin(2 * t))], q = pts[pts.length - 1];
      if (p[0] !== q[0] || p[1] !== q[1]) pts.push(p);
    }
    if (pts.length > 1 && pts[pts.length - 1][0] === 0 && pts[pts.length - 1][1] === 0) pts.pop();
    return pts;
  }

  function hhmm(ms) { var d = new Date(ms); return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0"); }
  // UTC offset label: 60 -> "UTC+1", -330 -> "UTC-5:30", 0 -> "UTC".
  function utcLabel(min) {
    if (!min) return "UTC";
    var a = Math.abs(min), m = a % 60;
    return "UTC" + (min < 0 ? "\u2212" : "+") + Math.floor(a / 60) + (m ? ":" + String(m).padStart(2, "0") : "");
  }
  // Zone name for the clock (PST, CET, JST...). The browser's time zone data
  // names US/Canada (en-US), Europe (en-GB), Australia/NZ and India zones; this
  // table covers common zones it leaves as "GMT+9". [standard, summer].
  var ZONE_ABBR = {
    "Europe/Dublin": ["GMT", "IST"], "Europe/London": ["GMT", "BST"], "Europe/Lisbon": ["WET", "WEST"],
    "Europe/Istanbul": ["TRT"], "Europe/Moscow": ["MSK"], "Asia/Jerusalem": ["IST", "IDT"], "Africa/Cairo": ["EET", "EEST"],
    "Asia/Tokyo": ["JST"], "Asia/Seoul": ["KST"], "Asia/Shanghai": ["CST"], "Asia/Chongqing": ["CST"], "Asia/Taipei": ["CST"],
    "Asia/Hong_Kong": ["HKT"], "Asia/Macau": ["CST"], "Asia/Singapore": ["SGT"], "Asia/Kuala_Lumpur": ["MYT"],
    "Asia/Bangkok": ["ICT"], "Asia/Saigon": ["ICT"], "Asia/Ho_Chi_Minh": ["ICT"], "Asia/Manila": ["PHT"],
    "Asia/Jakarta": ["WIB"], "Asia/Makassar": ["WITA"], "Asia/Karachi": ["PKT"], "Asia/Kathmandu": ["NPT"],
    "Asia/Qatar": ["AST"], "Asia/Riyadh": ["AST"], "Asia/Bahrain": ["AST"], "Asia/Kuwait": ["AST"], "Asia/Tehran": ["IRST"],
    "Africa/Johannesburg": ["SAST"], "Africa/Nairobi": ["EAT"], "Africa/Addis_Ababa": ["EAT"], "Africa/Lagos": ["WAT"],
    "America/Sao_Paulo": ["BRT"], "America/Buenos_Aires": ["ART"], "America/Argentina/Buenos_Aires": ["ART"],
    "America/Bogota": ["COT"], "America/Lima": ["PET"], "America/Santiago": ["CLT", "CLST"], "America/Caracas": ["VET"],
    "America/Panama": ["EST"], "America/St_Johns": ["NST", "NDT"]
  };
  var ZONE_LOCALES = ["en-US", "en-GB", "en-AU", "en-NZ", "en-IN"];
  function zoneOffset(tz, ms) {   // minutes east of UTC in `tz` at `ms`
    var p = {}; new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = Number(x.value); });
    return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000) / 60000);
  }
  function zoneName(tz, ms, offMin) {
    try {
      var t = ZONE_ABBR[tz];
      if (t) {
        var y = new Date(ms).getUTCFullYear(), std = Math.min(zoneOffset(tz, Date.UTC(y, 0, 1)), zoneOffset(tz, Date.UTC(y, 6, 1)));
        return t[1] && zoneOffset(tz, ms) > std ? t[1] : t[0];
      }
      for (var i = 0; i < ZONE_LOCALES.length; i++) {
        var n = new Intl.DateTimeFormat(ZONE_LOCALES[i], { timeZone: tz, timeZoneName: "short" }).formatToParts(new Date(ms))
          .filter(function (x) { return x.type === "timeZoneName"; })[0];
        if (n && !/^(GMT|UTC)[+-]/.test(n.value)) return n.value;
      }
    } catch (e) {}   // unknown zone or no Intl time zones: the offset label
    return utcLabel(offMin);
  }
  // Our (Vancouver) time big; away from YVR, the airport's local time under it.
  function tickClock() {
    var el = document.getElementById("clock"), sub = document.getElementById("clock-local");
    if (!el) return;
    var A = window.FlightAPI, room = A.roomNowMs();
    el.textContent = hhmm(room);
    if (!sub) return;
    var lt = document.querySelector("#mode-title .lt");
    if (lt) localClock(lt);
    if (A.isHome()) { sub.style.display = "none"; return; }
    localClock(sub);
    sub.style.display = "";
  }
  // The airport's own time into `el`: "02:27 EST", "+1" when its date is ahead of Vancouver's.
  function localClock(el) {
    var A = window.FlightAPI, room = A.roomNowMs(), local = A.nowMs(), off = Math.round((local - Date.now()) / 60000);
    var tz = (window.FLIGHT_PORT_TZ || {})[A.airport().iata];
    var day = Math.floor(local / 86400000) - Math.floor(room / 86400000);
    el.textContent = hhmm(local) + " " + (tz ? zoneName(tz, Date.now(), off) : utcLabel(off));
    if (day) { var d = document.createElement("sup"); d.textContent = day > 0 ? "+" + day : "\u2212" + -day; el.appendChild(d); }
  }

  // SETTINGS > AIRPORT: airports matching typed text, best first: code, then city
  // starting with it, then city containing it. ports: FlightPorts() objects.
  function withSchedule(ports) { var S = window.FlightSchedule; return S ? ports.filter(function (p) { return S.hasSchedule(p.icao); }) : ports; }   // no schedule feed, no board to open
  function findPorts(q, ports, max) {
    q = (q || "").trim().toUpperCase();
    if (!q) return [];
    function rank(p) {
      var c = (p.city || "").toUpperCase();
      return p.iata === q ? 0 : p.icao === q ? 1 : c.indexOf(q) === 0 ? 2 : c.indexOf(q) > 0 ? 3 : 9;
    }
    return ports.map(function (p) { return { p: p, r: rank(p) }; }).filter(function (x) { return x.r < 9; })
      .sort(function (a, b) { return a.r - b.r || (b.p.hub ? 1 : 0) - (a.p.hub ? 1 : 0); })
      .slice(0, max || 6).map(function (x) { return x.p; });
  }
  // SETTINGS > HOME: Photon (OpenStreetMap geocoder) GeoJSON -> [{lat, lon, label}], duplicates dropped.
  function toPlaces(geo) {
    var seen = {};
    return ((geo && geo.features) || []).map(function (f) {
      var p = f.properties || {}, c = (f.geometry || {}).coordinates || [];
      var first = p.housenumber && p.street ? p.housenumber + " " + p.street : p.name || p.street || "";
      var label = [first, p.city || p.district || p.county || p.state].filter(Boolean).join(", ").toUpperCase();
      return { lat: c[1], lon: c[0], label: label };
    }).filter(function (x) {
      if (x.lat == null || !x.label || seen[x.label]) return false;
      return (seen[x.label] = true);
    });
  }

  function start() {
    var cfg = window.FLIGHT_CONFIG || {};
    var n = cfg.rows || 10;
    var wrap = document.getElementById("board");
    buildHeader(wrap);
    var board = Board(document.getElementById("board-canvas"), n);
    var titleEl = document.getElementById("mode-title");
    var MODES = ["DEPARTURES", "ARRIVALS"], mode = -1;   // index currently shown
    var map = window.FlightMap ? window.FlightMap(document.getElementById("map-canvas")) : null;
    var mapOn = false;
    var home = window.FlightAPI.airport();                 // remembered airport: map + radio start there
    if (map && !window.FlightAPI.isHome()) map.setView(home.lat, home.lon, map.homeZoom);
    if (window.FlightATC) window.FlightATC.setAirport(home.icao);

    // Until the flap sound is ready (~1s of clip rendering at launch, capped at
    // 2.5s), hold only the newest content, then flip once with its rattle, so
    // the opening flip isn't silent.
    // The launch splash (index.html) holds SPLASH_MS, fades over SPLASH_FADE_MS, then the board flips in;
    // everything loads underneath meanwhile.
    var SPLASH_MS = 2000, SPLASH_FADE_MS = 800, splash = document.getElementById("splash");
    var splashDone = new Promise(function (r) {
      if (!splash) { r(); return; }
      setTimeout(function () { splash.classList.add("gone"); setTimeout(function () { splash.remove(); r(); }, SPLASH_FADE_MS); }, SPLASH_MS);
    });
    var soundGate = Promise.all([splashDone, window.FlapSound && window.FlapSound.ready
      ? Promise.race([window.FlapSound.ready, new Promise(function (r) { setTimeout(r, 2500); })]) : null]);
    var held = null;
    if (soundGate) soundGate.then(function () { soundGate = null; if (held) { flipNow(held); held = null; } });
    // The first real board flips in as one long riffle (no placeholder rows first).
    var opened = false;
    function flip(flights) { if (soundGate) held = flights; else flipNow(flights); }
    function flipNow(flights) {
      var windows = board.show(flights, opened ? null : OPEN_STEPS);
      opened = true;
      if (window.FlapSound) {
        windows.forEach(function (w) { window.FlapSound.rattle(w.startMs, w.endMs, w.tiles, w.ends); });
      }
    }

    // Changes fade over FADE_MS (CSS transition + the map's lift); at launch, until
    // the first sky reading has been tried, they're instant.
    // SETTINGS > BRIGHTNESS: AUTO (the themes) or one of LEVELS, kept in localStorage.
    var LEVELS = [0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8], manual = null, ECO = 0.7, eco = false;   // ENERGY SAVING: whatever the level, 70% of it
    try { eco = window.localStorage.getItem("eco") === "1"; } catch (e) {}
    try { var lv0 = Number(window.localStorage.getItem("brightness")); if (LEVELS.indexOf(lv0) >= 0) manual = lv0; } catch (e) {}
    var FIXED_LIGHT = !!(window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.fixedLight);
    var theme = null, fading = false;
    function applyTheme(now) {   // now: a slider step, no slow fade
      var name = (manual != null ? "manual" + manual : themeAt(window.FlightAPI.roomNowMs(), sky)) + (eco ? " eco" : "");   // the room's daylight, wherever the board is
      if (name === theme) return;
      theme = name;
      var t = manual != null ? { k: manual, lift: manual } : THEMES[name.split(" ")[0]], html = document.documentElement;
      if (eco) t = { k: t.k * ECO, lift: t.lift * ECO };
      if (FIXED_LIGHT) t = { k: 1, lift: 1 };   // web: no OLED to protect, so no dimming
      if (now) html.classList.remove("fade");
      html.style.setProperty("--k", t.k);
      if (map) map.setLight(t.lift, fading && !now ? FADE_MS : 0);
      if (now && fading) setTimeout(function () { html.classList.add("fade"); }, 100);
    }
    function setBrightness(lv) {   // null: AUTO
      manual = lv;
      try { if (lv == null) window.localStorage.removeItem("brightness"); else window.localStorage.setItem("brightness", String(lv)); } catch (e) {}
      applyTheme(true);
    }
    function levelNow() { return manual != null ? LEVELS.indexOf(manual) : nearest(LEVELS, THEMES[themeAt(window.FlightAPI.roomNowMs(), sky)].k); }
    function setEco(on) { eco = on; try { window.localStorage.setItem("eco", on ? "1" : "0"); } catch (e) {} applyTheme(true); }
    function brightnessRow() {
      return { name: "BRIGHTNESS", val: (manual != null ? "" : "AUTO") + (eco ? "  ECO" : ""), bar: manual != null ? { n: levelNow() + 1, of: LEVELS.length } : null, more: true,
               act: function () { pushScreen(brightnessScreen()); } };
    }
    function brightnessScreen() {   // LEVEL shows AUTO's level too; moving it turns AUTO off
      return screen("BRIGHTNESS", function () {
        return [{ name: "AUTO", val: onOff(manual == null), act: function () { setBrightness(manual == null ? LEVELS[levelNow()] : null); renderSettings(); } },
                { name: "LEVEL", bar: { n: levelNow() + 1, of: LEVELS.length },
                  adj: function (d) { setBrightness(LEVELS[Math.max(0, Math.min(LEVELS.length - 1, levelNow() + d))]); renderSettings(); } },
                { name: "ENERGY SAVING", val: onOff(eco), act: function () { setEco(!eco); renderSettings(); } }];
      });
    }
    function startFading() {
      if (fading) return;
      fading = true;
      setTimeout(function () { document.documentElement.classList.add("fade"); }, 100);   // after the instant change has painted
    }
    var sky = null;   // a day's sunrise/sunset still fits the next if offline; cloud goes stale after CLOUD_STALE_MS
    function fetchSky() {
      if (document.hidden) return;
      fetch(skyUrl(window.FlightAlerts && window.FlightAlerts.home())).then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
        .then(function (j) { sky = skyOf(j, Date.now()); applyTheme(); })
        .catch(function (e) { console.warn("sky failed:", e); })
        .then(startFading);
    }
    fetchSky(); setInterval(fetchSky, SKY_MS);
    tickClock(); applyTheme();
    setInterval(function () { tickClock(); applyTheme(); }, 15000);

    var last = null, page = [0, 0];   // page: a busy airport's time slot up, per DEP / ARR
    function visible(b, i) { var ps = i === 0 ? b.depPages : b.arrPages; return ps ? ps[Math.min(page[i], ps.length - 1)] : i === 0 ? b.departures : b.arrivals; }
    function render(idx) {
      mode = idx;
      last.departures = visible(last, 0); last.arrivals = visible(last, 1);
      titleEl.textContent = MODES[mode];
      if (!window.FlightAPI.isHome()) {   // "DEPARTURES  YYZ", the airport in the clock's colour; the phone puts it on its own line
        var ap = document.createElement("span");
        ap.className = "ap"; ap.textContent = window.FlightAPI.airport().iata;
        titleEl.appendChild(ap);
      }
      if (!window.FlightAPI.isHome()) { var lt = document.createElement("div"); lt.className = "lt"; localClock(lt); titleEl.appendChild(lt); }   // away from home: its local time under the title
      var ps = mode === 0 ? last.depPages : last.arrPages;
      if (ps && ps.length > 1) {   // a busy airport's time slots: a segment per page, pages shown lit, this one filling over its PAGE_MS
        var bar = document.createElement("div"), cur = Math.min(page[mode], ps.length - 1);
        bar.className = "pgbar";
        for (var i = 0; i < ps.length; i++) { var seg = document.createElement("i"); if (i < cur) seg.className = "done"; if (i === cur) { seg.className = "on"; seg.appendChild(document.createElement("b")); } bar.appendChild(seg); }
        titleEl.appendChild(bar); paintBar();
      }
      flip(mode === 0 ? last.departures : last.arrivals);
    }
    var loading = false;
    function refresh(step) {   // move `step` boards along DEP/ARR (default: next; 0 = same)
      if (document.hidden || loading || mapOn) return;   // backgrounded, fetch in flight, or map up
      var next = (mode + (step == null ? 1 : step) + MODES.length) % MODES.length;
      if (step !== 0) page[next] = 0;
      loading = true;
      window.FlightAPI.getBoard().then(function (b) { last = b; render(next); })
        .catch(function (e) { console.warn("board refresh failed:", e); })
        .then(function () { loading = false; });
    }
    refresh();
    // Auto-advance every 60s. A board stays up (refreshed in place) while a plane on it is
    // moving: departures on the ground or below 1000ft, arrivals landing or rolling out. At most
    // HOLD_MAX_MS (3 minutes) per board, so a busy runway can't pin it. A very busy airport pages through
    // its time slots (api.js pagesOf), PAGE_MS each, then moves to the other board.
    var CYCLE_MS = cfg.refreshMs || 60000, HOLD_FT = 1000, HOLD_MAX_MS = 3 * 60000, PAGE_MS = 60000, shownAt = Date.now();
    var nextAt = 0;
    // The current page's segment: how much of its minute has gone. Frozen while the next page loads; a restart (a key) snaps back, never animates back.
    function paintBar() {
      var b = titleEl.querySelector(".pgbar .on b");
      if (!b || loading) return;
      var f = Math.min(1, Math.max(0, (Date.now() - shownAt) / PAGE_MS));
      b.style.transition = f < (b._f || 0) ? "none" : "";
      b.style.width = f * 100 + "%"; b._f = f;
    }
    function restartCycle(held) { nextAt = Date.now() + CYCLE_MS; if (!held) shownAt = Date.now(); }   // shownAt: when this board came up (any key or flip)
    restartCycle();
    setInterval(function () {
      if (!document.hidden && !mapOn) paintBar();
      if (document.hidden || mapOn || loading || Date.now() < nextAt) return;
      var now = Date.now(), rows = last && mode >= 0 ? (mode === 0 ? last.departures : last.arrivals) : [];
      var pages = last && mode >= 0 ? (mode === 0 ? last.depPages : last.arrPages) : null;
      if (pages && pages.length > 1 && now - shownAt < PAGE_MS) return;   // a busy airport's time slots each get longer
      var moving = mode === 0 ? function (r) { return !!r._roll || estAlt(r._climb, now) < HOLD_FT; } : function (r) { return estAlt(r._climb, now) < HOLD_FT || rolling(r); };
      // a busy (paged) board never holds
      if (!(pages && pages.length > 1) && rows.some(moving) && now - shownAt < HOLD_MAX_MS) { refresh(0); restartCycle(true); return; }
      if (pages && page[mode] < pages.length - 1) { page[mode]++; restartCycle(); render(mode); return; }   // the next time slot, from the data in hand (as the arrow keys): one clean flip, no fetch
      refresh(1); restartCycle();
    }, 1000);

    // Touchdown/takeoff detail: a plane under 500ft (landing, or climbing out)
    // has its real altitude fetched and shown every 10s, and a landing one also
    // as it passes 500/200/150ft (one area request, >= 5s apart). Only those
    // rows change; below 100ft it ticks every second along its descent rate (only
    // changed digit tiles flip). Other rows change only on refresh. Per-second
    // polling isn't possible: adsb.fi rate-limits (429).
    // Departures mirror it: on the ground, ground speed every 5s, ticked each
    // second along its acceleration on the takeoff roll; airborne (> 0ft), it
    // ticks every second to 100ft, then is fetched as it passes 150/200/250ft.
    // Arrivals: from touchdown, ARRIVED + ground speed every 10s until 0kt.
    var TURN_QUIET_MS = 3000;   // no poll just before the board turns: its flips would land mid-turn
    var CHECKS = [500, 200, 150], UP_CHECKS = [150, 200, 250], LIFT_FPM = 1500, MIN_POLL_MS = 5000, POLL_MS = 10000, lastPoll = 0, polling = false;
    function estAlt(c, now) { return c ? c.alt + c.vr * (now - c.t) / 60000 : Infinity; }
    function stamp(r, hex, at) { window.FlightAPI.markActual(hex, at); r.time = window.FlightAPI.clockOf(at); }   // exact liftoff/touchdown time
    function rolling(r) { return !!r._roll && r._roll.gs >= 40; }   // takeoff roll, not taxi
    function ticking(r, now) {    // changes every second between fixes
      if (mode === 1) return estAlt(r._climb, now) <= 100;           // landing countdown
      return r._roll ? r._roll.gs >= 40 && r._roll.acc > 0 : estAlt(r._climb, now) <= 100;
    }
    function liveNow(r, now) { return r._roll ? window.FlightAPI.rollStatus(r._roll, now) : window.FlightAPI.liveStatus(r._climb, now); }
    // baro rate lags at liftoff (often ~0): assume at least a gentle climb so the low digits move
    function liftClimb(c) { return c.alt <= 250 && c.vr < LIFT_FPM ? Object.assign({}, c, { vr: LIFT_FPM }) : c; }
    function inBand(r, now) {     // landing between 500 and 100ft; departing: on the ground or up to 250ft
      if (r._roll) return mode === 0 || r._roll.gs !== 0;
      if (mode === 0) return !!r._climb && r._climb.alt <= 250;
      var e = estAlt(r._climb, now);
      return !!r._climb && e <= 500 && (r._climb.vr < 0 ? e > 100 : r._climb.vr > 0);
    }
    function dueCheck(r, now) {   // in band, and a checkpoint just passed (landing) or 10s since the last fix
      if (!inBand(r, now)) return false;
      if (r._roll) return mode === 0 || now - lastPoll >= POLL_MS;   // departing: every MIN_POLL_MS
      var e = estAlt(r._climb, now);
      if (mode === 0) return now - lastPoll >= POLL_MS || UP_CHECKS.some(function (c) { return e >= c && c > (r._cpUp || 0); });
      return now - lastPoll >= POLL_MS || (r._climb.vr < 0 && CHECKS.some(function (c) { return e <= c && c < (r._cp || Infinity); }));
    }
    setInterval(function () {
      if (document.hidden || mapOn || loading || !last || mode < 0) return;
      var rows = mode === 0 ? last.departures : last.arrivals, now = Date.now();
      if (!polling && now - lastPoll >= MIN_POLL_MS && nextAt - now > TURN_QUIET_MS && rows.some(function (r) { return dueCheck(r, now); })) {
        polling = true; lastPoll = now;
        var watched = rows.filter(function (r) { return inBand(r, now); });   // only these rows change
        window.FlightAPI.freshFixes().then(function (fx) {
          var t = Date.now();
          watched.forEach(function (r) {
            var hex = (r._climb || r._roll || {}).hex, f = hex && fx[hex];
            if (!f) return;
            if (r._roll) {
              if (mode === 1 || f.ground || f.alt <= 0) {
                var p = r._roll, dt = (f.t - (p.t || 0)) / 1000;
                var acc = mode === 0 && p.t && dt > 0 ? Math.max(0, Math.min(8, (f.gs - p.gs) / dt)) : 0;   // kt/s
                r._roll = { gs: f.gs, acc: acc, t: f.t, hex: hex, phase: p.phase };
                r.status = window.FlightAPI.rollStatus(r._roll, t);
                return;
              }
              r._roll = null;                                   // lifted off: time wound back to 0ft
              r._climb = liftClimb({ alt: f.alt, vr: f.vr, t: f.t, phase: "ASCEND", hex: hex });
              UP_CHECKS.forEach(function (c) { if (f.alt >= c) r._cpUp = c; });
              stamp(r, hex, window.FlightAPI.nowMs() - (Date.now() - f.t) - window.FlightAPI.sinceLiftoff(r._climb));
              r.status = window.FlightAPI.liveStatus(r._climb, f.t);
              return;
            }
            if (f.ground) { if (mode === 1) { stamp(r, hex, window.FlightAPI.nowMs()); r._climb = null; r._roll = { gs: f.gs, hex: hex, phase: "ARRIVED" }; r.status = window.FlightAPI.rollStatus(r._roll); } return; }   // arrivals only
            r._climb = Object.assign({}, r._climb, f);
            if (mode === 0) { r._climb = liftClimb(r._climb); UP_CHECKS.forEach(function (c) { if (f.alt >= c) r._cpUp = c; }); }
            r.status = window.FlightAPI.liveStatus(r._climb, t);
            CHECKS.forEach(function (c) { if (f.alt <= c && c < (r._cp || Infinity)) r._cp = c; });   // passed for real
          });
          if (rows === (mode === 0 ? last.departures : last.arrivals) && !mapOn) flip(rows);
        }).catch(function (e) { console.warn("altitude poll failed:", e); })
          .then(function () { polling = false; });
      }
      var landed = false;
      rows.forEach(function (r) {   // countdown hit 0: it's down
        if (mode === 1 && r._climb && r._climb.vr < 0 && estAlt(r._climb, now) <= 0) {   // arrivals only
          landed = true;
          stamp(r, r._climb.hex, window.FlightAPI.nowMs());
          r._roll = { gs: r._climb.gs == null ? null : r._climb.gs, hex: r._climb.hex, phase: "ARRIVED" };   // last airborne speed until the next fix
          r._climb = null; r.status = window.FlightAPI.rollStatus(r._roll);
        }
      });
      if (!rows.some(function (r) { return ticking(r, now); })) { if (landed) flip(rows); return; }
      flip(rows.map(function (r) {
        return ticking(r, now) ? Object.assign({}, r, { status: liveNow(r, now) }) : r;
      }));
    }, 1000);

    // The live map is its own view, not part of the cycle: up/down opens it and
    // closes it again, back to the same board with fresh data.
    function setMap(on) {
      if (!map || on === mapOn) return;
      mapOn = on;
      if (map.isPicking()) { clearTimeout(pickTimer); map.pickCancel(); }
      if (window.FlapSound) window.FlapSound.crackle(on);
      titleEl.style.visibility = on ? "hidden" : "";   // map has no title
      showMenu(false);
      if (on) { wrap.style.visibility = "hidden"; map.show(); return; }   // hidden, not removed: keeps layout
      map.hide(); wrap.style.visibility = "";
      refresh(0);
    }

    // Remote: left/right = previous/next board (closing the map if open), with
    // the cycle restarted so it doesn't auto-advance moments later; up/down =
    // toggle the map. OK opens the menu below on either screen.
    // Back stays Tizen's exit.
    // OK opens a menu bottom right (the boards get RADIO and ALERTS only): OK toggles the focused
    // option, left/right move between options, up (or 7s idle) hides it.
    // ZOOM steps the map out a level (wrapping back in); PAN starts the airport
    // picker: arrows jump between airports, OK switches the board (schedule,
    // live data, tower radio) to that airport, 7s idle cancels.
    var MENU_IDLE_MS = 7000, menuEl = null, menuOpen = false, focus = null, menuTimer = null;
    var SLASH = '<path d="M4 4l16 20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
    var SUN_CLOUD = '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">' +
      '<circle cx="9" cy="10" r="3.5"/><path d="M9 3v1.5M2 10h1.5M4 5l1 1M14 5l-1 1"/>' +
      '<path d="M8 22h10a4 4 0 0 0 0-8 5.5 5.5 0 0 0-10.4 1.6A3.2 3.2 0 0 0 8 22z" fill="#000"/></g>';
    var MAGNIFIER = '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10" cy="12" r="6"/><path d="M14.5 16.5l5.5 5.5"/></g>';
    var CROSS = '<path d="M6 8l12 12M18 8L6 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';
    var ZOOM_ICON = '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10" cy="12" r="6"/><path d="M14.5 16.5l5.5 5.5M7.5 12h5M10 9.5v5"/></g>';
    var HOUSE = '<path d="M3 15l9-8 9 8M6 13v10h12V13M10 23v-6h4v6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';
    var CROSSHAIR = '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="14" r="5"/><path d="M12 4v4M12 20v4M2 14h4M18 14h4"/></g>';
    var BELL = '<path d="M6 19V13a6 6 0 0 1 12 0v6l2 2H4zM10 23a2 2 0 0 0 4 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';
    function svg(body) { return '<svg viewBox="0 0 24 28" width="44" height="52">' + body + "</svg>"; }
    function onOff(on) { return on ? "ON" : "OFF"; }
    var MENU = [   // most used first
      { act: function () { if (map && map.tracking()) map.trackStop(); else openKbd(); },   // tracking: X stops, back to the view before
        icon: function () { return svg(map && map.tracking() ? CROSS : MAGNIFIER); },
        label: function () { return (map && map.tracking()) || "TRACK"; } },
      { act: function () { if (map) zoomPick = { at: map.zoom() }; },   // opens the 1-5 row above, on the current level
        icon: function () { return svg(ZOOM_ICON); },
        label: function () { return map ? (map.zoom() - map.minZoom + 1) + "/" + (map.maxZoom - map.minZoom + 1) : ""; } },
      { act: function () { if (map && !map.isPanning()) openKbd(airportKbd()); },   // type an airport, or (the default) pick one on the map
        icon: function () { return svg(CROSSHAIR); },
        label: function () { var p = map && map.isPanning() ? map.panPort() : window.FlightAPI.airport(); return p ? p.iata : ""; } },
      { act: function () { if (window.FlightATC) window.FlightATC.toggle(true); },
        icon: function () { var A = window.FlightATC; return A ? A.icon(A.isOn() && A.available()) : ""; },
        label: function () { var A = window.FlightATC; return !A ? "" : !A.available() ? "N/A" : onOff(A.isOn()); },
        off: function () { return !!window.FlightATC && !window.FlightATC.available(); }, boards: true },
      { act: function () { if (map) map.weather(!map.weatherSwitch()); },   // the layers SETTINGS > WEATHER enables
        icon: function () { return svg(SUN_CLOUD + (map && map.isWeather() ? "" : SLASH)); },
        label: function () { return onOff(!!map && map.weatherSwitch()); } },
      { act: flyHome, icon: function () { return svg(HOUSE); }, label: function () { return "FLY HOME"; },
        hidden: function () { var hp = homePort(); return !hp || window.FlightAPI.airport().iata === hp.iata; } },
      Object.assign(alertSwitch(), { boards: true }),
      { act: function () { openSettings(); }, icon: function () { return svg(GEAR); }, label: function () { return "SETTINGS"; }, boards: true }
    ];
    // Alert settings (SETTINGS > ALERTS, js/alerts.js): every kind on its own; a showing alert that's now off goes.
    function alertsChanged() { if (alertNow && window.FlightAlerts && !window.FlightAlerts.wanted(alertNow)) dismissAlert(); }
    function toggle(g, k) {   // one setting as {get, set}
      var F = window.FlightAlerts;
      return { get: function () { return !!F.opts()[g][k]; }, set: function (v) { F.setOpt(g, k, v); alertsChanged(); } };
    }
    function alertToggles(g) {   // a group's on/offs, or every one with no group
      var F = window.FlightAlerts;
      if (!F) return [];
      if (!g) return alertToggles("special").concat(alertToggles("emergency"), alertToggles("spotter"));
      return g === "spotter" ? [toggle("spotter", "on")] : F.kinds[g].map(function (k) { return toggle(g, k[0]); });
    }
    function allLabel(ts) { var n = ts.filter(function (t) { return t.get(); }).length; return n === ts.length ? "ALL ON" : n ? "SOME ON" : "ALL OFF"; }
    function setAll(ts) { var to = ts.some(function (t) { return !t.get(); }); ts.forEach(function (t) { t.set(to); }); }
    // Quick menu ALERTS: on/off for the kinds SETTINGS > ALERTS enables, which it leaves as they are.
    function alertSwitch() {
      var F = window.FlightAlerts;
      return { act: function () { if (F) { F.power(!F.powered()); alertsChanged(); } },
               icon: function () { return svg(BELL + (F && F.powered() && F.isOn() ? "" : SLASH)); },
               label: function () { return onOff(!!F && F.powered()); } };
    }
    // Back to base (SETTINGS > AIRPORT, YVR until set): its board, radio and the local map around it.
    function homePort() {
      var iata = "YVR";
      try { iata = window.localStorage.getItem("homePort") || iata; } catch (e) {}
      return (window.FlightPorts ? window.FlightPorts() : []).filter(function (p) { return p.iata === iata; })[0] || null;
    }
    function flyHome() {
      var hp = homePort();
      if (!hp) return;
      if (map && map.isPanning()) map.panCancel();
      selectAirport(hp);
      if (map) map.setView(hp.lat, hp.lon, map.homeZoom);
    }
    function isOff(m) { return !!(m.off && m.off()); }
    // Options on offer right now (FLY HOME only away from YVR); the focus stays
    // on its option, or falls back to the one before it when that one goes away.
    function shown() { return MENU.filter(function (m) { return (mapOn || m.boards) && !(m.hidden && m.hidden()); }); }
    function focusIdx(list) {
      var i = list.indexOf(focus);
      if (i < 0) { i = focus ? Math.min(MENU.indexOf(focus), list.length) - 1 : 0; i = Math.max(0, i); focus = list[i]; }
      return i;
    }
    // Carousel: the focused option in the middle, its neighbours either side (wrapping).
    // Fewer than three options (the boards): each once, in order.
    function carousel(idx, n) { return n < 3 ? Array.from({ length: n }, function (_, i) { return i; }) : [(idx - 1 + n) % n, idx, (idx + 1) % n]; }
    function renderMenu(slide) {
      if (!menuEl) { menuEl = document.createElement("div"); menuEl.id = "map-menu"; document.body.appendChild(menuEl); }
      var list = shown(), f = focusIdx(list);
      menuEl.innerHTML = carousel(f, list.length).map(function (i) {
        var m = list[i];
        return '<div class="item' + (i === f ? " focus" : "") + (isOff(m) ? " off" : "") + '">' + m.icon() + "<span>" + m.label() + "</span></div>";
      }).join("");
      if (slide) {   // restart the slide-in so each press scrolls the row
        menuEl.classList.remove("slide-l", "slide-r"); void menuEl.offsetWidth; menuEl.classList.add(slide);
      }
    }
    // ZOOM's row of levels, floating above the menu: left/right move, OK zooms, Back/up closes.
    var zoomPick = null, zoomEl = null;
    function renderZoomPick() {
      if (!zoomEl) { zoomEl = document.createElement("div"); zoomEl.id = "zoom-pick"; document.body.appendChild(zoomEl); }
      if (!zoomPick) { zoomEl.style.display = "none"; return; }
      var segs = "";   // a bar per level, closest first, lit up to the one picked (the boards' page bars)
      for (var z = map.minZoom; z <= map.maxZoom; z++) segs += "<i" + (z <= zoomPick.at ? ' class="on"' : "") + "></i>";
      zoomEl.innerHTML = '<span class="zbar">' + segs + "</span>";
      zoomEl.style.display = "flex";
    }
    function zoomKey(code) {
      if (code === 37 || code === 39) zoomPick.at = Math.max(map.minZoom, Math.min(map.maxZoom, zoomPick.at + (code === 37 ? -1 : 1)));
      else if (code === 13) { map.zoomTo(zoomPick.at); zoomPick = null; }
      else if (code === 10009 || code === 27 || code === 38 || code === 40) zoomPick = null;
      else return false;
      showMenu(true);   // keeps the menu up (and its idle timer fresh) under the row
      return true;
    }
    // Weather layers: all at once from the menu, one by one in SETTINGS > WEATHER.
    var WX_RAIN = '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7 15h10a4 4 0 0 0-1-7.9A5 5 0 0 0 6.2 9 3 3 0 0 0 7 15z"/><path d="M8 19l-1 3M12 19l-1 3M16 19l-1 3"/></g>';
    var WX_WIND = '<path d="M3 10h11a3 3 0 1 0-3-3M3 15h15a3 3 0 1 1-3 3M3 20h7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';
    var WX_CLOUD = '<path d="M6 20h12a4.5 4.5 0 0 0-1.2-8.8A6 6 0 0 0 5.4 13 3.5 3.5 0 0 0 6 20z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>';
    var WX_INFO = '<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="14" r="9"/><path d="M12 13v6M12 9.5v.1"/></g>';
    var WX_LAYERS = [{ key: "rain", name: "RAIN/SNOW", icon: WX_RAIN }, { key: "wind", name: "WIND", icon: WX_WIND }, { key: "clouds", name: "CLOUDS", icon: WX_CLOUD },
                     { key: "info", name: "INFO", icon: WX_INFO }];
    function wxLabel() {
      var n = map ? WX_LAYERS.filter(function (l) { return map.isLayer(l.key); }).length : 0;
      return n === WX_LAYERS.length ? "ALL ON" : n ? "SOME ON" : "ALL OFF";
    }
    function showMenu(open, slide) {
      menuOpen = open;
      document.documentElement.classList.toggle("map-menu-open", open);
      if (!open) zoomPick = null;
      clearTimeout(menuTimer);
      if (map) renderZoomPick();
      if (open) { renderMenu(slide); menuEl.style.display = "flex"; menuTimer = setTimeout(function () { showMenu(false); }, MENU_IDLE_MS); }
      else {
        if (map && map.isPanning()) map.panCancel();   // idle or map closed mid-pick: back where it was
        if (menuEl) menuEl.style.display = "none";
      }
    }
    // Flap-style keyboard, for TRACK and for SETTINGS (HOME, AIRPORT). Digits on
    // top, letters below. OK types, Back deletes (closes when empty), ENTER runs
    // opts.enter(text). TRACK: 8 tiles, its own last row PICK ON MAP, and after two
    // characters the focus drops to the digits (airline + number). Text: SPACE row, longer entry.
    var KBD_LETTERS = ["1234567890".split(""), "ABCDEFGHIJ".split(""), "KLMNOPQRST".split(""), "UVWXYZ".split("").concat(["DEL", "ENTER"])];
    var KBD_IDLE_MS = 60000;
    var kbd = null, kbdEl = null, kbdTimer = null, pickTimer = null;
    // opts: {prompt, max, track, enter(text), back()}
    // TRACK offers the flight tracked last (any way: typed, picked, an alert's TRACK) for LAST_TRACK_MS: shown dim, ENTER tracks it.
    var LAST_TRACK_MS = 3600000;
    function lastTrack() {
      try { var l = JSON.parse(window.localStorage.getItem("lastTrack")); return l && l.hex && Date.now() - l.at < LAST_TRACK_MS ? l : null; } catch (e) { return null; }
    }
    function openKbd(opts) {
      opts = opts || { prompt: "FLIGHT OR CALLSIGN", max: 8, track: true, enter: trackEnter, back: function () { showMenu(true); } };
      showMenu(false);
      var last = opts.track ? lastTrack() : null, er = KBD_LETTERS.length - 1;
      var pick = opts.track || opts.airport, letters = opts.airport ? KBD_LETTERS.slice(1) : KBD_LETTERS;   // both can pick on the map instead of typing; airport codes are letters only
      kbd = { text: "", row: pick ? letters.length : 1, col: 0, msg: "", opts: opts, rows: letters.concat([[pick ? "PICK ON MAP" : "SPACE"]]), last: last };   // last: its own full-width row; TRACK opens on it
      if (last) { kbd.row = er; kbd.col = KBD_LETTERS[er].indexOf("ENTER"); }
      kbd.x = (kbd.col + 0.5) / kbd.rows[kbd.row].length;   // one OK tracks it again
      renderKbd();
    }
    function closeKbd() {
      kbd = null; clearTimeout(kbdTimer);
      if (kbdEl) kbdEl.style.display = "none";
    }
    function kbdBack() { var b = kbd.opts.back; closeKbd(); if (b) b(); }
    function renderKbd() {
      if (!kbdEl) { kbdEl = document.createElement("div"); kbdEl.id = "track-kbd"; document.body.appendChild(kbdEl); }
      var slots = [], max = kbd.opts.max;
      var ghost = !kbd.text && kbd.last ? kbd.last.query.slice(0, max) : "";
      for (var i = 0; i < max; i++) slots.push('<span class="key' + (i === kbd.text.length ? " cursor" : "") + (ghost ? " ghost" : "") + '">' + (kbd.text[i] || ghost[i] || "").replace(/[<&]/g, "") + "</span>");
      kbdEl.className = max > 8 ? "long" : "";
      kbdEl.innerHTML = '<div class="entry">' + slots.join("") + '</div><div class="msg">' + (kbd.msg || (ghost ? "LAST TRACKED \u00b7 ENTER OR TYPE" : kbd.opts.prompt)) + "</div>" +
        kbd.rows.map(function (row, r) {
          return '<div class="keys">' + row.map(function (k, c) {
            return '<span class="key' + (row.length === 1 ? " full" : k.length > 1 ? " wide" : "") + (r === kbd.row && c === kbd.col ? " focus" : "") + '">' + k + "</span>";
          }).join("") + "</div>";
        }).join("");
      kbdEl.style.display = "flex";
      clearTimeout(kbdTimer); kbdTimer = setTimeout(kbdBack, KBD_IDLE_MS);   // idle: as Back, so SETTINGS comes back
    }
    function kbdType(ch) {
      if (kbd.text.length >= kbd.opts.max || (ch === " " && (!kbd.text || / $/.test(kbd.text)))) return;
      kbd.text += ch; kbd.msg = "";
      if (kbd.opts.track && kbd.text.length === 2 && kbd.row > 0) { kbd.row = 0; kbd.col = Math.min(kbd.col, kbd.rows[0].length - 1); }   // airline done: on to the number
      if (kbd.opts.airport && kbd.text.length === kbd.opts.max) kbd.rows.some(function (row, r) { var c = row.indexOf("ENTER"); if (c < 0) return false; kbd.row = r; kbd.col = c; kbd.x = (c + 0.5) / row.length; return true; });   // a full code: on to ENTER
    }
    function trackEnter(q) {
      kbd.msg = "SEARCHING"; renderKbd();
      var seen = map && map.onMap(q);   // on screen already: its label may not be a callsign we could derive
      (seen ? Promise.resolve(seen) : window.FlightAPI.findFlight(q)).then(function (found) {
        if (!kbd || kbd.text !== q) return;
        if (!found || found.error !== undefined) {
          kbd.msg = !found ? "NOT FOUND" : found.error === 429 ? "LIMIT REACHED, TRY AGAIN SOON" : "SEARCH FAILED";
          renderKbd(); return;
        }
        closeKbd();
        if (!mapOn) { setMap(true); restartCycle(); }
        map.track(found); showMenu(true);
      });
    }
    function kbdKey(code) {
      var rows = kbd.rows, row = rows[kbd.row];
      if (code === 37 || code === 39) { kbd.col = (kbd.col + (code === 37 ? -1 : 1) + row.length) % row.length; kbd.x = (kbd.col + 0.5) / row.length; }
      else if (code === 38 || code === 40) {   // up/down keep the horizontal position (as Apple TV and Roku do); from a full-width key, the middle
        kbd.row = (kbd.row + (code === 38 ? -1 : 1) + rows.length) % rows.length;
        var n = rows[kbd.row].length;
        kbd.col = Math.max(0, Math.min(n - 1, Math.floor((kbd.x == null ? 0.5 : kbd.x) * n)));
      } else if (code === 13) {
        var k = row[kbd.col];
        if (k === "ENTER" && !kbd.text && kbd.last) {   // the dim last flight: straight to it, no search
          var l = kbd.last; closeKbd();
          if (!mapOn) { setMap(true); restartCycle(); }
          map.track({ hex: l.hex, cs: l.cs, query: l.query }); showMenu(true); return;
        }
        if (k === "ENTER") { var q = kbd.text.trim(); if (q) kbd.opts.enter(q); return; }
        if (k === "PICK ON MAP" && kbd.opts.airport) { closeKbd(); map.panStart(window.FlightAPI.airport()); showMenu(true); return; }   // the airport picker: arrows jump between airports
        if (k === "PICK ON MAP") {   // pick a plane on the map instead of typing
          if (map && map.pickStart()) { closeKbd(); pickTimer = setTimeout(function () { map.pickCancel(); showMenu(true); }, KBD_IDLE_MS); return; }
          kbd.msg = "NO PLANES ON MAP"; renderKbd(); return;
        }
        if (k === "DEL") kbd.text = kbd.text.slice(0, -1); else kbdType(k === "SPACE" ? " " : k);
      } else if (code === 10009 || code === 27 || code === 8) {
        if (!kbd.text || code === 27) { kbdBack(); return; }
        kbd.text = kbd.text.slice(0, -1); kbd.msg = "";
      } else if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code === 32 && !kbd.opts.track && !kbd.opts.airport)) kbdType(String.fromCharCode(code));   // a real keyboard (desktop)
      else return;
      renderKbd();
    }

    // SETTINGS: a list in the keyboard's style. Up/down move, OK opens or toggles,
    // Back goes up a level (closing at the top, back to the menu). HOME and AIRPORT
    // type on the keyboard, then pick from a list. Everything is kept in localStorage.
    var SETTINGS_IDLE_MS = 60000, PHOTON = "https://photon.komoot.io/api/";
    var setEl = null, setTimer = null, settings = null;   // settings: stack of screens {title, rows(), at}
    var GEAR = '<circle cx="12" cy="14" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="14" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/>' +
      '<path d="M12 5v2.5M12 20.5V23M4.2 9.5l2.2 1.3M17.6 17.2l2.2 1.3M4.2 18.5l2.2-1.3M17.6 10.8l2.2-1.3" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>';
    function screen(title, rows) { return { title: title, rows: rows, at: 0 }; }
    function openSettings() { showMenu(false); settings = [mainScreen()]; renderSettings(); }
    function closeSettings() { settings = null; clearTimeout(setTimer); if (setEl) setEl.style.display = "none"; }
    function hideSettings() { clearTimeout(setTimer); if (setEl) setEl.style.display = "none"; }   // while the keyboard is up
    function backToSettings() { if (settings) renderSettings(); }
    function pushScreen(sc) { settings.push(sc); renderSettings(); }
    function popScreen() { settings.pop(); if (settings.length) renderSettings(); else { closeSettings(); showMenu(true); } }
    function homeNow() { return window.FlightAlerts && window.FlightAlerts.home(); }
    function mainScreen() {
      return screen("SETTINGS", function () {
        var hp = homePort(), h = homeNow();
        return (FIXED_LIGHT ? [] : [brightnessRow()]).concat([{ name: "ALERTS", val: allLabel(alertToggles()), more: true, act: function () { pushScreen(alertsScreen()); } },
                { name: "WEATHER", val: wxLabel(), more: true, act: function () { pushScreen(weatherScreen()); } },
                { name: "VOLUME", more: true, act: function () { pushScreen(volumeScreen()); } },
                { name: "VIEW", val: map && map.isRetro() ? "RETRO" : "NORMAL", act: function () { if (map) map.setRetro(!map.isRetro()); renderSettings(); } },
                { name: "HOME", val: (h && h.label) || "NOT SET", act: askHome },
                { name: "AIRPORT", val: hp ? hp.iata + "  " + hp.city.toUpperCase() : "", act: askAirport }]);
      });
    }
    var VOL_NAMES = { radio: "RADIO", crackle: "CRACKLE", alerts: "ALERTS", flips: "FLIPS" };
    function volumeScreen() {   // a slider per sound, and DEFAULT for all
      var S = window.FlapSound;
      return screen("VOLUME", function () {
        if (!S) return [];
        return S.kinds.filter(function (k) { return k !== "radio" || !window.FlightATC || window.FlightATC.hasVolume(); }).map(function (k) {
          return { name: VOL_NAMES[k], bar: { n: S.level(k), of: S.max }, adj: function (d) { S.setLevel(k, S.level(k) + d); renderSettings(); } };
        }).concat([{ name: "DEFAULT", act: function () { S.kinds.forEach(function (k) { S.setLevel(k, null); }); renderSettings(); } }]);
      });
    }
    function allRow(ts) { return { name: "ALL", val: allLabel(ts()), act: function () { setAll(ts()); renderSettings(); } }; }
    function toggleRow(name, t) { return { name: name, val: onOff(t.get()), act: function () { t.set(!t.get()); renderSettings(); } }; }
    function alertsScreen() {
      function sub(g, name, next) { return { name: name, val: allLabel(alertToggles(g)), more: true, act: function () { pushScreen(next()); } }; }
      return screen("ALERTS", function () {
        return [allRow(function () { return alertToggles(); }), sub("special", "SPECIAL PLANES", function () { return kindsScreen("special", "SPECIAL PLANES"); }),
                sub("emergency", "EMERGENCIES", function () { return kindsScreen("emergency", "EMERGENCIES"); }), sub("spotter", "OVER HOME", spotterScreen)];
      });
    }
    function kindsScreen(g, title) {
      return screen(title, function () {
        return [allRow(function () { return alertToggles(g); })].concat(window.FlightAlerts.kinds[g].map(function (k) { return toggleRow(k[1], toggle(g, k[0])); }));
      });
    }
    function spotterScreen() {   // airliners about to pass over HOME
      var F = window.FlightAlerts;
      return screen("OVER HOME", function () {
        var o = F.opts().spotter, fts = F.spotFts;
        return [toggleRow("ALERTS", toggle("spotter", "on")),
                { name: "BELOW", val: o.maxFt.toLocaleString("en-US") + " FT",
                  act: function () { F.setOpt("spotter", "maxFt", fts[(fts.indexOf(o.maxFt) + 1) % fts.length]); renderSettings(); } },
                toggleRow("CLEAR SKIES ONLY", toggle("spotter", "clearOnly"))];
      });
    }
    function weatherScreen() {   // the same layers as the quick menu's WEATHER row
      return screen("WEATHER", function () {
        return WX_LAYERS.map(function (l) {
          var on = function () { return !!map && map.isLayer(l.key); };
          return { name: l.name, val: onOff(on()), act: function () { if (map) map.layer(l.key, !on()); renderSettings(); } };
        });
      });
    }
    function pickedTo() { settings = [settings[0]]; renderSettings(); }   // a choice made: back to the top list
    function askHome() {
      hideSettings();
      openKbd({ prompt: "ADDRESS OR PLACE", max: 24, back: backToSettings, enter: function (q) {
        kbd.msg = "SEARCHING"; renderKbd();
        var near = homeNow() || window.FlightAPI.airport();   // results near here first: the TV can't tell where it is
        fetch(PHOTON + "?limit=6&q=" + encodeURIComponent(q) + "&lat=" + near.lat + "&lon=" + near.lon)
          .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
          .then(function (g) {
            if (!kbd || kbd.text.trim() !== q || !settings) return;
            var places = toPlaces(g);
            if (!places.length) { kbd.msg = "NOT FOUND"; renderKbd(); return; }
            closeKbd();
            pushScreen(screen("HOME", function () {
              return places.map(function (pl) { return { name: pl.label, act: function () { window.FlightAlerts.setHome(pl); pickedTo(); } }; });
            }));
          })
          .catch(function (e) { console.warn("home search failed:", e); if (kbd) { kbd.msg = "SEARCH FAILED"; renderKbd(); } });
      } });
    }
    // The map menu's PAN: type an airport code (3 letters) to go there, or take the preselected PICK ON MAP.
    function airportKbd() {
      return { prompt: "AIRPORT CODE", max: 3, airport: true, back: function () { showMenu(true); }, enter: function (q) {
        var p = withSchedule(window.FlightPorts ? window.FlightPorts() : []).filter(function (x) { return x.iata === q; })[0];
        if (!p) { kbd.msg = "NOT FOUND"; renderKbd(); return; }
        closeKbd(); window.FlightUI.goAirport(p); showMenu(true);
      } };
    }
    function askAirport() {
      hideSettings();
      openKbd({ prompt: "AIRPORT CODE OR CITY", max: 16, back: backToSettings, enter: function (q) {
        var list = findPorts(q, withSchedule(window.FlightPorts ? window.FlightPorts() : []));
        if (!list.length) { kbd.msg = "NOT FOUND"; renderKbd(); return; }
        closeKbd();
        pushScreen(screen("AIRPORT", function () {
          return list.map(function (p) {
            return { name: p.iata + "  " + p.city.toUpperCase(), act: function () {
              try { window.localStorage.setItem("homePort", p.iata); } catch (e) {}
              pickedTo(); flyHome();
            } };
          });
        }));
      } });
    }
    function renderSettings() {
      if (!setEl) { setEl = document.createElement("div"); setEl.id = "settings"; document.body.appendChild(setEl); }
      var sc = settings[settings.length - 1], rows = sc.rows(), esc = function (t) { return String(t || "").replace(/[<&]/g, ""); };
      sc.at = Math.max(0, Math.min(sc.at, rows.length - 1));
      setEl.innerHTML = '<div class="title">' + sc.title + "</div>" + rows.map(function (r, i) {
        var val = r.bar ? '<span class="bar">' + Array.apply(null, Array(r.bar.of)).map(function (_, j) { return '<i' + (j < r.bar.n ? ' class="on"' : "") + "></i>"; }).join("") + "</span>"
                        : esc(r.val) + (r.more ? "  ›" : "");
        return '<div class="row' + (i === sc.at ? " focus" : "") + '"><span class="name">' + esc(r.name) + '</span><span class="val">' + val + "</span></div>";
      }).join("");
      setEl.style.display = "flex";
      clearTimeout(setTimer); setTimer = setTimeout(closeSettings, SETTINGS_IDLE_MS);
    }
    function settingsKey(code) {
      var sc = settings[settings.length - 1], rows = sc.rows();
      if (code === 38 || code === 40) { sc.at = (sc.at + (code === 38 ? -1 : 1) + rows.length) % rows.length; renderSettings(); }
      else if ((code === 37 || code === 39) && rows[sc.at].adj) rows[sc.at].adj(code === 39 ? 1 : -1);   // a slider row
      else if (code === 13 || (code === 39 && rows[sc.at].more)) rows[sc.at].act();
      else if (code === 10009 || code === 27 || code === 8 || code === 37) popScreen();
      return true;   // modal: nothing else gets keys while it's open
    }

    // Alerts (js/alerts.js): a banner on any screen with TRACK and DISMISS, gone
    // after ALERT_MS. Emergencies sound the alarm. Others arriving meanwhile wait
    // their turn, emergencies first.
    var ALERT_MS = 15000, alertEl = null, alertTimer = null, alertNow = null, alertQueue = [], alertFocus = 0;
    var COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    var ALERT_NEAR_NM = 100;   // as js/alerts.js NEAR_NM
    function offAirport(a) {   // {nm, brg} from the selected airport
      var ap = window.FlightAPI.airport(), R = Math.PI / 180, k = Math.cos(ap.lat * R);
      var dy = (a.lat - ap.lat) * 60, dx = (a.lon - ap.lon) * 60 * k;
      return { nm: Math.sqrt(dx * dx + dy * dy), brg: (Math.atan2(dx, dy) / R + 360) % 360, iata: ap.iata };
    }
    function fromAirport(a) {   // "18NM NE OF YVR"
      var o = offAirport(a);
      return Math.round(o.nm) + "NM " + COMPASS[Math.round(o.brg / 45) % 8] + " OF " + o.iata;
    }
    function farEmergency(a) { return a.kind === "emergency" && offAirport(a).nm > ALERT_NEAR_NM; }
    function nearPort(a) {      // emergencies are anywhere: the closest big airport
      var best = null, bd = Infinity, R = Math.PI / 180;
      (window.FlightPorts ? window.FlightPorts() : []).forEach(function (p) {
        var d = Math.acos(Math.min(1, Math.sin(a.lat * R) * Math.sin(p.lat * R) + Math.cos(a.lat * R) * Math.cos(p.lat * R) * Math.cos((a.lon - p.lon) * R)));
        if (d < bd) { bd = d; best = p; }
      });
      return best ? "NEAR " + (best.city || best.iata).toUpperCase() : "";
    }
    // Spotter alerts count down to overhead and stay until just after it.
    var SPOT_AFTER_MS = 5000, EMERGENCY_MS = 30000, alertTick = null;
    function showAlert(a) {
      if (a.kind === "spotter" && a.overAt + SPOT_AFTER_MS < Date.now()) return;   // waited in the queue past its moment
      if (alertNow) { if (a.kind === "rare" || a.kind === "military" || a.kind === "vip") alertQueue.push(a); else alertQueue.unshift(a); return; }
      alertNow = a; alertFocus = 0;
      var snd = window.FlapSound;
      if (snd) { if (a.kind === "emergency") snd.alarm(); else snd.chime(a.kind === "spotter"); }
      renderAlert();
      clearTimeout(alertTimer); alertTimer = setTimeout(dismissAlert, a.kind === "spotter" ? Math.max(3000, a.overAt + SPOT_AFTER_MS - Date.now()) : a.kind === "emergency" ? EMERGENCY_MS : ALERT_MS);
      clearInterval(alertTick); if (a.kind === "spotter") alertTick = setInterval(renderAlert, 1000);
    }
    function spotTitle(a) {
      var s = Math.round((a.overAt - Date.now()) / 1000);
      return a.title + (s > 0 ? " OVER YOU IN " + s + "S" : " OVERHEAD NOW");
    }
    function renderAlert() {
      if (!alertEl) { alertEl = document.createElement("div"); alertEl.id = "alert"; document.body.appendChild(alertEl); }
      var a = alertNow, spot = a.kind === "spotter", alt = a.alt ? Math.round(a.alt).toLocaleString("en-US") + "FT" : "";
      var info = a.kind === "airport" ? a.info : (spot ? [alt && "AT " + alt, a.type, a.cs !== a.title ? a.cs : ""]
                       : [a.who, a.cs || a.reg, a.kind === "rare" ? a.type : "", alt, farEmergency(a) ? nearPort(a) : fromAirport(a)]).filter(Boolean).join("  \u00b7  ");
      alertEl.className = a.kind;
      alertEl.innerHTML = '<div class="title">' + (spot ? spotTitle(a) : a.title).replace(/[<&]/g, "") + '</div><div class="info">' + info.replace(/[<&]/g, "") + '</div><div class="btns">' +
        (a.kind === "airport" ? ["SHOW BOARD", "NO"] : ["TRACK", "DISMISS"]).map(function (b, i) { return '<span class="btn' + (i === alertFocus ? " focus" : "") + '">' + b + "</span>"; }).join("") + "</div>";
      alertEl.style.display = "flex";
    }
    function dismissAlert() {
      clearTimeout(alertTimer); clearInterval(alertTick); alertNow = null;
      if (alertEl) alertEl.style.display = "none";
      if (alertQueue.length) setTimeout(function () { if (!alertNow && alertQueue.length) showAlert(alertQueue.shift()); }, 600);
    }
    // DISMISS / Back: that aircraft stays quiet for 30 min (js/alerts.js), queued alerts for it too.
    function muteAlert() {
      var hex = alertNow.hex;
      if (window.FlightAlerts && window.FlightAlerts.mute) window.FlightAlerts.mute(hex);
      alertQueue = alertQueue.filter(function (q) { return q.hex !== hex; });
      dismissAlert();
    }
    function alertKey(code) {   // -> true if the alert took the key
      if (!alertNow) return false;
      if (code === 37 || code === 39) { alertFocus = 1 - alertFocus; renderAlert(); return true; }
      if (code === 10009 || code === 27) { muteAlert(); return true; }
      if (code !== 13) return false;
      var a = alertNow;
      if (alertFocus === 1) { muteAlert(); return true; }
      dismissAlert();
      if (a.kind === "airport") { if (alertFocus === 0) selectAirport(a.port); return true; }   // the board follows; tracking goes on
      if (alertFocus === 0 && map) {
        if (!mapOn) { setMap(true); restartCycle(); }
        map.track({ hex: a.hex, cs: a.cs, query: a.cs || a.reg || a.hex.toUpperCase(),
                     notice: a.kind === "rare" ? a.title : "",
                     atc: farEmergency(a) && window.FlightATC ? window.FlightATC.nearest(a.lat, a.lon) : null,
                     zoom: a.kind === "spotter" ? 0 : a.kind === "emergency" ? 1 : null });   // overhead: CLOSE; emergency: LOCAL
      }
      return true;
    }
    if (window.FlightAlerts) window.FlightAlerts.start(showAlert);
    if (map) map.atAirport(function (p, label) {   // the tracked flight is at another airport: ask before switching the board to it
      var port = (window.FlightPorts ? window.FlightPorts() : []).filter(function (x) { return x.iata === p.iata; })[0] || p;
      showAlert({ kind: "airport", hex: "", title: (label || "FLIGHT") + " AT " + p.iata, info: String(port.city || p.city || "").toUpperCase() + "  \u00b7  SHOW ITS BOARD?", port: port });
    });

    var PAN_DIRS = { 37: "left", 38: "up", 39: "right", 40: "down" };
    function menuKey(code) {   // -> true if the menu took the key
      if (kbd) { kbdKey(code); return true; }
      if (settings) return settingsKey(code);
      if (zoomPick && zoomKey(code)) return true;
      if (map && map.isPicking()) {   // MAP key's plane picker: arrows move, OK tracks, Back back to the keyboard
        if (PAN_DIRS[code]) { map.pickMove(PAN_DIRS[code]); }
        else if (code === 13) { clearTimeout(pickTimer); var f = map.pickTake(); if (f) map.track(f); showMenu(true); }
        else if (code === 10009 || code === 27) { clearTimeout(pickTimer); map.pickCancel(); openKbd(); }
        else return false;
        clearTimeout(pickTimer); if (map.isPicking()) pickTimer = setTimeout(function () { map.pickCancel(); showMenu(true); }, KBD_IDLE_MS);
        return true;
      }
      if ((code === 10009 || code === 27) && !(map && map.isPanning())) {   // Back: closes the menu; with it closed, stops tracking
        if (menuOpen) { showMenu(false); return true; }
        if (mapOn && map && map.tracking()) { map.trackStop(); return true; }
      }
      if (map && map.isPanning()) {
        if (PAN_DIRS[code]) { map.panMove(PAN_DIRS[code]); showMenu(true); return true; }
        if (code === 13) { selectAirport(map.panPick()); showMenu(true); return true; }
        if (code === 10009 || code === 27) { map.panCancel(); showMenu(true); return true; }   // remote Back (Esc on desktop): keep the airport
        return false;
      }
      if (code === 13) { if (menuOpen) { var list = shown(), m = list[focusIdx(list)]; if (!isOff(m)) m.act(); } if (!kbd && !settings) showMenu(true); return true; }   // the keyboard / SETTINGS replace the menu
      if (!menuOpen) {
        if (mapOn && (code === 37 || code === 39)) { showMenu(true); return true; }   // on the map, left/right bring up the menu (up/down leave the map)
        return false;
      }
      if (code === 37 || code === 39) {
        var l = shown(), step = code === 37 ? -1 : 1;
        focus = l[(focusIdx(l) + step + l.length) % l.length];
        showMenu(true, step < 0 ? "slide-l" : "slide-r"); return true;
      }
      if (code === 38) { showMenu(false); return true; }
      return false;
    }

    // The board, live data and tower radio move to the picked airport; the
    // last one's schedule stays cached (js/schedule.js), so going back is free.
    function selectAirport(p) {
      if (!p || p.iata === window.FlightAPI.airport().iata) return;
      window.FlightAPI.setAirport(p);
      if (window.FlightATC) window.FlightATC.setAirport(p.icao);
      last = null; tickClock();
      if (mapOn) return;   // the board is hidden: its schedule is fetched when DEP/ARR is opened
      window.FlightAPI.getBoard().then(function (b) { if (window.FlightAPI.airport().iata === p.iata) { last = b; tickClock(); } })
        .catch(function (e) { console.warn("board prefetch failed:", e); });
    }

    var DOUBLE_MS = 300, tap = null;   // tap: a left/right press on a paged board, waiting for a second
    function pageCount() { var ps = last && mode >= 0 ? (mode === 0 ? last.depPages : last.arrPages) : null; return ps ? ps.length : 0; }
    function turnPage(d) {   // to the previous (-1) / next (1) page of this board
      var n = pageCount();
      if (n < 2 || mapOn) return;
      var cur = Math.min(page[mode], n - 1);
      if ((d > 0 && cur === n - 1) || (d < 0 && cur === 0)) { refresh(d); restartCycle(); return; }   // past the last (or before the first) page: the other board, as the cycle does
      page[mode] = cur + d;
      restartCycle(); render(mode);   // the new page's minute starts before its bar is drawn
    }
    function flushTap() { if (tap) { clearTimeout(tap.t); var c = tap.code; tap = null; turnPage(c === 37 ? -1 : 1); } }
    document.addEventListener("keydown", function (e) {
      var back = e.keyCode === 10009 || e.keyCode === 27;
      // A held Back must not close the menu and then stop the tracked flight.
      if (back && e.repeat && mapOn && map && map.tracking()) { e.preventDefault(); return; }
      // While tracking, Back belongs to the open menu even if an alert is visible.
      if (back && menuOpen && mapOn && map && map.tracking() && !kbd && !settings && menuKey(e.keyCode)) { e.preventDefault(); return; }
      // typing or in SETTINGS: keys stay there, alert or not
      if ((kbd || settings ? false : alertKey(e.keyCode)) || menuKey(e.keyCode)) { if (e.keyCode === 10009) e.preventDefault(); return; }
      if (e.keyCode === 38 || e.keyCode === 40) { setMap(!mapOn); restartCycle(); return; }
      if (e.keyCode !== 37 && e.keyCode !== 39) return;
      if (!mapOn && pageCount() > 1) {   // a paged board: one press turns the page, two switch DEP / ARR
        if (e.repeat) return;
        if (tap && tap.code === e.keyCode) { clearTimeout(tap.t); tap = null; refresh(1); restartCycle(); return; }
        flushTap();
        var code = e.keyCode;
        tap = { code: code, t: setTimeout(function () { tap = null; turnPage(code === 37 ? -1 : 1); }, DOUBLE_MS) };
        return;
      }
      if (mapOn) { showMenu(false); mapOn = false; map.hide(); wrap.style.visibility = ""; titleEl.style.visibility = ""; if (window.FlapSound) window.FlapSound.crackle(false); }
      refresh(e.keyCode === 37 ? -1 : 1);
      restartCycle();
    });

    // Hooks for the web build's phone layer (web/mobile.js); nothing here runs on the TV.
    window.FlightUI = {
      toggleSettings: function () { if (kbd) return; if (settings) closeSettings(); else openSettings(); },
      view: function () { return mapOn ? "map" : mode === 1 ? "arr" : "dep"; },
      show: function (v) {   // "map" | "dep" | "arr"
        if (v === "map") { if (!mapOn) setMap(true); restartCycle(); return; }
        var step = (v === "arr" ? 1 : 0) - mode;   // refresh() moves relative to the board shown (-1 before the first)
        if (mapOn) { showMenu(false); mapOn = false; map.hide(); wrap.style.visibility = ""; titleEl.style.visibility = ""; if (window.FlapSound) window.FlapSound.crackle(false); }
        refresh(step); restartCycle();
      },
      pager: function () {   // a busy airport's board: {n: page up, of: pages}, else null
        var ps = last && !mapOn && mode >= 0 ? (mode === 0 ? last.depPages : last.arrPages) : null;
        return ps && ps.length > 1 ? { n: Math.min(page[mode], ps.length - 1) + 1, of: ps.length } : null;
      },
      turn: turnPage,
      menu: function () {   // the quick menu without TRACK, ZOOM and PAN, which the phone has its own controls for
        var NAMES = { 3: "RADIO", 4: "WEATHER", 5: "FLY HOME", 6: "ALERTS", 7: "SETTINGS" };
        return shown().filter(function (m) { return MENU.indexOf(m) > 2; })
          .map(function (m) { return { name: NAMES[MENU.indexOf(m)], icon: m.icon(), label: m.label(), off: isOff(m), act: m.act }; });
      },
      track: function (q, done) {   // done(message): "" when tracking
        var seen = map && map.onMap(q);
        (seen ? Promise.resolve(seen) : window.FlightAPI.findFlight(q)).then(function (found) {
          if (!found || found.error !== undefined) { done(!found ? "NOT FOUND" : found.error === 429 ? "LIMIT REACHED, TRY AGAIN SOON" : "SEARCH FAILED"); return; }
          if (!mapOn) { setMap(true); restartCycle(); }
          map.track(found); done("");
        });
      },
      tracking: function () { return map ? map.tracking() : null; },
      stopTrack: function () { if (map && map.tracking()) map.trackStop(); },
      pan: function (dx, dy) { if (map && mapOn) map.panBy(dx, dy); },
      recenter: function () { if (map && mapOn) map.recenter(); },          // back to following the tracked flight
      trackedHex: function () { return map ? map.trackedHex() : null; },
      coverBottom: function (px) { if (map) map.coverBottom(px); },          // map px the phone's card and tabs hide
      findAirports: function (q) { return findPorts(q, withSchedule(window.FlightPorts ? window.FlightPorts() : []), 5); },
      goAirport: function (p) {   // the search box: show this airport's board and its local map
        if (!map) return;
        if (!mapOn) { setMap(true); restartCycle(); }
        if (p.iata !== window.FlightAPI.airport().iata) selectAirport(p);
        map.setView(p.lat, p.lon, map.homeZoom);
      },
      trackPlane: function (found) { if (map && mapOn) map.track(found); },   // found: a targets() plane, tracked as the TRACK picker does
      targets: function () { return map && mapOn ? map.targets() : { planes: [], ports: [] }; },   // phone tap boxes
      zoom: function (dir) { if (map) map.zoomTo(Math.max(map.minZoom, Math.min(map.maxZoom, map.zoom() + dir))); },
      kbdText: function (t) { if (!kbd) return; kbd.text = t.slice(0, kbd.opts.max); kbd.msg = ""; renderKbd(); },   // a native input drives the TRACK/HOME/AIRPORT keyboard
      kbdEnter: function () { if (!kbd) return; var q = kbd.text.trim(); if (q) kbd.opts.enter(q); },
      kbdMax: function () { return kbd ? kbd.opts.max : 0; },
      kbdBack: function () { if (kbd) kbdBack(); }
    };
    window.dispatchEvent(new Event("flightui"));

    // OLED care 1: every 15 min black out everything for 3s (all pixels off),
    // then repaint from blank so every tile flips in fresh.
    var stage = document.querySelector(".stage"), clockEl = document.getElementById("clock"), clockLocal = document.getElementById("clock-local");
    setInterval(function () {
      if (document.hidden) return;
      stage.style.opacity = "0"; clockEl.style.opacity = "0"; clockLocal.style.opacity = "0";
      setTimeout(function () {
        board.clear();
        stage.style.opacity = ""; clockEl.style.opacity = ""; clockLocal.style.opacity = "";
        refresh();
      }, 3000);
    }, 15 * 60000);

    // OLED care 2: drift the whole screen along a figure-eight through its
    // resting position (+-16px x, +-8px y), 1px at a time, one lap per 16 min,
    // so static edges never sit on fixed pixels and no move is visible.
    var path = driftPath(16, 8), di = 0;
    setInterval(function () {
      if (document.hidden) return;
      di = (di + 1) % path.length;
      document.body.style.transform = "translate(" + path[di][0] + "px," + path[di][1] + "px)";
    }, 16 * 60000 / path.length);

    document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });
  }

  if (typeof document !== "undefined") {
    var go = function () {
      // Draw the glyph atlas only after fonts settle, or it bakes in a fallback.
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(start); else start();
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go); else go();
  }

  // Node self-check: `node js/board.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert");
    var seed = 1, rand = function () { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

    for (var trial = 0; trial < 200; trial++) {
      var cur = (rand() * L) | 0, tgt = 1 + ((rand() * (L - 1)) | 0);
      var seq = planFlip(cur, tgt, rand);
      if (cur === tgt) { assert.deepStrictEqual(seq, []); continue; }
      assert.strictEqual(seq[seq.length - 1], tgt, "lands on target");
      assert.ok(seq.length >= MIN_STEPS && seq.length <= MAX_STEPS, "step count in range");
      for (var k = 1; k < seq.length; k++) assert.strictEqual(seq[k], (seq[k - 1] + 1) % L, "riffles forward");
    }
    var clr = planFlip(ringIndex("K"), 0, rand);
    assert.strictEqual(clr.length, BLANK_STEPS);
    assert.strictEqual(clr[clr.length - 1], 0, "clearing ends blank");
    assert.deepStrictEqual(planFlip(0, 0, rand), []);

    var H = function (h) { return Date.UTC(2026, 11, 12, h, 30); };
    assert.strictEqual(themeAt(H(6)), "night"); assert.strictEqual(themeAt(H(7)), "day");
    assert.strictEqual(themeAt(H(18)), "day"); assert.strictEqual(themeAt(H(19)), "night");
    assert.strictEqual(themeAt(H(0)), "night");
    assert.strictEqual(nearest([0.6, 0.8, 1, 1.2, 1.4, 1.6], 1.25), 3); assert.strictEqual(nearest([0.6, 1], 0.1), 0);
    var sk0 = { sunrise: ["2026-12-14T09:00"], sunset: ["2026-12-14T17:14"] };
    var sk = skyOf({ daily: sk0, current: { cloud_cover: 100, weather_code: 3 } }, Date.now());
    assert.strictEqual(themeAt(H(8), sk), "night", "before sunrise"); assert.strictEqual(themeAt(H(12), sk), "cloudy");
    assert.strictEqual(themeAt(H(17) + 15 * 60000, sk), "night", "after 17:14 sunset");
    assert.strictEqual(themeAt(H(12), Object.assign({}, sk, { cloudy: false })), "day");
    assert.strictEqual(themeAt(H(12), skyOf({ daily: sk0, current: { cloud_cover: 15, weather_code: 1 } }, Date.now())), "sunny");
    assert.strictEqual(themeAt(H(12), skyOf({ daily: sk0, current: { cloud_cover: 24, weather_code: 1 } }, Date.now())), "day", "24%: plain day");
    assert.strictEqual(themeAt(H(12), Object.assign({}, sk, { at: Date.now() - 4 * 3600000 })), "day", "stale cloud: plain day");
    assert.strictEqual(skyOf({ current: { cloud_cover: 10, weather_code: 0 } }, 0).cloudy, false);

    var starts = {};
    for (var s2 = 0; s2 < 20; s2++) starts[planFlip(0, ringIndex("T"), rand)[0]] = true;
    for (var s3 = 0; s3 < 20; s3++) { var ln = planFlip(0, ringIndex("T"), rand, OPEN_STEPS).length; assert.ok(ln >= 8 && ln <= 14, ln); }
    assert.ok(Object.keys(starts).length >= 4, "same target starts on different glyphs");

    var lay = layout(10);
    assert.strictEqual(lay.perRow, 43);
    assert.strictEqual(lay.tiles.length, 430);
    assert.strictEqual(lay.width, 43 * PITCH + 3 * COL_GAP);
    assert.strictEqual(lay.tiles[5].x, 5 * PITCH + COL_GAP + 2);       // first FLIGHT tile
    assert.strictEqual(lay.height, 10 * TH + 9 * ROW_GAP);
    assert.strictEqual(rowChars({ time: "13:45", flightNo: "CX837", city: "Hong Kong", status: "Departed" }).length, 43);
    ["DESCEND 38000FT", "PRE-BOARDING", "FINAL CALL"].forEach(function (st) {
      assert.strictEqual(rowChars({ status: st }).slice(-COLS[3].w).trim(), st, "status fits: " + st);
    });
    var dp = driftPath(16, 8);
    for (var j = 0; j < dp.length; j++) {
      var n2 = dp[(j + 1) % dp.length];
      assert.ok(Math.abs(n2[0] - dp[j][0]) <= 1 && Math.abs(n2[1] - dp[j][1]) <= 1, "drift moves 1px at a time, incl. wrap");
    }
    assert.deepStrictEqual(dp[0], [0, 0]);
    assert.strictEqual(Math.max.apply(null, dp.map(function (p) { return Math.abs(p[0]); })), 16);
    assert.strictEqual(Math.max.apply(null, dp.map(function (p) { return Math.abs(p[1]); })), 8);
    assert.strictEqual(pad("Montréal", 8), "MONTREAL");
    assert.strictEqual(pad("São Paulo-Guarulhos", 9), "SAO PAULO");
    assert.strictEqual(pad("Zürich", 6) + pad("Kraków", 6) + pad("Tromsø", 6) + pad("Düsseldorf", 3), "ZURICHKRAKOWTROMSODUS");
    assert.strictEqual(pad("İstanbul", 8), "ISTANBUL");
    assert.strictEqual(utcLabel(60), "UTC+1"); assert.strictEqual(utcLabel(0), "UTC");
    assert.strictEqual(utcLabel(-300), "UTC\u22125"); assert.strictEqual(utcLabel(330), "UTC+5:30"); assert.strictEqual(utcLabel(-570), "UTC\u22129:30");
    var JAN = Date.UTC(2026, 0, 15), JUL = Date.UTC(2026, 6, 15);
    assert.strictEqual(zoneName("America/Los_Angeles", JAN, -480), "PST"); assert.strictEqual(zoneName("America/Los_Angeles", JUL, -420), "PDT");
    assert.strictEqual(zoneName("America/Denver", JAN, -420), "MST"); assert.strictEqual(zoneName("Europe/Paris", JUL, 120), "CEST");
    assert.strictEqual(zoneName("Europe/Dublin", JAN, 0), "GMT"); assert.strictEqual(zoneName("Europe/Dublin", JUL, 60), "IST");
    assert.strictEqual(zoneName("Asia/Tokyo", JAN, 540), "JST"); assert.strictEqual(zoneName("Australia/Sydney", JAN, 660), "AEDT");
    assert.strictEqual(zoneName("Asia/Calcutta", JAN, 330), "IST"); assert.strictEqual(zoneName("Nowhere/Zone", JAN, 60), "UTC+1");
    assert.strictEqual(zoneOffset("Asia/Kathmandu", JAN), 345);
    var PP = [{ iata: "YVR", icao: "CYVR", city: "Vancouver", hub: true }, { iata: "YXX", icao: "CYXX", city: "Abbotsford" },
              { iata: "SEA", icao: "KSEA", city: "Seattle", hub: true }, { iata: "BFI", icao: "KBFI", city: "Seattle" }, { iata: "VAN", icao: "LTCI", city: "Van" }];
    assert.deepStrictEqual(findPorts("yvr", PP).map(function (p) { return p.iata; }), ["YVR"]);
    assert.deepStrictEqual(findPorts("seattle", PP).map(function (p) { return p.iata; }), ["SEA", "BFI"], "hub first");
    assert.deepStrictEqual(findPorts("van", PP).map(function (p) { return p.iata; }), ["VAN", "YVR"], "code beats city");
    assert.deepStrictEqual(findPorts(" ", PP), []);
    var pl = toPlaces({ features: [
      { geometry: { coordinates: [-123.01, 49.26] }, properties: { housenumber: "12", street: "Main St", city: "Burnaby" } },
      { geometry: { coordinates: [-123.01, 49.26] }, properties: { housenumber: "12", street: "Main St", city: "Burnaby" } },
      { geometry: { coordinates: [-123.1, 49.3] }, properties: { name: "Stanley Park", city: "Vancouver" } },
      { geometry: {}, properties: { name: "Nowhere" } }] });
    assert.deepStrictEqual(pl, [{ lat: 49.26, lon: -123.01, label: "12 MAIN ST, BURNABY" }, { lat: 49.3, lon: -123.1, label: "STANLEY PARK, VANCOUVER" }]);
    console.log("board.js self-check passed, drift steps: " + dp.length);
  }
})();
