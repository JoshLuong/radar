// Who an aircraft belongs to, from what ADS-B already gives (no calls):
// - country: the ICAO 24-bit address blocks each state is allocated;
// - type name: common military types by ICAO designator;
// - VIP: state aircraft by registration, and the callsigns that mean a leader is aboard.
// Exposes window.FlightAircraft = {country, typeName, vip, describe}.
// shortcut: major states' blocks and well-known VIP airframes only, add entries as you spot them.
(function () {
  "use strict";

  // [first, last, country, adjective] (hex address ranges)
  var BLOCKS = [
    [0xa00000, 0xafffff, "UNITED STATES", "US"], [0xc00000, 0xc3ffff, "CANADA", "CANADIAN"], [0x0d0000, 0x0d7fff, "MEXICO", "MEXICAN"],
    [0x400000, 0x43ffff, "UNITED KINGDOM", "UK"], [0x3c0000, 0x3fffff, "GERMANY", "GERMAN"], [0x380000, 0x3bffff, "FRANCE", "FRENCH"],
    [0x300000, 0x33ffff, "ITALY", "ITALIAN"], [0x340000, 0x37ffff, "SPAIN", "SPANISH"], [0x480000, 0x487fff, "NETHERLANDS", "DUTCH"],
    [0x448000, 0x44ffff, "BELGIUM", "BELGIAN"], [0x4b0000, 0x4b7fff, "SWITZERLAND", "SWISS"], [0x440000, 0x447fff, "AUSTRIA", "AUSTRIAN"],
    [0x4a8000, 0x4affff, "SWEDEN", "SWEDISH"], [0x478000, 0x47ffff, "NORWAY", "NORWEGIAN"], [0x458000, 0x45ffff, "DENMARK", "DANISH"],
    [0x460000, 0x467fff, "FINLAND", "FINNISH"], [0x488000, 0x48ffff, "POLAND", "POLISH"], [0x4ca000, 0x4cafff, "IRELAND", "IRISH"],
    [0x490000, 0x497fff, "PORTUGAL", "PORTUGUESE"], [0x468000, 0x46ffff, "GREECE", "GREEK"], [0x4b8000, 0x4bffff, "TURKEY", "TURKISH"],
    [0x498000, 0x49ffff, "CZECHIA", "CZECH"], [0x470000, 0x477fff, "HUNGARY", "HUNGARIAN"], [0x4a0000, 0x4a7fff, "ROMANIA", "ROMANIAN"],
    [0x508000, 0x50ffff, "UKRAINE", "UKRAINIAN"], [0x100000, 0x1fffff, "RUSSIA", "RUSSIAN"], [0x780000, 0x7bffff, "CHINA", "CHINESE"],
    [0x899000, 0x8993ff, "TAIWAN", "TAIWANESE"], [0x840000, 0x87ffff, "JAPAN", "JAPANESE"], [0x718000, 0x71ffff, "SOUTH KOREA", "SOUTH KOREAN"],
    [0x800000, 0x83ffff, "INDIA", "INDIAN"], [0x760000, 0x767fff, "PAKISTAN", "PAKISTANI"], [0x7c0000, 0x7fffff, "AUSTRALIA", "AUSTRALIAN"],
    [0xc80000, 0xc87fff, "NEW ZEALAND", "NZ"], [0x768000, 0x76ffff, "SINGAPORE", "SINGAPORE"], [0x750000, 0x757fff, "MALAYSIA", "MALAYSIAN"],
    [0x758000, 0x75ffff, "PHILIPPINES", "PHILIPPINE"], [0x880000, 0x887fff, "THAILAND", "THAI"], [0x8a0000, 0x8affff, "INDONESIA", "INDONESIAN"],
    [0x738000, 0x73ffff, "ISRAEL", "ISRAELI"], [0x710000, 0x717fff, "SAUDI ARABIA", "SAUDI"], [0x896000, 0x896fff, "UAE", "UAE"],
    [0x06a000, 0x06a3ff, "QATAR", "QATARI"], [0x010000, 0x017fff, "EGYPT", "EGYPTIAN"], [0x008000, 0x00ffff, "SOUTH AFRICA", "SOUTH AFRICAN"],
    [0xe40000, 0xe7ffff, "BRAZIL", "BRAZILIAN"], [0xe00000, 0xe3ffff, "ARGENTINA", "ARGENTINE"], [0xe80000, 0xe80fff, "CHILE", "CHILEAN"]
  ];
  // -> {name, adj} | null
  function country(hex) {
    var n = parseInt(hex, 16);
    if (isNaN(n)) return null;
    for (var i = 0; i < BLOCKS.length; i++) if (n >= BLOCKS[i][0] && n <= BLOCKS[i][1]) return { name: BLOCKS[i][2], adj: BLOCKS[i][3] };
    return null;
  }

  var TYPES = {
    C30J: "C-130J SUPER HERCULES", C130: "C-130 HERCULES", C17: "C-17 GLOBEMASTER III", C5M: "C-5M SUPER GALAXY", C27J: "C-27J SPARTAN",
    A400: "A400M ATLAS", K35R: "KC-135 STRATOTANKER", P8: "P-8 POSEIDON", P3: "P-3 ORION", E3TF: "E-3 SENTRY AWACS", E3CF: "E-3 SENTRY AWACS",
    E6: "E-6 MERCURY", E2: "E-2 HAWKEYE", R135: "RC-135", U2: "U-2 DRAGON LADY", B52: "B-52 STRATOFORTRESS", B1: "B-1 LANCER", B2: "B-2 SPIRIT",
    F16: "F-16 FIGHTING FALCON", F18: "F/A-18 HORNET", F35: "F-35 LIGHTNING II", F22: "F-22 RAPTOR", A10: "A-10 THUNDERBOLT II",
    EUFI: "EUROFIGHTER TYPHOON", RFAL: "RAFALE", H60: "H-60 BLACK HAWK", V22: "V-22 OSPREY", H47: "CH-47 CHINOOK"
  };
  function typeName(t) { return TYPES[t] || t || ""; }

  // Callsigns that say who is aboard (they're only used then).
  var CALLSIGNS = { AF1: ["AIR FORCE ONE", "THE US PRESIDENT IS ABOARD"], AF2: ["AIR FORCE TWO", "THE US VICE PRESIDENT IS ABOARD"],
                    EXEC1F: ["EXECUTIVE ONE FOXTROT", "THE US FIRST FAMILY IS ABOARD"] };
  // State aircraft by registration: [name, what it does]. Who's aboard isn't published.
  var REGS = {
    "82-8000": ["VC-25A", "AIR FORCE ONE WHEN THE PRESIDENT FLIES"], "92-9000": ["VC-25A", "AIR FORCE ONE WHEN THE PRESIDENT FLIES"],
    "98-0001": ["C-32A", "AIR FORCE TWO WHEN THE VICE PRESIDENT FLIES"], "98-0002": ["C-32A", "AIR FORCE TWO WHEN THE VICE PRESIDENT FLIES"],
    "99-0003": ["C-32A", "AIR FORCE TWO WHEN THE VICE PRESIDENT FLIES"], "99-0004": ["C-32A", "AIR FORCE TWO WHEN THE VICE PRESIDENT FLIES"],
    "00-9001": ["C-32A", "AIR FORCE TWO WHEN THE VICE PRESIDENT FLIES"],
    "73-1676": ["E-4B NIGHTWATCH", "THE DOOMSDAY PLANE"], "73-1677": ["E-4B NIGHTWATCH", "THE DOOMSDAY PLANE"],
    "74-0787": ["E-4B NIGHTWATCH", "THE DOOMSDAY PLANE"], "75-0125": ["E-4B NIGHTWATCH", "THE DOOMSDAY PLANE"],
    "ZZ336": ["RAF VOYAGER VESPINA", "UK PRIME MINISTER AND ROYAL TRANSPORT"],
    "10+01": ["LUFTWAFFE A350 KONRAD ADENAUER", "GERMAN CHANCELLOR'S AIRCRAFT"], "10+02": ["LUFTWAFFE A350 THEODOR HEUSS", "GERMAN CHANCELLOR'S AIRCRAFT"],
    "10+03": ["LUFTWAFFE A350 KURT SCHUMACHER", "GERMAN CHANCELLOR'S AIRCRAFT"],
    "F-RARF": ["FRENCH AIR FORCE A330", "FRENCH PRESIDENT'S AIRCRAFT"],
    "80-1111": ["JASDF 777", "JAPANESE AIR FORCE ONE"], "80-1112": ["JASDF 777", "JAPANESE AIR FORCE ONE"],
    "VT-ALV": ["AIR INDIA ONE", "INDIAN PRIME MINISTER AND PRESIDENT"], "VT-ALW": ["AIR INDIA ONE", "INDIAN PRIME MINISTER AND PRESIDENT"],
    "B-2479": ["AIR CHINA 747-8", "CHINESE LEADER'S STATE VISITS"],
    "A36-001": ["RAAF 737 BBJ", "AUSTRALIAN PRIME MINISTER AND VIPS"], "A36-002": ["RAAF 737 BBJ", "AUSTRALIAN PRIME MINISTER AND VIPS"]
  };
  // Registration families: [test, name, what it does].
  var REG_FAMILIES = [
    [/^3300\d\d$/, "RCAF CC-330 HUSKY", "FLIES THE CANADIAN PM ON STATE TRIPS"],
    [/^1500\d$/, "RCAF CC-150 POLARIS", "THE CANADIAN PM'S FORMER AIRCRAFT"],
    [/^1446\d\d$/, "RCAF CC-144 CHALLENGER", "CANADIAN CABINET VIP TRANSPORT"],
    [/^RA-960(1[2-9]|2\d)$/, "IL-96-300PU", "RUSSIAN PRESIDENTIAL FLEET"]
  ];
  // {flight, r} -> {name, who} | null. A SAM callsign is a US government VIP flight.
  function vip(a) {
    var cs = (a.flight || "").trim().toUpperCase(), r = (a.r || "").toUpperCase(), x;
    if (CALLSIGNS[cs]) return { name: CALLSIGNS[cs][0], who: CALLSIGNS[cs][1] };
    if ((x = REGS[r])) return { name: x[0], who: x[1] };
    for (var i = 0; i < REG_FAMILIES.length; i++) if (REG_FAMILIES[i][0].test(r)) return { name: REG_FAMILIES[i][1], who: REG_FAMILIES[i][2] };
    if (/^SAM\d/.test(cs)) return { name: "SPECIAL AIR MISSION", who: "US GOVERNMENT VIP FLIGHT" };
    return null;
  }
  // "US MILITARY" / "CANADA" / "" for a {hex, dbFlags} aircraft.
  function describe(a) {
    var c = country(a.hex || "");
    if (!c) return a.dbFlags & 1 ? "MILITARY" : "";
    return a.dbFlags & 1 ? c.adj + " MILITARY" : c.name;
  }

  var api = { country: country, typeName: typeName, vip: vip, describe: describe };
  if (typeof window !== "undefined") window.FlightAircraft = api;
  if (typeof module !== "undefined") module.exports = api;

  // Node self-check: `node js/aircraft.js`
  if (typeof module !== "undefined" && require.main === module) {
    var assert = require("assert");
    assert.strictEqual(describe({ hex: "ae6c1d", dbFlags: 1 }), "US MILITARY");
    assert.strictEqual(describe({ hex: "c0174f", dbFlags: 1 }), "CANADIAN MILITARY");
    assert.strictEqual(describe({ hex: "c0174f" }), "CANADA");
    assert.strictEqual(describe({ hex: "43c6f1", dbFlags: 1 }), "UK MILITARY");
    assert.strictEqual(describe({ hex: "ffffff", dbFlags: 1 }), "MILITARY");
    assert.strictEqual(typeName("C30J"), "C-130J SUPER HERCULES");
    assert.strictEqual(typeName("B738"), "B738");
    assert.strictEqual(vip({ flight: "AF1     ", r: "92-9000" }).who, "THE US PRESIDENT IS ABOARD", "callsign beats the airframe");
    assert.strictEqual(vip({ flight: "SAM28000", r: "92-9000" }).name, "VC-25A");
    assert.strictEqual(vip({ flight: "CFC4001", r: "330002" }).name, "RCAF CC-330 HUSKY");
    assert.strictEqual(vip({ flight: "SAM456", r: "" }).name, "SPECIAL AIR MISSION");
    assert.strictEqual(vip({ flight: "HRCLS30", r: "170281" }), null);
    console.log("aircraft.js self-check passed");
  }
})();
