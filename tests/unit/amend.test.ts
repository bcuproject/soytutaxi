// Changing a booking already made, by text or voice note, on WhatsApp (owner's request, 1 Dec): same reference,
// re-priced with the normal quote, applied with wa_passenger_change (the same path Sofía uses on calls).
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@shared/api/memoryStore.ts";
import { handleMessage, looksLikeAmend, type ChangeSeed, type ConversationState, type EngineDeps } from "@shared/whatsapp/engine.ts";
import { extractAll } from "@shared/whatsapp/parse.ts";
import { previewOf } from "@shared/whatsapp/meta.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";

const NOW = new Date("2026-12-01T18:30:00Z");
const cfg = demoOperatorConfig();
const seed = (ref: string): ChangeSeed => ({
  reference: ref, state: "confirmed", direction: "from_airport", airport: "EZE", zoneCode: "palermo",
  pickup: { label: "Aeropuerto Internacional Ezeiza (EZE)", lat: -34.82, lng: -58.53 },
  dropoff: { label: "Hotel Familiar Gorriti, Gorriti 3944, CABA", lat: -34.579, lng: -58.433 },
  date: "2026-12-03", time: "16:00", pickupAt: "2026-12-03T20:00:00Z", flight: "AR1303",
  passengers: 3, largeBags: 3, carryOn: 4, vehicleClass: "minivan", paymentMode: "pay_on_pickup_cash", amountMinor: 4500, currency: "USD", name: "Nicolás",
});

function setup(refs = ["STT-AB12CD"], lastRef: string | undefined = "STT-AB12CD") {
  const changes: { ref: string; confirm: boolean }[] = [];
  const store = new MemoryStore(() => NOW);
  const geocoder = { async find(q: string) { return /gorriti 4000/i.test(q) ? { label: "Gorriti 4000, CABA", lat: -34.578, lng: -58.434 } : null; } };
  const deps: EngineDeps = {
    cfg, now: NOW, store, ai: null, geocoder, statusTokenSecret: "s", publicAppUrl: "https://x.test",
    bookingsForPhone: async () => refs.map((r) => ({ reference: r, state: "confirmed", pickupAt: "2026-12-03T20:00:00Z", direction: "from_airport", airport: "EZE", zone: "Palermo", idempotencyKey: `k-${r}` })),
    bookingForChange: async (_p, ref) => (refs.includes(ref) ? seed(ref) : null),
    changeBooking: async (_p, ref, quoteId, _h, confirm) => {
      expect(quoteId).toMatch(/^[0-9a-f-]{36}$/);
      changes.push({ ref, confirm });
      return { reference: ref, changed: confirm, driverAssigned: true, paid: false,
        old: { pickupAt: "2026-12-03T20:00:00Z", amountMinor: 4500, currency: "USD" },
        new: { pickupAt: "2026-12-03T20:00:00Z", amountMinor: 3000, currency: "USD" } };
    },
  };
  let conv: ConversationState = { id: "c1", operatorId: cfg.operatorId, waId: "5491124073544", profileName: "Nicolás", kind: "passenger", locale: "es-AR",
    step: "done", draft: { name: "Nicolás", lastRef } };
  let n = 0;
  const send = async (m: { text?: string; replyId?: string; voice?: boolean }) => {
    const msg = m.replyId ? { id: `w${n++}`, from: conv.waId, timestamp: 0, type: "reply", replyId: m.replyId, replyTitle: "" }
      : { id: `w${n++}`, from: conv.waId, timestamp: 0, type: "text", text: m.text, ...(m.voice ? { voice: true, rawType: "audio" } : {}) };
    const r = await handleMessage(conv, msg as never, deps);
    conv = { ...conv, step: r.step, draft: r.draft, locale: r.locale };
    return r.replies.map(previewOf).join("\n");
  };
  return { send, changes, conv: () => conv };
}

describe("changing a booking on WhatsApp", () => {
  it("'somos 2' by voice note right after booking: the same booking re-priced, confirmed with one tap", async () => {
    const t = setup();
    const review = await t.send({ text: "Al final somos dos nada más", voice: true });
    expect(review).toContain("Cambio de la reserva STT-AB12CD");
    expect(review).toContain("*Pasajeros:* 2");
    expect(review).toContain("Confirmar cambio");
    expect(t.conv().draft.amendRef).toBe("STT-AB12CD");
    const done = await t.send({ replyId: "review:confirm" });
    expect(t.changes).toEqual([{ ref: "STT-AB12CD", confirm: true }]);
    expect(done).toContain("modificamos tu reserva *STT-AB12CD*");
    expect(done).toContain("volvemos a confirmar el chofer");
    expect(t.conv().step).toBe("done");
    expect(t.conv().draft.amendRef).toBeUndefined();
  });

  it("'quiero cambiar mi reserva' asks what; the new address is looked up and shown before confirming", async () => {
    const t = setup();
    expect(await t.send({ text: "Hola, quiero cambiar mi reserva" })).toContain("¿Qué cambiamos?");
    expect(t.conv().step).toBe("amend");
    const review = await t.send({ text: "la dirección es Gorriti 4000" });
    expect(review).toContain("Gorriti 4000");
    expect(review).toContain("AR1303");                                      // the rest stays as booked
    expect(await t.send({ replyId: "amend:keep" })).toContain("sigue como estaba");
    expect(t.changes).toEqual([]);
  });

  it("several bookings and none named: asks which", async () => {
    const t = setup(["STT-AAAA11", "STT-BBBB22"], undefined);
    expect(await t.send({ text: "quiero cambiar la hora de mi reserva a las 18" })).toContain("¿Qué reserva querés cambiar?");
    const review = await t.send({ replyId: "bk:change:STT-BBBB22" });
    expect(review).toContain("¿Qué cambiamos?");
  });

  it("a new trip is not taken as a change", () => {
    const z = cfg.zones, today = "2026-12-01";
    expect(looksLikeAmend("somos 2", extractAll("somos 2", z, today, "es-AR"), true)).toBe(true);
    expect(looksLikeAmend("cambiá la hora a las 8", extractAll("cambiá la hora a las 8", z, today, "es-AR"), false)).toBe(true);
    const nt = "quiero reservar otro viaje desde Ezeiza a Gorriti 3944, somos 2";
    expect(looksLikeAmend(nt, extractAll(nt, z, today, "es-AR"), true)).toBe(false);
    const nt2 = "Llego mañana a las 6 a Ezeiza, voy al hotel Faena";
    expect(looksLikeAmend(nt2, extractAll(nt2, z, today, "es-AR"), true)).toBe(false);
  });
});
