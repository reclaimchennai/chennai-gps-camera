/**
 * The address line, on the road the photo was taken on.
 *
 * Android's geocoder answers with the nearest buildings Google has
 * addresses for, and a corner building's address is on the cross
 * street. Printed as given, photos a few metres apart on one road named
 * different streets: in Perambur, four photos on Sundara Perumal Koil
 * Street came out as "81/4, Chidambaram St" (twice), "67/28, Chidambaram
 * St" and "No.31, 2, SRP Koil St N"; one on Madhavaram High Road as
 * "2-143, Perambur", no street at all.
 *
 * The road comes from the street pack (OpenStreetMap's road lines, see
 * roads.ts). Google's own answer is kept whenever it is on that road, or
 * the point is not clearly on a mapped road. Otherwise the road is named
 * and the other building's number and street are left out: a house
 * number belongs to its own street.
 *
 * v1.49.2 chose between Google's answers by a vote, which a corner with
 * two side-street buildings outvoted; the road line does not depend on
 * which buildings Google happens to list.
 */
import type { RoadHere } from "./roads";

/** One answer from the phone's geocoder. */
export interface GeoAnswer {
  line: string;
  thoroughfare?: string;
  /** the building's own name or number, and its area */
  feature?: string;
  premises?: string;
  subThoroughfare?: string;
  subLocality?: string;
  locality?: string;
  lat?: number;
  lng?: number;
}

/** "W5X9+7C4", "35FR+Q97": a grid code, not a place name */
const PLUS_CODE = /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3}$/i;

/**
 * Close enough to a road's centreline to be on it, for a road whose pack
 * has no class (roads.ts REACH_M widens it for main roads). Tight on
 * purpose: a person in a lane OpenStreetMap does not have can still be
 * near a mapped road, and there Google's answer is the better one. Past
 * this the card keeps Google's answer, as before.
 */
export const ON_ROAD_M = 10;
const reach = (r: RoadHere) => r.reach ?? ON_ROAD_M;
/** Two roads this close in distance are a junction: either may be meant. */
const JUNCTION_M = 4;
/** Google's answers further than this are not on the spot at all. */
const ANSWER_M = 40;
/**
 * Past its reach, a road is still the one the photo was taken on if
 * Google lists a building on it and its nearest building is on no
 * street (or a cross street): GPS puts a person on a 6 m street 10-15 m
 * from its centreline as often as not.
 */
export const ROAD_NEAR_M = 20;
/**
 * Nearer than this to a mapped road, the photo is on it, whatever street
 * Google's nearest building is on: lanes OpenStreetMap leaves unnamed are
 * further from a road's centreline than this.
 */
export const LANE_M = 8;
/** How far roadsNear() should look: Google's streets are placed on the
 *  map out to here. */
export const NEAR_LOOK_M = 60;

const WORDS: Record<string, string> = {
  st: "street", str: "street", rd: "road", ln: "lane", ave: "avenue", av: "avenue",
  hwy: "highway", hr: "high road", extn: "extension", ext: "extension",
  expy: "expressway", expwy: "expressway", blvd: "boulevard",
  // "Road No. 5" / "Road 5", "Street Number 202" / "Street 202"
  no: "", number: "",
  // "South Dr" is South Drive, "Dr RG Thadani Marg" is Doctor: one word
  // for both, as Google uses "Dr" for either
  dr: "dr", drive: "dr", doctor: "dr",
  main: "main", cross: "cross",
  kovil: "koil", koyil: "koil", salai: "salai", nagar: "nagar",
  "1st": "first", "2nd": "second", "3rd": "third", "4th": "fourth", "5th": "fifth",
};

/** A letter for a direction ("SRP Koil St N", "W Coovam River Rd",
 *  "Sriram Nagar S St"), but not beside another letter: "S N Ghosh
 *  Avenue" and "N S C Bose Road" are initials. */
const DIRECTION: Record<string, string> = { n: "north", s: "south", e: "east", w: "west" };
const direction = (words: string[], i: number) =>
  words.length > 1 && (words[i - 1]?.length ?? 2) > 1 && (words[i + 1]?.length ?? 2) > 1;

/** "SRP Koil St N." → "srp koil street north"; "State Highway 55" → "sh 55" */
export function normStreet(s: string): string {
  const words = s
    .toLowerCase()
    .replace(/\bstate highway\b/g, "sh")
    .replace(/\bnational highway\b/g, "nh")
    .replace(/[.,()'’-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  return words
    .map((w, i) => (direction(words, i) && DIRECTION[w]) || (WORDS[w] ?? w))
    .filter(Boolean)
    .join(" ")
    .trim();
}

const GENERIC = new Set([
  "street", "road", "lane", "avenue", "main", "cross", "high", "salai", "nagar",
  "north", "south", "east", "west", "new", "old", "extension", "colony",
  // "Sector 12 Road", "4th Block", "Phase 2": the same in every
  // neighbourhood of Hyderabad, Delhi or Bengaluru
  "sector", "block", "phase", "stage",
  // lane, street and road in Hindi, Marathi and Bengali: "Gali No. 11"
  // is in every colony of Delhi
  "gali", "galli", "marg", "sarani",
]);

/** consonants only, doubled letters once: "abbusali" / "abusali" */
const skeleton = (s: string) => s.replace(/[aeiouy\s]/g, "").replace(/(.)\1+/g, "$1");

/** At most one letter added, dropped or changed between a and b. */
function oneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** A name, prepared once for comparing (names repeat: the street pack's
 *  8,500 are compared against Google's street on every lookup). */
interface Forms {
  x: string;
  squashed: string;
  words: string[];
  skel: string;
  /** "road" for salai/road, qualifiers ("main", "mudali", "ext…") dropped */
  rx: string;
  rWords: string[];
  kind: string;
  kskel: string;
  digits: boolean;
  allGeneric: boolean;
}
const formsCache = new Map<string, Forms | null>();
function forms(s: string): Forms | null {
  let f = formsCache.get(s);
  if (f !== undefined) return f;
  const x = normStreet(s);
  if (!x) {
    f = null;
  } else {
    // "Pothur Main Rd" / "Pothur Road", "Thambiah Road Ext", "Elaya St" /
    // "Elaya Mudali Street", and "Salai" for "Road"
    // Sarani (Kolkata) and Marg (Delhi, Mumbai) are Road too, and Google
    // adds "Road" after them: "Kavi Bharati Sarani Rd"
    const rx = x
      .replace(/ (?:(?:salai|sarani|marg)(?: road)?|road)$/, " road")
      .replace(/\b(?:main|extension|mudali|mudaliar|chetty|chettiar|pillai|naicken|naidu) /g, "")
      .replace(/ extension$/, "");
    const rWords = rx.split(" ");
    f = {
      x,
      squashed: x.replace(/\s/g, ""),
      words: x.split(" "),
      skel: skeleton(x),
      rx,
      rWords,
      kind: rWords[rWords.length - 1],
      kskel: skeleton(rx),
      digits: /\d/.test(x),
      allGeneric: rWords.every((w) => GENERIC.has(w)),
    };
  }
  if (formsCache.size > 20_000) formsCache.clear();
  formsCache.set(s, f);
  return f;
}

/** Do two names mean one street? ("4th St" / "Mohanapuri 4th Street") */
export function sameStreet(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const fa = forms(a);
  const fb = forms(b);
  if (!fa || !fb) return false;
  if (fa.x === fb.x) return true;
  // spacing and dots: "B B Rd" / "BB Road", "V. O. C. Street" / "VOC St"
  if (fa.squashed === fb.squashed) return true;
  // one is the other with a locality in front ("fourth street" /
  // "mohanapuri fourth street") — but not a bare "main road", which ends
  // every main road in the city
  const [short, long] = fa.x.length <= fb.x.length ? [fa, fb] : [fb, fa];
  if (short.words.length >= 2 && short.words.some((w) => !GENERIC.has(w)) && long.x.endsWith(` ${short.x}`)) return true;
  // spelling: "Thiruvalluvar" / "Tiruvalluvar" — long names only
  if (fa.skel.length >= 5 && fa.skel === fb.skel) return true;
  // the same name with "Salai" for "Road" ("Pasumpon Muthuramalinga
  // Thevar Rd" / "… Thevar Salai"), without qualifiers, by initials, or
  // a letter apart as transliterations are ("Subramaniyan" /
  // "Subramaniyam", "Kamaraj" / "Kamarajar") — one kind of road, and no
  // numbers: "11th Street" and "12th Street" are a letter apart
  if (fa.kind !== fb.kind || fa.digits || fb.digits) return false;
  // what is left must still name something: "East Main Road" is not "East Road"
  if (fa.allGeneric || fb.allGeneric) return false;
  if (fa.rx === fb.rx) return true;
  // initials: "GNT Rd" / "Grand Northern Trunk Road", "DC Dey Rd" /
  // "Debendra Chandra Dey Road"
  const initials = (s: Forms, l: Forms) => {
    const sw = s.rWords.slice(0, -1);
    const lw = l.rWords.slice(0, -1);
    const n = sw[0]?.length ?? 0;
    return (
      n >= 2 &&
      lw.length === n + sw.length - 1 &&
      lw.slice(0, n).every((w, i) => w[0] === sw[0][i]) &&
      lw.slice(n).join(" ") === sw.slice(1).join(" ")
    );
  };
  if (initials(fa, fb) || initials(fb, fa)) return true;
  if (fa.kskel === fb.kskel && fa.kskel.length >= 5) return true;
  return fa.kskel.length >= 6 && fb.kskel.length >= 6 && oneEdit(fa.kskel, fb.kskel);
}

function metres(lat: number, lng: number, a: GeoAnswer): number {
  if (a.lat == null || a.lng == null) return Infinity;
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180);
  return Math.hypot((a.lng - lng) * kx, (a.lat - lat) * 110_574);
}

/** "81/4", "No.31", "2", "Plot No-63", "2-143", "#12" */
const NUMBERISH = /^(?:(?:no|plot|door|flat|house|h)\.?\s*(?:no)?\.?\s*[-:]?\s*)?#?\s*[0-9][0-9a-z/\-.\s]*$/i;

/**
 * Google's line with the building's own number and street taken off the
 * front, leaving the area, city, state and PIN.
 */
export function afterStreet(a: GeoAnswer, keepStreet = false): string[] {
  const segs = a.line.split(/,\s*/).map((s) => s.trim()).filter(Boolean);
  if (a.thoroughfare) {
    const i = segs.findIndex((s) => sameStreet(s, a.thoroughfare));
    if (i >= 0) return segs.slice(keepStreet ? i : i + 1);
  }
  // no street (or not found): drop the building's own number, name and
  // grid code up to the first area — they belong to the building, not to
  // the road the card names instead ("LIC Colony Main Road, Mahalakshmi
  // Apartment Block-A, 4/1-28, …")
  const area = new Set([a.subLocality, a.locality].filter(Boolean));
  const own = new Set([a.feature, a.premises, a.subThoroughfare].filter((v) => v && !area.has(v)));
  let i = 0;
  while (i < segs.length && (NUMBERISH.test(segs[i]) || PLUS_CODE.test(segs[i]) || own.has(segs[i]))) i++;
  return segs.slice(i);
}

// numbers, ordinals, single letters, and highway prefixes ("SH 206" is
// a route number, mapped on many stretches under other names)
const ORDINAL = /^(?:\d+[a-z]?|\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|[a-z]|sh|nh|mdr)$/;

/** A name only one street nearby would have: not "5th Street" or "Main Road". */
export function distinctive(street: string): boolean {
  return normStreet(street)
    .split(" ")
    .some((w) => !GENERIC.has(w) && !ORDINAL.test(w));
}

/** A name that is only what the road is, not which: "Flyover", "Main Road". */
const BARE = new Set(["flyover", "service", "bridge", "underpass", "subway", "bypass", "elevated", "corridor"]);
const bare = (name: string) => {
  const w = normStreet(name).split(" ");
  return !/\d/.test(name) && w.every((x) => GENERIC.has(x) || BARE.has(x));
};

/** "new enclave road", as some mappers type it, reads "New Enclave Road" */
const titled = (name: string) =>
  /[A-Z]/.test(name) || !/[a-z]/.test(name) ? name : name.replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** Is `t` a name `r` goes by: its own, the card language's, or another? */
function isRoad(t: string | undefined, r: RoadHere): boolean {
  return [r.name, r.localName, ...(r.aliases ?? [])].some((n) => !!n && sameStreet(t, n));
}

export interface StreetChoice {
  line: string;
  why: string;
}

/**
 * The line for the card, or null to keep Google's first answer as given.
 * `roads` is roadsNear()'s answer, nearest first, out to NEAR_LOOK_M.
 *
 * Google names the streets; the road map only says which of Google's
 * answers is on the road the photo was taken on. Measured against
 * Google's own answers at 480 points across Chennai (scripts/
 * check-address.mjs keeps a sample): Google's first answer named the
 * road the point was on only 22% of the time — it is the nearest
 * building, often with no street at all — but one of its five answers
 * usually is on that road. OpenStreetMap leaves most lanes unnamed and
 * gives some main roads route names ("Chennai - Ennore Road" for
 * Thiruvottiyur High Road), so its own name is the last resort.
 *
 *  1. Google's first answer is on the road (or, at a junction, on either
 *     road): it stands.
 *  2. On a mapped road (its reach, by class), or within ROAD_NEAR_M of a
 *     small street Google confirms: a building Google lists on that road
 *     within ANSWER_M is printed as Google gives it.
 *  3. Google's nearest building names a street the map has nowhere near:
 *     most often the unnamed lane the photo is in. Google's answer stands
 *     — unless the map has a street of that (distinctive) name further
 *     off (`mappedElsewhere`): then Google's building is filed under a
 *     street that is not here at all, as "140, Perambur Paper Mills Rd"
 *     was on BB Road, 1.1 km from Paper Mills Road.
 *  4. On a mapped road, and Google's nearest building is on no street or
 *     on a mapped cross street further off: the road's name, with
 *     Google's area, city and PIN.
 */
export function onTheRoad(
  answers: GeoAnswer[],
  roads: RoadHere[],
  lat: number,
  lng: number,
  lang: string,
  /** is a road called `street` mapped some way off, never meeting the
   *  road called `road`? */
  mappedElsewhere?: (street: string, road: string) => boolean
): StreetChoice | null {
  const first = answers[0];
  if (!first) return null;
  const road = roads[0];
  if (!road || road.meters > Math.max(ROAD_NEAR_M, reach(road))) return null;
  // the answer's street field, or any part of its line: answers without
  // the field still name their street in the line ("46, Brindavan Nagar
  // Main Rd, …")
  const matches = (a: GeoAnswer, r: RoadHere) => {
    const said = [a.thoroughfare, ...a.line.split(/,\s*/)];
    return said.some((t) => isRoad(t, r));
  };
  const within = road.meters <= reach(road);

  // at a junction either road may be the one meant; Google's answer on
  // either stands
  const close = roads.filter(
    (r) => r.meters - road.meters <= JUNCTION_M && r.meters <= Math.max(reach(r), road.meters)
  );
  if (close.some((r) => matches(first, r))) return null;

  // the street Google's nearest building is on, and where the map has it
  // (a "nearest" building further off than ANSWER_M says nothing about
  // the street here: 200 m off, on a highway, at Adityaram Palace Road)
  const s1 = metres(lat, lng, first) <= ANSWER_M || first.lat == null ? first.thoroughfare : undefined;
  const s1Road = s1 ? roads.find((r) => isRoad(s1, r)) : undefined;
  // a street of that name, but somewhere else: Google's building is
  // filed under a street that is not here
  const elsewhere = !!s1 && !s1Road && distinctive(s1) && !!mappedElsewhere?.(s1, road.name);
  // a cross street the map has further off than this road (a corner
  // plot), or one that isn't here at all
  const crossStreet = (!!s1Road && s1Road.meters > road.meters + JUNCTION_M) || elsewhere;

  // a building Google listed on this road, in Google's order
  const on = answers.find((a) => a !== first && metres(lat, lng, a) <= ANSWER_M && matches(a, road));
  if (on && (within || !s1 || crossStreet)) {
    return {
      line: on.line,
      why: `on ${road.name} (${road.meters.toFixed(0)} m); Google's nearest building was on ${s1 ?? "no named street"}, its ${on.thoroughfare ?? road.name} address used`,
    };
  }
  if (!within) return null;
  // a street the map doesn't have near here: the lane the photo is in,
  // unless the photo is plainly on the mapped road
  if (s1 && !s1Road && !elsewhere && road.meters > LANE_M) return null;
  // the road's name in the card's language, or nothing to offer: an
  // English road name in a Tamil address reads as a mistake
  const name = lang === "en" ? road.name : road.localName;
  if (!name) return null;
  // a road mapped only as "Flyover" or "Service Road": which one is the
  // street Google gave ("Service Road, NH 16"), so that stays
  const rest = afterStreet(first, bare(road.name));
  return {
    line: [titled(name), ...rest].join(", "),
    why: `on ${road.name} (${road.meters.toFixed(0)} m); Google listed no building on it, so its nearest (${s1 ?? first.line.split(",")[0]}) gives only the area`,
  };
}
