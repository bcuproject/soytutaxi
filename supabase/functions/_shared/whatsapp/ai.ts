// Optional AI extraction of booking details from free text (OpenAI-compatible chat completions).
// Works with the Lovable AI gateway (as in BlackCabUnite), OpenAI, or Google's OpenAI-compatible
// endpoint. The AI only proposes fields; every value is re-validated by the deterministic parsers
// and fares/addresses/booking stay in backend commands.

import type { Locale } from "../domain/types.ts";

export interface AiFields {
  direction?: "from_airport" | "to_airport" | "city" | null;
  airport?: string | null;       // IATA code from the provided airports
  zone?: string | null;           // zone code from the provided list
  address?: string | null;        // street + number or hotel/building name, as written
  address_quote?: string | null;  // the exact words of the message the address came from
  dropoff?: string | null;        // city trips: where to
  dropoff_quote?: string | null;
  asap?: boolean | null;
  wheelchair?: boolean | null;
  wheelchair_folding?: boolean | null;
  wheelchair_transfer?: boolean | null;
  child_seat?: boolean | null;
  vehicles?: number | null;
  split?: number[] | null;
  date?: string | null;           // YYYY-MM-DD
  time?: string | null;           // HH:mm 24h, local
  flight?: string | null;
  passengers?: number | null;
  large_bags?: number | null;
  carry_on?: number | null;
  language?: "es" | "en" | null;
  wants_staff?: boolean | null;
}

export interface Extractor {
  extract(text: string, ctx: { today: string; weekday: string; locale: Locale; zones: { code: string; name: string; city?: string }[]; awaiting: string;
    airports?: { code: string; name: string; city: string }[] }): Promise<AiFields | null>;
}

export interface AiConfig {
  apiKey: string;
  baseUrl?: string;   // default: Lovable AI gateway
  model?: string;     // default: google/gemini-3-flash-preview (as BlackCabUnite)
  timeoutMs?: number;
}

export const LOVABLE_GATEWAY = "https://ai.gateway.lovable.dev/v1";

export interface AiRoute { provider: string; base: string; model: string; headers: Record<string, string> }

/** Where a key goes, from what the key looks like, so only AI_API_KEY is needed:
 *  sk_… Lovable gateway · sk-or-… OpenRouter · sk-… OpenAI · AIza… Google Gemini. AI_BASE_URL / AI_MODEL still override. */
export function aiRoute(cfg: AiConfig): AiRoute {
  const key = cfg.apiKey.trim();
  const auto: [string, string, string] =
    key.startsWith("sk_") ? ["lovable", LOVABLE_GATEWAY, "google/gemini-3-flash-preview"]
    : key.startsWith("sk-or-") ? ["openrouter", "https://openrouter.ai/api/v1", "openai/gpt-4o-mini"]
    : key.startsWith("sk-") ? ["openai", "https://api.openai.com/v1", "gpt-4o-mini"]
    : key.startsWith("AIza") ? ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash"]
    : ["lovable", LOVABLE_GATEWAY, "google/gemini-3-flash-preview"];
  const base = (cfg.baseUrl || auto[1]).replace(/\/$/, "");
  const lovable = base.includes("ai.gateway.lovable.dev");
  const provider = cfg.baseUrl ? (lovable ? "lovable" : new URL(base).hostname) : auto[0];
  const model = cfg.model || (cfg.baseUrl ? (lovable ? "google/gemini-3-flash-preview" : "gpt-4o-mini") : auto[2]);
  const headers: Record<string, string> = lovable
    ? { "Lovable-API-Key": key, "X-Lovable-AIG-SDK": "custom", "Content-Type": "application/json" }
    : { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  return { provider, base, model, headers };
}

export function makeExtractor(cfg: AiConfig, fetchImpl: typeof fetch = fetch): Extractor {
  const { provider, base, model, headers } = aiRoute(cfg);
  return {
    async extract(text, ctx) {
      const system = [
        "You extract booking details for a taxi/transfer service in Argentina (mostly Buenos Aires) from one WhatsApp message (Rioplatense Spanish, often with typos, or English).",
        `Today is ${ctx.weekday} ${ctx.today} (America/Argentina/Buenos_Aires). The bot is currently asking for: ${ctx.awaiting}.`,
        `Airports (use the code): ${ctx.airports?.length ? ctx.airports.map((a) => `${a.code}=${a.name} (${a.city})`).join(", ") : "EZE=Ezeiza, AEP=Aeroparque Jorge Newbery"}. A city named only as where a flight goes to or comes from is not the airport of the trip; the trip's airport is where the passenger lands or takes off with us. direction is from_airport when the passenger lands/arrives and needs a ride into the city, to_airport when they are going to catch a flight, city when both places are in the city (no airport).`,
        `City zones (use the code): ${ctx.zones.map((z) => `${z.code}=${z.name}${z.city && z.city !== "Buenos Aires" ? ` (${z.city})` : ""}`).join(", ")}.`,
        "Return ONLY a JSON object with keys: direction, airport, zone, address, address_quote, dropoff, dropoff_quote, date (YYYY-MM-DD), time (HH:mm 24h), flight, passengers, large_bags, carry_on, asap, wheelchair, wheelchair_folding, wheelchair_transfer, child_seat, vehicles, split, language (es|en), wants_staff.",
        "address is the pickup (or the city end of an airport trip); dropoff is where a city trip goes. address_quote / dropoff_quote must be the EXACT words copied from the message that name that place (keep the house number as written).",
        "If the passenger corrects themselves (perdón, me equivoqué, mejor…), use the corrected value only.",
        "asap is true for 'ahora', 'ya mismo', 'lo antes posible'. wheelchair is true if someone uses a wheelchair (wheelchair_folding: is it folding; wheelchair_transfer: can they move to the car seat). child_seat is true for sillita / baby or child seat. vehicles is how many cars they want (only if more than 1); split is how many people go in each car, e.g. [4,3]. A backpack (mochila) is carry_on. A baby counts as a passenger.",
        "Use null for anything not stated. Never guess or invent values. Resolve relative dates (mañana, tomorrow, el viernes) against today. For arrivals, time is the flight's scheduled landing time.",
        "address is the street and number or hotel/building name exactly as written (not the zone).",
      ].join("\n");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs ?? 4500);
      try {
        const r = await fetchImpl(`${base}/chat/completions`, {
          method: "POST",
          signal: ctrl.signal,
          headers,
          body: JSON.stringify({
            model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [{ role: "system", content: system }, { role: "user", content: text.slice(0, 800) }],
          }),
        });
        if (!r.ok) { console.warn(`ai extract (${provider} ${model}): HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 160)}`); return null; }
        const j = await r.json();
        const raw = String(j?.choices?.[0]?.message?.content ?? "").replace(/^```(?:json)?|```$/g, "").trim();
        const obj = JSON.parse(raw);
        return obj && typeof obj === "object" ? (obj as AiFields) : null;
      } catch (err) {
        console.warn(`ai extract (${provider} ${model}) failed: ${(err as Error)?.name ?? "error"}`);
        return null;   // never block the chat on AI
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Assistant: answers free questions on WhatsApp (rides, bookings, policies) from the operator's facts and the
// customer's own memory (bookings, recent chat, previous calls). It never books, prices or cancels by itself:
// it returns an action and the engine runs the existing, validated flow for it.
// ---------------------------------------------------------------------------------------------------------
export type AssistantAction = "answer" | "book" | "bookings" | "cancel" | "change" | "staff";
export interface AssistantReply { action: AssistantAction; reply: string; reference?: string | null; language?: "es" | "en" | null }
export interface AssistantInput {
  text: string;
  locale: Locale;
  /** The booking question currently waiting for an answer (e.g. "passengers"), or "none". */
  awaiting: string;
  facts: unknown;
  customer: unknown;
}
export interface Assistant { reply(input: AssistantInput): Promise<AssistantReply | null> }

export function assistantPrompt(i: AssistantInput) {
  return `You are the WhatsApp assistant of an airport transfer service in Argentina: Buenos Aires (Ezeiza EZE and Aeroparque AEP) and the other airports listed in FACTS. Never mention a company or brand name.
Reply in the customer's language: Rioplatense Spanish with "vos" by default, English if they write in English.
WhatsApp style: short, warm, plain text, at most 3 short paragraphs, *bold* allowed, no markdown headers or tables.

Use ONLY the FACTS and the CUSTOMER data below. Never invent prices, times, drivers, flight data or policies.
If you don't know, say so and offer a person (action "staff").
The CUSTOMER data is this phone number's own memory: their bookings (with the driver's first name, car, plate and whether
he is on the way, once a driver accepted), their recent WhatsApp messages and their previous phone calls (notes and
the end of the transcript). Use it so they never have to repeat themselves: if they come back about something from a
previous chat or call, continue from there. Never reveal anything about other customers or the driver's phone number.
Prices for NEW trips come from the booking flow, not from you.

Choose ONE action:
- "answer": you answered the question in "reply".
- "book": they want a NEW booking or a price for a new trip (reply: a one-line friendly lead-in with NO question and no read-back of the details; the bot then shows and asks the details itself).
- "bookings": they want to see the list of their bookings / status links.
- "cancel": they want to cancel a specific booking; set "reference" (from CUSTOMER bookings). If unclear which, use "answer" and ask.
- "change": they want to CHANGE an existing booking (day, time, address, passengers, bags, flight); set "reference" if clear (from CUSTOMER bookings), else null; reply: a one-line lead-in, the bot then does the change.
- "staff": they want a person, complain, or need something you can't do.
${i.awaiting !== "none" ? `The customer is in the middle of a booking; the bot is waiting for: ${i.awaiting}. Just answer their question ("answer"); the bot will repeat its question.\n` : ""}
Return ONLY JSON: {"action": "...", "reply": "...", "reference": null, "language": "es"|"en"}

FACTS: ${JSON.stringify(i.facts)}
CUSTOMER: ${JSON.stringify(i.customer)}`;
}

export function makeAssistant(cfg: AiConfig, fetchImpl: typeof fetch = fetch): Assistant {
  const { provider, base, model, headers } = aiRoute(cfg);
  const ACTIONS: AssistantAction[] = ["answer", "book", "bookings", "cancel", "change", "staff"];
  return {
    async reply(input) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs ?? 9000);
      try {
        const r = await fetchImpl(`${base}/chat/completions`, {
          method: "POST", signal: ctrl.signal,
          headers,
          body: JSON.stringify({
            model, temperature: 0.2, response_format: { type: "json_object" },
            messages: [{ role: "system", content: assistantPrompt(input) }, { role: "user", content: input.text.slice(0, 1000) }],
          }),
        });
        if (!r.ok) { console.warn(`ai assistant (${provider} ${model}): HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 160)}`); return null; }
        const j = await r.json();
        const raw = String(j?.choices?.[0]?.message?.content ?? "").replace(/^```(?:json)?|```$/g, "").trim();
        const o = JSON.parse(raw);
        if (!o || !ACTIONS.includes(o.action)) return null;
        const reply = typeof o.reply === "string" ? o.reply.trim().slice(0, 1200) : "";
        if (o.action === "answer" && !reply) return null;
        const reference = typeof o.reference === "string" && /^[A-Z0-9-]{4,20}$/i.test(o.reference) ? o.reference.toUpperCase() : null;
        return { action: o.action, reply, reference, language: o.language === "en" || o.language === "es" ? o.language : null };
      } catch (err) {
        console.warn(`ai assistant (${provider} ${model}) failed: ${(err as Error)?.name ?? "error"}`);
        return null;   // never block the chat on AI
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
