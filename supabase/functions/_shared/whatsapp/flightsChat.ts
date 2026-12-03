// Flights on WhatsApp (2 Dec): three things a passenger can do in the chat.
//  1. Find their flight while booking an arrival ("🔎 Buscar mi vuelo": from which city → the arrivals that day).
//  2. Check any flight's status ("¿llegó el AR1303?", "is LA8050 delayed?").
//  3. Search and book an airline ticket — SIMULATED (DEMO): no ticketing partner yet; nothing is charged or issued.
//     After the "ticket", the passenger is offered the transfer to or from the airport, pre-filled.
// Live data where our flight provider has it; otherwise simulated and always labelled so (see flights/search.ts).

import type { Locale, OperatorConfig } from "../domain/types.ts";
import { offeredAirports } from "../domain/airports.ts";
import { formatMoney } from "../domain/fare.ts";
import {
  arrivalsOn, buenosAiresFor, cityByIata, cityName, citiesIn, demoPnr, localParts, routeIn, simulatedOffers, tzOf,
  type City, type RouteFlight, type StatusInfo, type TicketOffer,
} from "../flights/search.ts";
import type { Outbound } from "./meta.ts";
import { detectLanguage, parseCount, parseDate, parseFlight, strip } from "./parse.ts";

export interface FlightDeps {
  /** Live flights on a route (provider); absent or failing → simulated timetable. */
  route?(dep: string, arr: string): Promise<RouteFlight[]>;
  /** Status of a flight on a local date; null when not found. */
  status?(flight: string, date: string): Promise<StatusInfo | null>;
  /** Records a DEMO ticket order (no ticket is issued); returns its booking code. */
  order?(o: TicketOrder): Promise<{ pnr: string }>;
}

export interface TicketOrder {
  phone: string; name: string; passengers: number; offer: TicketOffer; from: string; to: string; totalMinor: number; currency: string;
}

/** What the flight features keep in the conversation draft. */
export interface FlightDraft {
  /** Find my flight: the arrivals offered (compact). */
  fs?: { n: string; a: string; d: string; r: string; sim?: boolean }[];
  /** Ticket search (demo). */
  tk?: { from?: string; to?: string; date?: string; pax?: number; offers?: TicketOffer[]; pick?: number; name?: string; done?: boolean };
}

export interface FlightCtx {
  step: string;
  draft: FlightDraft & { direction?: string; airport?: string; date?: string; time?: string; flight?: string; flightPending?: boolean;
    flightDeparts?: string; quoteId?: string; quoteExpiresAt?: string; options?: unknown };
  locale: Locale;
  replies: Outbound[];
  text: string;
  id: string;
  today: string;
  cfg: OperatorConfig;
  flights?: FlightDeps;
  profileName?: string | null;
  phone: string;
  next(): Promise<void> | void;
  resetDraft(): void;
}

// "¿Llegó el AR1303?", "estado del vuelo LA8050", "is AA997 delayed?" — but not "llego a Ezeiza mañana en el AR1303" (a booking).
const STATUS_WORDS = /\b(estado|status|como viene|demorad\w*|atrasad\w*|retrasad\w*|a horario|en horario|on time|delayed|late|cancelad\w*|cancel+ed|ya (llego|aterrizo|salio|despego)|(llego|aterrizo|salio|despego|llega|sale) (ya|el (vuelo )?[a-z0-9]{2} ?\d)|did \S+ (land|arrive|leave)|has \S+ (landed|arrived|left)|is \S+ (landed|late))\b/;
const BOOKING_HINT = /\b(voy|vamos|somos|valijas?|bags?|suitcases?|hotel|reserv\w*|traslado|taxi|remis\w*|going to|pick ?up|book\w*|personas|people|passengers?|a ezeiza|a aeroparque|al aeropuerto|to the airport|busca(me|nos)?)\b/;
// Tickets: "pasaje a Madrid", "quiero comprar un vuelo", "flights to Rome". "Vuelo(s) a <ciudad>" only counts with a city we
// know and no transfer words ("llego en el vuelo a las 10 a Ezeiza" is a transfer booking).
const TICKET_WORDS = /\b(pasajes?|boletos? de avion|tickets? de avion|plane tickets?|flight tickets?|comprar (un )?vuelo|sacar (un )?vuelo|reservar (un )?vuelo|book a flight|buy a flight|cotizar (un )?vuelo|flights? to)\b/;
const TICKET_WEAK = /\b(vuelos? (baratos? )?(a|para|hacia)|volar (a|para|hacia)|fly to)\b/;
const TRANSFER_WORDS = /\b(traslado|taxi|remis\w*|transfer|chofer|driver|llego|llegamos|aterrizo|aterrizamos|land|landing|voy a|vamos a|pick ?up|a las \d)/;
const SEARCH_WORDS = /\b(busca\w*|buscame|search|find|look ?up|no se (cual|el numero)|no recuerdo el numero|vengo de|vengo desde|viene de|from)\b/;
const BOOKING_STEPS = ["direction", "airport", "zone", "address", "dropoff", "pick", "date", "date_pick", "time", "flight", "passengers", "bags",
  "carry", "review", "change", "vehicle", "name", "payment", "amend"];

function L(c: FlightCtx, es: string, en: string) { return c.locale === "en" ? en : es; }
const lang = (c: FlightCtx) => (c.locale === "en" ? "en" : "es") as "es" | "en";
const day = (c: FlightCtx, date: string) => new Intl.DateTimeFormat(c.locale === "en" ? "en-GB" : "es-AR",
  { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
const hhmm = (iso: string, tz: string) => localParts(iso, tz).time;
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Handles the flight features; true when the message was for them. */
export async function flightChat(c: FlightCtx): Promise<boolean> {
  const t = strip(c.text);
  // ---- buttons and lists
  if (c.id === "fl:search") return startSearch(c, "");
  if (c.id === "fl:none" && c.step === "flight") {                              // same as typing "no lo tengo"
    c.draft.flightPending = true; delete c.draft.flight;
    text(c, L(c, `Sin problema 🙂 Seguimos con la hora de aterrizaje que nos diste (${c.draft.time ?? ""}). Cuando tengas el número de vuelo, mandalo por acá así lo seguimos y te esperamos aunque se atrase.`,
      `No problem 🙂 We'll go with the landing time you gave (${c.draft.time ?? ""}). When you have the flight number, send it here so we can track it and wait for you even if it's late.`));
    await c.next();
    return true;
  }
  const fsPick = /^fs:pick:(\d)$/.exec(c.id);
  if (fsPick && c.draft.fs) return pickFlight(c, +fsPick[1]);
  if (c.id === "fs:none") {
    c.step = "flight"; delete c.draft.fs;
    text(c, L(c, "Sin problema. Escribí el número de vuelo si lo tenés, o *no lo tengo* y seguimos con la hora de llegada.",
      "No problem. Type the flight number if you have it, or *I don't have it* and we'll go with the landing time."));
    return true;
  }
  const tkPick = /^tk:pick:(\d)$/.exec(c.id);
  if (tkPick && c.draft.tk?.offers) return pickOffer(c, +tkPick[1]);
  if (c.id === "tk:name:profile" && c.draft.tk && c.profileName) { c.draft.tk.name = c.profileName; return ticketSummary(c); }
  if (c.id === "tk:ok" && c.draft.tk?.name != null && c.draft.tk.pick != null) return ticketOrder(c);
  if (c.id === "tk:no") { delete c.draft.tk; c.step = "menu"; text(c, L(c, "Listo, no reservé nada. ¿Te ayudo con algo más?", "OK, nothing was booked. Anything else?")); return true; }
  const tr = /^tk:transfer:(dep|arr)$/.exec(c.id);
  if (tr && c.draft.tk?.done) return transferFromTicket(c, tr[1] === "dep");
  if (c.id === "tk:skip") { delete c.draft.tk; c.step = "done"; text(c, L(c, "¡Buen viaje! ✈️", "Have a good trip! ✈️")); return true; }
  if (c.id) return false;
  if (!c.text) return false;
  // Reply in the language of the message when it's a request of its own (not an answer inside a booking).
  const lg = !BOOKING_STEPS.includes(c.step) && c.text.split(/\s+/).length >= 3 ? detectLanguage(c.text) ?? flightLanguage(t) : null;
  const before = c.locale;
  if (lg) c.locale = lg;

  // ---- steps of the flight features
  if (c.step === "fs_origin") {
    const found = citiesIn(c.text);
    const city = found.find((x) => x.iata !== c.draft.airport);
    if (city) return search(c, city);
    if (found.length) {      // they named the city they land in
      text(c, L(c, "Ese es el aeropuerto donde aterrizás 🙂 ¿Desde qué ciudad *sale* el vuelo? (o escribí el número de vuelo)",
        "That's the airport you land at 🙂 Which city does the flight *leave* from? (or type the flight number)"));
      return true;
    }
    if (parseFlight(c.text, true)) { c.step = "flight"; return false; }     // they typed the number after all
    text(c, L(c, "No reconocí la ciudad. Escribí de dónde sale el vuelo (ej. *Madrid*, *Santiago*, *Córdoba*), o el número de vuelo.",
      "I didn't recognise the city. Type where the flight leaves from (e.g. *Madrid*, *Santiago*), or the flight number."));
    return true;
  }
  if (c.step === "tk_route") { Object.assign(c.draft.tk ??= {}, readTicketRequest(c)); return ticketNext(c); }
  if (c.step === "tk_date") {
    const d = parseDate(c.text, c.today, c.locale)?.date;
    if (!d) { text(c, L(c, "No entendí el día. Escribilo así: *15/12* o *el viernes*.", "I didn't get the day. Type e.g. *15/12* or *Friday*.")); return true; }
    c.draft.tk!.date = d; return ticketNext(c);
  }
  if (c.step === "tk_name") {
    if (c.text.trim().length < 3) { text(c, L(c, "Escribí nombre y apellido del pasajero.", "Type the passenger's first and last name.")); return true; }
    c.draft.tk!.name = c.text.trim().slice(0, 80); return ticketSummary(c);
  }
  if (c.step === "tk_pick" || c.step === "tk_confirm" || c.step === "fs_pick") {
    text(c, L(c, "Elegí una opción de la lista 👆 o escribí *cancelar*.", "Pick an option from the list 👆 or type *cancel*."));
    return true;
  }

  // ---- find my flight, at the flight question of an arrival
  if (c.step === "flight" && c.draft.direction === "from_airport" && !parseFlight(c.text, true) && SEARCH_WORDS.test(t)) return startSearch(c, c.text);

  // ---- a flight's status ("¿llegó el AR1303?"), outside the booking questions
  const flight = parseFlight(c.text, false);
  if (flight && c.step !== "flight" && !BOOKING_HINT.test(t)
      && (STATUS_WORDS.test(t) || (/\?/.test(c.text) && t.split(" ").length <= 6))) return status(c, flight);
  if (flight && !BOOKING_STEPS.includes(c.step) && /^\W*(vuelo|flight)?\s*[a-z0-9]{2}\s?\d{1,4}\W*$/i.test(c.text.trim())) return status(c, flight);

  // ---- tickets (demo), outside a booking in progress (and not while a person is handling the chat)
  const ticket = TICKET_WORDS.test(t) || (TICKET_WEAK.test(t) && !!routeIn(c.text).to && !TRANSFER_WORDS.test(t));
  if (ticket && !BOOKING_STEPS.includes(c.step) && c.step !== "handoff") {
    c.draft.tk = readTicketRequest(c);
    return ticketNext(c);
  }
  c.locale = before;
  return false;
}

/** Short flight questions the general detector doesn't settle ("is AR1303 delayed?", "flights to Rome next friday"). */
function flightLanguage(t: string): Locale | null {
  const en = (t.match(/\b(is|the|flights?|delayed|landed|late|on time|to|from|when|what|my|did|has|next|book|buy|tickets?|status|arrive\w*)\b/g) ?? []).length;
  const es = (t.match(/\b(el|la|los|vuelos?|pasajes?|a|de|para|cuando|que|mi|llego|esta|estado|proximo|quiero|comprar)\b/g) ?? []).length;
  return en >= 2 && en > es ? "en" : es >= 2 && es > en ? "es-AR" : null;
}

function text(c: FlightCtx, s: string) { c.replies.push({ type: "text", text: s }); }
const isOurAirport = (c: FlightCtx, iata: string) => offeredAirports(c.cfg).some((a) => a.iata === iata);

// ------------------------------------------------------------------------------------------- find my flight
async function startSearch(c: FlightCtx, said: string): Promise<boolean> {
  if (c.draft.direction !== "from_airport" || !c.draft.airport || !c.draft.date) {
    text(c, L(c, "Para buscar tu vuelo necesito primero el aeropuerto y el día de llegada.", "To find your flight I first need the airport and the arrival day."));
    return true;
  }
  const city = citiesIn(said).find((x) => x.iata !== c.draft.airport);
  if (city) return search(c, city);
  c.step = "fs_origin";
  text(c, L(c, "🔎 ¿Desde qué ciudad sale tu vuelo? (ej. *Madrid*, *Santiago*, *Córdoba*)", "🔎 Which city does your flight leave from? (e.g. *Madrid*, *Santiago*, *Miami*)"));
  return true;
}

async function search(c: FlightCtx, from: City): Promise<boolean> {
  const to = cityByIata(c.draft.airport) ?? { iata: c.draft.airport!, name: c.draft.airport!, country: "AR", lat: -34.8, lng: -58.5, words: [] };
  const { flights, simulated } = await arrivalsOn(from, to, c.draft.date!, c.flights?.route);
  const tz = tzOf(to);
  const want = c.draft.time ? Number(c.draft.time.slice(0, 2)) * 60 + Number(c.draft.time.slice(3)) : null;
  const mins = (f: RouteFlight) => { const [h, m] = hhmm(f.arrives, tz).split(":").map(Number); return h * 60 + m; };
  const list = [...flights].sort((a, b) => want == null ? a.arrives.localeCompare(b.arrives) : Math.abs(mins(a) - want) - Math.abs(mins(b) - want)).slice(0, 9)
    .sort((a, b) => a.arrives.localeCompare(b.arrives));
  const fromName = cityName(from, lang(c)), toName = cityName(to, lang(c));
  if (!list.length) {
    c.step = "flight";
    text(c, L(c, `No encontré vuelos de ${fromName} a ${toName} el ${day(c, c.draft.date!)}. Escribí el número de vuelo, o *no lo tengo* y seguimos con la hora de llegada.`,
      `I found no flights from ${fromName} to ${toName} on ${day(c, c.draft.date!)}. Type the flight number, or *I don't have it* and we'll use the landing time.`));
    return true;
  }
  c.draft.fs = list.map((f) => ({ n: f.number, a: f.airline, d: f.departs, r: f.arrives, sim: f.simulated }));
  c.step = "fs_pick";
  c.replies.push({
    type: "list",
    text: L(c, `✈️ Vuelos de *${fromName}* que llegan a *${toName}* el ${day(c, c.draft.date!)}. ¿Cuál es el tuyo?`,
      `✈️ Flights from *${fromName}* landing at *${toName}* on ${day(c, c.draft.date!)}. Which one is yours?`)
      + (simulated ? L(c, "\n\n_⚠️ Horarios simulados (demo): para esa fecha todavía no tenemos datos en vivo._",
        "\n\n_⚠️ Simulated times (demo): we don't have live data for that date yet._") : ""),
    button: L(c, "Ver vuelos", "See flights"),
    rows: [
      ...list.map((f, i) => ({ id: `fs:pick:${i}`, title: cut(`${f.number} · ${L(c, "llega", "lands")} ${hhmm(f.arrives, tz)}`, 24),
        description: cut(`${f.airline} · ${L(c, "sale", "leaves")} ${hhmm(f.departs, tzOf(from))} (${from.iata})`, 72) })),
      { id: "fs:none", title: L(c, "No está en la lista", "Not in the list") },
    ],
  });
  return true;
}

async function pickFlight(c: FlightCtx, i: number): Promise<boolean> {
  const f = c.draft.fs?.[i];
  if (!f) return false;
  const tz = tzOf(cityByIata(c.draft.airport) ?? cityByIata("EZE")!);
  const landing = localParts(f.r, tz);
  const typed = c.draft.time;
  const typedDate = c.draft.date;
  c.draft.flight = f.n.replace(/\s+/g, "");
  c.draft.time = landing.time;
  if (landing.date !== c.draft.date) c.draft.date = landing.date;
  // A flight landing on another day than the trip moves the trip: say so, never silently (3 Dec: tomorrow → 30 Dec).
  const dayMoved = typedDate && typedDate !== landing.date
    ? L(c, `\n⚠️ Este vuelo llega el *${landing.date.split("-").reverse().join("/")}*, no el *${typedDate.split("-").reverse().join("/")}* que nos dijiste: cambiamos el día del traslado. Si no es tu vuelo, tocá *✏️ Cambiar*.`,
      `\n⚠️ This flight lands on *${landing.date.split("-").reverse().join("/")}*, not *${typedDate.split("-").reverse().join("/")}* as you told us: we moved the transfer to that day. If it isn't your flight, tap *✏️ Change*.`) : "";
  delete c.draft.flightPending; delete c.draft.fs; delete c.draft.quoteId; delete c.draft.quoteExpiresAt; delete c.draft.options;
  c.step = "flight";
  const live = f.sim ? L(c, "", "") : L(c, " Lo seguimos en vivo y el chofer te espera aunque se atrase.", " We track it live and the driver waits even if it's late.");
  // The landing time they typed differs from this flight's: say which one is used, never swap it silently.
  const differs = typed && typed !== landing.time
    ? L(c, `\n⚠️ Nos habías dicho que aterriza a las *${typed}*; usamos la hora de este vuelo (*${landing.time}*). Si no es tu vuelo, tocá *✏️ Cambiar*.`,
      `\n⚠️ You told us it lands at *${typed}*; we use this flight's time (*${landing.time}*). If it isn't your flight, tap *✏️ Change*.`) : "";
  text(c, L(c, `✈️ Listo: *${f.n}* (${f.a}), aterriza a las *${landing.time}*.${live}`, `✈️ Done: *${f.n}* (${f.a}), landing at *${landing.time}*.${live}`)
    + (f.sim ? L(c, "\n_⚠️ Horario simulado (demo): confirmalo con tu pasaje._", "\n_⚠️ Simulated time (demo): check it on your ticket._") : "") + differs + dayMoved);
  await c.next();
  return true;
}

// ------------------------------------------------------------------------------------------------- status
const STATUS_ES: Record<string, string> = { scheduled: "Programado", en_route: "En vuelo", departed: "Despegó", landed: "Aterrizó", arrived: "Aterrizó",
  delayed: "Demorado", cancelled: "Cancelado", diverted: "Desviado", active: "En vuelo", unknown: "Sin datos" };
const STATUS_EN: Record<string, string> = { scheduled: "Scheduled", en_route: "In the air", departed: "Departed", landed: "Landed", arrived: "Landed",
  delayed: "Delayed", cancelled: "Cancelled", diverted: "Diverted", active: "In the air", unknown: "No data" };
const ICON: Record<string, string> = { landed: "🟢", arrived: "🟢", en_route: "🟡", active: "🟡", departed: "🟡", delayed: "🟠", cancelled: "🔴", diverted: "🔴" };

async function status(c: FlightCtx, flight: string): Promise<boolean> {
  const date = parseDate(c.text, c.today, c.locale)?.date ?? c.today;
  const pretty = flight.replace(/^([A-Z0-9]{2})(\d+)$/, "$1 $2");
  if (!c.flights?.status) {
    text(c, L(c, "Ahora no puedo consultar vuelos. Probá más tarde.", "I can't look up flights right now. Please try later."));
    return true;
  }
  const s = await c.flights.status(flight, date).catch(() => null);
  if (!s) {
    text(c, L(c, `No encontré el vuelo *${pretty}* para el ${day(c, date)}. Revisá el número o decime el día (ej. *${flight} mañana*).`,
      `I couldn't find flight *${pretty}* on ${day(c, date)}. Check the number or tell me the day (e.g. *${flight} tomorrow*).`));
    return true;
  }
  const names = (iata: string | null) => { const x = cityByIata(iata); return x ? `${cityName(x, lang(c))} (${x.iata})` : iata ?? "?"; };
  const st = (c.locale === "en" ? STATUS_EN : STATUS_ES)[s.status] ?? s.status;
  const lines = [
    `✈️ *${pretty}*${s.airline ? ` · ${s.airline}` : ""}`,
    `${names(s.from)} → ${names(s.to)} · ${day(c, s.date)}`,
    `${ICON[s.status] ?? "⚪"} ${L(c, "Estado", "Status")}: *${st}*`,
    [s.scheduled && `${L(c, "Programado", "Scheduled")} ${s.scheduled}`, s.estimated && `${L(c, "Estimado", "Estimated")} ${s.estimated}`,
      s.landed && `${L(c, "Aterrizó", "Landed")} ${s.landed}`].filter(Boolean).join(" · "),
    [s.terminal && `Terminal ${s.terminal}`, s.belt && `${L(c, "Cinta", "Belt")} ${s.belt}`].filter(Boolean).join(" · "),
  ].filter(Boolean);
  text(c, lines.join("\n") + (s.simulated ? L(c, "\n\n_⚠️ Dato simulado (demo): ahora no hay datos en vivo de este vuelo._",
    "\n\n_⚠️ Simulated (demo): no live data for this flight right now._") : ""));
  return true;
}

// ------------------------------------------------------------------------------------------- tickets (demo)
function readTicketRequest(c: FlightCtx): NonNullable<FlightDraft["tk"]> {
  const prev = c.draft.tk ?? {};
  const r = routeIn(c.text);
  const out = { ...prev };
  if (r.from) out.from = r.from.iata;
  if (r.to) out.to = r.to.iata;
  const d = parseDate(c.text, c.today, c.locale)?.date; if (d) out.date = d;
  const p = parseCount(c.text, "passengers"); if (p) out.pax = Math.min(p, 9);
  // Buenos Aires: Aeroparque for domestic trips, Ezeiza for international ones.
  const from = cityByIata(out.from), to = cityByIata(out.to);
  if (from && to) {
    if (["EZE", "AEP"].includes(from.iata)) out.from = buenosAiresFor(to).iata;
    if (["EZE", "AEP"].includes(to.iata)) out.to = buenosAiresFor(from).iata;
  }
  return out;
}

async function ticketNext(c: FlightCtx): Promise<boolean> {
  const tk = c.draft.tk ??= {};
  if (!tk.to) {
    c.step = "tk_route";
    text(c, L(c, "✈️ *Pasajes (demo)* — ¿A dónde querés volar? (ej. *Madrid*, *de Córdoba a Buenos Aires*)",
      "✈️ *Flights (demo)* — Where do you want to fly? (e.g. *Madrid*, *from Córdoba to Buenos Aires*)"));
    return true;
  }
  if (!tk.from) tk.from = buenosAiresFor(cityByIata(tk.to)!).iata;
  if (tk.from === tk.to) { delete tk.to; return ticketNext(c); }
  if (!tk.date) {
    c.step = "tk_date";
    text(c, L(c, "¿Qué día querés viajar? (ej. *15/12*, *el viernes*)", "Which day do you want to fly? (e.g. *15/12*, *Friday*)"));
    return true;
  }
  if (tk.date < c.today) { delete tk.date; text(c, L(c, "Esa fecha ya pasó.", "That date has passed.")); return ticketNext(c); }
  const from = cityByIata(tk.from)!, to = cityByIata(tk.to)!;
  const offers = simulatedOffers(from, to, tk.date).slice(0, 8);
  tk.offers = offers;
  const pax = tk.pax ?? 1;
  c.step = "tk_pick";
  c.replies.push({
    type: "list",
    text: L(c, `✈️ Vuelos de *${cityName(from, "es")}* a *${cityName(to, "es")}* el ${day(c, tk.date)}`, `✈️ Flights from *${cityName(from, "en")}* to *${cityName(to, "en")}* on ${day(c, tk.date)}`)
      + L(c, ` · precio por persona${pax > 1 ? ` (${pax} pasajeros)` : ""}.`, ` · price per person${pax > 1 ? ` (${pax} passengers)` : ""}.`)
      + L(c, "\n\n_⚠️ DEMO: vuelos y precios simulados. No se cobra ni se emite un pasaje real._",
        "\n\n_⚠️ DEMO: simulated flights and prices. Nothing is charged and no real ticket is issued._"),
    button: L(c, "Ver vuelos", "See flights"),
    rows: offers.map((o, i) => ({ id: `tk:pick:${i}`, title: cut(`${o.number} ${hhmm(o.departs, tzOf(from))}→${hhmm(o.arrives, tzOf(to))}`, 24),
      description: cut(`${o.airline} · ${formatMoney(o.priceMinor, o.currency, c.locale)} · ${c.locale === "en" ? (o.bags === "equipaje de mano" ? "carry-on only" : "1 × 23 kg bag") : o.bags}`, 72) })),
  });
  return true;
}

function pickOffer(c: FlightCtx, i: number): boolean {
  const tk = c.draft.tk!;
  if (!tk.offers?.[i]) return false;
  tk.pick = i;
  c.step = "tk_name";
  const q = L(c, `¿Nombre y apellido del pasajero${(tk.pax ?? 1) > 1 ? " principal" : ""}, como figura en el pasaporte o DNI?`,
    `The ${(tk.pax ?? 1) > 1 ? "lead " : ""}passenger's first and last name, as on the passport or ID?`);
  if (c.profileName) c.replies.push({ type: "buttons", text: q, buttons: [{ id: "tk:name:profile", title: cut(c.profileName, 20) }] });
  else text(c, q);
  return true;
}

function ticketSummary(c: FlightCtx): boolean {
  const tk = c.draft.tk!, o = tk.offers![tk.pick!], pax = tk.pax ?? 1;
  const from = cityByIata(o.from)!, to = cityByIata(o.to)!;
  const dep = localParts(o.departs, tzOf(from)), arr = localParts(o.arrives, tzOf(to));
  c.step = "tk_confirm";
  c.replies.push({
    type: "buttons",
    text: [
      L(c, "🧾 *Resumen del pasaje (DEMO)*", "🧾 *Ticket summary (DEMO)*"),
      "",
      `✈️ ${o.number} · ${o.airline}`,
      `🛫 ${cityName(from, lang(c))} (${from.iata}) · ${day(c, dep.date)} ${dep.time}`,
      `🛬 ${cityName(to, lang(c))} (${to.iata}) · ${day(c, arr.date)} ${arr.time}`,
      `👤 ${tk.name}${pax > 1 ? ` + ${pax - 1}` : ""}`,
      `🧳 ${c.locale === "en" ? (o.bags === "equipaje de mano" ? "carry-on only" : "1 × 23 kg bag") : o.bags}`,
      `💰 *${formatMoney(o.priceMinor * pax, o.currency, c.locale)}*${pax > 1 ? L(c, ` (${pax} pasajeros)`, ` (${pax} passengers)`) : ""}`,
      "",
      L(c, "_DEMO: no se cobra nada ni se emite un pasaje real._", "_DEMO: nothing is charged and no real ticket is issued._"),
    ].join("\n"),
    buttons: [{ id: "tk:ok", title: L(c, "✅ Confirmar (demo)", "✅ Confirm (demo)") }, { id: "tk:no", title: L(c, "Cancelar", "Cancel") }],
  });
  return true;
}

async function ticketOrder(c: FlightCtx): Promise<boolean> {
  const tk = c.draft.tk!, o = tk.offers![tk.pick!], pax = tk.pax ?? 1;
  const order: TicketOrder = { phone: c.phone, name: tk.name!, passengers: pax, offer: o, from: o.from, to: o.to, totalMinor: o.priceMinor * pax, currency: o.currency };
  const pnr = (await c.flights?.order?.(order).catch(() => null))?.pnr ?? demoPnr(`${c.phone}-${o.id}`);
  tk.done = true;
  delete tk.offers; tk.offers = [o]; tk.pick = 0;
  const from = cityByIata(o.from)!, to = cityByIata(o.to)!;
  text(c, L(c, `✅ *Reserva de prueba confirmada*\nCódigo: *${pnr}* · ${o.number} · ${day(c, localParts(o.departs, tzOf(from)).date)}\n\n_DEMO: no es un pasaje real._`,
    `✅ *Test booking confirmed*\nCode: *${pnr}* · ${o.number} · ${day(c, localParts(o.departs, tzOf(from)).date)}\n\n_DEMO: this is not a real ticket._`));
  const leaving = isOurAirport(c, from.iata), arriving = isOurAirport(c, to.iata);
  c.step = "done";
  // The transfer for that flight, pre-filled: to the departure airport, or from the arrival one (both when both are ours).
  if (leaving && arriving) {
    c.replies.push({
      type: "buttons",
      text: L(c, `🚕 ¿Querés un traslado para ese vuelo? Te llevamos a ${cityName(from, "es")} o te esperamos al llegar a ${cityName(to, "es")}.`,
        `🚕 Would you like a transfer for that flight? We take you to ${cityName(from, "en")} or pick you up at ${cityName(to, "en")}.`),
      buttons: [{ id: "tk:transfer:dep", title: cut(L(c, `🚕 A ${from.iata}`, `🚕 To ${from.iata}`), 20) },
        { id: "tk:transfer:arr", title: cut(L(c, `🚕 Al llegar a ${to.iata}`, `🚕 Arriving ${to.iata}`), 20) },
        { id: "tk:skip", title: L(c, "No, gracias", "No, thanks") }],
    });
  } else if (leaving || arriving) {
    const ap = leaving ? from : to;
    c.replies.push({
      type: "buttons",
      text: leaving
        ? L(c, `🚕 ¿Te llevamos a ${cityName(ap, "es")} para ese vuelo? Ya cargo el vuelo y el día.`, `🚕 Shall we take you to ${cityName(ap, "en")} for that flight? I'll fill in the flight and day.`)
        : L(c, `🚕 ¿Te esperamos al llegar a ${cityName(ap, "es")}? Ya cargo el vuelo, el día y la hora.`, `🚕 Shall we pick you up when you land at ${cityName(ap, "en")}? I'll fill in the flight, day and time.`),
      buttons: [{ id: leaving ? "tk:transfer:dep" : "tk:transfer:arr", title: L(c, "🚕 Sí, el traslado", "🚕 Yes, transfer") }, { id: "tk:skip", title: L(c, "No, gracias", "No, thanks") }],
    });
  }
  return true;
}

async function transferFromTicket(c: FlightCtx, leaving: boolean): Promise<boolean> {
  const o = c.draft.tk!.offers![0], pax = c.draft.tk!.pax;
  const from = cityByIata(o.from)!, to = cityByIata(o.to)!;
  c.resetDraft();
  const d = c.draft;
  const tz = c.cfg.timezone;
  if (leaving) {
    const dep = localParts(o.departs, tz);
    Object.assign(d, { direction: "to_airport", airport: from.iata, date: dep.date, flight: o.number.replace(/\s+/g, ""), flightDeparts: dep.time });
  } else {
    const arr = localParts(o.arrives, tz);
    Object.assign(d, { direction: "from_airport", airport: to.iata, date: arr.date, time: arr.time, flight: o.number.replace(/\s+/g, "") });
  }
  if (pax) Object.assign(d, { passengers: pax });
  c.step = "direction";
  await c.next();
  return true;
}

