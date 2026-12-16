/**
 * AmbiFrame — Screensaver keep-alive
 * ---------------------------------------------------------------
 * Defeats the 2026 S90H's forced ~2-min idle screensaver, which the
 * firmware re-arms whenever the screen looks static. Two pieces, both
 * required (verified on-device: ~75 min untouched, no screensaver):
 *
 *   1. A playable, muted, looping <video id="keepalive"> kept live so the
 *      media decoder keeps reporting activity. It must be decodable by the
 *      TV (standard H.264) and must NOT be display:none / visibility:hidden
 *      — those drop the decoder. It sits at opacity 0.01 behind everything.
 *
 *   2. webapis.appcommon.setScreenSaver(SCREEN_SAVER_OFF) re-asserted on an
 *      interval — once at startup is not enough; the firmware re-arms, so
 *      we keep telling it OFF.
 *
 * (An AVPlay hardware-decoder path was tried and proved unnecessary — the
 * HTML5 video path alone suspends the idle timer on this firmware.)
 * ---------------------------------------------------------------
 */

(function () {
  "use strict";

  const REASSERT_MS = 15 * 1000;

  function assertScreenSaverOff() {
    try {
      if (window.webapis && webapis.appcommon &&
          typeof webapis.appcommon.setScreenSaver === "function") {
        webapis.appcommon.setScreenSaver(
          webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_OFF,
          function () {},
          function () {}
        );
      }
    } catch (e) { /* API absent on non-Samsung runtime; ignore */ }
  }

  function startKeepAliveVideo() {
    const v = document.getElementById("keepalive");
    if (!v) return;
    // Re-assert from the playback event: the firmware honors the OFF request
    // while a decoder is active.
    v.addEventListener("playing", function () {
      if (!document.hidden) assertScreenSaverOff();
    });
    const kick = function () {
      if (document.hidden) return;
      try {
        const p = v.play();
        if (p && typeof p.catch === "function") p.catch(function () {});
      } catch (e) { /* ignore */ }
    };
    // Another media element (the tower audio) can take the decoder and pause
    // this one; nothing else restarts it, so the screensaver would come back.
    if (!v._healing) {
      v._healing = true;
      v.addEventListener("pause", function () { setTimeout(kick, 1000); });
    }
    kick();
    setTimeout(kick, 1500); // some Tizen builds need a nudge after first paint
  }

  function stopKeepAliveVideo() {
    const v = document.getElementById("keepalive");
    if (v) { try { v.pause(); } catch (e) {} }
  }

  function start() {
    assertScreenSaverOff();
    startKeepAliveVideo();
    // Only keep the screen alive while the app is in the FOREGROUND. On
    // background (Home/Back), pause the decoder and stop re-asserting OFF, so
    // the TV's own screensaver/power-save can run normally. Resume on return.
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        stopKeepAliveVideo();
      } else {
        assertScreenSaverOff();
        startKeepAliveVideo();
      }
    });
    setInterval(function () {
      if (document.hidden) return;
      assertScreenSaverOff();
      const v = document.getElementById("keepalive");
      if (v && v.paused) startKeepAliveVideo();
    }, REASSERT_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
