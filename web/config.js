// Web build config (build_web.sh puts it in place of js/config.js). No secrets: proxy.js adds the keys.
window.FLIGHT_CONFIG = {
  refreshMs: 60000,
  rows: 10,
  distNm: 60,
  utcOffsetMin: -420,
  apiBase: "",           // same origin: proxy.js proxies /adsb, /pelyr, /adb, /awc, /opensky
  pelyrKey: "worker",    // stand-ins that switch ships and AeroDataBox on; the backend sends the real keys
  adbKey: "worker",
  fixedLight: true,      // no OLED here: board.js skips the day/night dimming and its setting
  yvrApi: false          // yvr.ca's Cloudflare blocks the backend (AWS): YVR's schedule comes from AeroDataBox
};

// The layout is the TV's 1080 tall. Desktop: scale that to the window, and widen the screen (map) to fill a
// wider one. Phones and tablets (or ?mobile): a fixed readable scale; the board keeps its 1920 width and scrolls sideways
// (the .stage scrolls, mobile.css), the map is as wide and tall as the window. Sizes are fixed at load, so a new shape reloads.
(function () {
  var cfg = window.FLIGHT_CONFIG, root = document.documentElement;
  var mobile = /[?&]mobile\b/.test(location.search) || (matchMedia("(pointer: coarse)").matches && Math.min(innerWidth, innerHeight) < 1100);   // phones and tablets
  var phoneZoom = function () { return Math.min(Math.min(innerWidth, innerHeight) >= 600 ? 1 : 0.7, innerHeight / 760); };   // a tablet shows the layout at full size
  var shape = function () { return mobile ? Math.ceil(innerWidth / phoneZoom()) : Math.max(1920, Math.round(1080 * innerWidth / innerHeight)); };
  var w = shape(), timer = null, set = function (k, v) { root.style.setProperty(k, v); };
  cfg.screenW = w;
  if (mobile) {
    cfg.screenH = Math.ceil(innerHeight / phoneZoom());
    root.classList.add("mobile");
    cfg.cityTiles = 12;    // board.js: the CITY column, 16 tiles on the TV
    cfg.touchMap = true;   // map.js: bigger, named airport dots to tap
    set("--screen-w", w + "px"); set("--screen-h", cfg.screenH + "px");
    set("--kbd-fit", Math.min(1, (w - 16) / 830));
  } else set("--screen-w", w + "px");
  var fit = function () { var z = mobile ? phoneZoom() : Math.min(innerWidth / w, innerHeight / 1080); root.style.zoom = z; set("--z", z); };   // --z: css divides the safe-area insets by it
  fit();
  addEventListener("resize", function () {
    fit(); clearTimeout(timer);
    timer = setTimeout(function () { if (Math.abs(shape() - w) > 40) location.reload(); }, 600);
  });
})();
