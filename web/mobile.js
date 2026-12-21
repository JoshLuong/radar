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

  // /track/CALLSIGN opens the map on that flight (a shared link); while tracking, the address follows the flight.
  var shared = /^\/track\/([A-Za-z0-9]{2,12})\/?$/.exec(location.pathname), opening = !!shared;
  function openShared() {
    var u = window.FlightUI;
    if (!shared || !u) return;
    u.show("map");
    u.track(shared[1].toUpperCase(), function (m) { opening = false; if (m) history.replaceState(null, "", "/"); });
    shared = null;
  }
  window.addEventListener("flightui", openShared); openShared();
  setInterval(function () {
    var u = window.FlightUI, t = u && !opening && u.tracking(), want = t ? "/track/" + encodeURIComponent(t) : "/";
    if (u && !opening && location.pathname !== want) history.replaceState(null, "", want);
  }, 1000);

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
    next: svg('<path d="M9 6l7 8-7 8"' + STROKE + "/>"),
    share: svg('<path d="M12 17V5M8 9l4-4 4 4M6 13v9h12v-9"' + STROKE + "/>"),
    close: svg('<path d="M6 8l12 12M18 8L6 20"' + STROKE + "/>"),
    more: svg('<circle cx="12" cy="7" r="1.6" fill="currentColor"/><circle cx="12" cy="14" r="1.6" fill="currentColor"/><circle cx="12" cy="21" r="1.6" fill="currentColor"/>')
  };
  var NATIVE = ' type="text" autocomplete="off" autocorrect="off" spellcheck="false" autocapitalize="characters"';

  // Search pill (track a flight) + settings, map only.
  var top = mk("form", "m-top", "m-maponly", '<input id="m-q"' + NATIVE + ' placeholder="TRACK FLIGHT OR AIRPORT" enterkeyhint="search" maxlength="16">');
  var msg = mk("div", "m-msg", "m-maponly");
  var q = $("m-q");
  // Letters only might be an airport (code or city): suggestions list below; a digit means a flight.
  var sug = mk("div", "m-sug", "m-maponly");
  function airports(text) { return /^[A-Z ,.'-]{2,}$/.test(text) && ui() ? ui().findAirports(text) : []; }
  function goAirport(p) {
    ui().goAirport(p); q.value = ""; q.blur(); sug.innerHTML = "";
    msg.textContent = p.iata + " " + String(p.city || "").toUpperCase(); setTimeout(function () { msg.textContent = ""; }, 3000);
    sync();
  }
  top.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = q.value.trim().toUpperCase(), found = airports(text);
    if (!text || !ui()) return;
    if (found.length) { goAirport(found[0]); return; }
    msg.textContent = "SEARCHING";
    ui().track(text, function (m) { msg.textContent = m; if (!m) { q.value = ""; q.blur(); } sync(); });
  });
  q.addEventListener("input", function () {
    msg.textContent = "";
    var found = airports(q.value.trim().toUpperCase());
    sug.innerHTML = "";
    found.forEach(function (p) {
      var b = document.createElement("button");
      b.type = "button"; b.textContent = p.iata + "  " + String(p.city || "").toUpperCase();
      b.addEventListener("click", function () { goAirport(p); });
      sug.appendChild(b);
    });
  });
  q.addEventListener("blur", function () { setTimeout(function () { sug.innerHTML = ""; }, 250); });   // after a suggestion's tap lands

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
  // The phone's quick menu is separate from the TV menu: consume Back here first.
  window.addEventListener("keydown", function (e) {
    if (!quickOn || (e.keyCode !== 10009 && e.keyCode !== 27)) return;
    setQuick(false); e.preventDefault(); e.stopPropagation();
  }, true);

  // Stop tracking, settings back, and the native keyboard sheet (TRACK/HOME/AIRPORT text).
  document.addEventListener("click", function (e) { if (e.target.closest && e.target.closest("#track-panel") && !e.target.closest("button") && ui()) ui().recenter(); });   // the card: back to following the flight
  var trkClose = mk("button", "m-trkclose", "", ICON.close);
  trkClose.addEventListener("click", function () { if (ui()) ui().stopTrack(); sync(); });
  var share = mk("button", "m-share", "", ICON.share);
  share.addEventListener("click", function () {   // the flight's /track/ link: the phone's share sheet, else copied
    var t = ui() && ui().tracking(), url = location.origin + "/track/" + encodeURIComponent(t || "");
    if (!t) return;
    if (navigator.share) navigator.share({ title: t + " \u00b7 RADAR", url: url }).catch(function () {});
    else if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () { msg.textContent = "LINK COPIED"; setTimeout(function () { msg.textContent = ""; }, 3000); });
  });
  // Pages of a busy airport's board: previous, "1/3", next (shown only when there is more than one).
  var pager = mk("div", "m-pager", "", "<button>" + ICON.back + "</button><span></span><button>" + ICON.next + "</button>");
  pager.addEventListener("click", function (e) { var b = e.target.closest("button"); if (b && ui()) { ui().turn(b === pager.firstChild ? -1 : 1); sync(); } });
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
    var card = $("track-panel");
    if (card && trkClose.parentNode !== card) { card.appendChild(share); card.appendChild(trkClose); }   // in the card: they go with it (another view, another page)
    trkClose.style.display = share.style.display = trk && !st && !kbd ? "block" : "none";
    var pg = u.pager();
    pager.style.display = pg && v !== "map" && !st && !kbd ? "flex" : "none";
    if (pg) pager.children[1].textContent = pg.n + "/" + pg.of;
    back.style.display = st && !kbd ? "block" : "none";
    kb.style.display = kbd ? "flex" : "none";
    if (kbd) {
      var m = $("track-kbd").querySelector(".msg");
      $("m-kbmsg").textContent = m ? m.textContent : "";
      if (!kbWas) { kbin.value = ""; kbin.maxLength = u.kbdMax() || 24; kbin.focus(); }   // focus works inside the tap that opened it
    } else if (kbWas) kbin.blur();
    kbWas = kbd;
    var panel = $("track-panel"), cardH = trk && panel ? panel.offsetHeight : 0;
    root.style.setProperty("--card-h", cardH + "px");
    u.coverBottom(trk ? cardH + 96 + (parseFloat(getComputedStyle(root).getPropertyValue("--sab")) || 0) : 0);   // the flight stays in view above the card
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
  // Tap boxes: an invisible box over each plane (icon and label) and airport, placed in the page's own units, so the
  // browser does the hit-testing. (Under CSS zoom some browsers report pointer x/y and rects in different units, so
  // working out which plane was tapped from x/y misses.)
  var hitEl = mk("div", "m-hit"), cells = {}, found = {}, ptr = {}, g = null, lastTap = null, kCal = 0;
  function mapMode() { return !!ui() && root.classList.contains("map-on") && !root.classList.contains("m-sheet") && ui().view() === "map"; }
  function refreshTargets() {
    hitEl.style.display = mapMode() ? "block" : "none";
    if (!mapMode() || g) return;   // not while a finger is down: the box under it must stay put
    var t = ui().targets(), seen = {};
    function place(key, kind, x, y, w, h, cx) {   // cx: shift of the box centre from (x, y), px
      var c = cells[key];
      if (!c) { c = cells[key] = document.createElement("div"); c.className = "m-t " + kind; c.dataset.k = key; c.dataset.kind = kind; hitEl.appendChild(c); }
      c.style.left = (x + cx - w / 2 - 16) + "px"; c.style.top = (y - h / 2 - 8) + "px"; c.style.width = w + "px"; c.style.height = h + "px";   // map px -> the canvas sits at -16, -8
      seen[key] = 1;
    }
    found = {};
    t.ports.forEach(function (o) { var k = "a:" + o.port.iata; found[k] = o.port; place(k, "port", o.x, o.y, 68, 68, 0); });
    t.planes.forEach(function (o) { var k = "p:" + o.hex; found[k] = o; place(k, "plane", o.x, o.y, 124, 60, 30); });   // the label sits right of the icon
    Object.keys(cells).forEach(function (k) { if (!seen[k]) { cells[k].remove(); delete cells[k]; } });
  }
  setInterval(refreshTargets, 700);
  window.addEventListener("flightui", refreshTargets);

  // Gestures. While fingers are down the map canvases only move by CSS; the map is told once, when they lift
  // (one redraw, one traffic fetch). Drag pans, pinch zooms a level or two, double-tap zooms in there; a tap on a
  // plane tracks it, on an airport switches to it.
  var SKIP = "#m-top, #m-sug, #m-tabs, #m-zoom, #m-fab, #m-quick, #m-pager, #m-trkclose, #m-share, #m-back, #m-kb, #track-panel, #settings, #alert, #clock-group";
  var canvases = function () { return document.querySelectorAll("canvas.map"); };
  function xform(t, origin) { [].forEach.call(canvases(), function (c) { c.style.transformOrigin = origin || "0 0"; c.style.transform = t; }); }
  function pts() { return Object.keys(ptr).map(function (k) { return ptr[k]; }); }
  function spread() { var p = pts(); return Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1; }
  function gestureOn(e) { return mapMode() && !(e.target.closest && e.target.closest(SKIP)); }
  document.addEventListener("pointerdown", function (e) {
    if (!gestureOn(e)) return;
    if (e.isPrimary) { ptr = {}; g = null; xform(""); }   // a first finger starts afresh, whatever a lost lift left behind
    var cv = canvases()[0], t = e.target.closest(".m-t");
    if (!cv) return;
    // k: page units per pointer unit. Pointer x is usually in screen px (page units * zoom); a tap box's offsetX, which is in
    // page units, shows what this browser does.
    if (t && typeof e.offsetX === "number" && e.clientX > 60) { var kk = (parseFloat(t.style.left) + e.offsetX) / e.clientX; if (kk > 0.3 && kk < 3) kCal = kk; }
    if (!g) g = { k: kCal || 1 / (parseFloat(root.style.zoom) || 1), w: cv.offsetWidth, h: cv.offsetHeight, mode: "", ratio: 1 };
    ptr[e.pointerId] = { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t: t };
    if (pts().length === 2 && g.mode !== "done") {
      var p = pts();
      g.mode = "pinch"; g.d0 = spread(); g.ratio = 1;
      g.ox = (p[0].x + p[1].x) / 2 * g.k + 16; g.oy = (p[0].y + p[1].y) / 2 * g.k + 8;   // viewport -> canvas px
      xform("");
    }
  });
  document.addEventListener("pointermove", function (e) {
    var p = ptr[e.pointerId];
    if (!p || !g || g.mode === "done") return;
    p.x = e.clientX; p.y = e.clientY;
    if (g.mode === "pinch") {
      if (pts().length === 2) { g.ratio = Math.max(0.4, Math.min(3, spread() / g.d0)); xform("scale(" + g.ratio + ")", g.ox + "px " + g.oy + "px"); }
      return;
    }
    var dx = p.x - p.x0, dy = p.y - p.y0;
    if (g.mode !== "pan" && Math.hypot(dx, dy) < 18) return;   // a finger tap wobbles
    g.mode = "pan"; g.dx = dx * g.k; g.dy = dy * g.k;
    xform("translate(" + g.dx + "px," + g.dy + "px)");
  });
  function tap(p) {
    var now = Date.now(), f = p.t && found[p.t.dataset.k], trk = !!ui().tracking();   // while tracking only X stops it: other taps don't switch away
    if (f && p.t.dataset.kind === "plane") { lastTap = null; setQuick(false); msg.textContent = ""; if (!trk) ui().trackPlane(f); else if (f.hex === ui().trackedHex()) ui().recenter(); }
    else if (f && !trk) { lastTap = null; setQuick(false); goAirport(f); }
    else if (lastTap && now - lastTap.t < 350 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 40) {
      lastTap = null; if (!trk) ui().pan(g.w / 2 - (p.x * g.k + 16), g.h / 2 - (p.y * g.k + 8)); ui().zoom(-1);   // tracking: zoom in on the flight
    } else lastTap = { t: now, x: p.x, y: p.y };
    sync();
  }
  function lift(e) {
    var p = ptr[e.pointerId];
    if (!p || !g) return;
    delete ptr[e.pointerId];
    var ok = e.type !== "pointercancel", r = g.ratio;
    if (g.mode === "pinch") {
      xform(""); g.mode = "done";
      var lv = r >= 2.7 ? 2 : r >= 1.35 ? 1 : r <= 0.37 ? -2 : r <= 0.74 ? -1 : 0;   // fingers apart = closer
      if (ok && lv) ui().zoom(-lv);
    } else if (g.mode === "pan") {
      xform(""); g.mode = "done";
      if (ok) ui().pan(g.dx, g.dy);
    } else if (g.mode === "" && ok) tap(p);
    if (!pts().length) g = null;
    sync(); refreshTargets();
  }
  document.addEventListener("pointerup", lift);
  document.addEventListener("pointercancel", lift);

  // Swipe the alert banner up to dismiss it (the DISMISS button, which also mutes that aircraft).
  var swipe = null;
  document.addEventListener("pointerdown", function (e) { var a = e.target.closest && e.target.closest("#alert"); if (a) swipe = { el: a, y: e.clientY, d: 0 }; });
  document.addEventListener("pointermove", function (e) {
    if (!swipe) return;
    swipe.d = Math.min(0, e.clientY - swipe.y);
    swipe.el.style.transform = swipe.d ? "translateY(" + swipe.d / (parseFloat(root.style.zoom) || 1) + "px)" : "";
  });
  function endSwipe() {
    if (!swipe) return;
    var s = swipe; swipe = null;
    s.el.style.transform = "";
    if (s.d < -40) press(10009);
  }
  document.addEventListener("pointerup", endSwipe);
  document.addEventListener("pointercancel", endSwipe);
})();
