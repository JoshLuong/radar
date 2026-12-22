// Live map: black screen, dim coastline/river/runway outlines, and each
// aircraft as a dot with its flight code. The outlines are drawn once into an
// offscreen canvas; each second only that image + the dots are redrawn.
// Positions come every FETCH_MS and are dead-reckoned (speed + track) between.
(function () {
  "use strict";

  // Drawn past the screen by the OLED drift's reach (board.js: +-16px x, +-8px y), so a shifted screen never shows the edge.
  var BLEED_X = 16, BLEED_Y = 8, SCREEN_H = (typeof window !== "undefined" && window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.screenH) || 1080,   // web phones: the window's shape
      W = ((typeof window !== "undefined" && window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.screenW) || 1920) + 2 * BLEED_X,   // web: wider windows
      H = SCREEN_H + 2 * BLEED_Y;
  // The view: centre + zoom level. ZOOM_NM is the screen height at each level (-1 closer, 0 close, 1 local,
  // 2 region, 3 continent, 4 world); the map starts on YVR at 1 (local). CLOSER is -1 so every level test
  // (ZOOM <= 1 and so on) reads as before, CLOSER counting as CLOSE.
  var MIN_ZOOM = -1, MAX_ZOOM = 4, ZOOM_NM = { "-1": 7, 0: 20, 1: 60, 2: 300, 3: 1500, 4: 10800 };
  var HOME_ZOOM = 1;   // LOCAL: the default view; CLOSE is one step further in
  var CENTER = { lat: 49.1947, lon: -123.1792 }, ZOOM = HOME_ZOOM;
  var PX_PER_NM = SCREEN_H / ZOOM_NM[HOME_ZOOM];
  function setCenter(lat, lon, zoom) { CENTER = { lat: lat, lon: lon }; ZOOM = zoom; PX_PER_NM = SCREEN_H / ZOOM_NM[zoom]; }
  var FETCH_MS = 10000, DRAW_MS = 1000, TRK_LOST_MS = 60000;
  var MAX_COAST_S = 30;                             // stop extrapolating stale positions

  // Weather radar: Environment Canada MSC GeoMet (free, open licence, CORS),
  // one WMS image for exactly the map's lat/lon box. Its 1km rain-rate mosaic
  // updates every ~6 min.
  var RADAR_MS = 5 * 60000, RW = 480, RH = 270;    // fetched coarse: it's blurred anyway
  // GeoMet's rain legend, light to extreme (sampled from its legend graphic).
  // Pixels are matched to the nearest entry to recover rain intensity 0..1.
  var LEGEND = [[150,203,255],[114,191,254],[64,174,254],[19,159,254],[0,165,235],[0,199,184],[0,229,140],[0,252,97],[0,235,64],[0,220,34],[0,203,0],[0,191,0],[0,176,0],[0,159,0],[0,144,0],[0,129,0],[0,112,0],[11,108,0],[85,152,0],[169,203,0],[254,254,0],[254,241,0],[254,224,0],[254,207,0],[254,197,0],[254,180,0],[254,163,0],[254,150,0],[254,133,0],[254,116,0],[254,102,0],[254,76,0],[254,42,0],[254,13,0],[254,0,25],[254,1,76],[254,2,121],[250,4,155],[216,20,171],[186,35,186],[152,51,203],[138,36,188],[123,21,174],[106,4,157],[93,0,140],[78,0,118],[61,0,92],[51,0,77]];
  function intensityOf(r, g, b) {
    var best = 0, bd = Infinity;
    for (var i = 0; i < LEGEND.length; i++) {
      var L = LEGEND[i], d = (L[0] - r) * (L[0] - r) + (L[1] - g) * (L[1] - g) + (L[2] - b) * (L[2] - b);
      if (d < bd) { bd = d; best = i; }
    }
    return best / (LEGEND.length - 1);
  }
  // Colour ramps per precipitation kind, [t, r, g, b, alpha]: light weather faint
  // and dull, climbing steadily to vivid and near-opaque at the heavy end. Rain t breakpoints follow GeoMet's legend: ~0.07 = 1mm/h,
  // ~0.21 = 4mm/h, ~0.36 = 12mm/h, ~0.64 = 50mm/h. Snow keeps its navy end
  // bright enough to read on the black map.
  var RAMPS = {
    rain: [[0, 132, 196, 96, 0.1], [0.1, 92, 160, 70, 0.15], [0.22, 46, 100, 46, 0.26], [0.32, 236, 226, 96, 0.48],
           [0.45, 236, 150, 52, 0.66], [0.58, 212, 52, 42, 0.8], [0.75, 182, 76, 152, 0.9], [1, 120, 50, 190, 0.96]],
    ice:  [[0, 240, 188, 194, 0.14], [0.15, 232, 112, 122, 0.36], [0.35, 214, 50, 50, 0.66], [0.7, 150, 28, 28, 0.88], [1, 130, 20, 40, 0.96]],
    snow: [[0, 150, 208, 228, 0.16], [0.15, 76, 152, 198, 0.42], [0.35, 44, 104, 168, 0.7], [0.7, 50, 70, 190, 0.9], [1, 70, 50, 200, 0.96]]
  };
  // Pull ramp colours toward grey: light weather by DESAT_LIGHT, the heaviest by DESAT_HEAVY.
  var EDGE_BLUR = 16;                     // px: how far weather edges fade out
  var COLOR_BLUR = 3;                     // px: how gently colours flow into each other inside
  var DESAT_LIGHT = 0.5, DESAT_HEAVY = 0.05, RADAR_ALPHA = 0.85;   // RADAR_ALPHA: whole weather layer, on top of each ramp's own alpha
  Object.keys(RAMPS).forEach(function (k) {
    RAMPS[k].forEach(function (r) {
      var y = 0.299 * r[1] + 0.587 * r[2] + 0.114 * r[3];
      var d = DESAT_LIGHT + (DESAT_HEAVY - DESAT_LIGHT) * r[0];
      for (var j = 1; j <= 3; j++) r[j] = Math.round(r[j] + (y - r[j]) * d);
    });
  });
  function rampAt(ramp, t) {
    for (var i = 1; i < ramp.length; i++) {
      if (t <= ramp[i][0]) {
        var a = ramp[i - 1], b = ramp[i], f = (t - a[0]) / (b[0] - a[0]);
        return [0, 1, 2, 3].map(function (j) { return a[j + 1] + (b[j + 1] - a[j + 1]) * f; });
      }
    }
    var z = ramp[ramp.length - 1]; return [z[1], z[2], z[3], z[4]];
  }
  // GeoMet surface precipitation type legend -> our kind + a fallback intensity
  // (used when the rain/snow rate layer has nothing at that pixel).
  var PTYPES = [
    [[254, 30, 13], "ice", 0.5], [[254, 203, 200], "ice", 0.1], [[254, 192, 7], "rain", 0.6],
    [[0, 128, 0], "rain", 0.45], [[0, 203, 0], "rain", 0.2], [[154, 253, 154], "rain", 0.05],
    [[155, 39, 175], "ice", 0.45], [[195, 109, 210], "ice", 0.2], [[224, 189, 230], "ice", 0.05],
    [[0, 0, 224], "snow", 0.5], [[71, 164, 240], "snow", 0.25], [[127, 223, 235], "snow", 0.05]];
  function ptypeOf(r, g, b) {
    var best = 0, bd = Infinity;
    for (var i = 0; i < PTYPES.length; i++) {
      var c = PTYPES[i][0], d = (c[0] - r) * (c[0] - r) + (c[1] - g) * (c[1] - g) + (c[2] - b) * (c[2] - b);
      if (d < bd) { bd = d; best = i; }
    }
    return PTYPES[best];
  }
  // Outside North America (GeoMet's composite) the radar is RainViewer's
  // (free for personal use, no key, global where radar exists). Since 2026 it
  // only serves its Universal Blue palette, so pixels are mapped back to
  // dBZ + rain/snow with its published colour table (rainviewer_api_colors_table.csv).
  var RV_API = "https://api.rainviewer.com/public/weather-maps.json";
  var RV_COLORS = { rain: [[-10,99,97,89,20],[-9,102,99,90,25],[-8,105,102,92,30],[-7,108,104,93,36],[-6,111,107,95,41],[-5,114,110,97,46],[-4,117,112,98,52],[-3,120,115,100,57],[-2,124,117,101,62],[-1,127,120,103,68],[0,130,123,105,73],[1,133,125,106,78],[2,136,128,108,84],[3,139,130,109,89],[4,142,133,111,94],[5,146,136,113,100],[6,158,147,117,110],[7,170,158,121,120],[8,182,169,126,130],[9,194,180,130,140],[10,206,192,135,150],[11,210,196,139,160],[12,214,200,143,170],[13,218,204,147,180],[14,222,208,151,190],[15,136,221,238,255],[16,108,209,235,255],[17,81,197,232,255],[18,54,186,229,255],[19,27,174,226,255],[20,0,163,224,255],[21,0,154,213,255],[22,0,145,202,255],[23,0,136,191,255],[24,0,127,180,255],[25,0,119,170,255],[26,0,112,163,255],[27,0,105,156,255],[28,0,98,149,255],[29,0,91,142,255],[30,0,85,136,255],[31,0,81,128,255],[32,0,78,120,255],[33,0,74,112,255],[34,0,71,104,255],[35,255,238,0,255],[36,255,224,0,255],[37,255,210,0,255],[38,255,197,0,255],[39,255,183,0,255],[40,255,170,0,255],[41,255,159,0,255],[42,255,149,0,255],[43,255,139,0,255],[44,255,129,0,255],[45,255,68,0,255],[46,242,54,0,255],[47,230,40,0,255],[48,217,27,0,255],[49,205,13,0,255],[50,193,0,0,255],[51,168,0,0,255],[52,143,0,0,255],[53,118,0,0,255],[54,93,0,0,255],[55,255,170,255,255],[56,255,159,255,255],[57,255,149,255,255],[58,255,139,255,255],[59,255,129,255,255],[60,255,119,255,255],[61,255,108,255,255],[62,255,98,255,255],[63,255,88,255,255],[64,255,78,255,255],[65,255,255,255,255],[75,0,255,0,255]],
    snow: [[-9,206,255,255,12],[-8,205,255,255,25],[-7,204,255,255,38],[-6,203,255,255,51],[-5,203,255,255,63],[-4,202,255,255,76],[-3,201,255,255,89],[-2,200,255,255,102],[-1,199,255,255,114],[0,199,255,255,127],[1,198,255,255,140],[2,197,255,255,153],[3,196,255,255,165],[4,195,255,255,178],[5,195,255,255,191],[6,194,255,255,204],[7,193,255,255,216],[8,192,255,255,229],[9,191,255,255,242],[10,191,255,255,255],[11,184,248,255,255],[12,178,242,255,255],[13,171,235,255,255],[14,165,229,255,255],[15,159,223,255,255],[16,152,216,255,255],[17,146,210,255,255],[18,139,203,255,255],[19,133,197,255,255],[20,127,191,255,255],[21,120,184,255,255],[22,114,178,255,255],[23,107,171,255,255],[24,101,165,255,255],[25,95,159,255,255],[26,91,155,255,255],[27,88,152,255,255],[28,85,149,255,255],[29,82,146,255,255],[30,79,143,255,255],[31,75,139,255,255],[32,72,136,255,255],[33,69,133,255,255],[34,66,130,255,255],[35,63,127,255,255],[36,59,123,255,255],[37,56,120,255,255],[38,53,117,255,255],[39,50,114,255,255],[40,47,111,255,255],[41,43,107,255,255],[42,40,104,255,255],[43,37,101,255,255],[44,34,98,255,255],[45,31,95,255,255],[46,27,91,255,255],[47,24,88,255,255],[48,21,85,255,255],[49,18,82,255,255],[50,15,79,255,255],[51,12,75,255,255],[52,9,72,255,255],[53,6,69,255,255],[54,2,66,255,255],[55,0,63,255,255],[56,0,59,255,255],[57,0,56,255,255],[58,0,53,255,255],[59,0,50,255,255],[60,0,47,255,255],[61,0,43,255,255],[62,0,40,255,255],[63,0,37,255,255],[64,0,34,255,255],[65,0,31,255,255],[66,0,27,255,255],[67,0,24,255,255],[68,0,21,255,255],[69,0,18,255,255],[70,0,15,255,255],[71,0,12,255,255],[72,0,9,255,255],[73,0,6,255,255],[74,0,2,255,255],[75,0,0,255,255]] };
  function inGeoMet(c) { return c.lat > 18 && c.lat < 75 && c.lon > -170 && c.lon < -50; }
  // dBZ -> our 0..1 intensity, via rain rate (Marshall-Palmer Z = 200R^1.6) on GeoMet's legend scale.
  var RATE_T = [[0.1, 0], [1, 0.07], [4, 0.21], [12, 0.36], [50, 0.64], [200, 1]];
  function dbzToT(dbz) {
    var r = Math.pow(Math.pow(10, dbz / 10) / 200, 1 / 1.6);
    if (r < RATE_T[0][0]) return null;
    for (var i = 1; i < RATE_T.length; i++) if (r <= RATE_T[i][0]) {
      var a = RATE_T[i - 1], b = RATE_T[i];
      return a[1] + (b[1] - a[1]) * Math.log(r / a[0]) / Math.log(b[0] / a[0]);
    }
    return 1;
  }
  // Below ~15 dBZ (0.3mm/h) RainViewer is mostly clear-air returns and clutter: a haze
  // over everything with a hole round each radar. GeoMet never sends those.
  var RV_MIN_DBZ = 15;
  function rvDecode(r, g, b, a) {   // -> [kind, t] | null
    var best = null, bd = Infinity;
    ["rain", "snow"].forEach(function (k) {
      RV_COLORS[k].forEach(function (c) {
        var d = (c[1] - r) * (c[1] - r) + (c[2] - g) * (c[2] - g) + (c[3] - b) * (c[3] - b) + (c[4] - a) * (c[4] - a);
        if (d < bd) { bd = d; best = [k, c[0]]; }
      });
    });
    var t = best && best[1] >= RV_MIN_DBZ ? dbzToT(best[1]) : null;
    return t == null ? null : [best[0], t];
  }
  // The map's lat/lon box (as the GeoMet request), for the radar's grid.
  function viewBox() {
    var dLat = (H / 2) / (60 * PX_PER_NM), dLon = (W / 2) / (60 * Math.cos(CENTER.lat * Math.PI / 180) * PX_PER_NM);
    return { s: CENTER.lat - dLat, n: CENTER.lat + dLat, w: CENTER.lon - dLon, e: CENTER.lon + dLon };
  }
  // Web Mercator world px at zoom z (x unwrapped, so views across the antimeridian stay contiguous).
  function mercPx(lat, lon, z) {
    var n = 256 * Math.pow(2, z), s = Math.sin(Math.max(-85, Math.min(85, lat)) * Math.PI / 180);
    return [(lon + 180) / 360 * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n];
  }
  function radarUrl(layer, style, nowMs) {
    var dLat = (H / 2) / (60 * PX_PER_NM), dLon = (W / 2) / (60 * Math.cos(CENTER.lat * Math.PI / 180) * PX_PER_NM);
    var f = function (v) { return v.toFixed(4); };
    return "https://geo.weather.gc.ca/geomet?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=" + layer + (style ? "&STYLES=" + style : "") +
      "&CRS=EPSG:4326&BBOX=" + [f(CENTER.lat - dLat), f(CENTER.lon - dLon), f(CENTER.lat + dLat), f(CENTER.lon + dLon)].join(",") +
      "&WIDTH=" + RW + "&HEIGHT=" + RH + "&FORMAT=image/png&TRANSPARENT=TRUE&t=" + Math.floor(nowMs / RADAR_MS);
  }

  // Outline colours at night; by day the board's brightness (board.js) plus
  // setLight's extra lift on the outlines brings them up, fading in step.
  var LINES = { coast: "#2a2306", river: "#1d1804", runway: "#3a3006", border: "#1d1804", road: "#0e0b01", town: "#2a2306" };
  // RETRO: the same lines in the board's yellow (DOT) at part strength. No blue in them, so a TV can't turn them grey.
  function dot(a) { return "rgba(132,105,0," + a + ")"; }
  var RETRO_LINES = { coast: dot(0.55), river: dot(0.35), runway: dot(0.6), border: dot(0.35), road: dot(0.15), town: dot(0.5) };
  var DOT = "#846900", DIM = "#3f3306";

  // lat/lon -> screen px (equirectangular, longitude scaled at the centre's
  // latitude; plain lat/lon grid at world zoom). Longitude wraps, so the far
  // side of the antimeridian lands next to the centre.
  function project(lat, lon) {
    var k = ZOOM === 4 ? 1 : Math.cos(CENTER.lat * Math.PI / 180);
    var dl = ((lon - CENTER.lon + 540) % 360) - 180;
    return [W / 2 + dl * 60 * k * PX_PER_NM, H / 2 - (lat - CENTER.lat) * 60 * PX_PER_NM];
  }

  // screen px -> [lat, lon]: the inverse of project() (the phone's drag and tap).
  function unproject(x, y) {
    var k = ZOOM === 4 ? 1 : Math.cos(CENTER.lat * Math.PI / 180);
    var lon = CENTER.lon + (x - W / 2) / (60 * k * PX_PER_NM);
    return [Math.max(-85, Math.min(85, CENTER.lat - (y - H / 2) / (60 * PX_PER_NM))), ((lon + 540) % 360) - 180];
  }

  // A line wholly outside the view (by its lon/lat box, worked out once): skip it.
  // Boxes wider than 90deg, or split by the wrap seam, are always drawn.
  function lineBox(l) {   // [west, south, east, north], worked out once
    var bb = l._bb;
    if (!bb) {
      bb = [180, 90, -180, -90];
      for (var i = 0; i < l.length; i++) {
        bb[0] = Math.min(bb[0], l[i][0]); bb[1] = Math.min(bb[1], l[i][1]);
        bb[2] = Math.max(bb[2], l[i][0]); bb[3] = Math.max(bb[3], l[i][1]);
      }
      l._bb = bb;
    }
    return bb;
  }
  function offScreen(l) {
    var bb = lineBox(l);
    if (bb[2] - bb[0] > 90) return false;
    var lo = project(bb[1], bb[0]), hi = project(bb[3], bb[2]);
    if (hi[0] < lo[0]) return false;
    return hi[0] < 0 || lo[0] > W || lo[1] < 0 || hi[1] > H;
  }

  // Is there water a big ship sails (a coast, or a Great Lakes shore) in the box {west, south, east, north}? Ships are only asked for
  // where there is: the map keeps only ferries, cruise ships and 150 m+ cargo/tankers, and no other lake carries those.
  // True when no coastline data has loaded.
  var SHIP_LAKES = { west: -93, south: 41, east: -74, north: 49.5 };   // Superior to the St. Lawrence: lakers and ocean freighters
  function waterIn(b) {
    var w = typeof window !== "undefined" ? window : {}, land = w.FLIGHT_LAND || {}, geo = w.FLIGHT_GEO || {}, world = w.FLIGHT_WORLD || {};
    var lakes = b.east >= SHIP_LAKES.west && b.west <= SHIP_LAKES.east && b.north >= SHIP_LAKES.south && b.south <= SHIP_LAKES.north ? land.lakes : null;
    var sets = [land.coast, lakes, geo.coast, world.c50].filter(function (x) { return x && x.length; });
    if (![land.coast, land.lakes, geo.coast, world.c50].some(function (x) { return x && x.length; })) return true;
    return sets.some(function (lines) {
      return lines.some(function (l) {
        var bb = lineBox(l);
        if (bb[2] < b.west || bb[0] > b.east || bb[3] < b.south || bb[1] > b.north) return false;
        for (var i = 1; i < l.length; i++) {
          var a = l[i - 1], c = l[i];   // [lon, lat]
          if (Math.max(a[0], c[0]) >= b.west && Math.min(a[0], c[0]) <= b.east && Math.max(a[1], c[1]) >= b.south && Math.min(a[1], c[1]) <= b.north) return true;
        }
        return false;
      });
    });
  }

  // n+1 points along the great circle a -> b ({lat, lon}), as [lat, lon].
  function gcPoints(a, b, n) {
    var R = Math.PI / 180, v = function (p) { return [Math.cos(p.lat * R) * Math.cos(p.lon * R), Math.cos(p.lat * R) * Math.sin(p.lon * R), Math.sin(p.lat * R)]; };
    var p = v(a), q = v(b), w = Math.acos(Math.max(-1, Math.min(1, p[0] * q[0] + p[1] * q[1] + p[2] * q[2]))), out = [];
    for (var i = 0; i <= n; i++) {
      var t = i / n, s = w < 1e-9 ? [1 - t, t] : [Math.sin((1 - t) * w) / Math.sin(w), Math.sin(t * w) / Math.sin(w)];
      var x = s[0] * p[0] + s[1] * q[0], y = s[0] * p[1] + s[1] * q[1], z = s[0] * p[2] + s[1] * q[2];
      out.push([Math.atan2(z, Math.sqrt(x * x + y * y)) / R, Math.atan2(y, x) / R]);
    }
    return out;
  }

  // Tracker view centre for a plane at lat/lon on `track` at zoom z: it sits
  // `lead` of the half-screen behind the centre, toward its trailing edge.
  function leadCenter(lat, lon, track, z, lead) {
    if (track == null) return { lat: lat, lon: lon };
    lead = lead == null ? 0.3 : lead;
    var px = SCREEN_H / ZOOM_NM[z], k = z === 4 ? 1 : Math.cos(lat * Math.PI / 180), rad = track * Math.PI / 180;
    var dx = lead * (W / 2) * Math.sin(rad), dy = -lead * (H / 2) * Math.cos(rad);   // centre's screen offset from the plane
    return { lat: lat - dy / (60 * px), lon: lon + dx / (60 * k * px) };
  }

  // Large airports (js/bigports.js) as objects; the picker snaps between them.
  var PORTS = null;
  function ports() {
    if (!PORTS) PORTS = ((typeof window !== "undefined" && window.FLIGHT_PORTS) || []).map(function (p) {
      return { iata: p[0], icao: p[1], lat: p[2], lon: p[3], city: p[4], hub: !!p[5], rw: p[6] || [] };
    });
    return PORTS;
  }
  var fieldList = null, mainFields = null;   // js/fields.js: large + medium airports, and small ones with an IATA code
  function fields() {
    if (!fieldList) fieldList = ((typeof window !== "undefined" && window.FLIGHT_FIELDS) || []).map(function (a) { return { iata: a[0] || a[1], icao: a[1], lat: a[2], lon: a[3], city: a[4], rwy: a[5] || 0, small: !!a[6] }; });
    return fieldList;
  }
  // The airport a plane is at: on the ground, or low, within AT_NM of it. -> field {iata, icao, lat, lon, city} | null.
  var AT_NM = 5, AT_FT = 3000;
  function atField(f) {
    if (!f || f.lat == null || !(f.ground || f.alt < AT_FT)) return null;
    var best = null, bd = AT_NM;
    guessFields().forEach(function (p) { if (!p.iata || p.iata.length !== 3) return; var d = bearingDist({ lat: f.lat, lon: f.lon }, p)[1]; if (d < bd) { bd = d; best = p; } });
    return best;
  }
  function guessFields() { return mainFields || (mainFields = fields().filter(function (p) { return !p.small; })); }   // landing/divert guesses: no strips
  // Zoomed far out: major hubs only. And only airports AeroDataBox has schedules for (js/schedule.js): the others have no board to show.
  function eligible(p, zoom) { var S = typeof window !== "undefined" && window.FlightSchedule; return (zoom >= 3 ? p.hub : true) && (!S || S.hasSchedule(p.icao)); }
  // Great-circle bearing (deg) and distance (nm) from a to b.
  function bearingDist(a, b) {
    var r = Math.PI / 180, f1 = a.lat * r, f2 = b.lat * r, dl = (b.lon - a.lon) * r;
    var y = Math.sin(dl) * Math.cos(f2), x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
    var c = Math.sin(f1) * Math.sin(f2) + Math.cos(f1) * Math.cos(f2) * Math.cos(dl);
    return [(Math.atan2(y, x) / r + 360) % 360, Math.acos(Math.max(-1, Math.min(1, c))) / r * 60];
  }
  var DIR_DEG = { up: 0, right: 90, down: 180, left: 270 };
  // How much a plane is using a runway, 0..1: lined up (within RWY_DEG either way), on its centreline
  // (RWY_XT_NM), low (under RWY_FT, or rolling on the ground) and within RWY_NM of an end. 1 on the runway.
  var RWY_DEG = 20, RWY_XT_NM = 0.8, RWY_FT = 3000, RWY_NM = 8;
  function runwayUse(p, rw) { var f = runwayFit(p, rw); return f ? f.use : 0; }
  function runwayFit(p, rw) {   // {use, xt} | null
    if (p.lat == null || p.track == null || !(p.ground ? p.gs > 30 : p.alt != null && p.alt < RWY_FT)) return null;
    var k = Math.cos(rw.a.lat * Math.PI / 180);
    var ux = (rw.b.lon - rw.a.lon) * 60 * k, uy = (rw.b.lat - rw.a.lat) * 60, L = Math.sqrt(ux * ux + uy * uy);
    if (!L) return null;
    ux /= L; uy /= L;
    var px = (p.lon - rw.a.lon) * 60 * k, py = (p.lat - rw.a.lat) * 60, along = px * ux + py * uy, xt = Math.abs(px * uy - py * ux);
    var hdg = Math.atan2(ux, uy) * 180 / Math.PI, off = Math.abs(((p.track - hdg) % 180 + 270) % 180 - 90);   // 0 = along it, either way
    var out = along < 0 ? -along : along > L ? along - L : 0;
    return off > RWY_DEG || xt > RWY_XT_NM || out > RWY_NM ? null : { use: 1 - out / RWY_NM, xt: xt };
  }
  // Wind field: Open-Meteo's 10m wind on a gx x gy lat/lon grid (rows north to south) -> u/v knots (u east, v north).
  function windGrid(bb, gx, gy) {
    var lat = [], lon = [];
    for (var j = 0; j < gy; j++) for (var i = 0; i < gx; i++) {
      lat.push((bb.n - j / (gy - 1) * (bb.n - bb.s)).toFixed(2)); lon.push((bb.w + i / (gx - 1) * (bb.e - bb.w)).toFixed(2));
    }
    return { lat: lat, lon: lon };
  }
  function toField(list, bb, gx, gy) {
    var u = [], v = [], c = [];
    list.forEach(function (p) {
      var s = p.current.wind_speed_10m || 0, d = (p.current.wind_direction_10m || 0) * Math.PI / 180;   // direction it blows FROM
      u.push(-s * Math.sin(d)); v.push(-s * Math.cos(d)); c.push(p.current.cloud_cover || 0);
    });
    return { bb: bb, gx: gx, gy: gy, u: u, v: v, c: c };
  }
  function windAt(f, lat, lon) {   // bilinear, clamped to the grid -> [u, v]
    var fx = Math.max(0, Math.min(1, (lon - f.bb.w) / (f.bb.e - f.bb.w))) * (f.gx - 1);
    var fy = Math.max(0, Math.min(1, (f.bb.n - lat) / (f.bb.n - f.bb.s))) * (f.gy - 1);
    var i = Math.min(f.gx - 2, Math.floor(fx)), j = Math.min(f.gy - 2, Math.floor(fy)), a = fx - i, b = fy - j;
    var at = function (arr) {
      var k = j * f.gx + i;
      return (arr[k] * (1 - a) + arr[k + 1] * a) * (1 - b) + (arr[k + f.gx] * (1 - a) + arr[k + f.gx + 1] * a) * b;
    };
    return [at(f.u), at(f.v)];
  }
  function inside(bb, f) { return bb.s >= f.s && bb.n <= f.n && bb.w >= f.w && bb.e <= f.e; }
  // METAR (aviationweather.gov JSON) -> "MVFR  ·  WIND 150° 11KT  ·  VIS 8SM  ·  CEIL 1,700FT  ·  RAIN  ·  10°C".
  function ceilingFt(m) {
    var c = (m.clouds || []).filter(function (l) { return /^(BKN|OVC|OVX)$/.test(l.cover) && l.base != null; })[0];
    return c ? c.base : null;
  }
  var WX_WORDS = { RA: "RAIN", SN: "SNOW", DZ: "DRIZZLE", FG: "FOG", BR: "MIST", HZ: "HAZE", FU: "SMOKE", GR: "HAIL", GS: "HAIL",
                   PL: "ICE PELLETS", SG: "SNOW GRAINS", UP: "PRECIP", FZ: "FREEZING", BL: "BLOWING", MI: "SHALLOW", SH: "SHOWERS", TS: "THUNDERSTORM", VC: "NEARBY" };
  function wxWords(s) {
    return (s || "").trim().split(/\s+/).filter(Boolean).map(function (t) {
      var lead = t[0] === "-" ? "LIGHT " : t[0] === "+" ? "HEAVY " : "";
      var codes = t.replace(/^[-+]/, "").match(/../g) || [];
      var late = function (c) { return c === "SH" || c === "TS" || c === "VC"; };
      var words = codes.filter(function (c) { return !late(c); }).concat(codes.filter(late)).map(function (c) { return WX_WORDS[c]; });
      return words.every(Boolean) && words.length ? lead + words.join(" ") : t;
    }).join("  ·  ");
  }
  function kmh(kt) { return Math.round(kt * 1.852); }
  var COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  function km(sm) { var k = sm * 1.609; return k < 2 ? k.toFixed(1) : String(Math.round(k)); }
  var SKY = { SKC: "CLEAR", CLR: "CLEAR", CAVOK: "CLEAR", NCD: "CLEAR", FEW: "MOSTLY CLEAR", SCT: "PARTLY CLOUDY", BKN: "MOSTLY CLOUDY", OVC: "OVERCAST", OVX: "SKY HIDDEN" };
  function skyOf(m) {   // the cloudiest layer reported
    var rank = ["SKC", "CLR", "CAVOK", "NCD", "FEW", "SCT", "BKN", "OVC", "OVX"], worst = m.cover || "";
    (m.clouds || []).forEach(function (l) { if (rank.indexOf(l.cover) > rank.indexOf(worst)) worst = l.cover; });
    return SKY[worst] || "";
  }
  // The weather card keeps the METAR's conditions, wind gusts and visibility limits.
  function metarTiles(m) {
    var sky = skyOf(m), wx = m.wxString ? wxWords(m.wxString) : "";
    var temp = m.temp != null ? Math.round(m.temp) + "\u00b0C" : "—";
    var speed = m.wspd == null ? "—" : m.wspd === 0 ? "CALM" : String(kmh(m.wspd)) + (m.wgst ? "-" + kmh(m.wgst) : "");
    var direction = m.wdir === "VRB" ? "VARIABLE" : m.wdir != null ? COMPASS[Math.round(m.wdir / 45) % 8] : "";
    var windLabel = m.wspd ? [direction, "WINDS"].filter(Boolean).join(" ") : "WINDS";
    var plus = typeof m.visib === "string" && /\+$/.test(m.visib), sm = parseFloat(m.visib);
    return [
      { value: temp, unit: "", label: [wx, sky].filter(Boolean).join("  ·  ") || "CONDITIONS" },
      { value: speed, unit: m.wspd ? "KM/H" : "", label: windLabel },
      { value: isNaN(sm) ? "—" : km(sm) + (plus ? "+" : ""), unit: isNaN(sm) ? "" : "KM", label: "VISIBILITY" }
    ];
  }
  function metarCard(m) {
    var tiles = metarTiles(m), condition = tiles[0].label === "CONDITIONS" ? "" : tiles[0].label;
    var direction = tiles[1].label.replace(/ ?WINDS$/, "");
    var wind = tiles[1].value === "CALM" ? "CALM" :
      (direction === "VARIABLE" ? "VARIABLE WIND " : "WIND ") + tiles[1].value +
      (tiles[1].unit ? " " + tiles[1].unit : "") + (direction && direction !== "VARIABLE" ? " FROM " + direction : "");
    var visibility = "VIS " + tiles[2].value + (tiles[2].unit ? " " + tiles[2].unit : "");
    return '<div class="wx-heading">' + [tiles[0].value, condition].filter(Boolean).map(cardText).join('  ·  ') +
      '</div><div class="wx-details">' + [wind, visibility].map(cardText).join('  ·  ') + '</div>';
  }
  function pt(e) { return e && e.lat != null ? e : null; }
  // Today's schedule (board or AeroDataBox: {dep, arr} rows with .at = IATA) -> a route, ends placed when known.
  function scheduledRoute(t, r) {
    if (!t || !t.dep || !t.arr || !t.dep.at || !t.arr.at) return null;
    var end = function (iata, city, pos) {   // placed from our airports (large, then medium), else the schedule's own position, else adsbdb's
      var byCode = function (x) { return x.iata === iata; }, p = ports().filter(byCode)[0] || (iata && fields().filter(byCode)[0]);
      if (p) return { lat: p.lat, lon: p.lon, city: p.city };
      var e = pos || (r && r.origin === iata && pt(r.from)) || (r && r.dest === iata && pt(r.to));
      return e ? { lat: e.lat, lon: e.lon, city: city || iata } : { city: city || iata };
    };
    // a dep row's city is where it's going, an arr row's where it came from
    return { iata: t.dep.flightNo || (r && r.iata) || "", origin: t.dep.at, dest: t.arr.at,
             from: end(t.dep.at, t.arr.city, t.dep.pos), to: end(t.arr.at, t.dep.city, t.arr.pos), airline: (r && r.airline) || "" };
  }
  // A flight that isn't airborne: AeroDataBox's schedule, no position. -> lines for the card.
  // now (ms): a flight 15 minutes to 2 hours past its departure that isn't live, and not due in yet, is DELAYED; a stale
  // "ON TIME" past that (it may be flying out of range, or landed) says nothing.
  function schedLines(label, l, now) {
    var d = l.dep, a = l.arr, st = d.status || "SCHEDULED";
    if (now != null && d.utc && now > d.utc && /^(ON TIME|SCHEDULED)$/.test(st)) {
      var ago = now - d.utc;
      st = ago >= 15 * 60000 && ago <= 2 * 3600000 && !(a.utc && now >= a.utc) ? "DELAYED" : ago >= 15 * 60000 ? "" : st;
    }
    var end = function (e, tag) { return e.time ? tag + " " + e.time + (e.at ? " " + e.at : "") : ""; };
    return [label, (a.city || d.at || "?").toUpperCase() + "  TO  " + (d.city || a.at || "?").toUpperCase(),
            [end(d, "DEP"), end(a, "ARR")].filter(Boolean).join("  \u00b7  "), "NO LIVE POSITION" + (st ? "  \u00b7  " + st : "")].filter(Boolean);
  }
  function cardText(value) {
    return String(value == null ? "" : value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function cardRoute(r, times, f, divert) {
    var from = r && r.from, to = r && r.to;
    var dep = times && times.dep, arr = times && times.arr;
    var origin = (r && r.origin) || (dep && dep.at), dest = (r && r.dest) || (arr && arr.at);
    if (!(from || to || origin || dest || (dep && dep.time) || (arr && arr.time))) return "";
    var endpoint = function (code, city, time, tag) {
      return '<div class="track-end"><strong>' + cardText(code || "?") + '</strong><span>' + cardText(city || "") + '</span>' +
        (time && time.time ? '<span>' + tag + ' ' + cardText(time.time) + '</span>' : '') + '</div>';
    };
    var progress = "", remain = "";
    if (f && !f.ground && to && pt(to) && f.gs > 50) {
      var nm = bearingDist(f, to)[1], mins = Math.round(nm / f.gs * 60);
      remain = Math.round(nm).toLocaleString("en-US") + ' NM  ·  ~' + (mins >= 60 ? Math.floor(mins / 60) + 'H ' : '') + (mins % 60) + 'M LEFT';
      if (from && pt(from) && !divert) {
        var total = bearingDist(from, to)[1];
        if (total > 0) progress = '<i style="width:' + Math.round(Math.max(0, Math.min(1, 1 - nm / total)) * 100) + '%"></i>';
      }
    }
    return '<div class="track-route">' + endpoint(origin, (from && from.city) || (arr && arr.city), dep, 'DEP') +
      '<div class="track-journey"><span>' + cardText(remain) + '</span><div class="track-line">' + progress + '</div></div>' +
      endpoint(dest, (to && to.city) || (dep && dep.city), arr, 'ARR') + '</div>';
  }
  function trackCard(t, now, aircraft, atc, emergency) {
    var f = t.fix, r = t.route, esc = cardText;
    if (!f || !t.ready) return '<div class="track-state"><strong>' + esc(t.label) + '</strong><span>SEARCHING</span></div>';
    if (now - t.seen > TRK_LOST_MS) return '<div class="track-state"><strong>' + esc(t.label) + '</strong><span>NO SIGNAL</span></div>';
    var vip = aircraft && aircraft.vip({ flight: f.cs, r: f.reg });
    var owner = aircraft && aircraft.describe(f);
    var badge = [emergency || (f.squawk ? 'SQUAWK ' + f.squawk : ''), t.notice, vip && vip.name, vip && vip.who, owner].filter(Boolean);
    var type = f.type && (aircraft ? aircraft.typeName(f.type) : f.type);
    var description = [r && r.airline, type, f.reg].filter(Boolean).join('  ·  ');
    var metric = function (value, label) { return '<div class="track-metric"><strong>' + esc(value) + '</strong><span>' + label + '</span></div>'; };
    var metrics = f.ground ? metric('ON GROUND', 'STATUS') + metric(f.gs == null ? '—' : Math.round(f.gs) + ' KT', 'GROUND SPEED') :
      metric(f.alt == null ? '—' : Math.round(f.alt).toLocaleString('en-US') + ' FT', 'ALTITUDE') +
      metric(f.vr == null ? '—' : (f.vr > 0 ? '▲ ' : f.vr < 0 ? '▼ ' : '') + Math.abs(Math.round(f.vr)).toLocaleString('en-US') + ' FPM', 'VERTICAL SPEED') +
      metric(f.gs == null ? '—' : Math.round(f.gs) + ' KT', 'GROUND SPEED');
    var details = [];
    (t.emLog || []).forEach(function (line) { details.push(line); });
    var radio = atc ? '<div class="track-radio">RADIO  ' + (atc.state === 'LIVE' ? '<i class="track-live"></i>' : '') + esc(atc.state) + '  ·  ' + esc(atc.name) + '</div>' : '';
    var diversion = t.divert ? '<div class="track-divert">' + esc(!t.divert.to ? 'DIVERTING' : (t.divert.back ? 'RETURNING TO ' : 'DIVERTING TO ') + t.divert.to.city.toUpperCase() + '?') + '</div>' : '';
    var landing = t.landing && !(r && (r.dest || r.to)) ? '<div class="track-detail">POSSIBLE ARRIVAL  ' + esc(t.landing.city) + '?</div>' : '';
    return '<div class="track-main">' + (badge.length ? '<div class="track-badge">' + badge.map(function (x) { return '<div>' + esc(x) + '</div>'; }).join('') + '</div>' : '') +
      '<div class="track-flight"><strong>' + esc(t.label) + '</strong><span>' + esc(description) + '</span>' + radio + '</div>' +
      '<div class="track-metrics">' + metrics + '</div></div>' +
      (details.length ? '<div class="track-detail">' + details.map(esc).join('  ·  ') + '</div>' : '') + landing + diversion + cardRoute(r, t.times, f, t.divert);
  }
  // The plane doesn't fit the route: >OFF_NM off the line between its ends, or well clear of both and heading away.
  var OFF_NM = 150, EARTH_NM = 3440.065;
  function offTrack(f, r) {
    var a = r && pt(r.from), b = r && pt(r.to);
    if (!f || !a || !b) return false;
    var at = { lat: f.lat, lon: f.lon }, d13 = bearingDist(a, at), d12 = bearingDist(a, b), toB = bearingDist(at, b);
    var xt = Math.abs(Math.asin(Math.sin(d13[1] / EARTH_NM) * Math.sin((d13[0] - d12[0]) * Math.PI / 180))) * EARTH_NM;
    if (xt > OFF_NM) return true;
    var turn = Math.abs(((f.track - toB[0]) % 360 + 540) % 360 - 180);
    return !f.ground && f.gs > 150 && f.track != null && turn > 120 && d13[1] > 100 && toB[1] > 100;
  }
  // Which feed the plane is likely on: near either end of its route, that airport's (approach/tower there);
  // else the one nearest the plane. nearest(lat, lon) -> ICAO.
  var RADIO_END_NM = 60;
  function radioFor(f, r, nearest) {
    var ends = [r && pt(r.to), r && pt(r.from)].filter(Boolean).map(function (e) { return [e, bearingDist({ lat: f.lat, lon: f.lon }, e)[1]]; })
      .filter(function (x) { return x[1] <= RADIO_END_NM; }).sort(function (a, b) { return a[1] - b[1]; });
    return (ends[0] && nearest(ends[0][0].lat, ends[0][0].lon)) || nearest(f.lat, f.lon);
  }
  // Where OpenSky saw it take off, cross-checked with the route: null when the route agrees (or no takeoff was
  // seen, first point high), else the field it left from ({iata, lat, lon, city}; iata "" if none within FIELD_NM).
  var TAKEOFF_FT = 5000, ORIGIN_NM = 50, FIELD_NM = 8;
  function takeoffFrom(flown, r, list) {
    var a = flown && flown[0];
    if (!a || a[3] == null || a[3] >= TAKEOFF_FT) return null;
    var at = { lat: a[1], lon: a[2] }, o = r && pt(r.from);
    if (o && bearingDist(at, o)[1] <= ORIGIN_NM) return null;
    var fld = nearestWithin(at, list, FIELD_NM);
    return fld ? { iata: fld.iata, lat: fld.lat, lon: fld.lon, city: fld.city } : { iata: "", lat: at.lat, lon: at.lon, city: "" };
  }
  function nearestWithin(at, list, nm) {
    var best = null, bd = Infinity;
    list.forEach(function (p) { var d = bearingDist(at, p)[1]; if (d <= nm && d < bd) { bd = d; best = p; } });
    return best;
  }
  // The nearest airport in `list` it's pointed at: within nm and deg of its heading.
  function headedTo(f, list, nm, deg) {
    var best = null, bestNm = Infinity;
    list.forEach(function (p) {
      var bd = bearingDist(f, p), off = Math.abs(((bd[0] - f.track) % 360 + 540) % 360 - 180);
      if (bd[1] <= nm && off <= deg && bd[1] < bestNm) { bestNm = bd[1]; best = p; }
    });
    return best;
  }
  // Coming down with no destination we trust: the field ahead within LAND_NM. A guess.
  var LAND_NM = 60, LAND_DEG = 25, LAND_FT = 12000;
  function landingAt(f, list) {
    if (!f || f.ground || f.track == null || !((f.vr || 0) < -500) || !(f.alt < LAND_FT)) return null;
    return headedTo(f, landable(f, list), LAND_NM, LAND_DEG);
  }
  // Paved runway it needs to land, roughly, by its map kind: heavies 8,000ft down to light props 2,000; helicopters none.
  function needFt(f) {
    var k = kindOf(f.cat, f.type, f.dbFlags & 1);
    return k.k === "heli" ? 0 : k.k === "prop" ? 2000 : k.k === "twin" ? 3500 : k.k === "fighter" ? 7000 : k.k === "arrow" ? 4000 :
      k.len >= 34 ? 8000 : k.len >= 26 ? 6000 : 5000;
  }
  // The airports in `list` it could land at: longest paved runway long enough (by fields' data, looked up by
  // code for the large-airport list). No paved runway known (0): light props only. Not in the data at all: kept.
  var rwyByCode = null;
  function landable(f, list) {
    var need = needFt(f);
    if (!need) return list;
    if (!rwyByCode) { rwyByCode = {}; fields().forEach(function (p) { rwyByCode[p.iata] = Math.max(rwyByCode[p.iata] || 0, p.rwy); }); }
    return list.filter(function (p) { var L = p.rwy != null ? p.rwy : rwyByCode[p.iata]; return L == null || (L ? L >= need : need <= 2000); });
  }
  // OpenSky's points ([ms, lat, lon, ft]) up to the one nearest `join` ([lat, lon], where our own trail starts) -> [[lat, lon]].
  function flownBefore(fl, join) {
    var bi = -1, bd = Infinity;
    fl.forEach(function (p, i) { var d = Math.pow(p[1] - join[0], 2) + Math.pow((p[2] - join[1]) * Math.cos(join[0] * Math.PI / 180), 2); if (d < bd) { bd = d; bi = i; } });
    return fl.slice(0, bi).map(function (p) { return [p[1], p[2]]; });
  }
  // An emergency heading somewhere other than its destination: turned well off it, or coming down while still far
  // out (a guess: no ADS-B field says so). -> {to} with the airport it's pointed at within DIVERT_NM, large ones
  // first (to: null until one's ahead), or null when it isn't diverting.
  var DIVERT_NM = 150, DIVERT_DEG = 30, DEST_NM = 20, RETURN_NM = 400;   // RETURN_NM: how far back to its origin still counts   // DEST_NM: a field this close to the destination is that city's other airport
  function divertTo(f, r, big, all) {
    if (!f || f.ground || f.track == null || !r || !r.dest) return null;
    var home = r.origin && pt(r.from) ? { iata: r.origin, lat: r.from.lat, lon: r.from.lon, city: r.from.city || r.origin } : null;
    var out = function (p) { return { to: p, back: !!(p && home && (p.iata === home.iata || bearingDist(p, home)[1] < DEST_NM)) }; };
    var land = landingAt(f, all || []);   // coming down somewhere that isn't its destination: diverting, wherever that is
    if (land && land.iata !== r.dest && !(pt(r.to) && bearingDist(land, r.to)[1] < DEST_NM)) return out(land);
    if (!pt(r.to)) return null;
    var dest = bearingDist(f, r.to), turn = Math.abs(((f.track - dest[0]) % 360 + 540) % 360 - 180);
    if (!(turn > 60 || ((f.vr || 0) < -500 && dest[1] > DIVERT_NM))) return null;
    if (home && headedTo(f, [home], RETURN_NM, DIVERT_DEG)) return out(home);   // turned back for where it came from
    var notDest = function (p) { return p.iata !== r.dest; };
    return out(landingAt(f, (all || []).filter(notDest)) ||   // already coming down: the field ahead
               headedTo(f, landable(f, big.filter(notDest)), DIVERT_NM, DIVERT_DEG) || headedTo(f, landable(f, (all || []).filter(notDest)), DIVERT_NM, DIVERT_DEG));
  }
  // The next airport from `from` in a remote direction: within +-60deg of it,
  // nearest first, with straighter ones favoured. null when nothing's that way.
  function nextPort(from, dir, list, zoom) {
    var want = DIR_DEG[dir], best = null, bestScore = Infinity;
    list.forEach(function (p) {
      if (p.iata === from.iata || !eligible(p, zoom)) return;
      var bd = bearingDist(from, p), off = Math.abs(((bd[0] - want + 540) % 360) - 180);
      if (off > 60 || bd[1] < 1) return;
      var score = bd[1] * (1 + off / 45);
      if (score < bestScore) { bestScore = score; best = p; }
    });
    return best;
  }
  // Plane picker: the next point (screen px, y down) from `from` in a remote
  // direction, the same way nextPort picks airports. null when nothing's that way.
  function nextOnScreen(from, dir, pts) {
    var want = DIR_DEG[dir], best = null, bestScore = Infinity;
    pts.forEach(function (p) {
      var dx = p.x - from.x, dy = p.y - from.y, d = Math.sqrt(dx * dx + dy * dy);
      if (d < 4) return;
      var off = Math.abs((((Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360 - want + 540) % 360) - 180);
      if (off > 60) return;
      var score = d * (1 + off / 45);
      if (score < bestScore) { bestScore = score; best = p; }
    });
    return best;
  }
  function nextNear(at, pts) {
    var best = null, bd = Infinity;
    pts.forEach(function (p) { var d = Math.hypot(p.x - at.x, p.y - at.y); if (d < bd) { bd = d; best = p; } });
    return best;
  }
  function nearestPort(at, list, zoom) {
    var best = null, bd = Infinity;
    list.forEach(function (p) { if (!eligible(p, zoom)) return; var d = bearingDist(at, p)[1]; if (d < bd) { bd = d; best = p; } });
    return best;
  }

  // Where an aircraft is at `now`, moving at gs knots along track degrees since t.
  function deadReckon(a, now) {
    if (a.gs == null || a.track == null) return [a.lat, a.lon];
    var s = Math.min(Math.max(0, (now - a.t) / 1000), MAX_COAST_S);
    var nm = a.gs * s / 3600, rad = a.track * Math.PI / 180;
    var lat = a.lat + nm * Math.cos(rad) / 60;
    return [lat, a.lon + nm * Math.sin(rad) / (60 * Math.cos(a.lat * Math.PI / 180))];
  }

  // Aircraft kind from the ADS-B emitter category (A1 light .. A5 heavy, A7
  // rotorcraft) and ICAO type, for the map silhouette.
  var HELI_T = /^(B06|B4\d\d|EC\d\d|AS\d\d|S76|S92|R22|R44|R66|H1\d\d|A1\d\d|AW\d\d|BK17|H500|MD\d\d)$/;
  var TWIN_TP = /^(DH8.|AT\d\d|SF34|DHC6|DHC7|BE20|BE30|BE9L|B190|SW4|JS\d\d|D328|E120|BE99|C212)$/;
  var SINGLE_P = /^(PC12|C208|DHC2|DHC3|KODI|TBM\d|PC6T|C1\d\d|C2\d\d|PA\d\d|SR2\d|DA\d\d|BE3\d)$/;
  // -> {k: "heli"|"prop"|"twin"|"jet"|"arrow", len: px nose to tail}
  // Fighters (ADS-B "high performance", or a fighter type) get their own swept shape; big
  // military jets that don't send a size class are drawn heavy.
  var FIGHTER_T = /^(F4|F5|F14|F15|F16|F18|F18S|F18H|F22|F35|F117|A10|AV8B|HAR|EUFI|RFAL|M2KC|MIR2|TOR|GRIP|JAS39|SU25|SU27|SU30|SU35|MG21|MG29|MG31|J10|JF17|T38|T45|T50|L39|M346|AJET|HAWK)$/;
  var MIL_HEAVY_T = /^(C17|C5M|K35R|KC10|KC46|K46|E3TF|E3CF|E4|E6|E7|R135|B52|B1|A400|C30J|C130|P8|A332|A330)$/;
  var MIL_TWIN_T = /^(P3|E2|C2|C27J|CN35|C295|C160|C12|U21|KA35|AN26|AN32)$/;   // military turboprops
  var MIL_HELI_T = /^(H60|H64|H47|H53|H65|UH1|UH1Y|AH1|V22|NH90|EH10|LYNX|H72|CH47)$/;
  // mil: the aircraft database's military flag. One with no category or type we know: a mid-size jet, not the plain arrow.
  function kindOf(cat, type, mil) {
    if (cat === "A6" || FIGHTER_T.test(type || "")) return { k: "fighter", len: 22 };
    if (MIL_HEAVY_T.test(type || "")) return { k: "jet", len: 34 };
    if (cat === "A7" || HELI_T.test(type || "") || MIL_HELI_T.test(type || "")) return { k: "heli", len: 18 };
    if (TWIN_TP.test(type || "") || MIL_TWIN_T.test(type || "")) return { k: "twin", len: 22 };
    if (SINGLE_P.test(type || "") || cat === "A1") return { k: "prop", len: 15 };
    if (cat === "A5") return { k: "jet", len: 34 };
    if (cat === "A3" || cat === "A4") return { k: "jet", len: 26 };
    if (cat === "A2") return { k: "jet", len: 20 };
    if (mil) return { k: "jet", len: 22 };
    return { k: "arrow", len: 16 };
  }

  // Web phones (touchMap): from REGION out only the bigger aircraft, or the map is all dots. YVR's flights stay; the tracked plane is drawn apart.
  function smallHidden(a) {
    return ZOOM >= 2 && !a.yvr && typeof window !== "undefined" && !!(window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.touchMap) && kindOf(a.cat, a.type, a.mil).len < 26;
  }
  // CLOSE keeps medium and larger parked aircraft; the closer level shows all sizes.
  function parkedHidden(a, zoom) {
    if (!a.parked) return false;
    if (zoom > 0) return true;
    return zoom === 0 && !/^(A3|A4|A5)$/.test(a.cat || "") && kindOf(a.cat, a.type, a.mil).len < 26;
  }
  function parkedLabels(candidates, planes) {
    var placed = [];
    candidates.sort(function (a, b) { return (b.priority - a.priority) || a.id.localeCompare(b.id); });
    candidates.forEach(function (c) {
      var box = { left: c.lx - 4, right: c.lx + c.width + 4, top: c.y - 13, bottom: c.y + (c.radio ? 27 : 13) };
      if (planes.some(function (p) { return p.id !== c.id && p.x + 10 > box.left && p.x - 10 < box.right && p.y + 10 > box.top && p.y - 10 < box.bottom; })) return;
      if (placed.some(function (p) { return box.left < p.box.right && box.right > p.box.left && box.top < p.box.bottom && box.bottom > p.box.top; })) return;
      c.box = box; placed.push(c);
    });
    return placed;
  }

  // Half outlines (right side, nose at y=-1, tail at y=+1); mirrored when drawn.
  var SHAPES = {
    jet:  [[0, -1], [0.08, -0.86], [0.08, -0.2], [0.95, 0.3], [0.95, 0.42], [0.08, 0.14], [0.07, 0.7], [0.36, 0.92], [0.36, 1], [0, 0.95]],
    prop: [[0, -1], [0.09, -0.86], [0.09, -0.4], [0.95, -0.34], [0.95, -0.12], [0.09, -0.08], [0.06, 0.68], [0.34, 0.76], [0.34, 0.9], [0, 0.92]],
    arrow: [[0, -1], [0.69, 0.75], [0, 0.375]],
    fighter: [[0, -1], [0.07, -0.75], [0.1, -0.3], [0.85, 0.35], [0.85, 0.45], [0.12, 0.5], [0.12, 0.68], [0.45, 0.88], [0.45, 0.98], [0.1, 0.95], [0.08, 1], [0, 1]]
  };
  SHAPES.twin = SHAPES.prop;
  // Ship silhouettes, top-down, bow at y=-1: half hull outline (mirrored),
  // superstructure blocks [x0, y0, x1, y1], optional deck line [y0, y1].
  var SHIP_SHAPES = {
    cargo:  { hull: [[0, -1], [0.1, -0.9], [0.19, -0.72], [0.22, -0.45], [0.22, 0.93], [0.19, 1], [0, 1]],
              blocks: [[-0.2, 0.66, 0.2, 0.84]] },
    tanker: { hull: [[0, -1], [0.13, -0.88], [0.21, -0.68], [0.23, -0.4], [0.23, 0.93], [0.2, 1], [0, 1]],
              blocks: [[-0.21, 0.68, 0.21, 0.86]], line: [-0.75, 0.62] },
    // curved bow, square stern with round corners, open aft deck, bridge bar and a pool
    cruise: { hull: [[0, -1], [0.08, -0.93], [0.16, -0.82], [0.22, -0.68], [0.25, -0.52], [0.26, -0.38], [0.26, 0.84],
                     [0.25, 0.92], [0.22, 0.97], [0.15, 0.995], [0, 1]],
              blocks: [[-0.23, -0.4, 0.23, -0.33], [-0.19, -0.33, 0.19, 0.76]], holes: [[-0.08, -0.05, 0.08, 0.42]] },
    ferry:  { hull: [[0, -1], [0.15, -0.9], [0.25, -0.66], [0.27, -0.3], [0.27, 0.3], [0.25, 0.66], [0.15, 0.9], [0, 1]],
              blocks: [[-0.19, -0.48, 0.19, 0.48]] }
  };

  // Ships are drawn far larger than true scale (a 250m ship is ~2px at 60nm),
  // but in proportion to each other. Dark yellow, under the planes; ferries a
  // touch brighter so they stand out.
  var SHIP_MS = 40000;                       // Pelyr free plan: 2 requests/min
  var TRAIL_MS = 30 * 60000, TRAIL_MIN_NM = 0.05;
  var SHIP_COLORS = { line: "#3f3306", hull: "#1a1502", ferry: "#5c4a0c" };   // line = the planes' dark yellow (DIM)
  function shipPx(len) { return Math.max(18, Math.min(44, 10 + (len || 100) * 0.13)); }
  // Trail of where a ship has been: a point per fetch once it has moved, last TRAIL_MS only.
  function addTrail(trail, sh, now) {
    var last = trail[trail.length - 1];
    var moved = !last || Math.abs(last[0] - sh.lat) * 60 > TRAIL_MIN_NM || Math.abs(last[1] - sh.lon) * 60 * Math.cos(sh.lat * Math.PI / 180) > TRAIL_MIN_NM;
    if (moved) trail.push([sh.lat, sh.lon, now]);
    while (trail.length && now - trail[0][2] > TRAIL_MS) trail.shift();
    return trail;
  }

  // Town names for local zoom: biggest first, at most TOWN_MAX, none crowding
  // another label or an airport. places are [NAME, lat, lon, pop], pop-sorted.
  var TOWN_MAX = 10, TOWN_GAP = { x: 150, y: 28 };
  function townLabels(places, proj, airports) {
    var taken = [], out = [];
    (airports || []).forEach(function (p) { var xy = proj(p.lat, p.lon); taken.push([xy[0], xy[1]]); });
    for (var i = 0; i < places.length && out.length < TOWN_MAX; i++) {
      var xy = proj(places[i][1], places[i][2]);
      if (xy[0] < 40 || xy[0] > W - 200 || xy[1] < 120 || xy[1] > H - 120) continue;   // clear of the clock and menu
      var clash = taken.some(function (t) { return Math.abs(t[0] - xy[0]) < TOWN_GAP.x && Math.abs(t[1] - xy[1]) < TOWN_GAP.y; });
      if (clash) continue;
      taken.push(xy); out.push([places[i][0], xy[0], xy[1]]);
    }
    return out;
  }

  // Grain alpha into RGBA d (n x n): fine 1px speck, with clumps (2-3px) and gaps scattered unevenly.
  function fxSpeckle(d, n, rnd) {
    var a = new Float32Array(n * n), i, x, y, k;
    for (i = 0; i < a.length; i++) { var v = rnd(); a[i] = v < 0.3 ? 0 : 0.6 + 0.4 * (v - 0.3) / 0.7; }   // off or 60%+: faint specks show grey
    function spot(v, maxR) {
      var cx = Math.floor(rnd() * n), cy = Math.floor(rnd() * n), r = 1 + Math.floor(rnd() * maxR);
      for (y = 0; y < r; y++) for (x = 0; x < r; x++) if (rnd() < 0.8) { k = ((cy + y) % n) * n + (cx + x) % n; a[k] = v < 0 ? 0 : Math.max(a[k], v); }
    }
    for (i = 0; i < n * n / 40; i++) spot(0.7 + 0.3 * rnd(), 3);
    for (i = 0; i < n * n / 60; i++) spot(-1, 2);
    for (i = 0; i < a.length; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = 255; d[i * 4 + 3] = Math.round(255 * a[i]); }
  }
  // RETRO's sweep: clockwise from north once each SWEEP_MS (from the epoch, so the CSS line and this agree).
  // Its last pass over the point (x, y) seen from (cx, cy): {n: which turn, at: ms}. A point that moves keeps
  // its n until the line comes round again, though at drifts with its bearing.
  var SWEEP_MS = 17000;
  function sweptAt(x, y, cx, cy, now) {
    var b = ((Math.atan2(x - cx, cy - y) * 180 / Math.PI) + 360) % 360 / 360, n = Math.floor(now / SWEEP_MS - b);
    return { n: n, at: (n + b) * SWEEP_MS };
  }
  // ---- Browser-only below -------------------------------------------------
  // Outlines for the current view, drawn once into an offscreen canvas:
  // YVR's detailed local data (js/geo.js) when it's in view at local zoom,
  // else Natural Earth 10m (local, js/land.js), 50m (region) or 110m (continent/world) coast,
  // plus runways at local/region and airport dots + codes when zoomed out.
  var YVR_LL = { lat: 49.1947, lon: -123.1792 };
  function drawBase(retro) {
    var L = retro ? RETRO_LINES : LINES;
    var c = document.createElement("canvas");
    c.width = W; c.height = H;
    var g = c.getContext("2d"), geo = window.FLIGHT_GEO || { coast: [], rivers: [], runways: [] };
    var world = window.FLIGHT_WORLD || { c50: [], c110: [] };
    g.lineJoin = "round"; g.lineCap = "round";
    function stroke(lines, color, width, dash) {
      g.strokeStyle = color; g.lineWidth = width; g.setLineDash(dash || []); g.beginPath();
      lines.forEach(function (l) {
        if (offScreen(l)) return;
        var prev = null;
        l.forEach(function (p) {
          var xy = project(p[1], p[0]);
          if (prev && Math.abs(xy[0] - prev[0]) < W) g.lineTo(xy[0], xy[1]); else g.moveTo(xy[0], xy[1]);   // no stroke across the wrap seam
          prev = xy;
        });
      });
      g.stroke();
    }
    var local = ZOOM <= 1 && bearingDist(CENTER, YVR_LL)[1] < 25;
    var land = window.FLIGHT_LAND || { lakes: [], rivers: [], b0: [], b1: [], roads: [], places: [] };
    if (ZOOM <= 1) stroke(land.roads, L.road, 1.5);
    if (ZOOM <= 2 && !local) { stroke(land.rivers, L.river, 1.2); stroke(land.lakes, L.river, 1.2); }
    if (ZOOM <= 2) stroke(land.b1, L.border, 1, [2, 6]);
    if (ZOOM <= 3) stroke(land.b0, L.border, 1.5, [8, 6]);
    if (local) {
      stroke(geo.rivers, L.river, 1.5);
      stroke(geo.coast, L.coast, 1.5);
      stroke(geo.runways, L.runway, 3);
    } else {
      var coast = ZOOM <= 1 && land.coast && land.coast.length ? land.coast : ZOOM <= 2 ? world.c50 : world.c110;   // 10m (as YVR's) up close
      stroke(coast, L.coast, ZOOM <= 2 ? 1.5 : 1.2);
    }
    if (ZOOM <= 2 && !local) {
      ports().forEach(function (p) {
        if (bearingDist(CENTER, p)[1] > ZOOM_NM[ZOOM] * 1.2) return;
        stroke(p.rw.map(function (r) { return [[r[0], r[1]], [r[2], r[3]]]; }), L.runway, ZOOM <= 1 ? 3 : 1.5);
      });
    }
    if (ZOOM >= 2) {                                   // airports you can jump to at this zoom
      var touch = typeof window !== "undefined" && window.FLIGHT_CONFIG && window.FLIGHT_CONFIG.touchMap;   // web phones: airports are tap targets, so bigger and always named
      g.font = "700 " + (touch ? 18 : 14) + "px 'Helvetica Neue', Arial, sans-serif"; g.textBaseline = "middle"; g.fillStyle = touch ? DIM : L.runway;
      ports().forEach(function (p) {
        if (!eligible(p, ZOOM)) return;
        var xy = project(p.lat, p.lon);
        if (xy[0] < -20 || xy[0] > W + 20 || xy[1] < -20 || xy[1] > H + 20) return;
        g.beginPath(); g.arc(xy[0], xy[1], touch ? 4.5 : 2.5, 0, Math.PI * 2); g.fill();
        if (ZOOM <= 3 || touch) g.fillText(p.iata, xy[0] + (touch ? 9 : 6), xy[1]);
      });
    }
    if (ZOOM <= 1) {
      g.font = "700 13px 'Helvetica Neue', Arial, sans-serif"; g.textBaseline = "middle"; g.fillStyle = L.town;
      g.textAlign = "center";
      townLabels(land.places, project, ports()).forEach(function (t) { g.fillText(t[0], t[1], t[2]); });
      g.textAlign = "left";
    }
    return c;
  }

  function FlightMap(canvas) {
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext("2d"), base = null, traffic = [], fetchTimer = null, drawTimer = null;
    // Spinning props/rotors live on a thin overlay redrawn SPIN_MS; the map under it stays at 1/s.
    var SPIN_MS = 80, spin = document.createElement("canvas"), sctx = spin.getContext("2d");
    spin.width = W; spin.height = H; spin.className = canvas.className; spin.style.zIndex = "0";
    canvas.parentNode.insertBefore(spin, canvas.nextSibling);
    var spinners = [], spinTimer = null;
    var bases = {};
    // SETTINGS > VIEW > RETRO: the drawing glows like a weak radar picture. Under the crisp map, at half size: a wide
    // and a tight halo and a faint sideways ghost, cut by moving grain and by slow patches of stronger and weaker
    // signal. Weather moves to its own canvas under it, so only lines, planes and labels glow.
    var FX_MS = 200, FX_DRAW_MS = 250, RETRO_RINGS = [0.2, 0.42, 0.7], FX_DRIFT_MS = 4000, FX_GRAIN = 256, FX_PATCH = [16, 9], FX_W = Math.round(W / 2), FX_H = Math.round(H / 2);
    var fxOn = false, fx = null, fxDirty = false, fxAt = 0, fxTimer = null, wxCtx = null;
    try { fxOn = window.localStorage.getItem("mapView") === "retro" && "filter" in ctx; } catch (e) {}
    function fxCanvas(w, h) { var c = document.createElement("canvas"); c.width = w; c.height = h; return c; }
    function fxUnder(c) { c.className = canvas.className; c.style.zIndex = "0"; c.style.display = "none"; canvas.parentNode.insertBefore(c, canvas); return c; }
    function fxPatch() {
      var c = fxCanvas(FX_PATCH[0], FX_PATCH[1]), g = c.getContext("2d"), im = g.createImageData(c.width, c.height);
      for (var i = 0; i < im.data.length; i += 4) { im.data[i] = im.data[i + 1] = im.data[i + 2] = 255; im.data[i + 3] = 255 * (0.3 + 0.7 * Math.random()); }
      g.putImageData(im, 0, 0); return c;
    }
    function fxInit() {
      if (fx) return;
      wxCtx = fxUnder(fxCanvas(W, H)).getContext("2d");
      var out = fxUnder(fxCanvas(W, H)), grain = fxCanvas(FX_GRAIN, FX_GRAIN), gg = grain.getContext("2d"), im = gg.createImageData(FX_GRAIN, FX_GRAIN);
      fxSpeckle(im.data, FX_GRAIN, Math.random);
      gg.putImageData(im, 0, 0);
      fx = { out: out, ctx: out.getContext("2d"), glow: fxCanvas(FX_W, FX_H), mix: fxCanvas(FX_PATCH[0], FX_PATCH[1]), a: fxPatch(), b: fxPatch(), from: Date.now() };
      fx.grain = fx.ctx.createPattern(grain, "repeat");
      fx.sweep = document.createElement("div"); fx.sweep.id = "sweep"; fx.sweep.style.display = "none";
      fx.sweep.innerHTML = "<i></i>";
      fx.ph = fxCanvas(W, H); fx.ph.className = canvas.className; fx.ph.style.zIndex = "0"; fx.ph.style.display = "none"; fx.ph.style.pointerEvents = "none";
      canvas.parentNode.insertBefore(fx.ph, canvas.nextSibling); fx.phCtx = fx.ph.getContext("2d");   // over the map: it flares the lines in place
      fx.sweep.lastChild.style.height = Math.ceil(Math.hypot(W, H) / 2) + 4 + "px";   // the line reaches the corners
      fx.flare = fxCanvas(W, H); fx.flareCtx = fx.flare.getContext("2d"); fx.phGrain = fx.phCtx.createPattern(grain, "repeat");
      fx.wedgeR = Math.ceil(Math.hypot(W, H) / 2); fx.wedge = phWedge(fx.wedgeR);
      canvas.parentNode.insertBefore(fx.sweep, canvas);   // under the drawing: what it passes stays readable
    }
    function fxBuild() {   // the halos, from the finished map
      var g = fx.glow.getContext("2d");
      g.clearRect(0, 0, FX_W, FX_H);
      g.filter = "blur(12px)"; g.drawImage(canvas, 0, 0, FX_W, FX_H);
      g.filter = "none"; g.globalCompositeOperation = "lighter";
      g.drawImage(fx.glow, 0, 0); g.drawImage(fx.glow, 0, 0); g.drawImage(fx.glow, 0, 0);   // x8: a thin line's halo is faint
      g.globalAlpha = 0.5; g.filter = "blur(5px)"; g.drawImage(canvas, 0, 0, FX_W, FX_H); g.filter = "none"; g.globalAlpha = 1;   // dimmer than the text it sits under
      g.globalCompositeOperation = "source-in"; g.fillStyle = DOT; g.fillRect(0, 0, FX_W, FX_H);   // the yellow itself: TVs grey a brightened colour
      g.globalCompositeOperation = "source-over";
    }
    function fxFrame() {
      if (document.hidden) return;
      var now = Date.now(), g = fx.ctx, t = (now - fx.from) / FX_DRIFT_MS;
      if (fxDirty && now - fxAt >= FX_MS) { fxDirty = false; fxAt = now; fxBuild(); }
      phFlare();   // every frame: its grain and shift change, so the flare crackles
      if (t >= 1) { fx.a = fx.b; fx.b = fxPatch(); fx.from = now; t = 0; }
      var m = fx.mix.getContext("2d");
      m.clearRect(0, 0, FX_PATCH[0], FX_PATCH[1]); m.globalAlpha = 1 - t; m.drawImage(fx.a, 0, 0); m.globalAlpha = t; m.drawImage(fx.b, 0, 0); m.globalAlpha = 1;
      g.clearRect(0, 0, W, H);
      g.globalAlpha = 0.65; g.drawImage(fx.glow, 0, 0, W, H);
      g.globalAlpha = 0.2; g.drawImage(fx.glow, 8 + Math.random() * 6, Math.random() * 2 - 1, W, H); g.globalAlpha = 1;   // the ghost
      g.globalCompositeOperation = "destination-in";
      var ox = Math.floor(Math.random() * FX_GRAIN), oy = Math.floor(Math.random() * FX_GRAIN);
      g.translate(-ox, -oy); g.fillStyle = fx.grain; g.fillRect(ox, oy, W, H); g.setTransform(1, 0, 0, 1, 0, 0);
      g.imageSmoothingEnabled = true; g.drawImage(fx.mix, 0, 0, W, H);
      g.globalCompositeOperation = "source-over";
    }
    // RETRO: where the sweep last showed each plane/ship ({key: {at, ll}}), kept only for those still drawn.
    var paints = {}, paintsNext = {};
    function painted(key, a, now) {
      if (!fxOn) return deadReckon(a, now);
      var ll = deadReckon(a, now), xy = project(ll[0], ll[1]), at = sweptAt(xy[0], xy[1], W / 2, H / 2, now), p = paints[key];
      if (!p || p.n !== at.n) p = { n: at.n, ll: deadReckon(a, at.at) };
      paintsNext[key] = p;
      return p.ll;
    }
    // RETRO's sweep: the map flares where the line has just passed. fx.flare (phFlare, each FX_MS) is the map bright
    // and nudged sideways (interference). Each PH_MS it goes over the map with a faint wash of static, cut by fresh
    // grain and shown through phWedge turned to the line, fading over PH_TRAIL_DEG behind. One smooth wedge: no seams.
    var PH_MS = 66, PH_BAND_PX = 18, PH_TRAIL_DEG = 55, PH_SHIFT_PX = 3, PH_WASH = 0.12;
    function phWedge(r) {   // r x r, the centre at its bottom-right, the line along its right edge: alpha only
      var c = fxCanvas(r, r), g = c.getContext("2d"), im = g.createImageData(r, r), d = im.data;
      for (var y = 0; y < r; y++) for (var x = 0; x < r; x++) {
        var dx = r - x, dy = r - y, th = Math.atan2(dx, dy) * 180 / Math.PI / PH_TRAIL_DEG, q = Math.hypot(dx, dy) / r;
        var band = Math.exp(-dx / PH_BAND_PX), trail = th < 1 ? 0.75 * Math.pow(1 - th, 1.6) * Math.min(1, q / 0.35) : 0;   // band: as wide at the tip as at the rim
        if (band < 0.01 && !trail) continue;
        var i = (y * r + x) * 4;
        d[i] = 132; d[i + 1] = 105; d[i + 3] = 255 * Math.max(band, trail);
      }
      g.putImageData(im, 0, 0);
      return c;
    }
    function phFlare() {
      var g = fx.flareCtx, dx = (Math.random() - 0.5) * 2 * PH_SHIFT_PX;
      g.globalCompositeOperation = "source-over"; g.clearRect(0, 0, W, H);
      g.globalCompositeOperation = "lighter";
      g.drawImage(canvas, dx, 0); g.drawImage(canvas, dx, 0);
      for (var k = 0; k < 3; k++) g.drawImage(fx.glow, dx, 0, W, H);   // the halo lit up too: the lines alone are near full already
      g.globalCompositeOperation = "source-over";
    }
    function phFrame() {
      if (document.hidden) return;
      var g = fx.phCtx, a = (Date.now() % SWEEP_MS) / SWEEP_MS * 360 * Math.PI / 180, r = fx.wedgeR;
      g.globalCompositeOperation = "source-over"; g.globalAlpha = 1; g.clearRect(0, 0, W, H);
      g.drawImage(fx.flare, 0, 0);
      g.globalCompositeOperation = "destination-over"; g.fillStyle = dot(PH_WASH); g.fillRect(0, 0, W, H);   // the static's wash
      g.globalCompositeOperation = "destination-in";                       // fresh grain each frame: it crackles
      var ox = Math.random() * 256, oy = Math.random() * 256;
      g.translate(-ox, -oy); g.fillStyle = fx.phGrain; g.fillRect(ox, oy, W, H); g.setTransform(1, 0, 0, 1, 0, 0);
      g.translate(W / 2, H / 2); g.rotate(a); g.drawImage(fx.wedge, -r, -r);
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = "source-over";
    }
    function fxSync() {
      var active = fxOn && shown;
      if (active) fxInit();
      if (fx) {
        fx.out.style.display = wxCtx.canvas.style.display = fx.sweep.style.display = fx.ph.style.display = active ? "block" : "none";
      }
      if (active && !fxTimer) {   // the line's turn set once, from the epoch as sweptAt: setting it again would jump it
        var line = fx.sweep.lastChild;
        line.style.animation = "none"; void line.offsetWidth;
        line.style.animation = "sweep " + SWEEP_MS + "ms linear " + -(Date.now() % SWEEP_MS) + "ms infinite";
        fxDirty = true; fxFrame(); fxTimer = setInterval(fxFrame, FX_MS);
        phFlare(); fx.phTimer = setInterval(phFrame, PH_MS);
      }
      else if (!active && fxTimer) { clearInterval(fxTimer); clearInterval(fx.phTimer); fxTimer = null; }
    }
    function baseKey() { return [ZOOM, CENTER.lat.toFixed(3), CENTER.lon.toFixed(3), fxOn ? "r" : ""].join("|"); }
    function rebase() {
      var k = baseKey();
      if (!bases[k]) { if (Object.keys(bases).length >= 2) bases = {}; bases[k] = drawBase(fxOn); }   // 8MB each: TV video memory is tight
      base = bases[k];
    }
    var pan = null;   // {port, back: {lat, lon, zoom}} while picking an airport
    var pick = null;  // {hex, x, y} while picking a plane to track
    var ships = [], trails = {}, shipTimer = null, lastShipFetch = 0;
    function fetchShips() {
      if (document.hidden || ZOOM > 1 || Date.now() - lastShipFetch < SHIP_MS - 5000) return;   // stay under the rate limit
      lastShipFetch = Date.now();
      var dLat = (H / 2) / (60 * PX_PER_NM), dLon = (W / 2) / (60 * Math.cos(CENTER.lat * Math.PI / 180) * PX_PER_NM);
      var box = { west: CENTER.lon - dLon, south: CENTER.lat - dLat, east: CENTER.lon + dLon, north: CENTER.lat + dLat };
      if (!waterIn(box)) { if (ships.length) { ships = []; trails = {}; draw(); } return; }   // inland: nothing to ask Pelyr
      window.FlightAPI.getShips(box)
        .then(function (list) {
          var now = Date.now(), seen = {};
          list.forEach(function (sh) { seen[sh.mmsi] = 1; trails[sh.mmsi] = addTrail(trails[sh.mmsi] || [], sh, now); });
          Object.keys(trails).forEach(function (m) { if (!seen[m]) delete trails[m]; });
          ships = list; draw();
        })
        .catch(function (e) { console.warn("ships failed:", e); });
    }
    // Legend (RAIN / ICE / SNOW with their ramps), top centre beside the clock, only while radar shows.
    var legend = document.createElement("div");
    legend.id = "wx-legend";
    ["rain", "ice", "snow"].forEach(function (k) {
      var label = document.createElement("span"); label.textContent = k.toUpperCase();
      var bar = document.createElement("i");
      bar.style.background = "linear-gradient(90deg," + RAMPS[k].map(function (r) {
        return "rgba(" + r[1] + "," + r[2] + "," + r[3] + "," + Math.max(0.3, r[4]) + ") " + Math.round(r[0] * 100) + "%";
      }).join(",") + ")";
      legend.appendChild(label); legend.appendChild(bar);
    });
    document.body.appendChild(legend);
    var LEGEND_MS = 15000, legendTimer = null;
    function legendPeek() {   // shown when weather comes on, then fades
      legend.classList.remove("gone"); clearTimeout(legendTimer);
      legendTimer = setTimeout(function () { legend.classList.add("gone"); }, LEGEND_MS);
    }
    // The airport's METAR (aviationweather.gov, free): conditions below the clock.
    var AWC_BASE = window.FlightAPI.base("/awc", "https://aviationweather.gov");
    var metarEl = document.createElement("div"), clockGroup = document.getElementById("clock-group");
    metarEl.id = "wx-metar"; (clockGroup || document.body).appendChild(metarEl);
    var metar = null, metarAt = 0, metarIcao = "";
    function renderMetar() {
      var on = shown && layers.info && metar && !trk;
      metarEl.style.display = on ? "block" : "none";
      if (clockGroup) clockGroup.classList.toggle("has-weather", !!on);
      if (!on) return;
      var html = metarCard(metar);
      if (metarEl.innerHTML !== html) metarEl.innerHTML = html;
    }
    function loadMetar() {
      var ap = window.FlightAPI.airport(), icao = ap && ap.icao;
      if (!icao || document.hidden || (icao === metarIcao && Date.now() - metarAt < RADAR_MS)) return;
      if (icao !== metarIcao) metar = null;
      metarIcao = icao; metarAt = Date.now();   // a failure waits for the next round too
      fetch(AWC_BASE + "/api/data/metar?ids=" + encodeURIComponent(icao) + "&format=json")
        .then(function (r) { return r.status === 204 ? [] : r.ok ? r.json() : Promise.reject(r.status); })
        .then(function (j) { if (icao !== metarIcao) return; metar = (j && j[0]) || null; renderMetar(); if (shown) draw(); })
        .catch(function (e) { console.warn("metar failed:", e); });
    }
    // Wind streaks: particles drift with the grid's wind on their own layer (between map and spinners), each frame
    // fading the last a little so they leave short tails. The grid covers WIND_PAD x the view, so pans and
    // tracking reuse it; refetched once the view leaves it, the zoom changes, or WIND_MS passes.
    var WIND_GX = 12, WIND_GY = 7, WIND_PAD = 1.6, WIND_MS = 30 * 60000;
    var WIND_N = 300, WIND_FRAME_MS = 66, WIND_PX_PER_KT = 0.12, WIND_LIFE = [40, 110];   // frames
    var windCv = document.createElement("canvas"), wctx = windCv.getContext("2d");
    windCv.width = W; windCv.height = H; windCv.className = canvas.className; windCv.style.zIndex = "0";
    canvas.parentNode.insertBefore(windCv, canvas.nextSibling);
    var wind = null, windAsk = null, windParts = [], windTimer = null, windView = "";   // wind: {at, zoom, f}
    function loadWind() {
      var bb = viewBox(), now = Date.now();
      if (pan || (wind && wind.zoom === ZOOM && inside(bb, wind.f.bb) && now - wind.at < WIND_MS)) return;
      if (windAsk && windAsk.zoom === ZOOM && inside(bb, windAsk.bb)) return;   // already on its way
      var cy = (bb.n + bb.s) / 2, cx = (bb.e + bb.w) / 2, hy = (bb.n - bb.s) / 2 * WIND_PAD, hx = (bb.e - bb.w) / 2 * WIND_PAD;
      var fb = { n: Math.min(89, cy + hy), s: Math.max(-89, cy - hy), w: cx - hx, e: cx + hx }, g = windGrid(fb, WIND_GX, WIND_GY), ask = windAsk = { zoom: ZOOM, bb: fb };
      fetch("https://api.open-meteo.com/v1/forecast?latitude=" + g.lat.join(",") + "&longitude=" + g.lon.join(",") +
            "&current=wind_speed_10m,wind_direction_10m,cloud_cover&wind_speed_unit=kn")
        .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
        .then(function (j) {
          if (windAsk !== ask) return;
          wind = { at: Date.now(), zoom: ask.zoom, f: toField(Array.isArray(j) ? j : [j], fb, WIND_GX, WIND_GY) };
          cloudImg(wind.f); if (shown) draw();
        })
        .catch(function (e) { console.warn("wind failed:", e); })
        .then(function () { if (windAsk === ask) windAsk = null; });
    }
    function toLatLon(x, y) {
      var k = ZOOM === 4 ? 1 : Math.cos(CENTER.lat * Math.PI / 180);
      return [CENTER.lat - (y - H / 2) / (60 * PX_PER_NM), CENTER.lon + (x - W / 2) / (60 * k * PX_PER_NM)];
    }
    // light (< 15 km/h), moderate, strong (> 40 km/h)
    var WIND_STEPS = [{ kt: 8, w: 1.2, a: 0.35 }, { kt: 22, w: 2, a: 0.65 }, { kt: Infinity, w: 3, a: 1 }];   // all in the planes' DOT
    function windStep(kt) { for (var i = 0; i < WIND_STEPS.length; i++) if (!(kt >= WIND_STEPS[i].kt)) return i; return WIND_STEPS.length - 1; }
    var WIND_TAIL = 8;   // positions kept per streak; drawn fresh each frame (fading on the canvas leaves ghost lines)
    function spawn(p) {
      p.x = Math.random() * W; p.y = Math.random() * H; p.age = 0; p.tail = [];
      p.life = WIND_LIFE[0] + Math.random() * (WIND_LIFE[1] - WIND_LIFE[0]);
      return p;
    }
    function windFrame() {
      if (document.hidden) return;
      var key = baseKey();
      wctx.clearRect(0, 0, W, H);
      if (slide || !layers.wind || !wind || wind.zoom !== ZOOM || key !== windView) {   // moved: old streaks no longer line up
        windParts = []; windView = key;
        if (slide || !layers.wind || !wind || wind.zoom !== ZOOM) return;
      }
      while (windParts.length < WIND_N) windParts.push(spawn({}));
      windParts.forEach(function (p) {
        var ll = toLatLon(p.x, p.y), uv = windAt(wind.f, ll[0], ll[1]);
        var nx = p.x + uv[0] * WIND_PX_PER_KT, ny = p.y - uv[1] * WIND_PX_PER_KT;
        if (++p.age > p.life || nx < 0 || ny < 0 || nx > W || ny > H) { spawn(p); return; }
        p.tail.push([p.x, p.y]); if (p.tail.length > WIND_TAIL) p.tail.shift();
        p.x = nx; p.y = ny; p.kt = Math.sqrt(uv[0] * uv[0] + uv[1] * uv[1]);
      });
      wctx.lineCap = "round";
      WIND_STEPS.forEach(function (st, si) {   // stronger wind: brighter and thicker as well as faster
        var mine = windParts.filter(function (p) { return windStep(p.kt) === si; });
        if (!mine.length) return;
        wctx.lineWidth = st.w;
        [[0, WIND_TAIL / 2, 0.35], [WIND_TAIL / 2, WIND_TAIL, 1]].forEach(function (band) {   // older half faint, newer half bright
          wctx.strokeStyle = DOT; wctx.globalAlpha = band[2] * st.a; wctx.beginPath();
          mine.forEach(function (p) {
            var pts = p.tail.concat([[p.x, p.y]]), off = WIND_TAIL + 1 - pts.length;
            for (var i = Math.max(1, band[0] - off + 1); i < pts.length && i + off <= band[1]; i++) { wctx.moveTo(pts[i - 1][0], pts[i - 1][1]); wctx.lineTo(pts[i][0], pts[i][1]); }
          });
          wctx.stroke();
        });
      });
      wctx.globalAlpha = 1;
    }
    function syncWind() {   // the grid feeds both WIND (streaks) and CLOUDS
      var grid = shown && (layers.wind || layers.clouds) && ZOOM <= 3, on = grid && layers.wind;
      windCv.style.display = on ? "block" : "none";
      if (grid) loadWind();
      if (on && !windTimer) windTimer = setInterval(windFrame, WIND_FRAME_MS);
      if (!on) { clearInterval(windTimer); windTimer = null; wctx.clearRect(0, 0, W, H); windParts = []; }
    }
    // Cloud cover: the grid as a tiny image, one pixel per point, stretched over the map so it melts into soft haze.
    // Stretched once on arrival to CLOUD_CELL px per point and blurred, so the points melt instead of showing as squares.
    var cloudCv = document.createElement("canvas"), CLOUD_CELL = 32;
    function cloudImg(f) {
      var tiny = document.createElement("canvas"); tiny.width = f.gx; tiny.height = f.gy;
      var tg = tiny.getContext("2d"), im = tg.createImageData(f.gx, f.gy);
      f.c.forEach(function (c, k) { im.data[k * 4] = 150; im.data[k * 4 + 1] = 146; im.data[k * 4 + 2] = 132; im.data[k * 4 + 3] = Math.round(c / 100 * CLOUD_ALPHA * 255); });
      tg.putImageData(im, 0, 0);
      cloudCv.width = f.gx * CLOUD_CELL; cloudCv.height = f.gy * CLOUD_CELL;
      var g = cloudCv.getContext("2d");
      g.imageSmoothingEnabled = true; g.filter = "blur(" + CLOUD_CELL / 2 + "px)";   // ignored where unsupported: still bilinear
      g.drawImage(tiny, 0, 0, cloudCv.width, cloudCv.height);
      g.filter = "none";
    }
    var CLOUD_ALPHA = 0.16;   // overcast: a grey veil, the map still readable through it
    function drawClouds() {
      var f = wind.f, a = project(f.bb.n, f.bb.w), b = project(f.bb.s, f.bb.e);
      var cw = (b[0] - a[0]) / (f.gx - 1), ch = (b[1] - a[1]) / (f.gy - 1);   // pixel centres land on the grid points
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(cloudCv, a[0] - cw / 2, a[1] - ch / 2, cw * f.gx, ch * f.gy);
    }
    // enabled: SETTINGS > WEATHER's layers; wxOn: the quick menu's WEATHER switch (off at first). layers: what shows.
    var enabled = { rain: true, wind: true, clouds: true, info: true }, wxOn = false, layers = {}, weatherOn = false;
    function loadWx() {
      try {
        var e = JSON.parse(window.localStorage.getItem("wxEnabled")), old = JSON.parse(window.localStorage.getItem("wxLayers"));
        if (e) { Object.assign(enabled, e); wxOn = window.localStorage.getItem("wxOn") === "1"; }
        else if (old && Object.keys(old).some(function (k) { return old[k]; })) { Object.assign(enabled, old); wxOn = true; }   // before the switch: what was on stays on
      } catch (e2) {}
    }
    function wxChanged(peek) { syncLayers(); saveWx(); if (peek && weatherOn) legendPeek(); syncRadar(); if (shown) draw(); }
    function syncLayers() {
      Object.keys(enabled).forEach(function (k) { layers[k] = wxOn && enabled[k]; });
      weatherOn = layers.rain || layers.wind || layers.clouds || layers.info;
    }
    function saveWx() { try { window.localStorage.setItem("wxEnabled", JSON.stringify(enabled)); window.localStorage.setItem("wxOn", wxOn ? "1" : "0"); } catch (e) {} }
    loadWx(); syncLayers();
    var radar = null, radarTimer = null, shown = false;
    // Three GeoMet images -> one smooth layer. Per pixel: kind (rain/ice/snow)
    // from the precip-type image, intensity from the rain- or snow-rate image.
    // Each kind is encoded R = intensity, G = "falling here", blurred on its
    // own, then coloured from R/G with alpha fading on G, so the 1km blocks
    // melt into soft shapes with feathered edges.
    function pixels(img) {
      var c = document.createElement("canvas"); c.width = RW; c.height = RH;
      var g = c.getContext("2d"); g.drawImage(img, 0, 0, RW, RH);
      return g.getImageData(0, 0, RW, RH).data;
    }
    var KINDS = ["rain", "ice", "snow"];
    function newEnc() {   // per kind: R = intensity*255, G = 255 where there's weather
      var g = document.createElement("canvas").getContext("2d"), enc = {};
      KINDS.forEach(function (k) { enc[k] = g.createImageData(RW, RH); });
      return enc;
    }
    function encodeGeoMet(rainImg, snowImg, typeImg) {
      var rr = pixels(rainImg), sn = pixels(snowImg), pt = pixels(typeImg), cache = {}, enc = newEnc();
      function rate(p, i) {
        if (p[i + 3] < 40) return null;
        var key = (p[i] << 16) | (p[i + 1] << 8) | p[i + 2];
        return cache[key] != null ? cache[key] : (cache[key] = intensityOf(p[i], p[i + 1], p[i + 2]));
      }
      for (var i = 0; i < pt.length; i += 4) {
        var kind, t;
        if (pt[i + 3] >= 40) {
          var ty = ptypeOf(pt[i], pt[i + 1], pt[i + 2]);
          kind = ty[1]; t = rate(kind === "snow" ? sn : rr, i);
          if (t == null) t = ty[2];
        } else if ((t = rate(rr, i)) != null) kind = "rain";   // untyped echo: rain. The snow-rate layer is the same echo, so it never decides kind
        else continue;
        var e = enc[kind].data; e[i] = Math.round(t * 255); e[i + 1] = 255;
      }
      return enc;
    }
    function buildRadar(enc) {
      var kinds = KINDS, src = document.createElement("canvas"); src.width = RW; src.height = RH;
      var sg = src.getContext("2d");
      var bw = RW * 2, bh = RH * 2, out = document.createElement("canvas"); out.width = bw; out.height = bh;
      var og = out.getContext("2d"), b = document.createElement("canvas"); b.width = bw; b.height = bh;
      var bg = b.getContext("2d");
      // radar data is ~1km a pixel: zoomed in that's a big square, so both blurs grow to at least melt one
      var kmPx = bh / (H / PX_PER_NM * 1.852), edgeBlur = Math.max(EDGE_BLUR, 2 * kmPx), colorBlur = Math.max(COLOR_BLUR, 1.2 * kmPx);
      kinds.forEach(function (k) {
        var e = enc[k].data;
        for (var j = 3; j < e.length; j += 4) e[j] = 255;   // opaque black where empty: blur mixes in zero coverage
        sg.putImageData(enc[k], 0, 0);
        // Wide blur for the edge fade only; the tight blur keeps the detail inside.
        bg.clearRect(0, 0, bw, bh);
        bg.filter = "blur(" + edgeBlur + "px)";          // filters are ignored where unsupported: still smooth from the upscale
        bg.drawImage(src, 0, 0, bw, bh);
        var soft = bg.getImageData(0, 0, bw, bh).data;
        bg.clearRect(0, 0, bw, bh);
        bg.filter = "blur(" + colorBlur + "px)";
        bg.drawImage(src, 0, 0, bw, bh);
        bg.filter = "none";
        var q = bg.getImageData(0, 0, bw, bh), d = q.data, ramp = RAMPS[k];
        for (var n = 0; n < d.length; n += 4) {
          var cov = soft[n + 1] / 255;
          if (cov < 0.015) { d[n + 3] = 0; continue; }
          var t = d[n + 1] > 8 ? d[n] / d[n + 1] : soft[n] / soft[n + 1];   // past the tight edge: intensity from the wide blur
          var c = rampAt(ramp, t), edge = Math.min(1, (cov - 0.015) / 0.75);
          edge = edge * edge * edge * (edge * (edge * 6 - 15) + 10);   // smootherstep: long, even falloff
          d[n] = c[0]; d[n + 1] = c[1]; d[n + 2] = c[2]; d[n + 3] = Math.round(c[3] * edge * 255);
        }
        bg.putImageData(q, 0, 0);
        og.drawImage(b, 0, 0);
      });
      return out;
    }
    // RainViewer tiles for the view, stitched and resampled onto the same
    // RW x RH lat/lon grid as GeoMet's image, then decoded to {kind: ImageData}.
    var rvFrame = null;
    function rvLatest() {
      if (rvFrame && Date.now() - rvFrame.at < RADAR_MS) return Promise.resolve(rvFrame);
      return fetch(RV_API).then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); }).then(function (j) {
        var past = j.radar && j.radar.past || [];
        if (!past.length) return Promise.reject("no frames");
        return (rvFrame = { at: Date.now(), host: j.host, path: past[past.length - 1].path });
      });
    }
    function loadRainViewer() {
      var bb = viewBox(), z = ZOOM <= 1 ? 7 : ZOOM === 2 ? 6 : 4, N = Math.pow(2, z);   // 7: RainViewer's max; 4 is fine enough for CONTINENT's 480px grid (~12 tiles)
      return rvLatest().then(function (f) {
        var tl = mercPx(bb.n, bb.w, z), br = mercPx(bb.s, bb.e, z);
        var x0 = Math.floor(tl[0] / 256), x1 = Math.floor(br[0] / 256), y0 = Math.max(0, Math.floor(tl[1] / 256)), y1 = Math.min(N - 1, Math.floor(br[1] / 256));
        var jobs = [];
        for (var x = x0; x <= x1; x++) for (var y = y0; y <= y1; y++) (function (x, y) {
          var url = f.host + f.path + "/256/" + z + "/" + (((x % N) + N) % N) + "/" + y + "/2/0_1.png";
          jobs.push(loadImg(url).then(function (img) { return { x: x, y: y, img: img }; }, function () { return null; }));
        })(x, y);
        return Promise.all(jobs).then(function (tiles) {
          var mw = (x1 - x0 + 1) * 256, mh = (y1 - y0 + 1) * 256, m = document.createElement("canvas");
          m.width = mw; m.height = mh;
          var mg = m.getContext("2d");
          tiles.forEach(function (t) { if (t) mg.drawImage(t.img, (t.x - x0) * 256, (t.y - y0) * 256); });
          var md = mg.getImageData(0, 0, mw, mh).data, enc = newEnc(), cache = {};
          for (var py = 0; py < RH; py++) {
            var lat = bb.n - (py + 0.5) / RH * (bb.n - bb.s);
            for (var px = 0; px < RW; px++) {
              var mp = mercPx(lat, bb.w + (px + 0.5) / RW * (bb.e - bb.w), z);
              var mx = Math.floor(mp[0] - x0 * 256), my = Math.floor(mp[1] - y0 * 256);
              if (mx < 0 || my < 0 || mx >= mw || my >= mh) continue;
              var i = (my * mw + mx) * 4;
              if (md[i + 3] < 8) continue;
              var key = md[i] + "," + md[i + 1] + "," + md[i + 2] + "," + md[i + 3];
              var v = key in cache ? cache[key] : (cache[key] = rvDecode(md[i], md[i + 1], md[i + 2], md[i + 3]));
              if (!v) continue;
              var o = (py * RW + px) * 4, e = enc[v[0]].data; e[o] = Math.round(v[1] * 255); e[o + 1] = 255;
            }
          }
          return enc;
        });
      });
    }
    function loadImg(url) {
      return new Promise(function (res, rej) {
        var img = new Image();
        img.crossOrigin = "anonymous";                // GeoMet and RainViewer send CORS, so pixels are readable
        img.onload = function () { res(img); }; img.onerror = rej;
        img.src = url;
      });
    }
    function loadRadar() {
      if (document.hidden) return;
      var now = Date.now(), key = baseKey();
      var enc = !inGeoMet(CENTER) ? loadRainViewer() :
        Promise.all([loadImg(radarUrl("RADAR_1KM_RRAI", "Radar-Rain_14colors", now)),
                     loadImg(radarUrl("RADAR_1KM_RSNO", "", now)),
                     loadImg(radarUrl("Radar_1km_SfcPrecipType", "", now))])
          .then(function (imgs) { return encodeGeoMet(imgs[0], imgs[1], imgs[2]); });
      enc.then(function (e) { if (key === baseKey()) { radar = buildRadar(e); draw(); } })   // view moved meanwhile: drop it
        .catch(function (e) { console.warn("radar failed:", e); });
    }
    function syncRadar() {             // fetch only while the map is up with a weather layer on
      clearInterval(radarTimer); radarTimer = null;
      if (shown && layers.info) loadMetar();
      renderMetar(); syncWind();
      var deep = shown && weatherOn && ZOOM <= 3;   // through CONTINENT, where tracked flights cruise
      legend.style.display = deep && layers.rain ? "flex" : "none";
      radar = null;                    // the view may have moved: old image no longer lines up
      if (!deep) return;
      if (layers.rain) loadRadar();
      radarTimer = setInterval(function () { if (layers.info) loadMetar(); syncWind(); if (layers.rain) loadRadar(); }, RADAR_MS);
    }

    function path(g, half) {
      g.beginPath();
      half.forEach(function (p, i) { if (i) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); });
      for (var i = half.length - 1; i >= 0; i--) g.lineTo(-half[i][0], half[i][1]);
      g.closePath();
    }
    // Body along track (degrees, 0 = north); a dot when an arrow has no heading.
    function body(x, y, track, kind, k, color, still) {   // still: parked, its props don't turn
      if (fxOn) kind = { k: "arrow", len: 16 };   // RETRO: every plane the arrow
      else if (still && kind.k === "arrow") kind = { k: "jet", len: 20 };   // parked, type unknown: at an airport, an airliner
      var r = kind.len * k / 2;
      ctx.fillStyle = color;
      if (kind.k === "arrow" && track == null && !still) { ctx.beginPath(); ctx.arc(x, y, 3 * k, 0, Math.PI * 2); ctx.fill(); return; }
      ctx.save(); ctx.translate(x, y); ctx.rotate((track || 0) * Math.PI / 180); ctx.scale(r, r);
      if (kind.k === "heli") {
        ctx.beginPath(); ctx.ellipse(0, -0.35, 0.26, 0.42, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillRect(-0.05, 0, 0.1, 0.95); ctx.fillRect(-0.22, 0.88, 0.44, 0.08);
      } else { path(ctx, SHAPES[kind.k]); ctx.fill(); }
      ctx.restore();
      if (!still && (kind.k === "heli" || kind.k === "prop" || kind.k === "twin")) spinners.push({ x: x, y: y, rot: (track || 0) * Math.PI / 180, kind: kind.k, r: r, color: color, alpha: ctx.globalAlpha });   // the body's opacity (receded while tracking)
    }
    // One overlay frame: rotor blades turning; props seen from above as a blade
    // line across the nose (or each wing engine) that grows and shrinks as it spins.
    // At LOCAL and CLOSE the runway in use pulses along the direction of travel.
    var RUN_S = 2.6, RUN_LEN = 0.35, RUN_FT = 1000;   // RUN_LEN: of the runway
    var rwGlow = [];   // [{rw, g, track}] from draw
    function runwaysNow() {
      var ap = window.FlightAPI.airport();
      if (window.FlightAPI.isHome()) return ((window.FLIGHT_GEO || {}).runways || []).map(function (l) { return { a: { lat: l[0][1], lon: l[0][0] }, b: { lat: l[l.length - 1][1], lon: l[l.length - 1][0] } }; });
      var p = ports().filter(function (x) { return x.iata === ap.iata; })[0];
      return p ? p.rw.map(function (r) { return { a: { lat: r[0], lon: r[1] }, b: { lat: r[2], lon: r[3] } }; }) : [];
    }
    // Each plane below RUN_FT (or rolling) on the one runway it's lined up with most closely (parallels apart).
    function runwaysInUse(list, rws, now) {
      var use = rws.map(function (rw) { return { rw: rw, g: 0, track: 0 }; });
      list.forEach(function (a) {
        if (a.parked || (!a.ground && !(a.alt < RUN_FT))) return;
        var ll = deadReckon(a, now), p = { lat: ll[0], lon: ll[1], track: a.track, alt: a.alt, ground: a.ground, gs: a.gs }, best = null, bi = -1;
        rws.forEach(function (rw, i) { var f = runwayFit(p, rw); if (f && (!best || f.xt < best.xt)) { best = f; bi = i; } });
        if (best && best.use > use[bi].g) { use[bi].g = best.use; use[bi].track = a.track; }
      });
      return use.filter(function (r) { return r.g > 0; });
    }
    function drawRunwayLife(now) {
      if (ZOOM > 1) return;
      var head = (now / 1000 / RUN_S) % 1 * (1 + 2 * RUN_LEN);   // runs in and fully out past the far end
      sctx.lineCap = "round";
      rwGlow.forEach(function (r) {
        var a = project(r.rw.a.lat, r.rw.a.lon), b = project(r.rw.b.lat, r.rw.b.lon), t = r.track * Math.PI / 180;
        if ((b[0] - a[0]) * Math.sin(t) - (b[1] - a[1]) * Math.cos(t) < 0) { var x = a; a = b; b = x; }   // a: the end it's coming from
        function at(u) { return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]; }
        var g = 0.6 + 0.4 * r.g;   // clearly on once a plane's using it
        sctx.lineWidth = 3 + 3 * g;
        sctx.strokeStyle = DOT; sctx.globalAlpha = 0.15 * g;
        sctx.beginPath(); sctx.moveTo(a[0], a[1]); sctx.lineTo(b[0], b[1]); sctx.stroke();
        var h = head - RUN_LEN, p0 = at(h - RUN_LEN), p1 = at(h + RUN_LEN / 2), u0 = Math.max(0, h - RUN_LEN), u1 = Math.min(1, h + RUN_LEN / 2);
        if (u1 <= u0) return;
        var gr = sctx.createLinearGradient(p0[0], p0[1], p1[0], p1[1]), pk = 0.6 * g;   // soft tail, peak, soft head
        gr.addColorStop(0, "rgba(132,105,0,0)"); gr.addColorStop(2 / 3, "rgba(132,105,0," + pk + ")"); gr.addColorStop(1, "rgba(132,105,0,0)");
        var q0 = at(u0), q1 = at(u1);
        sctx.strokeStyle = gr; sctx.globalAlpha = 1;
        sctx.beginPath(); sctx.moveTo(q0[0], q0[1]); sctx.lineTo(q1[0], q1[1]); sctx.stroke();
      });
      sctx.globalAlpha = 1;
    }
    function spinFrame() {
      sctx.clearRect(0, 0, W, H);
      var ph = Date.now() / 1000;
      drawRunwayLife(Date.now());
      sctx.lineCap = "round";
      for (var i = 0; i < spinners.length; i++) {
        var s = spinners[i];
        sctx.save(); sctx.translate(s.x, s.y); sctx.rotate(s.rot);
        sctx.strokeStyle = s.color; sctx.globalAlpha = s.alpha; sctx.lineWidth = 1.5;
        sctx.beginPath();
        if (s.kind === "heli") {
          var a = ph * 4.7 + i, L = s.r * 1.05;              // ~0.75 rev/s: reads as turning, not aliasing
          for (var b = 0; b < 2; b++) {
            var c = Math.cos(a + b * Math.PI / 2) * L, d = Math.sin(a + b * Math.PI / 2) * L;
            sctx.moveTo(-c, -0.35 * s.r - d); sctx.lineTo(c, -0.35 * s.r + d);
          }
        } else {
          var w = Math.abs(Math.cos(ph * 9 + i)) * s.r * (s.kind === "twin" ? 0.28 : 0.45) + 0.5;
          var spots = s.kind === "twin" ? [[-0.48, -0.42], [0.48, -0.42]] : [[0, -1.08]];
          spots.forEach(function (p) { sctx.moveTo(p[0] * s.r - w, p[1] * s.r); sctx.lineTo(p[0] * s.r + w, p[1] * s.r); });
        }
        sctx.stroke(); sctx.restore();
      }
    }

    function syncSpin() {
      fxDirty = true; fxSync();
      var active = shown && (spinners.length || rwGlow.length);
      if (active && !spinTimer) {
        if (!document.hidden) spinFrame();
        spinTimer = setInterval(function () { if (!document.hidden) spinFrame(); }, SPIN_MS);
      } else if (!active && spinTimer) {
        clearInterval(spinTimer); spinTimer = null;
        sctx.clearRect(0, 0, W, H);
      }
    }

    function draw() {
      var now = Date.now();
      paintsNext = {};
      ctx.clearRect(0, 0, W, H);
      var main = ctx;
      if (fxOn && wxCtx) { wxCtx.clearRect(0, 0, W, H); ctx = wxCtx; }   // MAP STATIC: weather under the glow
      if (layers.clouds && wind && wind.zoom === ZOOM && !slide && ZOOM <= 3) drawClouds();
      if (layers.rain && radar && !slide) { ctx.globalAlpha = RADAR_ALPHA; ctx.drawImage(radar, 0, 0, W, H); ctx.globalAlpha = 1; }
      ctx = main;
      var lv = liftNow();
      if (lv !== 1) ctx.filter = "brightness(" + lv + ")";
      if (slide) [[slide.oldBase, slide.from], [slide.newBase, slide.to]].forEach(function (b) {   // mid-slide: both views, each at its offset
        var o = project(b[1].lat, b[1].lon); ctx.drawImage(b[0], o[0] - W / 2, o[1] - H / 2);
      });
      else ctx.drawImage(base, 0, 0);                      // outlines over the weather: they stay yellow, not tinted
      ctx.filter = "none";
      if (fxOn) {   // RETRO: range rings round the sweep's centre
        ctx.strokeStyle = RETRO_LINES.coast; ctx.lineWidth = 1.2; ctx.beginPath();
        RETRO_RINGS.forEach(function (f) { ctx.moveTo(W / 2 + f * SCREEN_H, H / 2); ctx.arc(W / 2, H / 2, f * SCREEN_H, 0, Math.PI * 2); });
        ctx.stroke();
      }
      ctx.font = "700 18px 'Helvetica Neue', Arial, sans-serif";
      ctx.textBaseline = "middle";
      spinners = [];
      rwGlow = ZOOM <= 1 ? runwaysInUse(traffic, runwaysNow(), now) : [];
      if (ZOOM <= 1) drawShips(now);
      if (ZOOM <= 2) drawHome();
      if (pan) drawPan();
      if (pick) drawPick(now);
      if (ZOOM >= 3) { drawTracked(now); syncSpin(); if (trk) renderPanel(); return; }      // live traffic isn't fetched this far out
      var radioOn = !!(window.FlightATC && window.FlightATC.isOn());
      var parkedNames = [], parkedPlanes = [];
      if (trk) ctx.globalAlpha = TRK_OTHERS_ALPHA;         // tracking: everything else recedes
      for (var pass = 0; pass < 2; pass++) {             // other traffic first, YVR flights on top
        for (var i = 0; i < traffic.length; i++) {
          var a = traffic[i];
          if (a.yvr !== (pass === 1) || (trk && a.hex === trk.hex) || smallHidden(a) || parkedHidden(a, ZOOM)) continue;   // the tracked plane is drawn separately
          var ll = painted(a.hex || a.label, a, now), xy = project(ll[0], ll[1]);
          if (xy[0] < -50 || xy[0] > W + 50 || xy[1] < -20 || xy[1] > H + 20) continue;
          var kind = kindOf(a.cat, a.type, a.mil), k = a.yvr ? 1.2 : 1;
          body(xy[0], xy[1], a.track, kind, k, a.yvr && !trk ? DOT : DIM, a.parked);
          var lx = xy[0] + Math.max(12, kind.len * k / 2 + 6);
          var radio = radioOn && a.yvr && a.callsign && a.callsign !== a.label ? a.callsign : "";
          if (a.parked) {
            var id = a.hex || a.label || String(i);
            parkedPlanes.push({ id: id, x: xy[0], y: xy[1] });
            if (ZOOM === MIN_ZOOM && a.label) {
              var width = ctx.measureText(a.label).width;
              if (radio) { ctx.font = "700 10px 'Helvetica Neue', Arial, sans-serif"; width = Math.max(width, ctx.measureText(radio).width); ctx.font = "700 18px 'Helvetica Neue', Arial, sans-serif"; }
              parkedNames.push({ id: id, x: xy[0], y: xy[1], lx: lx, width: width, label: a.label, radio: radio, color: a.yvr && !trk ? DOT : DIM, priority: a.yvr ? 1 : 0 });
            }
            continue;
          }
          if (a.label) ctx.fillText(a.label, lx, xy[1]);
          if (radio) {   // radio callsign (only while the tower radio plays)
            ctx.font = "700 10px 'Helvetica Neue', Arial, sans-serif"; ctx.fillStyle = DIM;
            ctx.fillText(radio, lx, xy[1] + 15);
            ctx.font = "700 18px 'Helvetica Neue', Arial, sans-serif";
          }
        }
      }
      parkedLabels(parkedNames, parkedPlanes).forEach(function (p) {
        ctx.fillStyle = p.color; ctx.fillText(p.label, p.lx, p.y);
        if (p.radio) { ctx.font = "700 10px 'Helvetica Neue', Arial, sans-serif"; ctx.fillStyle = DIM; ctx.fillText(p.radio, p.lx, p.y + 15); ctx.font = "700 18px 'Helvetica Neue', Arial, sans-serif"; }
      });
      ctx.globalAlpha = 1;
      paints = paintsNext;
      drawTracked(now);
      syncSpin();
      if (trk) renderPanel();
    }
    // Ships under the planes: faint trail, then the silhouette along heading.
    // Names only on moving BC Ferries: dozens of ships anchor together, and labels pile up.
    function drawShip(x, y, sh) {
      var shape = SHIP_SHAPES[sh.kind], r = shipPx(sh.length) / 2;
      var line = sh.kind === "ferry" ? SHIP_COLORS.ferry : SHIP_COLORS.line;
      if (fxOn) {   // RETRO: one outline for every ship
        ctx.save(); ctx.translate(x, y); ctx.rotate((sh.heading || 0) * Math.PI / 180); ctx.scale(9, 9);
        path(ctx, SHIP_SHAPES.ferry.hull); ctx.strokeStyle = SHIP_COLORS.ferry; ctx.lineWidth = 1.5 / 9; ctx.stroke();
        ctx.restore(); return 9;
      }
      ctx.save(); ctx.translate(x, y); ctx.rotate((sh.heading || 0) * Math.PI / 180); ctx.scale(r, r);
      path(ctx, shape.hull);
      ctx.fillStyle = SHIP_COLORS.hull; ctx.fill();
      ctx.strokeStyle = line; ctx.lineWidth = 1.2 / r; ctx.lineJoin = "round"; ctx.stroke();
      ctx.fillStyle = line;
      shape.blocks.forEach(function (b) { ctx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]); });
      ctx.fillStyle = SHIP_COLORS.hull;
      (shape.holes || []).forEach(function (b) { ctx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]); });
      if (shape.line) { ctx.beginPath(); ctx.moveTo(0, shape.line[0]); ctx.lineTo(0, shape.line[1]); ctx.stroke(); }
      ctx.restore();
      return r;
    }
    function drawShips(now) {
      ctx.save();
      ctx.font = "700 14px 'Helvetica Neue', Arial, sans-serif";
      for (var i = 0; i < ships.length; i++) {
        var sh = ships[i];
        var ll = painted("s" + sh.mmsi, { lat: sh.lat, lon: sh.lon, gs: sh.sog, track: sh.cog, t: sh.t }, now), xy = project(ll[0], ll[1]);
        if (xy[0] < -50 || xy[0] > W + 50 || xy[1] < -50 || xy[1] > H + 50) continue;
        var color = sh.kind === "ferry" ? SHIP_COLORS.ferry : SHIP_COLORS.line;
        var tr = trails[sh.mmsi];
        if (!fxOn && tr && tr.length > 1 && sh.sog > 1) {   // RETRO: no trails
          ctx.globalAlpha = 0.45; ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.beginPath();
          tr.forEach(function (p, j) { var q = project(p[0], p[1]); if (j) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
          ctx.lineTo(xy[0], xy[1]); ctx.stroke(); ctx.globalAlpha = 1;
        }
        var r = drawShip(xy[0], xy[1], sh);
      }
      ctx.restore();
    }
    // Planes on screen now that the picker can land on: [{a, x, y}].
    function pickable(now) {
      if (ZOOM >= 3) return [];
      return traffic.filter(function (a) { return a.hex && !smallHidden(a) && !parkedHidden(a, ZOOM); }).map(function (a) {
        var ll = deadReckon(a, now), xy = project(ll[0], ll[1]);
        return { a: a, x: xy[0], y: xy[1] };
      }).filter(function (p) { return p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H; });
    }
    function drawPick(now) {
      var p = pickable(now).filter(function (q) { return q.a.hex === pick.hex; })[0];
      if (!p) return;
      pick.x = p.x; pick.y = p.y;
      ctx.strokeStyle = DOT; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p.x, p.y, 22, 0, Math.PI * 2); ctx.stroke();
    }
    // HOME (SETTINGS > HOME, the over-home alerts' spot): a small ringed dot, under the planes.
    function drawHome() {
      var h = window.FlightAlerts && window.FlightAlerts.home();
      if (!h) return;
      var xy = project(h.lat, h.lon);
      if (xy[0] < 0 || xy[0] > W || xy[1] < 0 || xy[1] > H) return;
      ctx.fillStyle = DIM;
      ctx.beginPath(); ctx.arc(xy[0], xy[1], 3, 0, Math.PI * 2); ctx.fill();
    }
    // Picker cursor: a ring on the candidate airport, code + city beside it.
    function drawPan() {
      var p = pan.port, xy = project(p.lat, p.lon);
      ctx.strokeStyle = DOT; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(xy[0], xy[1], 16, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = DOT; ctx.font = "700 22px 'Helvetica Neue', Arial, sans-serif";
      ctx.fillText(p.iata + "  " + p.city, xy[0] + 26, xy[1]);
      ctx.font = "700 18px 'Helvetica Neue', Arial, sans-serif";
    }
    // Outline lift, faded linearly from where it is to `to` over `ms`; redrawn every LIFT_STEP_MS meanwhile.
    var lift = { from: 1, to: 1, t0: 0, ms: 1 }, liftTimer = null, LIFT_STEP_MS = 200;
    function liftNow() { var f = Math.min(1, (Date.now() - lift.t0) / lift.ms); return lift.from + (lift.to - lift.from) * f; }
    function setLight(to, ms) {
      lift = { from: liftNow(), to: to, t0: Date.now(), ms: ms || 1 };
      clearTimeout(liftTimer);
      (function step() {
        if (shown) draw();
        if (Date.now() - lift.t0 < lift.ms) liftTimer = setTimeout(step, LIFT_STEP_MS);
      })();
    }
    // Flight tracker: the view follows one aircraft near the middle, but never
    // parks it on one spot (OLED). Each view puts it TRK_LEAD of the half-screen
    // behind centre, so it flies through the middle; once it's TRK_BOX past centre
    // (or after TRK_REPAN_MS, e.g. parked) the view slides ahead again. Zoom: REGION near either end of its route, else CONTINENT.
    var TRK_OTHERS_ALPHA = 0.5, TRK_LEAD = 0.3, TRK_BOX = 0.16, TRK_REPAN_MS = 10 * 60000, TRK_NEAR_NM = 150;
    var SLIDE_MS = 2000, SLIDE_STEP_MS = 80;
    var atCb = null;   // atAirport(cb): cb(field, label) when the tracked plane is at another airport
    var trk = null, sch = null, trkTimer = null, slide = null, slideTimer = null;
    var panel = document.createElement("div");
    var panelBody = document.createElement("div");   // the text; the phone adds its share and close buttons beside it, in the card
    panel.id = "track-panel"; panel.appendChild(panelBody); document.body.appendChild(panel);
    function emOf(f) { return (f && window.FlightAlerts && window.FlightAlerts.emergencyTitle(f)) || null; }
    function localClock(ms) { return window.FlightAPI.clockOf(window.FlightAPI.nowMs() - (Date.now() - ms)); }   // a real moment on the airport's clock
    function checkOrigin() {   // the route didn't start where OpenSky saw it take off: from there instead; its destination still stands
      var t = trk && takeoffFrom(trk.flown, trk.route, fields());
      if (!t) return;
      var r = trk.route || {};
      trk.route = { iata: r.iata, airline: r.airline, origin: t.iata, from: { lat: t.lat, lon: t.lon, city: t.city }, dest: r.dest, to: r.to };
      trk.times = null; trk.divert = null;   // the times were the other leg's
    }
    function trkPos(now) { var f = trk.fix; return deadReckon({ lat: f.lat, lon: f.lon, gs: f.ground ? 0 : f.gs, track: f.track, t: f.t }, now); }
    function trkZoom() {
      if (trk.manual) return ZOOM;
      if (trk.zoom != null) return trk.zoom;   // asked for by whoever started tracking (the spotter: CLOSE)
      var f = trk.fix, r = trk.route, at = { lat: f.lat, lon: f.lon };
      var ends = r ? [pt(r.from), pt(r.to)].filter(Boolean) : [];
      if (!ends.length) return f.alt < 15000 ? 2 : 3;
      return Math.min.apply(null, ends.map(function (e) { return bearingDist(at, e)[1]; })) < TRK_NEAR_NM ? 2 : 3;
    }
    function trkPoll() {
      if (!trk || document.hidden) return;
      var hex = trk.hex;
      window.FlightAPI.trackFix(hex).then(function (f) {
        if (!trk || trk.hex !== hex) return;
        if (f) {
          trk.fix = f; trk.seen = Date.now();
          var em = emOf(f);
          if (em !== trk.em && (trk.em || em)) {   // changes while we watch: "14:20  MEDICAL EMERGENCY", "14:31  EMERGENCY ENDED"
            if (trk.em !== undefined) trk.emLog = (trk.emLog || []).concat([localClock(f.t) + "  " + (em || "EMERGENCY ENDED")]).slice(-2);
          }
          trk.em = em;
          var A = window.FlightATC;
          if (em && !trk.radioSet && A) { trk.radioSet = true; if (!A.isOn()) { A.toggle(true); trk.radioWasOff = true; } }   // listen in; trackStop puts it back
          trk.divert = em ? divertTo(f, trk.route, ports(), guessFields()) : null;
          // The radio follows the plane: the tower (with a feed) nearest the divert/return airport once known, else
          // radioFor's pick. A position-based change waits for a second poll in agreement, so a border doesn't flap it.
          var dv = trk.divert && trk.divert.to;
          if (A) {
            var want = (dv && A.nearest(dv.lat, dv.lon)) || radioFor(f, trk.route, A.nearest), cur = trk.atc || window.FlightAPI.airport().icao;
            if (want && want !== cur) {
              if (dv || trk.radioCand === want) { trk.atc = want; A.setAirport(want); trk.radioCand = null; } else trk.radioCand = want;
            } else trk.radioCand = null;
          }
          trk.landing = !(trk.route && pt(trk.route.to)) ? landingAt(f, guessFields()) : null;
          var ready = function () { if (trk && trk.hex === hex && !trk.ready) { trk.ready = true; renderPanel(); } };
          if (!f.cs) ready();
          if (!trk.asked && f.cs) {
            trk.asked = true;
            setTimeout(ready, 10000);   // a slow lookup must not hold the card back for good
            window.FlightAPI.route(f.cs).then(function (r) {
              if (!trk || trk.hex !== hex) return;
              trk.route = r; renderPanel();
              return window.FlightAPI.flightTimes(trk.label, r, f.cs, (atField(f) || {}).iata).then(function (t) {
                if (!trk || trk.hex !== hex) return;
                trk.times = t; trk.route = scheduledRoute(t, r) || r;
                // adsbdb holds one route per callsign, often another leg: check it against where the plane is
                if (!offTrack(trk.fix, trk.route) || !window.FlightSchedule) return;
                return window.FlightSchedule.flightLegs(f.cs).then(function (l) {   // cached per callsign: free if flightTimes asked
                  if (!trk || trk.hex !== hex) return;
                  var s = scheduledRoute(l, r);
                  if (s && !offTrack(trk.fix, s)) { trk.route = s; trk.times = l; }
                  else if (!emOf(trk.fix)) trk.route = r && { iata: r.iata, airline: r.airline };   // no route we trust: ends hidden (an emergency's off track may be a diversion)
                });
              }).then(function () {
                if (!trk || trk.hex !== hex) return;
                if (trk.label === f.cs && trk.route && trk.route.iata) trk.label = trk.route.iata;   // AC123 over ACA123
                checkOrigin(); renderPanel();
              });
            }).then(ready, ready);
          }
          if (!trk.locked && !trk.held) { trk.locked = true; repan(true); }
          var here = atField(f), S = window.FlightSchedule;   // at an airport other than the board's: offer its board, once per airport per flight
          if (here && atCb && here.iata !== window.FlightAPI.airport().iata && !(trk.offered = trk.offered || {})[here.iata] && (!S || S.hasSchedule(here.icao))) { trk.offered[here.iata] = true; atCb(here, trk.label); }
        }
        renderPanel(); if (shown) draw();
      });
    }
    // Map px hidden at the bottom (the phone's flight card and tabs): the tracked plane is kept in the middle of what's left.
    var coverB = 0;
    function aboveCard(c, z) { var px = SCREEN_H / ZOOM_NM[z]; return { lat: c.lat - coverB / 2 / (60 * px), lon: c.lon }; }
    function repan(instant) {
      var now = Date.now(), ll = trkPos(now), z = trkZoom(), c = aboveCard(leadCenter(ll[0], ll[1], !trk.fix.ground && trk.fix.track != null ? trk.fix.track : Math.random() * 360, z, TRK_LEAD), z);   // parked: a fresh spot each time
      trk.lastPan = now;
      if (instant || z !== ZOOM || !shown) { view(c.lat, c.lon, z); return; }
      startSlide(c);
    }
    function startSlide(to) {
      var from = { lat: CENTER.lat, lon: CENTER.lon }, oldBase = base;
      setCenter(to.lat, to.lon, ZOOM); rebase();
      slide = { from: from, to: to, oldBase: oldBase, newBase: base, t0: Date.now() };
      clearInterval(slideTimer);
      slideTimer = setInterval(function () {
        var f = Math.min(1, (Date.now() - slide.t0) / SLIDE_MS), e = f * f * (3 - 2 * f);
        var dLon = ((to.lon - from.lon + 540) % 360) - 180;
        CENTER = { lat: from.lat + (to.lat - from.lat) * e, lon: from.lon + dLon * e };
        if (f < 1) { draw(); return; }
        var nb = slide.newBase;
        stopSlide(); setCenter(to.lat, to.lon, ZOOM); base = nb; syncRadar(); draw();
      }, SLIDE_STEP_MS);
    }
    function stopSlide() { clearInterval(slideTimer); slideTimer = null; slide = null; }
    // Route as great circles, dim under the plane: the part still to fly fainter and thinner.
    function strokeGc(a, b) {
      ctx.beginPath();
      var prev = null;
      gcPoints(a, b, 64).forEach(function (p) {
        var q = project(p[0], p[1]);
        if (prev && Math.abs(q[0] - prev[0]) < W) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]);
        prev = q;
      });
      ctx.stroke();
    }
    function drawTracked(now) {
      if (!trk || !trk.fix) return;
      var f = trk.fix, ll = painted("trk" + trk.hex, { lat: f.lat, lon: f.lon, gs: f.ground ? 0 : f.gs, track: f.track, t: f.t }, now), xy = project(ll[0], ll[1]), r = trk.route, at = { lat: ll[0], lon: ll[1] };
      if (fxOn) paints["trk" + trk.hex] = paintsNext["trk" + trk.hex];   // drawn after paints is swapped in
      ctx.strokeStyle = DOT; ctx.globalAlpha = 0.6; ctx.lineWidth = 2;
      var seen = window.FlightAPI.trail(trk.hex), fl = trk.flown || [];   // where we saw it fly; before that OpenSky's track, else the great circle
      var before = flownBefore(fl, seen.length ? seen[0] : [at.lat, at.lon]);
      if (!before.length && r && pt(r.from)) strokeGc(r.from, seen.length ? { lat: seen[0][0], lon: seen[0][1] } : at);
      var path = before.concat(seen, [[at.lat, at.lon]]);
      if (path.length > 1) {
        ctx.beginPath();
        var prev = null;
        path.forEach(function (p) { var q = project(p[0], p[1]); if (prev && Math.abs(q[0] - prev[0]) < W) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); prev = q; });
        ctx.stroke();
      }
      var to = (trk.divert && trk.divert.to) || (r && pt(r.to)) || trk.landing;
      if (to) { ctx.globalAlpha = 0.35; ctx.lineWidth = 1.5; strokeGc(at, to); }
      ctx.globalAlpha = 1;
      body(xy[0], xy[1], f.track, kindOf(f.cat, f.type, f.dbFlags & 1), 1.5, DOT);
      ctx.fillStyle = DOT; ctx.font = "700 22px 'Helvetica Neue', Arial, sans-serif";
      ctx.fillText(trk.label, xy[0] + 34, xy[1]);
      if (window.FlightATC && window.FlightATC.isOn() && f.cs && f.cs !== trk.label) {
        ctx.font = "700 10px 'Helvetica Neue', Arial, sans-serif";
        ctx.fillStyle = DIM; ctx.fillText(f.cs, xy[0] + 34, xy[1] + 15);
      }
      ctx.font = "700 18px 'Helvetica Neue', Arial, sans-serif";
      var out = Math.abs(xy[0] - W / 2) > W * TRK_BOX || Math.abs(xy[1] - (H - coverB) / 2) > (H - coverB) * TRK_BOX;
      if (!slide && trk.locked && (out || now - trk.lastPan > TRK_REPAN_MS)) setTimeout(function () { if (trk && !slide) repan(false); }, 0);
    }
    function renderPanel() {
      renderMetar();
      panel.style.display = shown && (trk || sch) ? "block" : "none";
      if (!trk && !sch) return;
      var html;
      if (sch) {
        var lines = schedLines(sch.label, sch.legs, Date.now());
        var route = scheduledRoute(sch.legs, null) || {
          origin: sch.legs.dep.at, dest: sch.legs.arr.at,
          from: { city: sch.legs.arr.city || sch.legs.dep.at }, to: { city: sch.legs.dep.city || sch.legs.arr.at }
        };
        html = '<div class="track-main"><div class="track-flight"><strong>' + cardText(sch.label) + '</strong><span>' + cardText(lines[lines.length - 1]) + '</span></div></div>' +
          cardRoute(route, sch.legs, null, null);
      } else {
        var atc = window.FlightATC && window.FlightATC.current();
        var port = atc && ports().filter(function (p) { return p.icao === atc.icao; })[0];
        var radio = atc && { state: atc.state, name: [port ? port.city.toUpperCase() : atc.icao, atc.kind].filter(Boolean).join(" ") };
        html = trackCard(trk, Date.now(), window.FlightAircraft, radio, emOf(trk.fix));
      }
      if (panelBody.innerHTML !== html) panelBody.innerHTML = html;
    }
    // restore: back to the view from before tracking began (the menu's X, Back).
    function trackStop(restore) {
      if (!trk) { if (sch) { sch = null; renderPanel(); } return; }
      var b = trk.back;
      var A = window.FlightATC;
      if (trk.atc && A) A.setAirport(window.FlightAPI.airport().icao);
      if (trk.radioWasOff && A && A.isOn()) A.toggle(true);   // it was off before the emergency turned it on
      trk = null; clearInterval(trkTimer); trkTimer = null; stopSlide(); renderPanel();
      if (restore && b) view(b.lat, b.lon, b.zoom); else if (shown) draw();
    }
    function view(lat, lon, zoom) {
      stopSlide();
      setCenter(lat, lon, zoom);
      if (!shown) return;
      rebase(); syncRadar(); draw();
      if (!pan) { clearTimeout(refetch); refetch = setTimeout(fetchNow, REFETCH_MS); }
    }
    var refetch = null, REFETCH_MS = 300;   // zoom steps: one fetch once they settle
    // Traffic around wherever the map is looking (tracking, far emergency, a picked airport); none zoomed
    // out past REGION, and none while panning (fetched once the pan ends).
    function fetchNow() {
      if (document.hidden || ZOOM >= 3 || pan) return;
      var c = { lat: CENTER.lat, lon: CENTER.lon }, nm = Math.sqrt(W * W + H * H) / 2 / PX_PER_NM;
      window.FlightAPI.getTraffic(c, nm).then(function (t) { traffic = t; draw(); })
        .catch(function (e) { console.warn("map traffic failed:", e); });
    }

    return {
      show: function () {
        rebase();
        shown = true; if (layers.rain) legendPeek(); syncRadar();
        canvas.style.display = "block"; spin.style.display = "block";
        draw(); fetchNow(); fetchShips();
        shipTimer = setInterval(fetchShips, SHIP_MS);
        fetchTimer = setInterval(fetchNow, FETCH_MS);
        drawTimer = setInterval(function () { if (!document.hidden) draw(); }, fxOn ? FX_DRAW_MS : DRAW_MS);
        if (trk) { trkPoll(); trkTimer = setInterval(trkPoll, FETCH_MS); }
        renderPanel();
      },
      // Weather layers: "rain" (radar, rain/ice/snow), "wind" (streaks), "clouds" (cover), "info" (the METAR text).
      layer: function (name, on) { enabled[name] = on; wxChanged(on && name === "rain"); },   // SETTINGS: enable/disable
      isLayer: function (name) { return !!enabled[name]; },
      isRetro: function () { return fxOn; },
      setRetro: function (on) {
        fxOn = !!on && "filter" in ctx;
        try { window.localStorage.setItem("mapView", fxOn ? "retro" : "normal"); } catch (e) {}
        if (wxCtx) wxCtx.clearRect(0, 0, W, H);
        bases = {}; rebase();
        if (shown) {   // the redraw rate goes with the view
          clearInterval(drawTimer); drawTimer = setInterval(function () { if (!document.hidden) draw(); }, fxOn ? FX_DRAW_MS : DRAW_MS);
          draw();
        } else fxSync();
      },
      weather: function (on) { wxOn = on; wxChanged(on && enabled.rain); },                  // quick menu: on/off
      weatherSwitch: function () { return wxOn; },
      isWeather: function () { return weatherOn; },
      setLight: setLight,
      // View + airport picker. Centre moves to an airport; zoom steps L0..L4.
      setView: function (lat, lon, zoom) { trackStop(); view(lat, lon, zoom == null ? ZOOM : zoom); if (shown) { ships = []; trails = {}; fetchShips(); } },   // fetchShips keeps its own rate guard
      zoom: function () { return ZOOM; },
      minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, homeZoom: HOME_ZOOM,
      zoomStep: function () { this.zoomTo(ZOOM >= MAX_ZOOM ? MIN_ZOOM : ZOOM + 1); },
      zoomTo: function (z) {
        if (z === ZOOM) return;
        if (trk) trk.manual = true;   // the user's zoom sticks while tracking
        if (pan && !eligible(pan.port, z)) pan.port = nearestPort(pan.port, ports(), z) || pan.port;   // zoomed past it: snap to a hub
        var at = pan ? pan.port : CENTER;
        view(at.lat, at.lon, z);
        if (z <= 0) fetchShips();
      },
      isPanning: function () { return !!pan; },
      // Plane picker (TRACK keyboard's MAP key): starts on the plane nearest the middle; false when none are shown.
      pickStart: function () {
        var c = nextNear({ x: W / 2, y: H / 2 }, pickable(Date.now()));
        pick = c ? { hex: c.a.hex, x: c.x, y: c.y } : null;
        draw(); return !!pick;
      },
      pickMove: function (dir) {
        if (!pick) return;
        var n = nextOnScreen(pick, dir, pickable(Date.now()).filter(function (p) { return p.a.hex !== pick.hex; }));
        if (n) { pick = { hex: n.a.hex, x: n.x, y: n.y }; draw(); }
      },
      pickTake: function () {   // -> {hex, cs, query} for track(), or null
        var a = pick && traffic.filter(function (t) { return t.hex === pick.hex; })[0];
        pick = null; draw();
        return a ? { hex: a.hex, cs: a.cs || "", query: a.label || a.cs || a.hex.toUpperCase() } : null;
      },
      pickCancel: function () { pick = null; draw(); },
      isPicking: function () { return !!pick; },
      // Tracker: found = FlightAPI.findFlight's {hex, cs, query}.
      track: function (found) {
        if (found.scheduled) { trackStop(); sch = { label: found.query, legs: found.scheduled }; renderPanel(); return; }
        var back = trk ? trk.back : { lat: CENTER.lat, lon: CENTER.lon, zoom: ZOOM };   // switching flights keeps the original view
        trackStop();
        trk = { back: back, atc: found.atc, hex: found.hex, label: found.query, notice: found.notice, fix: null, route: null, seen: 0, lastPan: 0, locked: false, manual: false, zoom: found.zoom };
        try { window.localStorage.setItem("lastTrack", JSON.stringify({ hex: found.hex, cs: found.cs || "", query: found.query, at: Date.now() })); } catch (e) {}   // the TRACK keyboard offers it again
        if (found.atc && window.FlightATC) window.FlightATC.setAirport(found.atc);
        renderPanel(); trkPoll();
        trkTimer = setInterval(trkPoll, FETCH_MS);
        var hex = found.hex;
        window.FlightAPI.flown(hex).then(function (p) { if (trk && trk.hex === hex) { trk.flown = p; checkOrigin(); renderPanel(); if (shown) draw(); } });
      },
      trackStop: function () { trackStop(true); },
      atAirport: function (cb) { atCb = cb; },
      tracking: function () { return trk ? trk.label : sch ? sch.label : null; },
      // A plane on the map already labelled `q` (AC8151 flies as JZA8151): -> {hex, cs, query} | null.
      onMap: function (q) {
        var a = traffic.filter(function (t) { return t.hex && (t.label === q || t.cs === q); })[0];
        return a ? { hex: a.hex, cs: a.cs || "", query: a.label || q } : null;   // searched by callsign: still shown by its number
      },
      panStart: function (from) {
        trackStop();
        pan = { port: from, back: { lat: CENTER.lat, lon: CENTER.lon, zoom: ZOOM } };
        view(from.lat, from.lon, ZOOM);
      },
      panMove: function (dir) {
        if (!pan) return null;
        var next = nextPort(pan.port, dir, ports(), ZOOM);
        if (next) { pan.port = next; view(next.lat, next.lon, ZOOM); }
        return pan.port;
      },
      // Phone gestures: drag the map by (dx, dy) px (stops tracking); the plane within r px of (x, y) as {hex, cs, query}, or null.
      // While tracking, a drag keeps the flight (only its X stops it) and stops following it until recenter().
      panBy: function (dx, dy) { if (pan) return; var ll = unproject(W / 2 - dx, H / 2 - dy); if (trk) { trk.locked = false; trk.held = true; } else trackStop(); view(ll[0], ll[1], ZOOM); },
      recenter: function () { if (trk && trk.fix) { trk.locked = true; trk.held = false; repan(false); } },
      trackedHex: function () { return trk ? trk.hex : null; },
      coverBottom: function (px) { if (Math.abs(px - coverB) < 4) return; coverB = Math.max(0, px); if (trk && trk.locked && trk.fix) repan(false); },
      // Phone taps: where the planes and (from zoom 2, where they are drawn) airports are, in map px, for invisible tap boxes.
      targets: function () {
        var now = Date.now();
        var pl = pickable(now).map(function (p) { return { x: p.x, y: p.y, hex: p.a.hex, cs: p.a.cs || "", query: p.a.label || p.a.cs || p.a.hex.toUpperCase() }; });
        var pt = ZOOM < 2 ? [] : ports().filter(function (p) { return eligible(p, ZOOM); }).map(function (p) { var xy = project(p.lat, p.lon); return { x: xy[0], y: xy[1], port: p }; })
          .filter(function (t) { return t.x >= 0 && t.x <= W && t.y >= 0 && t.y <= H; }).slice(0, 150);
        return { planes: pl, ports: pt };
      },
      panPort: function () { return pan && pan.port; },
      panPick: function () { var p = pan && pan.port; pan = null; if (p) this.setView(p.lat, p.lon, HOME_ZOOM); return p; },
      panCancel: function () { if (!pan) return; var b = pan.back; pan = null; view(b.lat, b.lon, b.zoom); },
      hide: function () {
        shown = false; syncRadar();
        canvas.style.display = "none"; spin.style.display = "none";
        clearInterval(shipTimer); shipTimer = null;
        clearInterval(fetchTimer); clearInterval(drawTimer); fetchTimer = drawTimer = null;
        syncSpin();
        clearInterval(trkTimer); trkTimer = null; stopSlide(); renderPanel();
      }
    };
  }

  if (typeof window !== "undefined") { window.FlightMap = FlightMap; window.FlightPorts = ports; }

  // Node self-check: `node js/map.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert");
    var sl = schedLines("UA123", { dep: { at: "YVR", city: "San Francisco", time: "14:05", status: "ON TIME" }, arr: { at: "SFO", city: "Vancouver", time: "16:20" } });
    assert.deepStrictEqual(sl, ["UA123", "VANCOUVER  TO  SAN FRANCISCO", "DEP 14:05 YVR  \u00b7  ARR 16:20 SFO", "NO LIVE POSITION  \u00b7  ON TIME"]);
    var due = { dep: { at: "YYZ", city: "Dublin", time: "17:20", status: "ON TIME", utc: 1e12 }, arr: { at: "DUB", city: "Toronto", time: "05:10" } };
    assert.ok(/DELAYED$/.test(schedLines("EI126", due, 1e12 + 20 * 60000)[3]), "past its departure time, not live: delayed");
    assert.ok(/ON TIME$/.test(schedLines("EI126", due, 1e12 + 5 * 60000)[3]), "not yet 15 minutes late");
    assert.strictEqual(schedLines("EI126", due, 1e12 + 3 * 3600000)[3], "NO LIVE POSITION", "hours past: it may have flown out of range or landed");
    due.arr.utc = 1e12 + 3600000;
    assert.strictEqual(schedLines("EI126", due, 1e12 + 80 * 60000)[3], "NO LIVE POSITION", "past its arrival time: not delayed");
    var c0 = project(CENTER.lat, CENTER.lon);
    assert.deepStrictEqual(c0, [W / 2, H / 2]);
    var north = project(CENTER.lat + 30 / 60, CENTER.lon);               // 30nm north = the screen's top edge (inside the bleed)
    assert.ok(Math.abs(north[1] - BLEED_Y) < 1e-6 && Math.abs(north[0] - W / 2) < 1e-6);
    var east = project(CENTER.lat, CENTER.lon + 10 / (60 * Math.cos(CENTER.lat * Math.PI / 180)));
    assert.ok(Math.abs(east[0] - (W / 2 + 10 * PX_PER_NM)) < 1e-6, "10nm east = 10nm of px");

    // Water in view: a coast or lake segment inside the box; inland (or no data yet) asks accordingly.
    var box = { west: -80, south: 43, east: -79, north: 44 };
    assert.strictEqual(waterIn(box), true, "no coastline data loaded: ask anyway");
    global.window = { FLIGHT_LAND: { coast: [[[-79.5, 43.3], [-79.4, 43.4]]], lakes: [] } };
    assert.strictEqual(waterIn(box), true, "a shore inside the view");
    assert.strictEqual(waterIn({ west: -105, south: 39, east: -104, north: 40 }), false, "inland: no water, no ships to ask for");
    assert.strictEqual(waterIn({ west: -79.45, south: 43.0, east: -79.0, north: 43.6 }), true, "a segment crossing the view's edge counts");
    global.window = { FLIGHT_LAND: { coast: [[[0, 0], [0.1, 0.1]]], lakes: [[[6.2, 46.3], [6.8, 46.5]], [[-79.6, 43.5], [-79.2, 43.7]]] } };
    assert.strictEqual(waterIn({ west: 6, south: 46, east: 7, north: 47 }), false, "Lake Geneva: no big ships, no call");
    assert.strictEqual(waterIn({ west: -80, south: 43, east: -79, north: 44 }), true, "Lake Ontario: lakers and freighters");
    delete global.window;

    // Zoom + wrap: at world zoom 1deg of lon = 1deg of lat on screen; the far side of the antimeridian lands beside the centre.
    setCenter(0, 179, 4);
    var w1 = project(0, -179), w0 = project(0, 179);
    assert.ok(Math.abs((w1[0] - w0[0]) - 2 * 60 * PX_PER_NM) < 1e-6, "wraps across 180");
    setCenter(49.1947, -123.1792, 2);
    assert.ok(Math.abs(project(49.1947 + 150 / 60, -123.1792)[1] - BLEED_Y) < 1e-6, "region: 150nm north = the screen's top edge");
    var rt = unproject.apply(null, project(48, -122.5)), rw = unproject.apply(null, project(0, 179.5));
    assert.ok(Math.abs(rt[0] - 48) < 1e-6 && Math.abs(rt[1] + 122.5) < 1e-6, "unproject inverts project");
    assert.ok(Math.abs(rw[1] - 179.5) < 1e-6, "unproject wraps like project");
    var P = [{ iata: "YVR", lat: 49.19, lon: -123.18, hub: true }, { iata: "SEA", lat: 47.45, lon: -122.31, hub: true },
             { iata: "YYC", lat: 51.13, lon: -114.01, hub: true }, { iata: "YYJ", lat: 48.65, lon: -123.43, hub: false },
             { iata: "YEG", lat: 53.31, lon: -113.58, hub: false }, { iata: "PDX", lat: 45.59, lon: -122.6, hub: false }];
    assert.strictEqual(nextPort(P[0], "down", P, 2).iata, "YYJ");          // nearest to the south
    assert.strictEqual(nextPort(P[0], "down", P, 3).iata, "SEA");          // zoomed out: hubs only
    assert.strictEqual(nextPort(P[0], "right", P, 2).iata, "YYC");
    assert.strictEqual(nextPort(P[0], "up", P, 2).iata, "YEG");             // NE but within 60deg of north
    assert.strictEqual(nextPort(P[0], "left", P, 2), null);                 // nothing west
    assert.strictEqual(nearestPort({ lat: 48.65, lon: -123.43 }, P, 2).iata, "YYJ");
    assert.strictEqual(nearestPort({ lat: 48.65, lon: -123.43 }, P, 3).iata, "YVR");   // zoomed out: nearest hub
    var bd = bearingDist(P[0], P[1]);
    assert.ok(bd[0] > 160 && bd[0] < 170 && bd[1] > 100 && bd[1] < 115, "YVR->SEA ~165deg ~110nm");
    setCenter(53.42, -6.27, 0);
    assert.ok(offScreen([[-123.2, 49.1], [-123.1, 49.2]]), "YVR's coast is off a Dublin close view");
    assert.ok(!offScreen([[-6.3, 53.4], [-6.2, 53.5]]));
    assert.ok(!offScreen([[-170, 0], [170, 0]]), "wide lines always drawn");
    var gc = gcPoints({ lat: 49.19, lon: -123.18 }, { lat: 51.47, lon: -0.45 }, 10);   // YVR -> LHR bows north over Greenland
    assert.ok(Math.abs(gc[0][0] - 49.19) < 1e-6 && Math.abs(gc[10][1] + 0.45) < 1e-6);
    assert.ok(gc[5][0] > 65, "midpoint far north: " + gc[5][0]);
    var lc = leadCenter(49, -123, 90, 2);                 // flying east: centre ahead (east), plane left of centre
    setCenter(lc.lat, lc.lon, 2);
    var pp = project(49, -123);
    assert.ok(Math.abs(pp[0] - W * 0.35) < 2 && Math.abs(pp[1] - H / 2) < 2, "plane just behind centre, toward the trailing (west) edge");
    lc = leadCenter(49, -123, 0, 2); setCenter(lc.lat, lc.lon, 2); pp = project(49, -123);
    assert.ok(Math.abs(pp[1] - H * 0.65) < 2, "flying north: just below centre");
    setCenter(49.1947, -123.1792, HOME_ZOOM);
    var wb = { n: 50, s: 48, w: -124, e: -122 }, wg = windGrid(wb, 3, 2);
    assert.deepStrictEqual([wg.lat[0], wg.lon[2], wg.lat[5]], ["50.00", "-122.00", "48.00"], "rows north to south, west to east");
    var wf = toField([270, 270, 270, 0, 0, 0].map(function (d) { return { current: { wind_speed_10m: 10, wind_direction_10m: d } }; }), wb, 3, 2);
    var w0 = windAt(wf, 50, -123), w1 = windAt(wf, 48, -123), wm = windAt(wf, 49, -123);
    assert.ok(Math.abs(w0[0] - 10) < 1e-9 && Math.abs(w0[1]) < 1e-9, "from the west: blows east");
    assert.ok(Math.abs(w1[1] + 10) < 1e-9 && Math.abs(w1[0]) < 1e-9, "from the north: blows south");
    assert.ok(Math.abs(wm[0] - 5) < 1e-9 && Math.abs(wm[1] + 5) < 1e-9, "halfway: blended");
    assert.deepStrictEqual(windAt(wf, 60, -130), windAt(wf, 50, -124), "outside: clamped to the edge");
    assert.strictEqual(inside({ n: 49.5, s: 48.5, w: -123.5, e: -122.5 }, wb), true);
    assert.strictEqual(inside({ n: 50.5, s: 48.5, w: -123.5, e: -122.5 }, wb), false);
    var mt = { wdir: 150, wspd: 11, visib: 8, temp: 10, wxString: "RA", fltCat: "MVFR", clouds: [{ cover: "BKN", base: 1700 }, { cover: "OVC", base: 2700 }] };
    assert.deepStrictEqual(metarTiles(Object.assign({ cover: "OVC" }, mt)), [
      { value: "10°C", unit: "", label: "RAIN  ·  OVERCAST" }, { value: "20", unit: "KM/H", label: "SE WINDS" }, { value: "13", unit: "KM", label: "VISIBILITY" }
    ]);
    assert.deepStrictEqual(metarTiles({ wdir: "VRB", wspd: 3, visib: "10+", clouds: [{ cover: "FEW", base: 3000 }, { cover: "SCT", base: 9000 }] }), [
      { value: "—", unit: "", label: "PARTLY CLOUDY" }, { value: "6", unit: "KM/H", label: "VARIABLE WINDS" }, { value: "16+", unit: "KM", label: "VISIBILITY" }
    ]);
    assert.deepStrictEqual(metarTiles({ wdir: 0, wspd: 0, visib: 0.25, temp: -2.4, wxString: "FZFG", cover: "OVX" }), [
      { value: "-2°C", unit: "", label: "FREEZING FOG  ·  SKY HIDDEN" }, { value: "CALM", unit: "", label: "WINDS" }, { value: "0.4", unit: "KM", label: "VISIBILITY" }
    ]);
    assert.deepStrictEqual(metarTiles({ wdir: 350, wspd: 20, wgst: 30, cover: "CLR" })[1], { value: "37-56", unit: "KM/H", label: "N WINDS" });
    assert.deepStrictEqual(metarTiles({})[1], { value: "—", unit: "", label: "WINDS" });
    assert.ok(metarCard({ wxString: "<script>" }).indexOf('<script>') < 0);
    assert.ok(metarCard({ wxString: "-SHRA BR", cover: "BKN" }).indexOf("LIGHT RAIN SHOWERS  ·  MIST  ·  MOSTLY CLOUDY") >= 0);
    assert.ok(metarCard({ wdir: 90, wspd: 6, wgst: 12, visib: "10+" }).indexOf("WIND 11-22 KM/H FROM E  ·  VIS 16+ KM") >= 0);
    assert.ok(metarCard({ wdir: "VRB", wspd: 3 }).indexOf("VARIABLE WIND 6 KM/H") >= 0);
    assert.ok(metarCard({ wspd: 0 }).indexOf("CALM") >= 0);
    assert.strictEqual(wxWords("-SHRA BR"), "LIGHT RAIN SHOWERS  ·  MIST");
    assert.strictEqual(wxWords("FZFG"), "FREEZING FOG");
    assert.strictEqual(wxWords("+TSRAGR"), "HEAVY RAIN HAIL THUNDERSTORM");
    assert.strictEqual(wxWords("XXYY"), "XXYY", "unknown: as sent");
    var r26 = { a: { lat: 49.2, lon: -123.16 }, b: { lat: 49.2, lon: -123.2 } };   // east-west runway, ~1.6nm
    assert.strictEqual(runwayUse({ lat: 49.2, lon: -123.18, track: 270, ground: true, gs: 120 }, r26), 1, "rolling on it");
    var dRoute = { dest: "YYZ", to: { lat: 43.68, lon: -79.63 } }, sea = { iata: "SEA", city: "Seattle", lat: 47.45, lon: -122.31 }, pdx = { iata: "PDX", city: "Portland", lat: 45.59, lon: -122.6 };
    assert.strictEqual(divertTo({ lat: 48.2, lon: -122.0, track: 200, vr: -1500, alt: 15000 }, dRoute, [sea, pdx]).to.iata, "SEA", "turned back south: SEA ahead");
    assert.strictEqual(divertTo({ lat: 48.2, lon: -122.0, track: 90, vr: 0, alt: 35000 }, dRoute, [sea, pdx]), null, "still flying to YYZ");
    assert.strictEqual(divertTo({ lat: 48.2, lon: -122.0, track: 0, vr: -1500, alt: 15000 }, dRoute, [sea, pdx]).to, null, "turned, nothing ahead yet: DIVERTING");
    var strip = { iata: "XS", lat: 48.6, lon: -122.0, rwy: 3000, city: "Strip" }, longer = { iata: "XL", lat: 49.0, lon: -122.0, rwy: 9000, city: "Long" };
    var heavyFix = { lat: 48.2, lon: -122.0, track: 0, vr: -1500, alt: 9000, cat: "A5" };
    assert.strictEqual(divertTo(heavyFix, dRoute, [], [strip, longer]).to.iata, "XL", "a heavy skips the 3,000ft strip");
    assert.strictEqual(divertTo(Object.assign({}, heavyFix, { cat: "A1" }), dRoute, [], [strip, longer]).to.iata, "XS", "a light plane takes the nearer strip");
    var outbound = { origin: "SEA", from: { lat: 47.45, lon: -122.31, city: "Seattle" }, dest: "YYZ", to: { lat: 43.68, lon: -79.63 } };
    var back = divertTo({ lat: 48.5, lon: -121.0, track: 215, vr: 0, alt: 30000, cat: "A3" }, outbound, [], []);
    assert.ok(back.back && back.to.iata === "SEA", "turned back for Seattle: RETURNING");
    var dal = { iata: "DAL", lat: 32.85, lon: -96.85, city: "Dallas" };
    assert.strictEqual(divertTo({ lat: 32.3, lon: -96.8, track: 355, vr: -1600, alt: 5400 }, { dest: "MGM" }, [], [dal]).to.iata, "DAL", "landing short of MGM, its position unknown");
    assert.strictEqual(divertTo({ lat: 32.3, lon: -96.8, track: 355, vr: -1600, alt: 5400 }, { dest: "DAL" }, [], [dal]), null, "landing where it's going");
    assert.strictEqual(divertTo({ lat: 48.2, lon: -122.0, track: 0, vr: -1500, alt: 15000 }, dRoute, [], [{ iata: "BLI", lat: 48.79, lon: -122.3 }]).to.iata, "BLI", "smaller field when no large one");
    assert.deepStrictEqual(flownBefore([[0, 1, 1], [1, 2, 2], [2, 3, 3], [3, 4, 4]], [3.1, 3]), [[1, 1], [2, 2]], "joins our trail at its nearest point");
    var lrdMgm = { from: { lat: 27.54, lon: -99.46 }, to: { lat: 32.3, lon: -86.39 } }, lck = { iata: "LCK", lat: 39.814, lon: -82.928, city: "Columbus" };
    assert.strictEqual(takeoffFrom([[0, 39.80, -82.95, 1000]], lrdMgm, [lck]).iata, "LCK", "USC59 took off at Rickenbacker, not Laredo");
    assert.strictEqual(takeoffFrom([[0, 27.6, -99.4, 1500]], lrdMgm, [lck]), null, "route agrees");
    assert.strictEqual(takeoffFrom([[0, 39.8, -82.95, 30000]], lrdMgm, [lck]), null, "caught at cruise: can't tell");
    assert.strictEqual(takeoffFrom([[0, 45, -100, 500]], null, [lck]).iata, "", "no field near: the spot itself");
    var act = { iata: "ACT", lat: 31.61, lon: -97.23, city: "Waco" };
    assert.strictEqual(landingAt({ lat: 31.68, lon: -96.9, track: 260, vr: -900, alt: 6000 }, [act, lck]).iata, "ACT");
    assert.strictEqual(landingAt({ lat: 31.68, lon: -96.9, track: 260, vr: 0, alt: 6000 }, [act]), null, "level: not landing");
    var fin = runwayUse({ lat: 49.2, lon: -123.0, track: 268, alt: 1800, gs: 140 }, r26);
    assert.ok(fin > 0.2 && fin < 0.4, "on final ~5.6nm out: " + fin);
    assert.strictEqual(runwayUse({ lat: 49.2, lon: -123.0, track: 180, alt: 1800, gs: 140 }, r26), 0, "crossing, not lined up");
    assert.strictEqual(runwayUse({ lat: 49.2, lon: -123.0, track: 268, alt: 9000, gs: 250 }, r26), 0, "too high");
    assert.strictEqual(runwayUse({ lat: 49.23, lon: -123.18, track: 270, alt: 500, gs: 140 }, r26), 0, "parallel, 1.8nm off");
    assert.strictEqual(runwayUse({ lat: 49.2, lon: -123.18, track: 270, ground: true, gs: 10 }, r26), 0, "taxiing");
    var yvrLhr = { from: { lat: 49.19, lon: -123.18 }, to: { lat: 51.47, lon: -0.45 } };
    assert.strictEqual(offTrack({ lat: 62, lon: -95, track: 60, gs: 480 }, yvrLhr), false, "over Hudson Bay: on the great circle");
    assert.strictEqual(offTrack({ lat: 37.6, lon: -122.4, track: 150, gs: 450 }, yvrLhr), true, "over SFO: another leg");
    assert.strictEqual(offTrack({ lat: 55, lon: -110, track: 240, gs: 450 }, yvrLhr), true, "heading away");
    assert.strictEqual(offTrack({ lat: 37.6, lon: -122.4 }, { from: { city: "X" }, to: yvrLhr.to }), false, "no coordinates: can't tell");
    var sr = scheduledRoute({ dep: { at: "YVR", city: "XYZCITY", flightNo: "AC854" }, arr: { at: "ZZZ", city: "VANCOUVER" } }, { airline: "Air Canada" });
    assert.ok(sr.origin === "YVR" && sr.from.lat != null && sr.to.city === "XYZCITY" && sr.iata === "AC854" || !ports().length, "route from the schedule");
    assert.strictEqual(scheduledRoute({ dep: { at: "YVR" }, arr: null }), null);

    var a = { lat: 49, lon: -123, track: 90, gs: 360, t: 0 };            // 360kt east = 0.1nm/s
    var p = deadReckon(a, 10000);
    assert.ok(Math.abs(p[0] - 49) < 1e-9);
    assert.ok(Math.abs((p[1] + 123) * 60 * Math.cos(49 * Math.PI / 180) - 1) < 1e-9, "1nm east after 10s");
    var far = deadReckon(a, 3600000);                                    // stale: capped
    assert.ok(Math.abs((far[1] + 123) * 60 * Math.cos(49 * Math.PI / 180) - MAX_COAST_S * 0.1) < 1e-9);
    assert.deepStrictEqual(deadReckon({ lat: 1, lon: 2, t: 0 }, 5000), [1, 2]);
    assert.strictEqual(kindOf("A7", "").k, "heli");
    assert.strictEqual(kindOf("A1", "B407").k, "heli");
    assert.strictEqual(kindOf("A2", "DH8D").k, "twin");
    assert.strictEqual(kindOf("A1", "DHC2").k, "prop");
    assert.strictEqual(kindOf("A1", "").k, "prop");
    assert.strictEqual(kindOf("A3", "B38M").len, 26);
    assert.ok(kindOf("A5", "B77W").len > kindOf("A3", "A320").len);
    assert.strictEqual(kindOf("A6", "").k, "fighter");
    assert.strictEqual(kindOf("", "F35").k, "fighter");
    assert.strictEqual(kindOf("A3", "C30J").len, 34, "military heavy by type");
    assert.strictEqual(kindOf(undefined, undefined).k, "arrow");
    assert.strictEqual(parkedHidden({ parked: true, cat: "A1" }, 0), true, "small parked plane hidden at CLOSE");
    assert.strictEqual(parkedHidden({ parked: true, cat: "A3", type: "AT76" }, 0), false, "medium turboprop shown at CLOSE");
    assert.strictEqual(parkedHidden({ parked: true, cat: "A1" }, -1), false, "small parked plane shown at closest zoom");
    assert.strictEqual(parkedHidden({ parked: true, cat: "A5" }, 1), true, "parked planes hidden at LOCAL");
    assert.strictEqual(parkedHidden({ parked: false, cat: "A1" }, 0), false, "moving planes unaffected");
    var parkedTest = [{ id: "a", lx: 20, y: 20, width: 50, priority: 0 }, { id: "b", lx: 45, y: 20, width: 50, priority: 0 }, { id: "c", lx: 20, y: 90, width: 50, priority: 0 }];
    assert.deepStrictEqual(parkedLabels(parkedTest, []).map(function (p) { return p.id; }), ["a", "c"], "overlapping parked labels suppressed");
    assert.strictEqual(parkedLabels([{ id: "a", lx: 20, y: 20, width: 50, priority: 0 }], [{ id: "b", x: 45, y: 20 }]).length, 0, "parked labels do not cover nearby planes");
    assert.strictEqual(kindOf("", "", 1).k, "jet", "unknown military: not the arrow");
    assert.strictEqual(kindOf("", "H60", 1).k, "heli"); assert.strictEqual(kindOf("", "C295", 1).k, "twin");
    var u = radarUrl("RADAR_1KM_RRAI", "", 0), bb = /BBOX=([^&]+)/.exec(u)[1].split(",").map(Number);
    var lo = project(bb[0], bb[1]), hi = project(bb[2], bb[3]);
    assert.ok(Math.abs(lo[0]) < 0.5 && Math.abs(lo[1] - H) < 0.5 && Math.abs(hi[0] - W) < 0.5 && Math.abs(hi[1]) < 0.5, "radar box = the whole canvas, bleed included");
    assert.strictEqual(intensityOf(150, 203, 255), 0);
    assert.strictEqual(intensityOf(51, 0, 77), 1);
    assert.ok(intensityOf(254, 254, 0) > 0.35 && intensityOf(254, 254, 0) < 0.5, "yellow ~12-16mm/h");
    var sat = function (c) { return Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]); };
    ["rain", "ice", "snow"].forEach(function (k) {
      assert.strictEqual(dbzToT(5), null, "below 0.1mm/h: nothing");
    assert.ok(Math.abs(dbzToT(23) - 0.07) < 0.01 && Math.abs(dbzToT(50) - 0.64) < 0.02, "1mm/h and 50mm/h on GeoMet's scale");
    assert.deepStrictEqual(rvDecode(0, 112, 163, 255)[0], "rain"); assert.strictEqual(rvDecode(85, 149, 255, 255)[0], "snow");
    assert.strictEqual(rvDecode(182, 169, 126, 130), null, "8 dBZ haze dropped");
    assert.ok(inGeoMet({ lat: 49.2, lon: -123.2 }) && !inGeoMet({ lat: 53.4, lon: -6.3 }));
    var mp = mercPx(0, 0, 1); assert.deepStrictEqual(mp.map(Math.round), [256, 256]);
    var lo = rampAt(RAMPS[k], 0.05), hi = rampAt(RAMPS[k], 0.9);
      assert.ok(lo[3] < 0.3 && hi[3] > 0.85, k + ": light faint, heavy strong");
      assert.ok(sat(hi) > sat(lo), k + ": heavy more saturated");
    });
    assert.ok(rampAt(RAMPS.rain, 0.5)[0] > rampAt(RAMPS.rain, 0.22)[0], "heavy rain warmer");
    assert.ok(rampAt(RAMPS.snow, 0.5)[2] > rampAt(RAMPS.snow, 0.5)[0], "snow is blue");
    assert.ok(rampAt(RAMPS.ice, 0.5)[0] > rampAt(RAMPS.ice, 0.5)[2], "ice is red");
    assert.strictEqual(ptypeOf(254, 203, 200)[1], "ice");   // light freezing rain
    assert.strictEqual(ptypeOf(225, 190, 231)[1], "ice");   // light mixed (as served, off by 1)
    assert.strictEqual(ptypeOf(155, 254, 155)[1], "rain");
    assert.strictEqual(ptypeOf(127, 224, 236)[1], "snow");
    assert.strictEqual(ptypeOf(0, 0, 224)[1], "snow");
    assert.ok(shipPx(250) > shipPx(150) && shipPx(400) === 44 && shipPx(10) === 18);
    ["cargo", "tanker", "cruise", "ferry"].forEach(function (k) { assert.ok(SHIP_SHAPES[k].hull.length > 3, k); });
    var trl = addTrail([], { lat: 49, lon: -123 }, 0);
    addTrail(trl, { lat: 49.0001, lon: -123 }, 1000);                    // ~0.006nm: not a new point
    assert.strictEqual(trl.length, 1);
    addTrail(trl, { lat: 49.01, lon: -123 }, 2000);
    assert.strictEqual(trl.length, 2);
    addTrail(trl, { lat: 49.02, lon: -123 }, TRAIL_MS + 1500);            // first point aged out
    assert.deepStrictEqual(trl.map(function (p) { return p[2]; }), [2000, TRAIL_MS + 1500]);
    var px = function (lat, lon) { return [lon, lat]; };
    var towns = [["BIG", 500, 500], ["CROWDED", 510, 600], ["CORNER", 10, 10], ["NEARPORT", 800, 905], ["FAR", 800, 300]];
    assert.deepStrictEqual(townLabels(towns, px, [{ lat: 800, lon: 900 }]).map(function (t) { return t[0]; }), ["BIG", "FAR"]);
    var pts = [{ x: 500, y: 300 }, { x: 600, y: 300 }, { x: 400, y: 100 }, { x: 520, y: 700 }];
    assert.strictEqual(nextOnScreen({ x: 500, y: 300 }, "right", pts), pts[1]);
    assert.strictEqual(nextOnScreen({ x: 500, y: 300 }, "up", pts), pts[2], "up is smaller y");
    assert.strictEqual(nextOnScreen({ x: 500, y: 300 }, "down", pts), pts[3]);
    assert.strictEqual(nextOnScreen({ x: 500, y: 300 }, "left", pts), null, "nothing within 60deg of left");
    assert.strictEqual(nextNear({ x: 590, y: 310 }, pts), pts[1]);
    (function () {
      var near = function (lat) { return lat > 51 ? "EGLL" : lat > 50.5 ? "EGKK" : "LFPG"; };
      var r = { from: { lat: 51.47, lon: -0.45 }, to: { lat: 49.0, lon: 2.55 } };
      assert.strictEqual(radioFor({ lat: 51.0, lon: -0.2 }, r, near), "EGLL", "climbing out: origin, not the nearer field");
      assert.strictEqual(radioFor({ lat: 50.0, lon: 1.2 }, r, near), "LFPG", "far from both ends: nearest");
      assert.strictEqual(radioFor({ lat: 50.8, lon: -0.2 }, null, near), "EGKK");
    })();
    (function () {
      var flight = { label: "AS2278", ready: true, seen: 100000, fix: { lat: 40, lon: -100, cs: "QXE2278", alt: 11425, vr: -1920, gs: 306, track: 211, type: "E195", reg: "N672QX", squawk: "7700" },
        route: { origin: "PAE", dest: "LAX", from: { lat: 48, lon: -122, city: "Everett" }, to: { lat: 34, lon: -118, city: "Los Angeles" }, airline: "Horizon Air" },
        times: { dep: { time: "12:00" }, arr: { time: "14:00" } }, emLog: ["12:30  MEDICAL EMERGENCY"], divert: { to: { city: "San Jose" } } };
      var FA = { vip: function () { return { name: "VIP", who: "TEST" }; }, describe: function () { return "US MILITARY"; }, typeName: function (t) { return t; } };
      var html = trackCard(flight, 100001, FA, { state: "LIVE", name: "SAN JOSE TOWER" }, "SQUAWK 7700  ·  GENERAL EMERGENCY");
      ["AS2278", "GENERAL EMERGENCY", "VIP", "US MILITARY", "Horizon Air", "N672QX", "11,425 FT", "1,920 FPM", "306 KT", "12:30", "track-live", "SAN JOSE TOWER", "DIVERTING TO SAN JOSE?", "PAE", "LAX", "DEP 12:00", "ARR 14:00", "NM"].forEach(function (text) { assert.ok(html.indexOf(text) >= 0, text); });
      assert.ok(html.indexOf("DIVERTING") < html.indexOf('class="track-route"'));
      assert.ok(html.indexOf('<i style="width:') < 0, "no route progress during diversion");
      assert.ok(trackCard(flight, 160001, FA, null, null).indexOf("NO SIGNAL") >= 0);
      assert.ok(trackCard({ label: "ABC", fix: null }, 0, FA, null, null).indexOf("SEARCHING") >= 0);
      assert.ok(cardText('<img src="x"> &').indexOf('<img') < 0);
      assert.ok(cardRoute(null, { dep: { time: "12:00", at: "PAE" } }, flight.fix, null).indexOf("DEP 12:00") >= 0, "partial schedule without a route");
      flight.fix.ground = true;
      html = trackCard(flight, 100001, FA, { state: "OFF", name: "TEST" }, null);
      assert.ok(html.indexOf("ON GROUND") >= 0 && html.indexOf("track-live") < 0);
    })();
    (function () {
      var n = 64, d = new Uint8ClampedArray(n * n * 4), seed = 7, rnd = function () { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
      fxSpeckle(d, n, rnd);
      var zero = 0, faint = 0;
      for (var i = 3; i < d.length; i += 4) { if (d[i] === 0) zero++; else if (d[i] < 150) faint++; }
      assert(zero > 0 && zero < n * n / 2 && faint === 0, "grain: gaps, and no faint specks");
    })();
    assert.strictEqual(sweptAt(0, -10, 0, 0, 18000).at, 17000, "north: passed at each turn's start");
    assert.strictEqual(sweptAt(10, 0, 0, 0, 21300).at, 21250, "east: a quarter turn in");
    assert.strictEqual(sweptAt(10, 0, 0, 0, 21200).at, 4250, "east, not yet this turn: the last one");
    assert.strictEqual(sweptAt(-10, 0, 0, 0, 17000).at, 12750, "west: three quarters");
    assert.strictEqual(sweptAt(10, -1, 0, 0, 20000).n, sweptAt(10, 1, 0, 0, 20000).n, "moving between passes: the same pass");
    console.log("map.js self-check passed");
  }
})();
