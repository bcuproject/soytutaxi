// Supabase Edge Function `api` — public booking API (POST /api/quotes, POST /api/bookings,
// GET /api/bookings/:ref, GET /api/config). Deploy with --no-verify-jwt: passengers are anonymous;
// staff callers send their Supabase access token and are resolved server-side.

import { handle, RateLimiter } from "../_shared/api/handler.ts";
import { SupabaseStore } from "../_shared/api/supabaseStore.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { secretSource } from "../_shared/secrets.ts";
import { googleGeocoder, type Geocoder } from "../_shared/geo/google.ts";
import { withKnownPlaces } from "../_shared/geo/known.ts";
import { aviationStack } from "../_shared/flights/aviationstack.ts";
import type { DepartureInfo, FlightProvider } from "../_shared/flights/aerodatabox.ts";

function serviceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  // Newer projects expose secret keys as a JSON object.
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    const first = Object.values(JSON.parse(keys) as Record<string, string>)[0];
    if (first) return first;
  }
  throw new Error("missing service role / secret key");
}

const url = Deno.env.get("SUPABASE_URL");
if (!url) throw new Error("missing SUPABASE_URL");
const key = serviceKey();
const store = new SupabaseStore(url, key);
const rateLimiter = new RateLimiter(Number(Deno.env.get("RATE_LIMIT_PER_MINUTE") ?? 60), 60_000);
// Dedicated secret recommended; falls back to the server-only key (rotating it invalidates status links).
const statusTokenSecret = Deno.env.get("STATUS_TOKEN_SECRET") ?? `status:${key}`;
// Google Maps key from the dashboard secrets or /conexion (Vault); the geocoder is rebuilt when it changes.
const db = createClient(url, key, { auth: { persistSession: false } });
const SEC = secretSource(db, (k) => Deno.env.get(k) ?? "");
let geoKey = "", geo: Geocoder | null = null;
// Departure lookups for the pickup suggestion (AviationStack), cached 30 min per flight and day: the page is public.
let avKey = "", flights: FlightProvider | null = null;
const depCache = new Map<string, { at: number; v: DepartureInfo | null }>();
function cachedFlights(p: FlightProvider): FlightProvider {
  return {
    ...p,
    async departure(number, airport, date) {
      const k = `${number}|${airport}|${date}`;
      const hit = depCache.get(k);
      if (hit && Date.now() - hit.at < 30 * 60_000) return hit.v;
      const v = (await p.departure?.(number, airport, date)) ?? null;
      if (depCache.size > 500) depCache.clear();
      depCache.set(k, { at: Date.now(), v });
      return v;
    },
  };
}

Deno.serve(async (req) => {
  await SEC.refresh();
  const gk = SEC.get("GOOGLE_MAPS_API_KEY");
  if (gk !== geoKey) {
    geoKey = gk;
    // Names learned from completed trips first (known_places), then Google.
    geo = gk ? withKnownPlaces(googleGeocoder(gk), async (t) => {
      const { data } = await db.rpc("known_place_find", { p_operator: null, p_text: t });
      return (data as { label: string; lat: number; lng: number }[] | null)?.[0] ?? null;
    }) : null;
  }
  const ak = SEC.get("AVIATIONSTACK_API_KEY");
  if (ak !== avKey) { avKey = ak; flights = ak ? cachedFlights(aviationStack({ key: ak })) : null; depCache.clear(); }
  return handle(req, {
    geocoder: geo,
    flights: () => flights,
    store,
    statusTokenSecret,
    operatorSlug: Deno.env.get("OPERATOR_SLUG") ?? "soytutaxi",
    publicAppUrl: Deno.env.get("PUBLIC_APP_URL") ?? req.headers.get("origin") ?? "",
    allowedOrigins: (Deno.env.get("ALLOWED_ORIGINS") ?? "*").split(",").map((s) => s.trim()),
    rateLimiter,
  });
});
