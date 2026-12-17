import { getStore } from "@netlify/blobs";
import proxy from "../../proxy.js";

export default (req) => {
  const store = getStore("radar");
  const cache = { get: (k) => store.get(encodeURIComponent(k), { type: "json" }), set: (k, v) => store.setJSON(encodeURIComponent(k), v) };
  return proxy.fetch(req, { ...process.env, cache });
};
// proxy.js ROUTES (kept literal: Netlify reads this config statically)
export const config = { path: ["/adsb/*", "/pelyr/*", "/adb/*", "/awc/*", "/opensky/*", "/track/*"] };
