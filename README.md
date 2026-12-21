# RADAR

A split-flap departures/arrivals board with a live flight map, built for a Samsung Tizen TV (1920×1080, OLED-safe). The same plain-JS UI also runs as a web app on Netlify.

- **TV app:** Tizen web widget, id `flightbrd1.flightboard`, built to a `.wgt`.
- **Web app:** https://radar-watch.netlify.app (Netlify project `radar-watch`, auto-deploys from `main`).
- **Repo:** https://github.com/JoshLuong/radar

## What it does

- **Board:** departures and arrivals for an airport (YVR by default), schedule merged with live ADS-B status.
- **Map:** live aircraft, ships, weather radar/wind/clouds, runway activity, zoom from CLOSE to WORLD.
- **Tracker:** follow one flight (route, diversions, emergency squawks, past path).
- **Alerts:** emergency squawks, military/VIP/rare types, overhead spotter.
- **RETRO view** (SETTINGS > VIEW): a radar look for the map. Lines and planes glow with crackling static; a beam sweeps clockwise every 17 s, and planes and ships move only as it passes; planes are arrows, ships one outline, no trails; faint range rings.
- **VOLUME** (SETTINGS > VOLUME): radio, map crackle, alerts and flips each 0-10 (5 = as tuned), and DEFAULT. RADIO is web only: the TV's stream player follows only the TV's volume.
- **Radio:** LiveATC tower audio that follows the airport or tracked plane.
- **OLED care:** slow screen drift, periodic blackout, dimmed static text, auto brightness from the sky.

## How the boards choose rows

Upcoming flights come first; the board is for what's next, not what's gone.

- **Priority:** delayed flights, then upcoming ones, then one DEPARTED/ARRIVED row for context. A quiet airport fills spare rows with the most recent gone ones.
- **Schedule is the plan, ADS-B is what happened:** the schedule copy can be hours old, so it is only trusted for what it could know when it was fetched. A flight due after that is DELAYED only with evidence (below); without any, its status is blank, not a guessed DELAYED or a stale ON TIME. Cancelled flights are settled and never late. BOARDING and GATE CLOSED are the copy's word when it was fetched: 15 minutes past its time, they too go blank unless ADS-B shows the plane still here (DELAYED) or gone (DEPARTED).
- **Statuses:** ON TIME, DELAYED, BOARDING, GATE CLOSED, DEPARTED (left the gate), ARRIVED, CANCELLED, DIVERTED, SCHEDULED (an old copy moved to today: the usual plan, no news). Live: TAXIING and TAKEOFF (on the ground, with speed; TAKEOFF from 40 kt), ASCEND, DESCEND, CRUISE, HOLDING, GO AROUND, ARRIVED. AeroDataBox's check-in and approaching read as ON TIME (the live row shows the approach). A city the board can't name reads UNKNOWN.
- **Delayed:** a flight 15 minutes to 2 hours past its time that hasn't left or landed, with evidence: the copy says so (or was fetched after its time), or ADS-B places the plane. Under 15 minutes, or over 2 hours, it is treated as gone. A departure the board saw airborne stays DEPARTED for 3 hours, across reloads (kept per airport and direction).
- **Checked on ADS-B:** every flight past its time (up to 200) is looked up by callsign in one batched adsb.fi request per refresh (zero-padded too: SV62 flies as SVA062), plus the parked planes in the area fetch the board already has. Where the plane is decides: on the ground here = still here (late; an arrival = ARRIVED); a departure gone from here = DEPARTED; an arrival parked elsewhere or flying towards us = still to come (late). A plane farther off than it could have flown since its time is another leg under the same callsign and says nothing.
- **Matching planes to flights:** every plane and schedule row that could be the same flight are scored and paired best first, each used once: radio callsign, exact number, then looser matches (same airline to the same city; another airline only to the same city within 30 minutes). Only when those all fail, because the row lists no callsign and adsbdb's route for the plane names another city (coded callsigns like RYR70EN often carry another day's route), the plane takes the same airline's row whose other end lies the way the plane is, from 15 nm out (within 35° of that city's bearing, near the row's time), if it's moving that way (away for a departure, in for an arrival) and isn't cruising over. The map uses the same test, so such a plane is drawn as this airport's (yellow) like on the board. A plane whose route names other airports counts as this airport's only if its number is listed within 2 hours before to 1 hour after now and it isn't cruising high and level (overflights). Two planes never share a number: the second keeps its callsign.
- **Codes that aren't the flight number:** some airlines fly under lettered codes (Aer Lingus EI126 as EIN1MN, BA92 as BAW5CA). Such a plane is matched to the same airline's flight on its route (adsbdb) in a schedule the app holds, so the board, the map label, the tracker and search all show EI126, and searching EI126, EI1MN or EIN1MN finds the same plane. A flight number that matches no live callsign is looked for along its scheduled route (where it should be by now, and at its departure airport): that airline's plane whose route is this flight's.
- **Live first:** planes seen on ADS-B (taking off, landing, rolling) always get a row, with the real phase, altitude and times. Landed rows: the 2 latest.
- **Busy airports:** more flights than a page holds between 10 minutes ago and 30 minutes ahead, or more delayed flights than a page has room for, splits a board into pages of 10, 3 at most. The 30 rows are chosen in order: every delayed flight (past its time, not gone), then live planes (taking off, landing), then the flights nearest to come; then they're put in time order across the pages. A board with no delays starts 10 minutes back. On the TV a bar under the title has a segment per page: earlier pages lit, the current one filling over its minute. The phone shows the page between its arrows (`1/3`). Away from home, the airport's local time is top right under ours (on the phone, which has no corner clock, beside the airport code).
- **Timing:** a board shows 60 seconds (each page too, when paged), then flips to the next page, then to DEPARTURES or ARRIVALS. The pages of a busy board come from the one fetch made when it came up, so a turn is one clean flip; live altitudes and speeds keep updating, except in the 3 seconds before a turn. On a quiet board, a plane moving on it (departing on the ground or under 1000 ft; arriving, landing or rolling out) holds it, up to 3 minutes, then it flips anyway. A busy (paged) board never holds. Any key resets the timer. On a paged board on the TV, one left or right press turns the page (past the last page, or before the first, it moves on to the other board) and two quick presses switch DEPARTURES and ARRIVALS (on other boards one press switches).
- **Limits:** the numbers are constants in `js/api.js` (`BUSY_AHEAD_MS`, `DELAYED_MS`, `PAGE_BACK_MS`, `MAX_PAGES`) and `js/board.js` (`CYCLE_MS`, `PAGE_MS`, `HOLD_MAX_MS`).

## Layout

```
index.html            page; loads the scripts below in order
css/style.css         all styling
assets/               flap sound, icon, keepalive video
config.xml            Tizen manifest (app id, version, privileges)
js/
  config.js           LOCAL ONLY, gitignored: keys + home (see Setup)
  api.js              data layer: board merge, ADS-B, routes, ships, flown path
  schedule.js         AeroDataBox schedules, flight legs, per-month budget guard (TV)
  board.js            split-flap board, settings, quick menu, alerts UI, theme
  map.js              map canvas: layers, tracker, runway animation
  alerts.js           emergency / military / rare / spotter alert logic
  atc.js, atcfeeds.js radio playback; LiveATC mounts per airport
  errors.js           flashes API errors top-left
  aircraft.js         aircraft type/country/kind lookups
  sound.js, keepalive.js   flap sound; screensaver keep-alive
  airports.js, fields.js, bigports.js, porttz.js   airport data (generated)
  geo.js, world.js, land.js                         coastline/land data (generated)
dev-web.mjs           run the web build locally (LAN, for a phone): ./build_web.sh && node dev-web.mjs
dev-proxy.js          local CORS proxy for browser testing (:3002)
proxy.js              the web build's backend: key-adding proxy + the shared AeroDataBox cache and budget (used by the Netlify function and dev-web.mjs)
proxy.test.mjs        self-check for proxy.js (node proxy.test.mjs)
netlify/functions/api.js   Netlify function wrapping proxy.js
netlify.toml          Netlify build settings
web/config.js         web build config (no secrets) and window/phone sizing
web/mobile.js, .css   phone UI (web only, not in the TV package)
web/make-index.js     turns index.html into the web page (viewport, manifest, phone files)
web/manifest.webmanifest, icon-*.png, og-image.png   install-as-app files and the link-preview card
web/make-logo.py      draws those PNGs: the RADAR wordmark in the app font (python3 -I web/make-logo.py)
build_wgt.sh          TV package
build_web.sh          web bundle
```

The `js/*.js` data files (`fields`, `bigports`, `world`, `land`, `geo`, `porttz`, `atcfeeds`, `airports`) are generated from OurAirports, Natural Earth, OpenFlights and LiveATC listings. They are checked in; the generator scripts are not.

## Data sources

Every API below is free or on a free plan. "Via function" means the web build calls it through `proxy.js` (CORS, or a secret key); the TV and `localhost` call it directly or through `dev-proxy.js`.

| Source | Used for | Notes |
|---|---|---|
| adsb.fi (`/v2/lat/lon/dist`, `/hex`, `/callsign`, `/reg`, `/sqk`) | live aircraft for the map and board status, the tracker's position, emergency-squawk and spotter alerts | no key; about 1 request/s per IP; via function |
| adsbdb | callsign → route, aircraft details | no key; CORS open, called directly |
| yvr.ca | YVR's schedule on the TV and `localhost` | blocks cloud servers, so the web build uses AeroDataBox instead |
| AeroDataBox (RapidAPI) | schedules for every other airport (and YVR on the web), a flight's times and legs by number or callsign, the "scheduled, not airborne" card | 400 units/month, 2 per call, shared; the web build goes through a shared cache (below) |
| OpenSky | the path a tracked flight has flown | anonymous credits per day; via function |
| Pelyr | ships (AIS) on the map, only asked for when the view has a coast or a Great Lakes shore (no other lake carries the big ships it shows) | free plan, 2 requests/min per account; via function |
| Open-Meteo | sky/cloud and daylight for auto brightness (TV), wind grid, weather code for the overhead alert | no key |
| aviationweather.gov | METAR line on the map | no key; via function |
| GeoMet (Environment Canada), RainViewer | weather radar and cloud layers | no key |
| LiveATC | tower audio that follows the airport or tracked plane | streams from `d.liveatc.net` |
| Photon (komoot) | place search for SETTINGS > HOME | no key |

### Fetching schedules

- **Endpoint:** AeroDataBox's FIDS, `GET /flights/airports/iata/{IATA}/{fromLocal}/{toLocal}` with `withLeg=false&withCancelled=true&withCodeshared=true&withCargo=false&withPrivate=false&withLocation=false`. One call returns both departures and arrivals. It costs 2 units (Tier 2), and the window can be at most 12 hours on our plan (longer answers 400). A week of one airport would take 14 calls.
- **Window:** the airport's local time, from 2 hours back to 10 hours ahead. ADS-B and the board's own memory cover what's already happened.
- **When:** only when DEP/ARR is opened for that airport, and only if AeroDataBox covers it (the free coverage list). The copy is reused until it runs short (see the shared cache below): under 3 hours of its window left and under 30 flights ahead either way, under 1 hour left, or 12 hours old.
- **Where it's kept:** one copy per airport in the shared store (`proxy.js`), read by every device, and in each device's localStorage.
- **No fresh copy** (every key out, or the coverage list says no schedule): the last copy, up to 48 hours old, moved to today and marked SCHEDULED; or, with no copy at all, live aircraft only. Their times are estimated: departures from altitude, arrivals from distance and speed.
- **YVR** on the TV and `localhost` comes from yvr.ca for free; the web build uses AeroDataBox.

### Shared cache (AeroDataBox and Pelyr)

The account is small and every device draws on it, so on the web build `proxy.js` answers `/adb/*` from a shared store (Netlify Blobs; a temp file in `dev-web.mjs`):

- **One copy per airport** (any time window) or per flight, kept 8 hours (a miss, such as a 404, 1 hour). Devices read the copy and its `x-cached-at` time.
- **Refetch only when a copy runs short:** an airport's copy (12 hours, from 2 hours back) is fetched again when under 3 hours of it is left and fewer than 30 flights are still ahead in either direction, when under 1 hour is left whatever the count, or once it is 12 hours old. A busy hub runs on one copy far longer than a quiet field. `js/schedule.js` uses the same rule for its own copy.
- **Keys:** each key is used until AeroDataBox says it's out of credit (a 429, or a balance under one call in the response headers), then skipped until its monthly reset. Backup keys (`ADB_KEY2`, `ADB_KEY3`) take over, in order. With every key out it serves the last copy (up to 48 hours old), else answers 429; either way it sets `x-adb-limit`, and the board flashes `AERODATABOX · LIMIT REACHED`.
- **Own pages only:** `/adb/*` rejects requests that don't come from the site itself. This is a speed bump; the shared copy is the real protection.
- **Pelyr (ships)** goes through the same store: one copy per box (snapped to 0.1°) for 60 seconds, at most 2 upstream calls a minute across all boxes (the free plan's limit, now counted once for every device), and the last copy (up to 15 minutes) when over it.
- **Lazy:** a schedule is fetched when DEP/ARR is opened, not when you tap an airport on the map.
- **Coverage check:** AeroDataBox lists, free, the airports it has schedules for. That list is kept a week (here and in the browser/TV), and a board for any other airport doesn't spend the 2 units; it runs on live aircraft alone.
- **The TV uses it too:** `js/schedule.js` asks the web app's copy first (sending `x-radar: tv`, since the TV's origin isn't the site's), and calls AeroDataBox itself with `adbKey`, then `adbKey2`, then `adbKey3`, only if the web app can't be reached. It counts those direct calls per key and moves to the backup when the main key's balance is low.
- Test: `node proxy.test.mjs`.

## Setup

`js/config.js` holds personal keys and your home location and is **gitignored**. Create it:

```js
window.FLIGHT_CONFIG = {
  refreshMs: 60000, rows: 10, distNm: 60, utcOffsetMin: -420,
  pelyrKey: "<Pelyr key>",
  adbKey: "<AeroDataBox RapidAPI key>",
  adbKey2: "<optional backup key, used when adbKey runs low>",
  adbKey3: "<optional second backup>",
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
- **Phone layer** (`web/mobile.js`, `web/mobile.css`, active only under `html.mobile`, set by `web/config.js` on a touch screen with its short side under 1100 px (phones and tablets) or with `?mobile`): opens on the map; search pill (native keyboard) to track a flight, gear for settings, zoom buttons, a `⋮` button that expands the quick menu, and MAP / DEPARTURES / ARRIVALS tabs. Settings are a full page; HOME and AIRPORT text entry uses the native keyboard. Map gestures: drag pans, pinch zooms, double-tap zooms in, tap a plane tracks it; the map only moves by CSS while fingers are down and is told once on release (one fetch). Alerts drop in from the top like a notification (swipe up to dismiss). It drives the board only through `window.FlightUI` (`js/board.js`), whose hooks are additions the TV never calls. The boards keep their 1920 px width and scroll sideways. "Add to Home Screen" installs it full screen; it keeps the screen awake.
- **Share links:** `/track/CALLSIGN` opens the map on that flight. `proxy.js` serves the page with the flight in its link-preview tags; while you track, the address follows the flight, and the phone card has a share button.
- **Backend:** `netlify/functions/api.js` serves `proxy.js` on `/adsb/*`, `/pelyr/*`, `/adb/*`, `/awc/*`, `/opensky/*`, `/track/*`. It adds the keys server-side, so they never reach the browser.
- **Environment variables** (Project configuration → Environment variables, marked secret): `ADB_KEY`, `ADB_KEY2`, `ADB_KEY3` (the last two optional backups; `ADB_KEY_2` / `ADB_KEY_3` work too), `PELYR_KEY`. A change needs a new deploy to take effect.
- **Logs:** Netlify → Functions → `api` shows each call. Nothing runs unless a page requests it; there are no scheduled jobs.

## Limits to know

- **Pelyr:** 2 requests/min per account; the web app and the TV now share one cached copy, so several clients no longer multiply it. Several clients open at once cause `PELYR · LIMIT REACHED`.
- **AeroDataBox:** 400 units/month, hard cap, shared by the TV, the web build and every visitor. See "Shared cache (AeroDataBox and Pelyr)". The web build spends units on YVR too.
- **adsb.fi:** about 1 request/s per IP, shared by every device on the home connection. An occasional 429 shows as `ADSB.FI · BUSY` only if it repeats.
- **Palette:** the UI uses only `--fg` and `--dim`. Don't add colours.
