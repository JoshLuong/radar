// Web build config (build_web.sh puts it in place of js/config.js). No secrets: proxy.js adds the keys.
window.FLIGHT_CONFIG = {
  refreshMs: 60000,
  rows: 10,
  distNm: 60,
  utcOffsetMin: -420,
  apiBase: "",           // same origin: proxy.js proxies /adsb, /pelyr, /adb, /awc, /opensky
  pelyrKey: "worker",    // stand-ins that switch ships and AeroDataBox on; the backend sends the real keys
  adbKey: "worker",
  yvrApi: false          // yvr.ca's Cloudflare blocks the backend (AWS): YVR's schedule comes from AeroDataBox
};

// The layout is the TV's 1080 tall: scale that to the window, and widen the screen (map) to fill a wider
// window. The map's width is fixed at load, so a resize to another shape reloads.
(function () {
  var widthFor = function () { return Math.max(1920, Math.round(1080 * innerWidth / innerHeight)); };
  var w = widthFor(), timer = null;
  window.FLIGHT_CONFIG.screenW = w;
  var root = document.documentElement;
  root.style.setProperty("--screen-w", w + "px");
  var fit = function () { root.style.zoom = Math.min(innerWidth / w, innerHeight / 1080); };
  fit();
  addEventListener("resize", function () {
    fit(); clearTimeout(timer);
    timer = setTimeout(function () { if (Math.abs(widthFor() - w) > 40) location.reload(); }, 600);
  });
})();
