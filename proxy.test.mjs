// node proxy.test.mjs: the AeroDataBox cache + budget in proxy.js, with a fake upstream and store.
import assert from "assert";
import proxy from "./proxy.js";
const db = {}, cache = { get: async (k) => db[k] || null, set: async (k, v) => { db[k] = v; } };
let calls = 0;
let dead = "";   // a key whose RapidAPI credit is gone
const used = [];
globalThis.fetch = async (u, o) => { calls++; const k = o.headers["x-rapidapi-key"]; used.push(k); return k === dead ? new Response("{}", { status: 429, headers: { "x-ratelimit-api-units-remaining": "0", "x-ratelimit-api-units-reset": "1000" } }) : new Response('{"ok":1}', { headers: { "x-ratelimit-api-units-remaining": "300", "x-ratelimit-api-units-reset": "1000" } }); };
const ask = (p, h = { referer: "http://x/" }) => proxy.fetch(new Request("http://x" + p, { headers: h }), { cache, ADB_KEY: "k", ADB_KEY_2: "k2" });

assert.strictEqual((await ask("/adb/flights/number/AC1", {})).status, 403, "not from our pages");
const a = await ask("/adb/flights/airports/iata/YVR/2026-12-17T10:00/2026-12-17T22:00?x=1");
assert.strictEqual(a.headers.get("x-adb-cache"), "miss");
const b = await ask("/adb/flights/airports/iata/yvr/2026-12-17T11:00/2026-12-17T23:00?x=1");   // another window, same airport
assert.strictEqual(b.headers.get("x-adb-cache"), "hit"); assert.strictEqual(calls, 1);
assert.ok(Number(b.headers.get("x-cached-at")) > 0);
for (let i = 2; i <= 6; i++) await ask("/adb/flights/number/F" + i);   // the main key's cap: 6 calls = 12 units
assert.strictEqual(calls, 6); assert.ok(used.every((k) => k === "k"));
await ask("/adb/flights/number/F7"); assert.strictEqual(used.pop(), "k2", "main key spent for the day: the backup");
dead = "k2"; db.budget.keys[1].spent = 0; db.budget.keys[0].spent = 0; delete db.budget.keys[1].left;
db.budget.keys[0].left = 4; db.budget.keys[0].resetAt = Date.now() + 1e6;   // main account nearly out
assert.strictEqual((await ask("/adb/flights/number/F8")).status, 429, "backup out of credit too");
calls = 6;
db.budget.keys[0].spent = 12; db.budget.keys[1].spent = 12;
assert.strictEqual((await ask("/adb/flights/number/F9")).status, 429, "both keys over the cap, nothing cached");
db["ap:YVR"].at -= 10 * 3600e3;   // now older than the TTL
assert.strictEqual((await ask("/adb/flights/airports/iata/YVR/a/b")).headers.get("x-adb-cache"), "stale", "over the cap: the old copy");
assert.strictEqual(calls, 6);
const tv = await ask("/adb/flights/airports/iata/YVR/a/b", { "x-radar": "tv" });   // the TV: no referer, but CORS and the shared copy
assert.strictEqual(tv.status, 200); assert.strictEqual(tv.headers.get("access-control-allow-origin"), "*");
assert.strictEqual((await proxy.fetch(new Request("http://x/adb/flights/number/A", { method: "OPTIONS" }), { cache })).status, 204, "preflight");
const cov = await ask("/adb/health/services/feeds/FlightSchedules/airports");   // free tier: allowed even with every key spent, and kept
assert.strictEqual(cov.status, 200); const before = calls;
assert.strictEqual((await ask("/adb/health/services/feeds/FlightSchedules/airports")).headers.get("x-adb-cache"), "hit"); assert.strictEqual(calls, before);
const s1 = await ask("/pelyr/v1/vessels?bbox=1,2,3,4"); assert.strictEqual(s1.headers.get("x-adb-cache"), "miss");
const c0 = calls;
assert.strictEqual((await ask("/pelyr/v1/vessels?bbox=1,2,3,4")).headers.get("x-adb-cache"), "hit"); assert.strictEqual(calls, c0, "ships: the same box within a minute is shared");
assert.strictEqual((await ask("/pelyr/v1/vessels?bbox=5,6,7,8")).status, 200);
assert.strictEqual((await ask("/pelyr/v1/vessels?bbox=9,9,9,9")).status, 429, "a third box in the minute: over the free plan's 2/min");
console.log("proxy ok");
