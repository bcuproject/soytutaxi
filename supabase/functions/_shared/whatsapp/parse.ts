// Deterministic Spanish/English parsers for booking details typed into WhatsApp.
// These run before (and validate) any AI extraction, so the chat works with or without AI.

import { FLIGHT_RE, normalizeFlight } from "../domain/quote.ts";
import { addDaysLocal, isValidLocalDate } from "../domain/time.ts";
import type { Airport, Direction, Locale, Zone } from "../domain/types.ts";
import { airportFromAliases } from "../domain/airports.ts";

export interface Extracted {
  direction?: Direction;
  airport?: string;
  zoneCode?: string;
  placeText?: string;
  date?: string;
  dateOptions?: string[];      // ambiguous day/month → ask
  time?: string;
  flight?: string;
  passengers?: number;
  largeBags?: number;
  carryOn?: number;
  language?: Locale;
  wantsStaff?: boolean;
  /** City trips (no airport): where to. With a pickup place and no airport, direction becomes "city". */
  dropoffText?: string;
  /** "el vuelo sale a las 10:20": the flight's take-off time, NOT the pickup time (the pickup is earlier). */
  flightDeparts?: string;
  /** "Pasanos a buscar a las 8:15": the pickup time asked for (on arrivals it differs from the landing time). */
  pickupTime?: string;
  /** "para ahora", "lo antes posible", "ya mismo": the first time we can do. */
  asap?: boolean;
  /** Things the driver must know: wheelchair (folding? can move to the seat?), child seat. */
  wheelchair?: { folding?: boolean; transfer?: boolean };
  childSeat?: boolean;
  /** "dos taxis", "cuatro en un auto y tres en el otro". */
  vehicles?: number;
  split?: number[];
}

// ------------------------------------------------------------------------------------------ pickup time
/** "Pasanos a buscar a las 8:15", "buscame 8 y media", "pick us up at 8:15": the time that follows the pickup verb. */
export function parsePickupTime(text: string): string | null {
  const t = strip(text);
  const m = /\b(?:pasa(?:me|nos)? a buscar|pasen a buscar(?:me|nos)?|busca(?:me|nos)|me busques|nos busques|me buscas|nos buscas|retira(?:me|nos)|pick (?:me|us) up)\b/.exec(t);
  if (!m) return bookedCarTime(text);
  const rest = t.slice(m.index + m[0].length).split(/[.?!;]/)[0];
  if (!/\d|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce/.test(rest)) return null;
  return parseTime(rest.startsWith(" a l") || rest.startsWith(" at") ? rest : ` a las ${rest.replace(/^\s*(?:a |at )?/, "")}`) ?? null;
}

/** "Reservame un taxi para mañana a las cuatro de la tarde", "need a cab at 4pm": a time said for the car itself is
 *  the pickup, not the landing (3 Dec: an arrival booked "taxi a las 16" got 16:00 as landing and a 16:30 pickup).
 *  Not when the same sentence talks about the flight or landing ("taxi, aterrizo a las 16" = landing). */
function bookedCarTime(text: string): string | null {
  const plain = String(text ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  for (const sentence of plain.split(/[.?!;¿¡\n]+/)) {
    const m = /\b(?:taxi|tazi|traslado|remis|remise|auto|coche|cab|ride|car|transfer)\b/.exec(sentence);
    if (!m) continue;
    if (/\b(?:aterriz\w*|llega\w*|llego|vuelo|sale|despega\w*|land\w*|arriv\w*|flight)\b/.test(sentence)) return null;
    const rest = sentence.slice(m.index + m[0].length);
    if (!/\ba las?\b|\bat\b|\d/.test(rest)) continue;
    const time = parseTime(rest);
    if (time) return time;
  }
  return null;
}

// ------------------------------------------------------------------------------------------ special requests
const ASAP = /\b(?:(?:para|tazi|taxi|auto|remis|uno|un auto)\s+(?:ahora|aora|ahorita)\b|(?:ahora|aora) mismo|ya mismo|lo antes posible|lo mas pronto posible|cuanto antes|lo antes que se pueda|asap|as soon as possible|right now|right away)/;
const SMALL_NUM: Record<string, number> = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
const numWord = (w: string) => (/^\d{1,2}$/.test(w) ? +w : SMALL_NUM[w] ?? null);

/** Wheelchair, child seat, more than one car and how people split between them; and "as soon as possible". */
export function parseSpecial(text: string): Pick<Extracted, "asap" | "wheelchair" | "childSeat" | "vehicles" | "split"> {
  const t = strip(text), out: Pick<Extracted, "asap" | "wheelchair" | "childSeat" | "vehicles" | "split"> = {};
  if (ASAP.test(t)) out.asap = true;
  if (/silla de ruedas|sillas de ruedas|wheel ?chair/.test(t)) {
    const w: { folding?: boolean; transfer?: boolean } = {};
    if (/no (?:es )?plegable|not fold|doesn'?t fold|no se pliega/.test(t)) w.folding = false;
    else if (/plegable|se pliega|folding|folds/.test(t)) w.folding = true;
    if (/no puede (?:pasar(?:se)?|subir(?:se)?) al asiento|can'?t (?:transfer|move) to|cannot (?:transfer|move) to/.test(t)) w.transfer = false;
    else if (/(?:puede|pueden) (?:pasar(?:se)?|subir(?:se)?) al asiento|transfer to (?:a |the )?seat|move to (?:a |the )?seat/.test(t)) w.transfer = true;
    out.wheelchair = w;
  }
  if (/\bsillita|silla (?:de |para )?(?:bebe|nene|nena|chico|auto|infantil|nino)|butaca|booster|huevito|child ?seat|baby ?seat|car ?seat/.test(t)) out.childSeat = true;
  const v = /\b(\d|dos|tres|cuatro|two|three|four)\s+(?:taxis|tazis|autos|coches|remises|remis|vehiculos|cars|cabs|camionetas|vans)\b/.exec(t);
  if (v && (numWord(v[1]) ?? 0) >= 2) out.vehicles = numWord(v[1])!;
  const sp = /\b(\w+)\s+(?:en|in)\s+(?:un|uno|one|el primer|the first)\s*(?:auto|taxi|car|coche)?\b[^.?!]*?\b(?:y|and)\s+(\w+)\s+(?:en|in)\s+(?:el otro|otro|the other|another)/.exec(t);
  if (sp && numWord(sp[1]) && numWord(sp[2])) { out.split = [numWord(sp[1])!, numWord(sp[2])!]; out.vehicles ??= 2; }
  return out;
}

export const strip = (s: string) =>
  s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();

const MONTHS: Record<string, number> = {
  ene: 1, enero: 1, jan: 1, january: 1, feb: 2, febrero: 2, february: 2, mar: 3, marzo: 3, march: 3,
  abr: 4, abril: 4, apr: 4, april: 4, may: 5, mayo: 5, jun: 6, junio: 6, june: 6, jul: 7, julio: 7, july: 7,
  ago: 8, agosto: 8, aug: 8, august: 8, sep: 9, sept: 9, septiembre: 9, setiembre: 9, september: 9,
  oct: 10, octubre: 10, october: 10, nov: 11, noviembre: 11, november: 11, dic: 12, diciembre: 12, dec: 12, december: 12,
};

const WEEKDAYS: Record<string, number> = {
  domingo: 0, sunday: 0, lunes: 1, monday: 1, martes: 2, tuesday: 2, miercoles: 3, wednesday: 3,
  jueves: 4, jueve: 4, thursday: 4, viernes: 5, vierne: 5, friday: 5, sabado: 6, saturday: 6,
};

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** Year for a day/month with no year: this year, or next year if that date already passed. */
function withYear(today: string, m: number, d: number): string | null {
  const y = Number(today.slice(0, 4));
  const a = iso(y, m, d);
  if (!isValidLocalDate(a)) return null;
  return a >= today ? a : (isValidLocalDate(iso(y + 1, m, d)) ? iso(y + 1, m, d) : null);
}

/** Parse a date. Returns { date } or { options } when day/month order is genuinely ambiguous. */
export function parseDate(text: string, today: string, locale: Locale): { date?: string; options?: string[] } | null {
  const t = strip(text);
  if (/\bpasado manana\b|\bday after tomorrow\b/.test(t)) return { date: addDaysLocal(today, 2) };
  if (/\bmanana\b|\btomorrow\b|\btmrw\b/.test(t)) return { date: addDaysLocal(today, 1) };
  // "oy" and "aora" are how "hoy" / "ahora" often get typed.
  if (/\b(hoy|oy|ahora|aora|ya mismo|today|tonight|now|asap)\b|\besta noche\b/.test(t)) return { date: today };
  // "el viernes", "el sabado", "vierne", "this friday": the next one (a week ahead if it's that day today).
  const wd = /\b(lunes|martes|miercoles|jueves?|viernes?|sabado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.exec(t);
  if (wd) {
    const n = WEEKDAYS[wd[1]];
    const now = new Date(`${today}T12:00:00Z`).getUTCDay();
    return { date: addDaysLocal(today, ((n - now + 7) % 7) || 7) };
  }

  let m = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/.exec(t);
  if (m) {
    const d = iso(+m[1], +m[2], +m[3]);
    return isValidLocalDate(d) ? { date: d } : null;
  }
  // 28 de noviembre / 28 nov / nov 28 / november 28th — scan every candidate, not just the first.
  for (const x of t.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:de\s+)?([a-z]{3,10})\b/g)) {
    if (MONTHS[x[2]]) { const d = withYear(today, MONTHS[x[2]], +x[1]); return d ? { date: d } : null; }
  }
  for (const x of t.matchAll(/\b([a-z]{3,10})\s+(\d{1,2})(?:st|nd|rd|th)?\b/g)) {
    if (MONTHS[x[1]]) { const d = withYear(today, MONTHS[x[1]], +x[2]); return d ? { date: d } : null; }
  }

  // 28/11, 28/11/2026, 11-28 …
  m = /\b(\d{1,2})([/.-])(\d{1,2})(?:[/.-](\d{2,4}))?\b/.exec(t);
  // "12.30" / "9.15" with no year is a clock time, not a date (3 Dec: a landing time "12.30" became 30 December).
  if (m && m[2] === "." && !m[4] && +m[1] <= 23 && m[3].length === 2 && +m[3] <= 59) m = null;
  if (m) {
    m = [m[0], m[1], m[3], m[4]] as unknown as RegExpExecArray;
    const a = +m[1], b = +m[2];
    const year = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null;
    const mk = (mo: number, d: number) => (year ? (isValidLocalDate(iso(year, mo, d)) ? iso(year, mo, d) : null) : withYear(today, mo, d));
    const dayFirst = mk(b, a), monthFirst = mk(a, b);
    if (locale === "en" && dayFirst && monthFirst && dayFirst !== monthFirst) return { options: [dayFirst, monthFirst] };
    const pick = locale === "en" ? monthFirst ?? dayFirst : dayFirst ?? monthFirst;
    return pick ? { date: pick } : null;
  }
  return null;
}

/** Parse a clock time: 14:30, 9.15, 10am, 10 pm, 22hs, 22 h, "a las 9". */
export function parseTime(text: string): string | null {
  const t = clockWords(strip(text));
  let m = /\b([01]?\d|2[0-3])[:.h]([0-5]\d)\s*(am|pm|a\.?m\.?|p\.?m\.?)?\b/.exec(t);
  if (m) return fmt(+m[1], +m[2], m[3]);
  m = /\b(1[0-2]|0?[1-9])\s*(am|pm|a\.m\.|p\.m\.)\b/.exec(t);
  if (m) return fmt(+m[1], 0, m[2]);
  m = /\b([01]?\d|2[0-3])\s*(?:hs|hrs|h|horas)\b/.exec(t);
  if (m) return fmt(+m[1], 0);
  m = /\ba las\s+([01]?\d|2[0-3])\b/.exec(t);
  if (m) return fmt(+m[1], 0);
  m = /^\s*([01]?\d|2[0-3])\s*$/.exec(t);
  if (m) return fmt(+m[1], 0);
  return null;
}

const HOURS: Record<string, number> = { una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, veintiuna: 21, veintiuno: 21, veintidos: 22, veintitres: 23 };
const MINUTES: Record<string, number> = { "y media": 30, "y cuarto": 15, "menos cuarto": -15, "y diez": 10, "y veinte": 20,
  "y cinco": 5, "y quince": 15, "y cuarenta": 40, "y cuarenta y cinco": 45, "menos diez": -10, "menos cinco": -5 };

/** Spoken clock times as digits, as voice notes say them: "a las seis" → "a las 06:00", "a las tres de la tarde" → "a las 15:00",
 *  "a las seis y media" → "a las 06:30", "a las 9 de la noche" → "a las 21:00", "a la una" → "a las 01:00". */
function clockWords(t: string): string {
  const hourWord = Object.keys(HOURS).sort((x, y) => y.length - x.length).join("|");
  const minWord = Object.keys(MINUTES).sort((x, y) => y.length - x.length).join("|");
  const re = new RegExp(`\\ba (?:las|la)\\s+(${hourWord}|\\d{1,2})(?:\\s+(${minWord}))?(?:\\s+(?:hs|horas))?(?:\\s+(?:de la|a la|por la)\\s+(manana|madrugada|tarde|noche))?\\b(?![:.]\\d)`, "g");
  return t.replace(re, (m, h: string, mins: string | undefined, part: string | undefined) => {
    let hh = HOURS[h] ?? Number(h);
    if (!(hh >= 0 && hh <= 23)) return m;
    if (!mins && !part && /^\d+$/.test(h)) return m;           // "a las 9" stays: the old rule reads it
    let mm = mins ? MINUTES[mins] : 0;
    if (part === "tarde" && hh < 12) hh += 12;
    if (part === "noche" && hh < 12 && hh >= 6) hh += 12;
    if (part === "noche" && hh === 12) hh = 0;
    if (mm < 0) { hh = (hh + 23) % 24; mm += 60; }
    return `a las ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  });
}

/** A hotel or a street and number in a free sentence ("…que me lleven hasta el hotel familiar Gorriti. Somos dos…",
 *  "…hasta Honduras 5600 en Palermo"). As the passenger said it, for the map to check; null if there is none. */
/** Words people use to correct themselves: the address after the last one wins ("Córdoba 1200… perdón, Córdoba 1280"). */
const CORRECTION = /\b(?:perd[oó]n|me equivoqu[eé]|en realidad|corrijo|correcci[oó]n|bah|mejor dicho)\b/i;

export function parsePlace(text: string): string | null {
  const parts = text.split(CORRECTION);
  for (let i = parts.length - 1; i > 0; i--) {
    const p = parsePlaceOnce(parts.slice(i).join(" "));
    if (p) return p;
  }
  return parsePlaceOnce(text);
}

function parsePlaceOnce(text: string): string | null {
  const stop = String.raw`(?=\s*(?:[.,;!?]|$|\s(?:en|de|del|para|por|somos|y|con|a las|que|mañana|manana|hoy|el|la|hasta|hacia|desde|al|a)\b))`;
  let m = new RegExp(String.raw`\b((?:hotel|hostel|apart(?:\s*hotel)?|edificio)\s+[\p{L}\d'&-]+(?:\s+[\p{L}\d'&-]+){0,4}?)` + stop, "iu").exec(text);
  if (m) return m[1].replace(/\s+/g, " ").trim().replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase()).slice(0, 120);
  // "hasta Honduras 5600", "hasta la calle Gorriti al 4300", "a la avenida Santa Fe al 3200", "en Av. Callao 1234".
  // After "calle"/"avenida" the name may be lower case (voice transcripts); "al 4300" is how Argentines say the block.
  m = /\b(?:[Hh]asta|[Hh]acia|[Aa]|[Ee]n|[Pp]ara|[Dd]esde|[Pp]or)\s+(?:la\s+|el\s+)?(?:([Aa]v\.?|[Aa]venida|[Cc]alle|[Pp]asaje)\s+([\p{L}.']+(?:\s+[\p{L}.']+){0,3}?)|((?:\p{Lu}[\p{L}.']+)(?:\s+\p{Lu}[\p{L}.']+){0,3}))\s+(?:al\s+|n(?:ro|°|º|umero)?\.?\s*)?(\d{2,5})\b(?![:.]\d|\s*(?:hs|h|horas|am|pm|a\.m|p\.m)\b)/u.exec(text);
  if (m) {
    const kind = (m[1] ?? "").toLowerCase();
    const name = (m[2] ?? m[3]).replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase());
    if (!/^(EZE|AEP|AR|LA|Las|La|El|Ezeiza|Aeroparque)$/i.test(name) && !/^(aeropuerto|vuelo)\b/i.test(name)) {
      return `${kind.startsWith("av") ? "Av. " : ""}${name} ${m[4]}`.trim().slice(0, 120);
    }
  }
  // Typed in lower case on WhatsApp: "salgo de corrientes 1659", "me buscas en san martin 850" (3+ digits, so
  // "somos 4" or "a las 21" never count).
  m = /\b(?:de|del|en|desde|hasta|hacia|por|a)\s+((?:[a-záéíóúñü.']{2,}\s+){0,3}?[a-záéíóúñü.']{3,})\s+(?:al\s+)?(\d{3,5})\b(?![:.]\d|\s*(?:hs|h|horas|am|pm)\b)/iu.exec(text);
  if (m && !/^(las|los|el|la|un|una|vuelo|buelo|aeropuerto|ezeiza|aeroparque|terminal)\b/i.test(m[1])) {
    return `${m[1].replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase())} ${m[2]}`.slice(0, 120);
  }
  return null;
}

function fmt(h: number, min: number, ampm?: string): string | null {
  const ap = ampm?.replace(/\./g, "");
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

// Two-letter words that look like airline codes when followed by a number ("at 6", "a las 9").
const NOT_AIRLINES = new Set(["AT", "TO", "ON", "IN", "BY", "ME", "MY", "US", "WE", "AL", "EL", "DE", "EN", "UN", "SI", "NO", "OR", "AS", "IS", "IT", "OF", "UP", "SO", "AM", "PM", "HS", "YO", "MI", "SE", "LO", "TE", "ES", "ID"]);

// Airlines flying to Buenos Aires, for flight numbers typed without the word "vuelo".
const KNOWN_AIRLINES = new Set(["AR", "LA", "JJ", "FO", "WJ", "JA", "H2", "G3", "AD", "O6", "2Z", "4M", "XL", "LP", "AA", "UA", "DL",
  "IB", "UX", "AF", "KL", "LH", "BA", "AZ", "EK", "QR", "TK", "AM", "AV", "CM", "ZP", "OB", "ET", "LX", "TP", "EY", "DT", "PZ", "Z8", "JR", "5U"]);

/** `asked`: the passenger is answering "what's your flight number?", so spelled letters count without "vuelo". */
export function parseFlight(text: string, asked = false): string | null {
  const up = spokenFlight(text, asked).toUpperCase();
  // Without the word "vuelo"/"flight" (and not answering that question), only a known airline's code counts:
  // "av santa fe 3253" is an address, not flight FE3253.
  const said = asked || /\b(vuelo|buelo|flight|vuelos|flights)\b/.test(strip(text));
  const ok = (code: string) => !NOT_AIRLINES.has(code) && (said || KNOWN_AIRLINES.has(code));
  // Joined form: AR1303, LA4521, G31234, AA997A
  for (const x of up.matchAll(/\b([A-Z][A-Z0-9]|[0-9][A-Z])([A-Z]?)(\d{1,4})([A-Z]?)\b/g)) {
    const f = normalizeFlight(x[0]);
    if (FLIGHT_RE.test(f) && ok(x[1])) return f;
  }
  // Separated form: "AR 1303", "LA-4521", and said in pairs "AR 13 93" (needs ≥ 2 digits to avoid "at 6").
  // More than 4 digits ("AR 131 514") is not a flight: null, so the passenger is asked again (never cut short).
  for (const x of up.matchAll(/\b([A-Z][A-Z0-9]|[0-9][A-Z])[\s-]+(\d{1,4})((?:[\s-]+\d{1,4})*)([A-Z]?)\b/g)) {
    if (!ok(x[1])) continue;
    const digits = x[2] + x[3].replace(/[\s-]/g, "");
    if (digits.length < 2) continue;
    if (digits.length > 4) return null;
    const f = normalizeFlight(x[1] + digits + x[4]);
    if (FLIGHT_RE.test(f)) return f;
  }
  return null;
}

// Airline names people say instead of the code ("Aerolíneas Argentinas trece noventa y tres").
const AIRLINE_NAMES: [RegExp, string][] = [
  [/\baerolineas? argentinas?\b|\baerolineas?\b|\baustral\b/g, "AR"],
  [/\blatam( airlines)?\b|\blan( airlines)?\b/g, "LA"],
  [/\bamerican( airlines)?\b/g, "AA"],
  [/\bunited( airlines)?\b/g, "UA"],
  [/\bdelta( air lines| airlines)?\b/g, "DL"],
  [/\biberia\b/g, "IB"],
  [/\bair europa\b/g, "UX"],
  [/\bair france\b/g, "AF"],
  [/\bklm\b/g, "KL"],
  [/\blufthansa\b/g, "LH"],
  [/\bbritish airways\b/g, "BA"],
  [/\bita airways\b/g, "AZ"],
  [/\bemirates\b/g, "EK"],
  [/\bqatar( airways)?\b/g, "QR"],
  [/\bturkish( airlines)?\b/g, "TK"],
  [/\baeromexico\b/g, "AM"],
  [/\bavianca\b/g, "AV"],
  [/\bcopa( airlines)?\b/g, "CM"],
  [/\bgol( linhas aereas)?\b/g, "G3"],
  [/\bfly ?bondi\b/g, "FO"],
  [/\bjet ?smart\b/g, "WJ"],
  [/\bparanair\b/g, "ZP"],
  [/\bboliviana de aviacion\b/g, "OB"],
];

const NUM: Record<string, number> = {
  cero: 0, uno: 1, un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, veintiuno: 21, veintiun: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26,
  veintisiete: 27, veintiocho: 28, veintinueve: 29, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70,
  ochenta: 80, noventa: 90, cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400, quinientos: 500,
  seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900,
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

const NUM_WORD = `(?:y|and|mil|thousand|hundred|${Object.keys(NUM).sort((x, y) => y.length - x.length).join("|")})`;
const NUM_RUN = new RegExp(`\\b([a-z][a-z0-9]|[0-9][a-z]|vuelo|flight|numero|number)((?:\\s+${NUM_WORD}\\b)+)`, "g");

/** Number words → digits, keeping pairs as said: "trece noventa y tres" → "1393", "mil trescientos noventa y tres" → "1393",
 *  "uno tres nueve tres" → "1393", "cuarenta y cuatro cero dos" → "4402". Groups are joined as digits. */
export function wordsToDigits(words: string[]): string {
  const groups: number[] = [];
  let cur: number | null = null, afterY = false;
  const close = () => { if (cur !== null) groups.push(cur); cur = null; afterY = false; };
  for (const w of words) {
    if (w === "y" || w === "and") { afterY = cur !== null && cur % 10 === 0 && cur % 100 >= 20; continue; }
    if (w === "mil" || w === "thousand") { cur = (cur ?? 1) * 1000; continue; }
    if (w === "hundred") { cur = (cur ?? 1) * 100; continue; }
    const v = NUM[w];
    if (v === undefined) continue;
    const roundHundreds = cur !== null && cur > 0 && cur % 100 === 0;
    if (v >= 100) { if (cur !== null && cur >= 1000 && cur % 1000 === 0) cur += v; else { close(); cur = v; } }
    else if (v >= 20 && v % 10 === 0) { if (roundHundreds) cur! += v; else { close(); cur = v; } }
    else if (v < 10) {
      if (afterY || (cur !== null && cur % 10 === 0 && cur % 100 >= 20 && words.includes("-"))) { cur! += v; afterY = false; }
      else if (roundHundreds) cur! += v;
      else { close(); cur = v; }
    } else { if (roundHundreds) cur! += v; else { close(); cur = v; } }
  }
  close();
  return groups.map(String).join("");
}

/** A spoken flight as a written one: airline names to codes, spelled letters joined ("A R" → "AR"),
 *  number words to digits ("A R trece noventa y tres" → "AR 1393"). Only near "vuelo"/"flight" or a code. */
export function spokenFlight(text: string, asked = false): string {
  let t = strip(text).replace(/(\d)-(\d)/g, "$1 $2");
  for (const [re, code] of AIRLINE_NAMES) t = t.replace(re, ` ${code.toLowerCase()} `);
  // "a. r." / "a r" / "a erre" right before a number (word or digit) → "ar"
  t = t.replace(/\b([a-z])\.?\s+(erre|[a-z])\.?\s+(?=(\d|[a-z]+))/g, (m, a, b, _n, off, all) => {
    const rest = all.slice(off + m.length);
    const first = rest.split(/\s+/)[0];
    if (!/^\d/.test(first) && NUM[first] === undefined && first !== "mil" && first !== "thousand") return m;
    if (!asked && b !== "erre" && !/\b(vuelo|flight|numero|number)\b/.test(all) && !/^\d/.test(first)) return m;
    return `${a}${b === "erre" ? "r" : b} `;
  });
  // Number words after a code or after "vuelo"/"flight": convert the run into digits.
  t = t.replace(NUM_RUN, (m: string, head: string, run: string) => {
    const words: string[] = run.trim().split(/\s+/);
    let n = 0;
    while (n < words.length && (NUM[words[n]] !== undefined || ["y", "and", "mil", "thousand", "hundred"].includes(words[n]))) n++;
    while (n > 0 && ["y", "and"].includes(words[n - 1])) n--;
    if (!words.slice(0, n).some((w) => NUM[w] !== undefined)) return m;
    const digits = wordsToDigits(words.slice(0, n));
    return `${head} ${digits}${n < words.length ? " " + words.slice(n).join(" ") : ""}`;
  });
  // "vuelo 1393" with the airline said earlier ("Aerolíneas ... vuelo 1393") stays as it is: no guessing the airline.
  return t;
}

/** Buenos Aires first (with the usual typos), then the other airports by their configured aliases
 *  ("llego a Bariloche", "El Plumerillo"): "mi vuelo a Bariloche sale de Aeroparque" is still Aeroparque. */
export function parseAirport(text: string, airports?: Airport[]): string | null {
  const t = strip(text);
  if (/\b(eze|ezeiza|ezeisa|ezeyza|esesa|eseiza|ministro pistarini)\b/.test(t)) return "EZE";
  if (/\b(aep|aeroparque|aeroparqe|aeroparke|jorge newbery|newbery)\b/.test(t)) return "AEP";
  return airports ? airportFromAliases(text, airports) : null;
}

export function parseDirection(text: string): Direction | null {
  const t = strip(text);
  // Arrival verbs decide first: "llego a Ezeiza" means FROM the airport even though it contains "a Ezeiza".
  if (/\b(llego|llegamos|llega|aterrizo|aterrizamos|aterriza|arrive|arriving|arrival|landing|land at|i land|we land)\b/.test(t)) return "from_airport";
  if (/\b(al aeropuerto|hacia el aeropuerto|hasta el aeropuerto|a ezeiza|a aeroparque|al aeroparque|para ezeiza|para aeroparque|hasta ezeiza|hasta aeroparque|hacia ezeiza|hacia aeroparque|to the airport|to eze|to aep|to ezeiza|to aeroparque|mi vuelo sale|el vuelo sale|vuelo sale|el buelo sale|sale mi vuelo|sale el vuelo|tomo el vuelo|tengo que tomar un vuelo|my flight leaves|flight leaves|catch (a|my) flight|departure|departing)\b/.test(t)) return "to_airport";
  // "me llevás a Ezeisa", "para el aeroparque": going TO an airport, typos included.
  if (/\b(a|al|para|para el|hasta|hasta el|hacia|hacia el)\s+(ezeiza|ezeisa|ezeyza|eseiza|esesa|aeroparque|aeroparqe|aeroparke|aep|eze)\b/.test(t)
    && !/\b(desde|de)\s+(el\s+)?(ezeiza|ezeisa|aeroparque|aeropuerto)\b/.test(t)) return "to_airport";
  // "Salgo de Corrientes 1659" is just leaving home: only "to the airport" when an airport is mentioned.
  if (/\b(salgo|me voy|voy al|voy a)\b/.test(t) && parseAirport(text) && !/\b(desde|de) (ezeiza|aeroparque|el aeropuerto)\b/.test(t)) return "to_airport";
  if (/\b(desde el aeropuerto|del aeropuerto|desde ezeiza|desde aeroparque|de ezeiza|de aeroparque|from the airport|from eze|from aep|from ezeiza|from aeroparque|llego|aterrizo|aterriza|arrive|arriving|arrival|landing|land at|pick me up at (the )?airport|recoger en)\b/.test(t)) return "from_airport";
  return null;
}

const ZONE_ALIASES: Record<string, string[]> = {
  palermo: ["palermo", "palermo soho", "palermo hollywood", "las canitas"],
  recoleta: ["recoleta", "barrio norte"],
  microcentro: ["microcentro", "retiro", "centro", "downtown", "san nicolas", "city centre", "city center", "obelisco"],
  puerto_madero: ["puerto madero"],
  belgrano: ["belgrano", "nunez", "colegiales"],
  tigre: ["tigre", "nordelta"],
};

export function parseZone(text: string, zones: Zone[]): string | null {
  const t = strip(text);
  const active = zones.filter((z) => z.active);
  // Longest alias first so "puerto madero" beats "madero" style collisions.
  const pairs = active.flatMap((z) => [...(ZONE_ALIASES[z.code] ?? []), strip(z.name)].map((a) => [a, z.code] as const))
    .sort((a, b) => b[0].length - a[0].length);
  // "Retiro en el hotel" / "lo retiro de" is the verb (to pick up), not the Retiro area.
  const text2 = t.replace(/\b(retiro|retiramos|retirame|retirenme)\s+(en|de|del|por|a)\b/g, " ");
  for (const [alias, code] of pairs) if (new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text2)) return code;
  return null;
}

export function parseCount(text: string, kind: "passengers" | "large" | "carry"): number | null {
  const t = strip(text);
  const words: Record<string, number> = { un: 1, una: 1, uno: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5, seis: 6, six: 6, siete: 7, seven: 7, ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10 };
  const num = "(\\d{1,2}|" + Object.keys(words).join("|") + ")";
  const nouns = kind === "passengers" ? "(?:pasajeros?|personas?|people|persons?|pax|adults?|adultos?|passengers?)"
    : kind === "large" ? "(?:valijas?|maletas?|suitcases?|bags?|luggage|equipajes? grandes?)"
    : "(?:(?:equipajes? |bolsos? )?de mano|carry[- ]?ons?|hand luggage|mochilas?|backpacks?)";
  // "2 large bags", "3 big suitcases", "2 checked bags" (2 Dec: read as no suitcases at all).
  const adj = kind === "large" ? "(?:(?:large|big|checked|grandes?)\\s+)?" : "";
  let m = new RegExp(`\\b${num}\\s+${adj}${nouns}\\b`).exec(t);
  if (!m && kind === "passengers") m = new RegExp(`\\b(?:somos|seremos|vamos|viajamos|we are|we're|were|party of|group of)\\s+${num}\\b`).exec(t);
  // "Voy solo", "viajo sola", "solo yo", "just me": one passenger.
  if (!m && kind === "passengers"
      && /\b(?:(?:voy|viajo|vengo|estoy|ando|llego|salgo) (?:solo|sola)|solo yo|sola yo|soy (?:uno|una) sol[oa]|just me|only me|travell?ing alone|i'?m alone|on my own)\b/.test(t)) return 1;
  if (!m) return null;
  const v = /^\d+$/.test(m[1]) ? +m[1] : words[m[1]];
  return v >= 0 && v <= 60 ? v : null;
}

/** Does the message say which day (hoy, mañana, el viernes, 1/12, 3 de diciembre, tomorrow…)? */
export function mentionsDay(text: string): boolean {
  const t = strip(text);
  return /\b(hoy|manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|esta noche|este finde|fin de semana|next week|semana que viene|proxima semana)\b/.test(t)
    || /\b\d{1,2}\s*[/.-]\s*\d{1,2}\b/.test(t)
    || new RegExp(`\\b\\d{1,2}\\s*(de\\s+)?(${Object.keys(MONTHS).join("|")})\\b|\\b(${Object.keys(MONTHS).join("|")})\\s+\\d{1,2}\\b`).test(t);
}

export function detectLanguage(text: string): Locale | null {
  const t = strip(text);
  const en = (t.match(/\b(hi|hello|hey|please|airport|tomorrow|today|from|to the|flight|pick|need|want|book|taxi to|people|bags|thanks|thank you|english)\b/g) ?? []).length;
  const es = (t.match(/\b(hola|buen[oa]s|aeropuerto|manana|hoy|desde|hacia|vuelo|quiero|necesito|reservar|personas|valijas|gracias|por favor|espanol)\b/g) ?? []).length;
  if (en > es) return "en";
  if (es > en) return "es-AR";
  return null;
}

export const wantsStaff = (text: string) =>
  /\b(humano|persona real|hablar con (una )?persona|operador|operadora|agente|hablar con alguien|atencion humana|staff|human|agent|real person|a person|speak to someone|talk to someone)\b/.test(strip(text));
/** Answering "what's your flight number?" with "I don't have it": "no lo tengo", "no sé", "después te lo paso",
 *  "todavía no", "I don't know"… (not a wrong number, so never "not valid"). */
export const noFlight = (text: string) => {
  const p = strip(text).replace(/[!.?¿¡,]/g, " ").replace(/\s+/g, " ").trim();
  return /^(no|nop|nope|no se|ni idea|todavia no|aun no|no todavia|idk|dunno)$/.test(p)
    || /\b(no (lo |la )?tengo|no tengo (el |la )?(numero|nro|vuelo|pasaje|dato)|no (lo |me )?(se|acuerdo|recuerdo|encuentro)|no lo sabemos|no sabemos|(te |se )?(lo |la )?(paso|mando|envio|confirmo) (despues|mas tarde|luego)|despues (te )?(lo )?(paso|mando|envio)|mas tarde|no (lo )?tengo a mano|todavia no (lo )?(tengo|se)|aun no (lo )?(tengo|se)|(do ?n.?t|do not) (have|know|remember)|not sure|no idea|(i.?ll|will) (send|give|tell)( it| you)?( it)? later|later)\b/.test(p);
};
/** Said anywhere in a message ("…somos 3, no tengo el número de vuelo"): the passenger doesn't have the flight
 *  number yet. Narrower than noFlight, which only reads answers to the flight question. */
export const saysNoFlightNumber = (text: string) =>
  /\b(no (tengo|se|sabemos|tenemos|me acuerdo (del?|el))( (el|un|mi))? (numero|nro|n) de vuelo|no tengo (el )?vuelo|sin (el )?(numero|nro) de vuelo|todavia no (tengo|se) (el )?(numero|nro) de vuelo|(do ?n.?t|do not) (have|know) (the|my|our) flight( number)?|no flight number|without (a|the) flight number)\b/
    .test(strip(text).replace(/[!.?¿¡,°º]/g, " ").replace(/\s+/g, " "));
export const wantsMenu = (text: string) => /^(menu|menú|hola|hi|hello|hey|buenas|buen dia|buenos dias|buenas tardes|buenas noches|inicio|start|empezar)[!. ]*$/.test(strip(text));
export const wantsCancel = (text: string) => /^(cancelar|cancel|salir|exit|reset|empezar de nuevo|start over)[!. ]*$/.test(strip(text));
/** "quiero hacer una reserva", "reservar", "I need a taxi", "book a transfer"… (a new trip, not an existing one). */
export const wantsBooking = (text: string) => {
  const p = strip(text);
  if (/\b(mi reserva|mis reservas|my booking|cancel)/.test(p)) return false;
  return /\b(reserv\w*|book\w*|taxi|remis\w*|traslado\w*|transfer\w*|viaje|un auto|un coche|ride|cab)\b/.test(p);
};

export const wantsStatus = (text: string) => /\b(mi reserva|estado|status|my booking|check booking|consultar)\b/.test(strip(text));

// ------------------------------------------------------------------------------------------ city trips
/** Words that introduce where the passenger is going ("hasta", "llevame a", "y voy a"…), typos included. */
const TO_WORDS = String.raw`(?:hasta|asta|hacia|llevame|llebame|llevarme|me llevas|me llebas|me llevás|llevanos|vamos|voy|vamos al|voy al|destino)`;
const FROM_WORDS = String.raw`(?:desde|dsd|de|del|buscame|buscanos|pasame a buscar|retirame|me buscas|me buscás|salgo|salimos|retiro)`;

/** A place said without a house number ("Plaza Italia", "el Obelisco", "la terminal de micros de Retiro"). */
function namedPlace(seg: string): string | null {
  const m = /^\s*(?:a|al|en|por|de|del|el|la|los|las|a la|al restaurante|en el|en la|por el|por la)?\s*([^.,;!?¿]+)/iu.exec(seg);
  if (!m) return null;
  let p = m[1].replace(/\s+(?:y|para|somos|con|a las|el (?:lunes|martes|miercoles|miércoles|jueves|viernes|sabado|sábado|domingo)|mañana|manana|hoy|que|porque)\b.*$/iu, "").trim();
  p = p.replace(/^(?:el|la|los|las)\s+/i, "").trim();
  if (p.length < 3 || p.length > 80 || /^(aeropuerto|ezeiza|aeroparque|vuelo|hotel)$/i.test(p)) return null;
  return p.replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase()).replace(/ (En|De|Del|La|Las|Los|El|Y)(?= )/g, (w) => w.toLowerCase());
}

/**
 * Pickup and drop-off of a trip with no airport ("desde Av. Córdoba 1280 hasta el Teatro Colón", "de cabildo 2200
 * asta plaza serrano"). Corrections win: the part after "perdón, me equivoqué…" is read first. Null if it isn't
 * a two-place trip or an airport is mentioned.
 */
import { areaOnly } from "../geo/areas.ts";
export { areaOnly };

export function parseCityTrip(text: string): { from: string; to: string } | null {
  if (parseAirport(text) || /\baeropuerto\b/i.test(strip(text))) return null;
  // "Vamos de Gorriti 4300 a Recoleta", "de Plaza Italia al Obelisco": the last such pair in the message wins.
  const plain = text.split(CORRECTION).at(-1)!;
  // A bare "de … a …" only counts with a house number in the start ("silla de ruedas … pasar al asiento" isn't a trip);
  // "desde …" or a going verb ("vamos de", "salgo de") is enough on its own. The first such pair is the trip.
  for (const m of plain.matchAll(/(?:^|[\s,.;:¿¡])((?:vamos|voy|ir|salgo|salimos|quiero ir|vengo|venimos) )?(de|desde|del)\s+([^.,;!?¿]+?)\s+(?:a|al|hasta|hacia)\s+(?!las?\b|eso\b|ese\b|esa\b|partir\b|que\b)([^.;!?¿]+)/gi)) {
    const fromSeg = m[3].trim(), toSeg = m[4];
    if (!m[1] && m[2].toLowerCase() !== "desde" && !/\d/.test(fromSeg) && !areaOnly(fromSeg)) continue;
    const from = parsePlaceOnce(` en ${fromSeg}`) ?? (/\d/.test(fromSeg) ? null : namedPlace(fromSeg));
    const to = parsePlaceOnce(` a ${toSeg}`) ?? namedPlace(toSeg);
    if (from && to && strip(from) !== strip(to) && !/^(manana|hoy|las?|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/.test(strip(from))) return { from, to };
  }
  const parts = text.split(CORRECTION);
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i];
    const m = new RegExp(String.raw`\b${TO_WORDS}\s+(?:a\s+|al\s+|hasta\s+)?`, "iu").exec(seg);
    if (!m) continue;
    // The destination is what follows "hasta…" in this part; a later correction is read on its own below.
    const before = seg.slice(0, m.index), after = seg.slice(m.index + m[0].length);
    const to = parsePlaceOnce(` a ${after}`) ?? namedPlace(after);
    let from = parsePlaceOnce(before);
    if (!from) {
      const f = new RegExp(String.raw`\b${FROM_WORDS}\s+(?:en\s+|por\s+)?`, "iu").exec(before);
      if (f) from = parsePlaceOnce(before.slice(f.index)) ?? namedPlace(before.slice(f.index + f[0].length));
    }
    // A later correction that only gives a new pickup ("…perdón: buscame en Córdoba 1280") replaces it.
    for (let j = parts.length - 1; j > i && to; j--) {
      const p = parsePlaceOnce(parts[j]);
      if (p && strip(p) !== strip(to)) { from = p; break; }
    }
    if (to && from && strip(to) !== strip(from)) return { from, to };
    if (to && i > 0) {
      // "…perdón: buscame en Córdoba 1280 y llevame al Teatro Colón": the pickup may be before the correction.
      const earlier = parseCityTrip(parts.slice(0, i).join(" "));
      if (earlier) return { from: from ?? earlier.from, to };
    }
  }
  return null;
}

/** Everything that can be read from one message without AI. */
export function extractAll(text: string, zones: Zone[], today: string, locale: Locale, airports?: Airport[]): Extracted {
  const e: Extracted = {};
  const dir = parseDirection(text); if (dir) e.direction = dir;
  const ap = parseAirport(text, airports); if (ap) e.airport = ap;
  const z = parseZone(text, zones); if (z) e.zoneCode = z;
  const d = parseDate(text, today, locale);
  if (d?.date) e.date = d.date; else if (d?.options) e.dateOptions = d.options;
  // Only read a time if the message is clearly not a date-only answer like "28/11".
  // "El vuelo sale a las 10:20" / "my flight leaves at 10:20" is take-off, not the pickup: read it apart, and the
  // pickup time only from the rest ("a las seis y media … y el vuelo sale a las diez" → pickup 06:30, take-off 10:00).
  const noDates = text.replace(/\b\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b/g, " ");
  const dep = /\b(?:(?:mi|el|my|the)\s+)?(?:vuelo|buelo|flight)\s+(?:sale|despega|parte|leaves|departs|takes off)\b[^.;!?]*|\b(?:sale|despega)\s+(?:mi|el)\s+(?:vuelo|buelo)\b[^.;!?]*/i.exec(noDates);
  if (dep) {
    const d = parseTime(dep[0]);
    if (d) e.flightDeparts = d;
  }
  const tm = parseTime(dep ? noDates.replace(dep[0], " ") : noDates);
  if (tm && !/^\s*\d{1,2}\s*$/.test(text)) e.time = tm;
  const f = parseFlight(text); if (f) e.flight = f;
  const place = parsePlace(text); if (place) e.placeText = place;
  // Two places and no airport: a city trip (pickup → drop-off).
  if (!e.direction && !e.airport) {
    const trip = parseCityTrip(text);
    if (trip) { e.direction = "city"; e.placeText = trip.from; e.dropoffText = trip.to; delete e.zoneCode; }
  }
  const p = parseCount(text, "passengers"); if (p !== null) e.passengers = p;
  const l = parseCount(text, "large"); if (l !== null) e.largeBags = l;
  const c = parseCount(text, "carry"); if (c !== null) e.carryOn = c;
  // "sin valijas", "sin equipaje", "no luggage": zero (only when no number was given).
  const st = strip(text);
  const NEG = "(?:sin|no (?:llevo|llevamos|tengo|tenemos|traigo|traemos|hay|vamos con|voy con))";
  const noLuggage = new RegExp(`\\b(?:${NEG} (?:nada de )?equipajes?|no (?:luggage|bags)|without (?:luggage|bags)|no (?:llevamos|llevo|tenemos|tengo) nada)\\b`).test(st);
  if (e.largeBags === undefined && (noLuggage || new RegExp(`\\b${NEG} (?:valijas?|maletas?|valija grande)\\b`).test(st))) e.largeBags = 0;
  if (e.carryOn === undefined && (noLuggage || new RegExp(`\\b(?:${NEG}|ni) (?:bolsos?|bolsitos?|mochilas?|equipaje de mano)\\b`).test(st))) e.carryOn = 0;
  // Only one kind of luggage said ("voy sola con una mochila", "dos valijas grandes"): none of the other kind.
  if (e.carryOn !== undefined && e.largeBags === undefined && e.carryOn > 0) e.largeBags = 0;
  if (e.largeBags !== undefined && e.carryOn === undefined && e.largeBags > 0) e.carryOn = 0;
  const lang = detectLanguage(text); if (lang) e.language = lang;
  if (wantsStaff(text)) e.wantsStaff = true;
  Object.assign(e, parseSpecial(text));
  const pt = parsePickupTime(text); if (pt) e.pickupTime = pt;
  return e;
}
