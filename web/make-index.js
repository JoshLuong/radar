// build_web.sh: the TV's index.html as the web page: a device-width viewport (the TV's is 1920x1080), the
// install tags, and the phone css/js. Usage: node web/make-index.js > dist/web/index.html
var SITE = "https://radar-watch.netlify.app";
var s = require("fs").readFileSync("index.html", "utf8");
function sub(re, to) { if (!re.test(s)) throw new Error("index.html: no match for " + re); s = s.replace(re, function (m) { return to.replace("$&", m); }); }   // $&: the match
sub(/<meta name="viewport"[^>]*>/, [
  '<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, viewport-fit=cover">',
  '  <base href="/">',   // /track/CALLSIGN is served from a sub-path
  '  <meta property="og:site_name" content="RADAR">',
  '  <meta property="og:type" content="website">',
  '  <meta property="og:title" content="RADAR">',
  '  <meta property="og:description" content="Live flight radar, departures and arrivals.">',
  '  <meta property="og:image" content="' + SITE + '/og-image.png">',   // crawlers need an absolute URL
  '  <meta name="twitter:card" content="summary_large_image">',
  '  <link rel="manifest" href="manifest.webmanifest">',
  '  <meta name="theme-color" content="#000000">',
  '  <meta name="mobile-web-app-capable" content="yes">',
  '  <meta name="apple-mobile-web-app-capable" content="yes">',
  '  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
  '  <link rel="icon" type="image/png" href="favicon-32.png">',
  '  <link rel="apple-touch-icon" href="apple-touch-icon.png">'].join("\n"));
sub(/<link rel="stylesheet" href="css\/style\.css[^>]*>/, '$&\n  <link rel="stylesheet" href="css/mobile.css">');
sub(/<script src="js\/board\.js"><\/script>/, '$&\n  <script src="js/mobile.js"></script>');
process.stdout.write(s);
