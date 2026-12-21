// Split-flap sound. Uses the recorded flap WAV (assets/flap.wav, from the
// MIT-licensed emil-oceane/mini-split-flap), auto-sliced into single clacks.
// At startup an OfflineAudioContext pre-mixes a few short "rattle" clips (many
// clacks + the EQ voicing baked in). At runtime each changing ROW plays one
// clip, faded out when that row lands: ~10 sources per refresh instead of
// hundreds of live voices + live filters, which chopped audio on the Tizen TV.
// Exposes window.FlapSound.rattle(startMs, endMs, tiles).
(function () {
  "use strict";

  var CLIP_S = 2.8;                 // longest row fill: ~2.6s for the opening flip (400ms jitter + 14 x 160ms)
  var DENSE_PER_S = 24, LIGHT_PER_S = 8, VARIANTS = 3;
  var LIGHT_BELOW = 6;              // rows with fewer changing tiles get the sparse clip
  var ORIGINAL_MIX = 0.6;
  var RUMBLE = 0.35;                // low frame/drum bed under each rattle           // level of the original bright voicing under the deep one

  var ctx = null, out = null;
  // SETTINGS > VOLUME: a level per sound, 0..VOL_MAX steps; VOL_DEFAULT is each sound as tuned (x1), the top x2.
  var VOL_MAX = 10, VOL_DEFAULT = 5, VOL_KINDS = ["radio", "crackle", "alerts", "flips"], levels = {};
  try { levels = JSON.parse(window.localStorage.getItem("volume")) || {}; } catch (e) {}
  function level(k) { return levels[k] == null ? VOL_DEFAULT : levels[k]; }
  function gain(k) { return level(k) / VOL_DEFAULT; }
  function setLevel(k, n) {
    if (n == null) delete levels[k]; else levels[k] = Math.max(0, Math.min(VOL_MAX, n));
    try { window.localStorage.setItem("volume", JSON.stringify(levels)); } catch (e) {}
    if (k === "crackle" && crackleGain && ctx) crackleGain.gain.setTargetAtTime(CRACKLE_LEVEL * gain("crackle"), ctx.currentTime, 0.05);
    if (k === "radio" && window.FlightATC) window.FlightATC.volume();
  }
  var markReady, ready = new Promise(function (r) { markReady = r; });   // clips rendered (or gave up)
  var clips = { dense: [], light: [] };

  function ensure() {
    if (ctx) return;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    out = ctx.createGain(); out.gain.value = 0.5;   // master volume: matched to the tower radio at full TV volume
    out.connect(ctx.destination);
    loadSample();
  }

  function loadSample() {
    fetch("assets/flap.wav")
      .then(function (r) { return r.ok ? r.arrayBuffer() : Promise.reject(r.status); })
      .then(function (ab) {
        var p = ctx.decodeAudioData(ab);
        if (p && p.then) return p;
        return new Promise(function (res, rej) { ctx.decodeAudioData(ab, res, rej); });
      })
      .then(function (buf) { return buildClips(buf, detectFlaps(buf)); },
            function (e) {
              console.warn("FlapSound: WAV failed, using synthetic clacks:", e);
              var b = synthClack(); return buildClips(b, [{ start: 0, duration: b.duration }]);
            })
      .then(function () { console.log("FlapSound: " + (clips.dense.length + clips.light.length) + " rattle clips ready"); })
      .catch(function (e) { console.warn("FlapSound: clip render failed:", e); })
      .then(markReady);
  }

  // Find individual flap clacks by RMS peaks (ported from the source repo).
  function detectFlaps(buffer) {
    var data = buffer.getChannelData(0), rate = buffer.sampleRate;
    var win = Math.floor(rate * 0.01), threshold = 0.035;
    var minGap = Math.floor(rate * 0.08), pad = Math.floor(rate * 0.015);
    var dur = Math.floor(rate * 0.10), found = [], lastPeak = -minGap;
    for (var i = 0; i < data.length - win; i += win) {
      var rms = 0;
      for (var j = i; j < i + win; j++) rms += data[j] * data[j];
      rms = Math.sqrt(rms / win);
      if (rms > threshold && i - lastPeak > minGap) {
        var start = Math.max(0, i - pad), end = Math.min(data.length, start + dur);
        found.push({ start: start / rate, duration: (end - start) / rate });
        lastPeak = i;
      }
    }
    if (!found.length && buffer.duration > 0) found.push({ start: 0, duration: Math.min(0.1, buffer.duration) });
    return found;
  }

  function synthClack() {
    var len = Math.floor(ctx.sampleRate * 0.05), b = ctx.createBuffer(1, len, ctx.sampleRate), a = b.getChannelData(0);
    for (var i = 0; i < len; i++) a[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
    return b;
  }

  // Render one clip offline. Each clack = the recorded flap pitched down plus a
  // short falling sine "thunk" (the heavy flap hitting its stop), through a
  // housing EQ (body bump, buzz notch, soft top) and a small baked room.
  // No compressor: it pumped and clipped into buzz; the clip is peak-normalized instead.
  function renderClip(sample, slices, perSec) {
    var OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    var rate = ctx.sampleRate, oc = new OAC(1, Math.ceil(rate * CLIP_S), rate);
    function biquad(type, f, q, gain) {
      var b = oc.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q;
      if (gain != null) b.gain.value = gain;
      return b;
    }
    var hp = biquad("highpass", 80, 0.7), body = biquad("peaking", 170, 0.9, 4),
        buzz = biquad("peaking", 3200, 2, -4), lp = biquad("lowpass", 6000, 0.5);
    hp.connect(body); body.connect(buzz); buzz.connect(lp);
    var dry = oc.createGain(); dry.gain.value = 0.85;
    var room = oc.createConvolver(); room.buffer = roomIR(oc);
    var wet = oc.createGain(); wet.gain.value = 0.15;
    lp.connect(dry); dry.connect(oc.destination);
    lp.connect(room); room.connect(wet); wet.connect(oc.destination);

    // The original voicing (brighter snap, mid body, compressed), layered on the
    // same clacks so the two merge into one sound.
    var oTone = biquad("lowpass", 5000, 0.7), oBody = biquad("peaking", 400, 1, 6.6),
        oSnap = biquad("highshelf", 3000, 0.7, 3), oComp = oc.createDynamicsCompressor();
    oComp.threshold.value = -18; oComp.knee.value = 18; oComp.ratio.value = 4;
    oComp.attack.value = 0.002; oComp.release.value = 0.12;
    var oMix = oc.createGain(); oMix.gain.value = ORIGINAL_MIX;
    oTone.connect(oBody); oBody.connect(oSnap); oSnap.connect(oComp); oComp.connect(oMix); oMix.connect(oc.destination);

    var n = Math.round(perSec * CLIP_S);
    for (var i = 0; i <= n; i++) {
      var t = i === n ? CLIP_S - 0.06 : tickTime();   // always end on one last lone tick
      var s = slices[(Math.random() * slices.length) | 0];
      var src = oc.createBufferSource(); src.buffer = sample;
      src.playbackRate.value = 0.72 + Math.random() * 0.23;    // each module pitched a little differently
      var g = oc.createGain(); g.gain.value = Math.random() < 0.16 ? 1.1 + Math.random() * 0.2 : 0.55 + Math.random() * 0.3;
      src.connect(g); g.connect(hp);
      src.start(t, s.start, s.duration + 0.03);

      var o = oc.createBufferSource(); o.buffer = sample;
      o.playbackRate.value = src.playbackRate.value * (1.04 + Math.random() * 0.06);
      var og2 = oc.createGain(); og2.gain.value = g.gain.value;   // same clack, same level
      o.connect(og2); og2.connect(oTone);
      o.start(t, s.start, s.duration + 0.03);

      var osc = oc.createOscillator(), og = oc.createGain();
      osc.frequency.setValueAtTime(110 + Math.random() * 120, t);
      osc.frequency.exponentialRampToValueAtTime(60 + Math.random() * 40, t + 0.05);
      og.gain.setValueAtTime(0.0001, t);
      og.gain.linearRampToValueAtTime(0.18 + Math.random() * 0.08, t + 0.003);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
      osc.connect(og); og.connect(hp);
      osc.start(t); osc.stop(t + 0.08);
    }
    rumble(oc, hp, RUMBLE * perSec / DENSE_PER_S);   // busier row, more rumble
    var p = oc.startRendering();
    if (!(p && p.then)) p = new Promise(function (res) { oc.oncomplete = function (e) { res(e.renderedBuffer); }; });
    return p.then(normalize);
  }

  // When clacks fall in a clip: all tiles at once for the first half, then
  // thinning as tiles land one by one, down to single ticks at the end. Rows
  // are played so this tail lines up with their last tile landing.
  function tickTime() {
    for (;;) {
      var t = Math.random() * (CLIP_S - 0.1), f = t / CLIP_S;
      if (f < 0.45 || Math.random() < Math.pow((1 - f) / 0.55, 2)) return t;
    }
  }

  // Low bed under the rattle: brown noise below ~140Hz (frame/drum vibration),
  // swelling in and out so it reads as the board working, not a hum.
  function rumble(oc, into, level) {
    var len = Math.ceil(oc.sampleRate * CLIP_S), b = oc.createBuffer(1, len, oc.sampleRate), d = b.getChannelData(0), x = 0;
    for (var i = 0; i < len; i++) { x = (x + 0.02 * (Math.random() * 2 - 1)) * 0.998; d[i] = x * 3; }
    var src = oc.createBufferSource(); src.buffer = b;
    var lp = oc.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 140; lp.Q.value = 0.8;
    var g = oc.createGain();
    g.gain.setValueAtTime(0, 0);
    g.gain.linearRampToValueAtTime(level, 0.12);
    g.gain.setValueAtTime(level, CLIP_S - 0.4);
    g.gain.linearRampToValueAtTime(0, CLIP_S);
    src.connect(lp); lp.connect(g); g.connect(into);
    src.start(0);
  }

  // Short, dark decaying-noise impulse: a small wooden/metal cabinet, not a hall.
  function roomIR(oc) {
    var len = Math.floor(oc.sampleRate * 0.3), b = oc.createBuffer(1, len, oc.sampleRate), d = b.getChannelData(0), lo = 0;
    for (var i = 0; i < len; i++) {
      lo += 0.15 * ((Math.random() * 2 - 1) - lo);            // one-pole lowpass
      d[i] = lo * Math.exp(-i / (oc.sampleRate * 0.06));
    }
    return b;
  }

  function normalize(buf) {
    var d = buf.getChannelData(0), m = 0, i;
    for (i = 0; i < d.length; i++) if (Math.abs(d[i]) > m) m = Math.abs(d[i]);
    if (m > 0) for (i = 0; i < d.length; i++) d[i] *= 0.9 / m;
    return buf;
  }

  function buildClips(sample, slices) {
    var jobs = [];
    for (var v = 0; v < VARIANTS; v++) {
      jobs.push(renderClip(sample, slices, DENSE_PER_S).then(function (b) { clips.dense.push(b); }));
      jobs.push(renderClip(sample, slices, LIGHT_PER_S).then(function (b) { clips.light.push(b); }));
    }
    return Promise.all(jobs);
  }

  // Play one row's rattle from startMs to endMs (relative to now). The clip's
  // thinning tail is aligned to the row's end, and the level steps down as each
  // tile lands (ends, ms), so it trails off instead of stopping.
  function rattle(startMs, endMs, tiles, ends) {
    if (document.hidden) return;
    ensure();
    if (!ctx) return;
    if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
    var set = tiles < LIGHT_BELOW ? clips.light : clips.dense;
    if (!set.length) return;                         // clips still rendering
    var buf = set[(Math.random() * set.length) | 0];
    var TAIL = 0.15;                                  // last tick's ring-out after the row lands
    var dur = Math.min(Math.max((endMs - startMs) / 1000, 0.2) + TAIL, buf.duration);
    var t0 = ctx.currentTime + Math.max(0, startMs) / 1000;
    var src = ctx.createBufferSource(); src.buffer = buf;
    var g = ctx.createGain(), BASE = 0.35 * gain("flips");   // flip rattle level
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(BASE, t0 + 0.03);  // clips start mid-rumble: avoid a pop
    var es = (ends || [endMs]).slice().sort(function (a, b) { return a - b; }), N = es.length, last = t0 + 0.03;
    for (var k = 0; k < N; k++) {
      var te = Math.max(last, t0 + (es[k] - startMs) / 1000);
      g.gain.linearRampToValueAtTime(BASE * (0.3 + 0.7 * Math.sqrt((N - k - 1) / N)), te);
      last = te;
    }
    g.gain.linearRampToValueAtTime(0, Math.min(last + TAIL, t0 + dur));
    src.connect(g); g.connect(out);
    src.start(t0, buf.duration - dur, dur);           // clip's sparse tail lands with the row
  }

  // Vinyl surface noise for the live map: faint hiss + random ticks, mostly
  // tiny, now and then a louder pop. Generated once, looped while the map is up.
  var CRACKLE_S = 7, CRACKLE_LEVEL = 0.6;
  var crackleBuf = null, crackleSrc = null, crackleGain = null;
  function buildCrackle() {
    var rate = ctx.sampleRate, len = Math.floor(rate * CRACKLE_S);
    var b = ctx.createBuffer(1, len, rate), d = b.getChannelData(0), lo = 0, i;
    for (i = 0; i < len; i++) {                       // hiss: soft, dark (one-pole lowpassed noise)
      lo += 0.25 * ((Math.random() * 2 - 1) - lo);
      d[i] = lo * 0.012;
    }
    var ticks = Math.round(CRACKLE_S * 9);
    for (var k = 0; k < ticks; k++) {
      var at = Math.floor(Math.random() * (len - rate * 0.01));
      var big = Math.random() < 0.06;                 // the odd pop
      var amp = big ? 0.25 + Math.random() * 0.2 : Math.pow(Math.random(), 3) * 0.25 + 0.02;
      var n = Math.floor(rate * (big ? 0.001 + Math.random() * 0.0008 : 0.0004 + Math.random() * 0.0008));
      // Pops: a slightly longer noise burst, softened (one-pole lowpass), so
      // warm but not thumpy; ticks: raw short noise.
      for (i = 0, lo = 0; i < n; i++) {
        var env = Math.pow(1 - i / n, 2), w = Math.random() * 2 - 1;
        if (big) { lo += 0.35 * (w - lo); w = lo * 1.8; }
        d[at + i] += amp * env * w;
      }
    }
    return b;
  }
  function crackle(on) {
    if (on && document.hidden) return;
    ensure();
    if (!ctx) return;
    var now = ctx.currentTime;
    if (on) {
      if (crackleSrc) return;
      if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
      if (!crackleBuf) crackleBuf = buildCrackle();
      crackleSrc = ctx.createBufferSource(); crackleSrc.buffer = crackleBuf; crackleSrc.loop = true;
      crackleGain = ctx.createGain();
      crackleGain.gain.setValueAtTime(0, now);
      crackleGain.gain.linearRampToValueAtTime(CRACKLE_LEVEL * gain("crackle"), now + 0.8);
      crackleSrc.connect(crackleGain); crackleGain.connect(out);
      crackleSrc.start(now, Math.random() * CRACKLE_S);
    } else if (crackleSrc) {
      crackleGain.gain.cancelScheduledValues(now);
      crackleGain.gain.setValueAtTime(crackleGain.gain.value, now);
      crackleGain.gain.linearRampToValueAtTime(0, now + 0.4);
      crackleSrc.stop(now + 0.45);
      crackleSrc = crackleGain = null;
    }
  }

  // Emergency alert: three pairs of rising "whoop" sweeps, synthesised (~2.7s):
  // a low start bending sharply up at the end, a buzzy mix (saw + square over a
  // little triangle/sine) through a low-pass so it's harsh but not shrill.
  var ALARM_LEVEL = 0.5, WHOOP_LO = 240, WHOOP_HI = 1060, WHOOP_S = 0.29, WHOOP_CURVE = 1.92;
  var WHOOPS = [0, 0.37, 1.0, 1.37, 2.0, 2.37];   // start times (s)
  var WHOOP_VOICES = [["sawtooth", 0.33], ["square", 0.28], ["triangle", 0.21], ["sine", 0.12]];
  var sweep = null;
  function alarm() {
    if (document.hidden) return;
    ensure();
    if (!ctx) return;
    if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
    if (!sweep) {   // pitch over one whoop: lo + (hi - lo) * u^curve
      sweep = new Float32Array(48);
      for (var k = 0; k < sweep.length; k++) sweep[k] = WHOOP_LO + (WHOOP_HI - WHOOP_LO) * Math.pow(k / (sweep.length - 1), WHOOP_CURVE);
    }
    var t0 = ctx.currentTime + 0.05, lp = ctx.createBiquadFilter(), g = ctx.createGain();
    lp.type = "lowpass"; lp.frequency.value = 2990; lp.Q.value = 0.5; g.gain.value = ALARM_LEVEL * gain("alerts");
    lp.connect(g); g.connect(out);
    WHOOPS.forEach(function (d) {
      var t = t0 + d;
      WHOOP_VOICES.forEach(function (v) {
        var o = ctx.createOscillator(), e = ctx.createGain();
        o.type = v[0];
        o.frequency.setValueCurveAtTime(sweep, t, WHOOP_S);
        e.gain.setValueAtTime(0, t); e.gain.linearRampToValueAtTime(v[1], t + 0.025);
        e.gain.setValueAtTime(v[1], t + WHOOP_S - 0.015); e.gain.linearRampToValueAtTime(0, t + WHOOP_S);
        o.connect(e); e.connect(lp); o.start(t); o.stop(t + WHOOP_S + 0.01);
      });
    });
  }

  // Cabin-style two-tone chime for regular alerts: a high bell, then a lower
  // one, each a sine with a few soft partials ringing out.
  var CHIME_LEVEL = 0.4, CHIME_NOTES = [[0, 554], [0.72, 440]], CHIME_RING_S = 2.4;   // C#5 then A4: a soft falling major third
  var CHIME_PARTIALS = [[1, 1], [1.003, 0.5], [2, 0.08], [3, 0.02]];   // near-unison pair beats slowly, mellow like a vibraphone
  function chime(single) {   // single: just the high bing (the spotter)
    if (document.hidden) return;
    ensure();
    if (!ctx) return;
    if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
    var t0 = ctx.currentTime + 0.05;
    (single ? CHIME_NOTES.slice(0, 1) : CHIME_NOTES).forEach(function (n) {
      var t = t0 + n[0];
      CHIME_PARTIALS.forEach(function (p) {
        var o = ctx.createOscillator(), e = ctx.createGain(), ring = CHIME_RING_S / p[0];
        o.type = "sine"; o.frequency.value = n[1] * p[0];
        e.gain.setValueAtTime(0, t); e.gain.linearRampToValueAtTime(CHIME_LEVEL * p[1] * gain("alerts") + 0.0001, t + 0.02);
        e.gain.exponentialRampToValueAtTime(0.0001, t + ring);
        o.connect(e); e.connect(out); o.start(t); o.stop(t + ring + 0.02);
      });
    });
  }

  // Suspend when the app leaves the foreground (Tizen Home/Back usually
  // backgrounds rather than kills the app); resume on return.
  document.addEventListener("visibilitychange", function () {
    if (!ctx) return;
    try { if (document.hidden) ctx.suspend(); else ctx.resume(); } catch (e) {}
  });

  // Autoplay: no gesture on the TV, so keep retrying resume() until running,
  // and also resume off the keepalive video's "playing" (media is allowed).
  function resume() {
    if (document.hidden) return;
    ensure();
    if (ctx && ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
  }
  function unlock() {
    resume();
    if (ctx && ctx.state === "running") {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    }
  }
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);
  var kv = document.getElementById("keepalive");
  if (kv) kv.addEventListener("playing", resume);
  resume();
  var resumeTimer = setInterval(function () {
    resume();
    if (ctx && ctx.state === "running") clearInterval(resumeTimer);
  }, 1000);

  window.FlapSound = { rattle: rattle, crackle: crackle, ready: ready, alarm: alarm, chime: chime,
                      level: level, gain: gain, setLevel: setLevel, kinds: VOL_KINDS, max: VOL_MAX };
})();
