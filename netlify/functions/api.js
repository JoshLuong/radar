import proxy from "../../proxy.js";

export default (req) => proxy.fetch(req, process.env);
// proxy.js ROUTES (kept literal: Netlify reads this config statically)
export const config = { path: ["/adsb/*", "/pelyr/*", "/adb/*", "/awc/*", "/opensky/*", "/track/*"] };
