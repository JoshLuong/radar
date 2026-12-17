// Web build: keep the screen awake and, on phones (html.mobile), the phone UI: a search pill and tabs like a
// maps app, a quick-menu button, native keyboards, full-screen settings. It drives the board through
// window.FlightUI (js/board.js); nothing here is in the TV package.
(function () {
  "use strict";
  var root = document.documentElement, lock = null;

  function keepAwake() {
    if (!navigator.wakeLock || document.hidden || lock) return;
    navigator.wakeLock.request("screen").then(function (l) { lock = l; l.addEventListener("release", function () { lock = null; }); }, function () {});
  }
  document.addEventListener("visibilitychange", keepAwake);
  document.addEventListener("pointerdown", keepAwake);   // some browsers only grant it after a touch
  keepAwake();

  if (!root.classList.contains("mobile")) return;

  var $ = function (id) { return document.getElementById(id); };
  var ui = function () { return window.FlightUI; };
  function mk(tag, id, cls, html) {
    var e = document.createElement(tag);
    if (id) e.id = id;
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    document.body.appendChild(e);
    return e;
  }
  function press(code) {   // a remote key, for the screens that only know keys (settings)
    var e = new Event("keydown", { bubbles: true, cancelable: true });
    e.keyCode = code;
    document.dispatchEvent(e);
  }
  function open(id) { var e = $(id); return !!e && (id === "track-kbd" ? e.style.display === "flex" : getComputedStyle(e).display !== "none"); }   // the tile keyboard is hidden by css; board.js sets its inline display

  var svg = function (body) { return '<svg viewBox="0 0 24 28">' + body + "</svg>"; };
  var STROKE = ' fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"';
  var ICON = {
    gear: svg('<circle cx="12" cy="14" r="3"' + STROKE + '/><circle cx="12" cy="14" r="6.5"' + STROKE + '/><path d="M12 5v2.5M12 20.5V23M4.2 9.5l2.2 1.3M17.6 17.2l2.2 1.3M4.2 18.5l2.2-1.3M17.6 10.8l2.2-1.3"' + STROKE + "/>"),
    plus: svg('<path d="M12 6v16M4 14h16"' + STROKE + "/>"),
    minus: svg('<path d="M4 14h16"' + STROKE + "/>"),
    back: svg('<path d="M15 6l-7 8 7 8"' + STROKE + "/>"),
    close: svg('<path d="M6 8l12 12M18 8L6 20"' + STROKE + "/>"),
    more: svg('<circle cx="12" cy="7" r="1.6" fill="currentColor"/><circle cx="12" cy="14" r="1.6" fill="currentColor"/><circle cx="12" cy="21" r="1.6" fill="currentColor"/>')
  };
  var NATIVE = ' type="text" autocomplete="off" autocorrect="off" spellcheck="false" autocapitalize="characters"';

  // Search pill (track a flight) + settings, map only.
  var top = mk("form", "m-top", "m-maponly", '<input id="m-q"' + NATIVE + ' placeholder="TRACK A FLIGHT" enterkeyhint="search" maxlength="8"><button type="button" id="m-gear">' + ICON.gear + "</button>");
  var msg = mk("div", "m-msg", "m-maponly");
  var q = $("m-q");
  top.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = q.value.trim().toUpperCase();
    if (!text || !ui()) return;
    msg.textContent = "SEARCHING";
    ui().track(text, function (m) { msg.textContent = m; if (!m) { q.value = ""; q.blur(); } sync(); });
  });
  q.addEventListener("input", function () { msg.textContent = ""; });
  $("m-gear").addEventListener("click", function () { if (ui()) ui().toggleSettings(); sync(); });

  // Bottom tabs.
  var tabs = mk("div", "m-tabs", "", [["map", "MAP"], ["dep", "DEPARTURES"], ["arr", "ARRIVALS"]].map(function (t) { return '<button data-v="' + t[0] + '">' + t[1] + "</button>"; }).join(""));
  tabs.addEventListener("click", function (e) { var b = e.target.closest("button"); if (b && ui()) { setQuick(false); ui().show(b.dataset.v); sync(); } });

  // Zoom (map only): up is closer.
  var zoom = mk("div", "m-zoom", "m-maponly", "<button>" + ICON.plus + "</button><button>" + ICON.minus + "</button>");
  zoom.addEventListener("click", function (e) { var b = e.target.closest("button"); if (b && ui()) ui().zoom(b === zoom.firstChild ? -1 : 1); });

  // Quick menu: a button that expands into the TV menu's options (radio, weather, alerts, home, settings).
  var fab = mk("button", "m-fab", "", ICON.more), quick = mk("div", "m-quick"), quickOn = false;
  function renderQuick() {
    quick.innerHTML = "";
    ui().menu().forEach(function (m) {
      var b = document.createElement("button");
      b.className = "m-q" + (m.off ? " off" : "");
      b.innerHTML = "<span>" + m.name + (/^(ON|OFF|N\/A)$/.test(m.label) ? " · " + m.label : "") + "</span>" + m.icon;
      b.addEventListener("click", function () {
        if (m.off) return;
        m.act();
        if (open("settings") || open("track-kbd") || m.name === "FLY HOME") setQuick(false); else renderQuick();
        sync();
      });
      quick.appendChild(b);
    });
  }
  function setQuick(on) {
    quickOn = on && !!ui();
    quick.style.display = quickOn ? "flex" : "none";
    if (quickOn) renderQuick();
  }
  fab.addEventListener("click", function () { setQuick(!quickOn); });

  // Stop tracking, settings back, and the native keyboard sheet (TRACK/HOME/AIRPORT text).
  var trkClose = mk("button", "m-trkclose", "", ICON.close);
  trkClose.addEventListener("click", function () { if (ui()) ui().stopTrack(); sync(); });
  var back = mk("button", "m-back", "", ICON.back);
  back.addEventListener("click", function () { press(10009); sync(); });
  var kb = mk("div", "m-kb", "", '<button id="m-kbback">' + ICON.back + '</button><div id="m-kbmsg"></div><input id="m-kbin"' + NATIVE + ' enterkeyhint="search">');
  var kbin = $("m-kbin"), kbWas = false;
  $("m-kbback").addEventListener("click", function () { if (ui()) ui().kbdBack(); sync(); });
  kbin.addEventListener("input", function () { if (ui()) ui().kbdText(kbin.value.toUpperCase()); });
  kbin.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); if (ui()) ui().kbdEnter(); } });

  function sync() {
    var u = ui();
    if (!u) return;
    var v = u.view(), st = open("settings"), kbd = open("track-kbd"), trk = !!u.tracking();
    var wasMap = root.classList.contains("map-on");
    root.classList.toggle("map-on", v === "map");
    if (v === "map" && !wasMap) document.querySelector(".stage").scrollLeft = 0;
    root.classList.toggle("m-sheet", st || kbd);
    root.classList.toggle("trk", trk);
    [].forEach.call(tabs.children, function (b) { b.classList.toggle("on", b.dataset.v === v); });
    trkClose.style.display = trk && !st && !kbd ? "block" : "none";
    back.style.display = st && !kbd ? "block" : "none";
    kb.style.display = kbd ? "flex" : "none";
    if (kbd) {
      var m = $("track-kbd").querySelector(".msg");
      $("m-kbmsg").textContent = m ? m.textContent : "";
      if (!kbWas) { kbin.value = ""; kbin.maxLength = u.kbdMax() || 24; kbin.focus(); }   // focus works inside the tap that opened it
    } else if (kbWas) kbin.blur();
    kbWas = kbd;
    var panel = $("track-panel");
    root.style.setProperty("--card-h", (trk && panel ? Math.ceil(panel.getBoundingClientRect().height / parseFloat(root.style.zoom || 1)) : 0) + "px");
  }
  setInterval(sync, 400);
  window.addEventListener("flightui", function () { ui().show("map"); sync(); });   // a phone opens on the map

  // Tap a settings row, alert button: move the focus there with arrow presses, then OK (or, on a slider, step it).
  function pick(el, sel, back, fwd, ev) {
    var all = [].slice.call(document.querySelectorAll(sel));
    var d = all.indexOf(el) - all.findIndex(function (x) { return x.classList.contains("focus"); });
    for (var i = Math.abs(d); i > 0; i--) press(d < 0 ? back : fwd);
    if (el.querySelector(".bar")) { var r = el.getBoundingClientRect(); press(ev.clientX > r.left + r.width / 2 ? 39 : 37); }
    else press(13);
  }
  document.addEventListener("click", function (ev) {
    var t = ev.target, hit;
    if (quickOn && t.closest && !t.closest("#m-quick, #m-fab")) setQuick(false);
    if (!t.closest) return;
    if ((hit = t.closest("#settings .row"))) pick(hit, "#settings .row", 38, 40, ev);
    else if ((hit = t.closest("#alert .btn"))) pick(hit, "#alert .btn", 37, 39, ev);
    sync();
  });
})();
