# Window Seat

A split-flap departures/arrivals board with a live flight map, built for a Samsung Tizen TV (1920×1080, OLED-safe). The same plain-JS UI also runs as a web app on Netlify.

- **TV app:** Tizen web widget, id `flightbrd1.flightboard`, built to a `.wgt`.
- **Web app:** https://radar-watch.netlify.app (Netlify project `radar-watch`, auto-deploys from `main`).
- **Repo:** https://github.com/JoshLuong/radar

## What it does

- **Board:** departures and arrivals for an airport (YVR by default), schedule merged with live ADS-B status.
- **Map:** live aircraft, ships, weather radar/wind/clouds, runway activity, shadows on landing and takeoff, zoom from CLOSE to WORLD.
- **Tracker:** follow one flight (route, diversions, emergency squawks, past path).
- **Alerts:** emergency squawks, military/VIP/rare types, overhead spotter.
- **Radio:** LiveATC tower audio that follows the airport or tracked plane.
- **OLED care:** slow screen drift, periodic blackout, dimmed static text, auto brightness from the sky.

## Layout

```
index.html            page; loads the scripts below in order
css/style.css         all styling
assets/               flap sound, icon, keepalive video
config.xml            Tizen manifest (app id, version, privileges)
js/
  config.js           LOCAL ONLY, gitignored: keys + home (see Setup)
  api.js              data layer: board merge, ADS-B, routes, ships, flown path
  schedule.js         AeroDataBox schedules + per-month budget guard
  board.js            split-flap board, settings, quick menu, alerts UI, theme
  map.js              map canvas: layers, tracker, runway/shadow animation
  alerts.js           emergency / military / rare / spotter alert logic
  atc.js, atcfeeds.js radio playback; LiveATC mounts per airport
  errors.js           flashes API errors top-left
  aircraft.js         aircraft type/country/kind lookups
  sound.js, keepalive.js   flap sound; screensaver keep-alive
  airports.js, fields.js, bigports.js, porttz.js   airport data (generated)
  geo.js, world.js, land.js                         coastline/land data (generated)
dev-web.mjs           run the web build locally (LAN, for a phone): ./build_web.sh && node dev-web.mjs
dev-proxy.js          local CORS proxy for browser testing (:3002)
proxy.js              the same proxy for the web build (shared by the Netlify function)
netlify/functions/api.js   Netlify function wrapping proxy.js
netlify.toml          Netlify build settings
web/config.js         web build config (no secrets) and window/phone sizing
web/mobile.js, .css   phone UI (web only, not in the TV package)
web/make-index.js     turns index.html into the web page (viewport, manifest, phone files)
web/manifest.webmanifest, icon-*.png   install-as-app files
build_wgt.sh          TV package
build_web.sh          web bundle
```

The `js/*.js` data files (`fields`, `bigports`, `world`, `land`, `geo`, `porttz`, `atcfeeds`, `airports`) are generated from OurAirports, Natural Earth, OpenFlights and LiveATC listings. They are checked in; the generator scripts are not.

## Data sources

| Source | Used for |
|---|---|
| adsb.fi | live aircraft (about 1 request/s per IP) |
| adsbdb | callsign → route, aircraft details |
| yvr.ca | YVR schedule (TV and localhost only; blocks cloud servers) |
| AeroDataBox (RapidAPI) | schedules for other airports, and YVR on the web build |
| OpenSky | past path of a tracked flight |
| Pelyr | ships (free plan: 2 requests/min per account, shared by every client) |
| Open-Meteo | sky/cloud for auto brightness |
| aviationweather.gov | METAR |
| GeoMet / RainViewer | weather radar |
| LiveATC | tower audio |

## Setup

`js/config.js` holds personal keys and your home location and is **gitignored**. Create it:

```js
window.FLIGHT_CONFIG = {
  refreshMs: 60000, rows: 10, distNm: 60, utcOffsetMin: -420,
  pelyrKey: "<Pelyr key>",
  adbKey: "<AeroDataBox RapidAPI key>",
  home: { lat: 0, lon: 0, label: "HOME" }   // default until SETTINGS > HOME
};
```

## Run locally (browser)

```
node dev-proxy.js        # :3002, proxies the APIs browsers can't call
npx serve -l 3001 .      # then open http://localhost:3001
```

On `localhost` the app sends API calls through `dev-proxy.js`. On the TV it calls every API directly (`config.xml` has `access origin="*"`).

## Tests

Each module has a self-check; run it with node:

```
for f in api schedule map errors board alerts; do node js/$f.js; done
```

## Build the TV app

1. Bump the version in `config.xml` (`version="X"`), `package.json`, and the `css/style.css?v=X` query in `index.html`.
2. `./build_wgt.sh` → `../dist/flightboard-v<version>.wgt` (outside the repo; `js/config.js` is included from your working copy).
3. Install the `.wgt` on the TV with the Tizen tooling.

## Web app on Netlify

- **Site:** https://radar-watch.netlify.app, Netlify team `JoshLuong`, project `radar-watch`.
- **Deploys:** every push to `main` of `JoshLuong/radar` builds with `./build_web.sh` and publishes `dist/web`.
- **`build_web.sh`** copies the same `index.html`, `css`, `assets` and `js`, swapping in `web/config.js` as `js/config.js`.
- **`web/config.js`** has no secrets. It sets `apiBase: ""` (same origin), `yvrApi: false` (YVR's schedule comes from AeroDataBox because yvr.ca blocks cloud servers), and scales the 1080-tall layout to the window width.
- **Phone layer** (`web/mobile.js`, `web/mobile.css`, active only under `html.mobile`, set by `web/config.js` on a touch screen narrower than 600 px or with `?mobile`): opens on the map; search pill (native keyboard) to track a flight, gear for settings, zoom buttons, a `⋮` button that expands the quick menu, and MAP / DEPARTURES / ARRIVALS tabs. Settings are a full page; HOME and AIRPORT text entry uses the native keyboard. Map gestures: drag pans, pinch zooms, double-tap zooms in, tap a plane tracks it; the map only moves by CSS while fingers are down and is told once on release (one fetch). Alerts drop in from the top like a notification (swipe up to dismiss). It drives the board only through `window.FlightUI` (`js/board.js`), whose hooks are additions the TV never calls. The boards keep their 1920 px width and scroll sideways. "Add to Home Screen" installs it full screen; it keeps the screen awake.
- **Backend:** `netlify/functions/api.js` serves `proxy.js` on `/adsb/*`, `/pelyr/*`, `/adb/*`, `/awc/*`, `/opensky/*`. It adds the keys server-side, so they never reach the browser.
- **Environment variables** (Project configuration → Environment variables, marked secret): `ADB_KEY`, `PELYR_KEY`. A change needs a new deploy to take effect.
- **Logs:** Netlify → Functions → `api` shows each call. Nothing runs unless a page requests it; there are no scheduled jobs.

## Limits to know

- **Pelyr:** 2 requests/min per account across the TV, web and localhost together. Several clients open at once cause `PELYR · LIMIT REACHED`.
- **AeroDataBox:** 400 units/month, hard cap. `schedule.js` counts calls and stops before the cap, and caches each airport for hours. The web build spends units on YVR too.
- **adsb.fi:** about 1 request/s per IP, shared by every device on the home connection. An occasional 429 shows as `ADSB.FI · BUSY` only if it repeats.
- **Palette:** the UI uses only `--fg` and `--dim`. Don't add colours.
