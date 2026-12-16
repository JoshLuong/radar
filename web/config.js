// Web build config (build_web.sh puts it in place of js/config.js). No secrets: proxy.js adds the keys.
window.FLIGHT_CONFIG = {
  refreshMs: 60000,
  rows: 10,
  distNm: 60,
  utcOffsetMin: -420,
  apiBase: "",           // same origin: proxy.js proxies /yvr, /adsb, /pelyr, /adb, /awc, /opensky
  pelyrKey: "worker",    // stand-ins that switch ships and AeroDataBox on; the backend sends the real keys
  adbKey: "worker"
};

// The layout is the TV's 1920x1080: scale it to the window.
(function fit() {
  document.documentElement.style.zoom = Math.min(innerWidth / 1920, innerHeight / 1080);
  if (!fit.on) { fit.on = true; addEventListener("resize", fit); }
})();
