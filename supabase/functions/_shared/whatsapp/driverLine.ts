// Driver WhatsApp line (testing mode: a driver is recognised by their WhatsApp number, no login).
//   📍 location  → on shift + position on the map → "you're available"; job offers follow on this number
//   END / FIN    → off shift, no more offers
//   Aceptar / Rechazar buttons on an offer → answered here
import type { InboundMessage, Outbound } from "./meta.ts";

export interface DriverLineState {
  known: boolean; allowed?: boolean; status?: string; driverId?: string; name?: string; wasOnShift?: boolean; onShift?: boolean;
  /** Testing: this number wasn't a driver and was signed up just now from WhatsApp. */
  created?: boolean;
}
export interface DriverLineDeps {
  /** Records the event for the driver with this WhatsApp number (service-role RPC wa_driver_line). */
  event(waId: string, event: "location" | "start" | "end" | "message", lat?: number, lng?: number, name?: string): Promise<DriverLineState>;
  respond(driverId: string, offerId: string, accept: boolean): Promise<{ outcome: string; reference?: string }>;
  appUrl: string;
}

const END_RE = /^\W*(end|fin|finish|stop|salir|terminar|termin[eé]|basta|off)\W*$/i;
// From WhatsApp on a computer there is no GPS: START switches the driver on without a location.
const START_RE = /^\W*(start|inicio|iniciar|empezar|empiezo|comenzar|on|arranco|disponible)\W*$/i;
const first = (name?: string) => (name ?? "").trim().split(/\s+/)[0] ?? "";

export function isEnd(text: string | undefined): boolean { return END_RE.test(String(text ?? "").trim()); }
export function isStart(text: string | undefined): boolean { return START_RE.test(String(text ?? "").trim()); }

/** Replies for one message on the driver line. */
export async function handleDriverLine(msg: InboundMessage, deps: DriverLineDeps): Promise<Outbound[]> {
  const text = (s: string): Outbound => ({ type: "text", text: s });
  const app = `${deps.appUrl.replace(/\/$/, "")}/chofer`;
  const reply = msg.type === "reply" ? String(msg.replyId ?? "") : "";
  const offer = /^offer:([0-9a-f-]{36}):(a|d)$/.exec(reply);
  const loc = msg.type === "location" && msg.location && Number.isFinite(msg.location.lat) && Number.isFinite(msg.location.lng) ? msg.location : null;
  const event = loc ? "location" : isEnd(msg.text) ? "end" : isStart(msg.text) ? "start" : "message";
  const st = await deps.event(msg.from, event, loc?.lat, loc?.lng, msg.profileName ?? undefined);

  if (!st.known) {
    return [text(`🚕 Este número no está registrado como chofer.\nAnotate acá y te avisamos cuando te aprobemos: ${app}\n\n` +
      `This number isn't registered as a driver. Sign up here: ${app}`)];
  }
  if (!st.allowed) {
    return [text(st.status === "pending"
      ? "⏳ Tu solicitud de chofer todavía está en revisión. Te avisamos por WhatsApp cuando te aprueben.\n\nYour driver application is still under review."
      : "⛔ Tu cuenta de chofer no está activa. Escribile a la central.\n\nYour driver account isn't active. Please contact the office.")];
  }
  const name = first(st.name);
  const welcome = st.created ? `👋 ¡Bienvenido${name ? ", " + name : ""}! Ya estás dado de alta como chofer.\n\n` : "";

  if (offer && st.driverId) {
    try {
      const r = await deps.respond(st.driverId, offer[1], offer[2] === "a");
      if (r.outcome === "accepted") {
        return [{ type: "text", text: `✅ ¡El viaje ${r.reference ?? ""} es tuyo! Lo ves en la app de choferes.\n\nThe trip is yours! It's in the drivers' app.` }];
      }
      return [text(r.outcome === "declined" ? "Listo, rechazaste la oferta. / Offer declined."
        : r.outcome === "expired" ? "⌛ Esa oferta ya venció. / That offer has expired."
        : "Otro chofer tomó ese viaje primero. / Another driver took it first.")];
    } catch {
      return [text("No se pudo responder la oferta; probá de nuevo o abrí la app. / Couldn't answer the offer; try again.")];
    }
  }
  if (event === "location") {
    return [text(`${welcome}✅ ¡Listo${name ? ", " + name : ""}! Estás *disponible para trabajar*: te mandamos las ofertas de viaje por acá.\n` +
      `Mandá *FIN* cuando quieras dejar de recibir ofertas. Si te movés mucho, mandá tu ubicación 📍 de nuevo.\n\n` +
      `You're *available to work*: job offers will arrive here. Send *END* to stop receiving job offers.`)];
  }
  if (event === "start") {
    return [text(`${welcome}✅ ¡Listo${name ? ", " + name : ""}! Estás *disponible para trabajar*: te mandamos las ofertas de viaje por acá.\n` +
      `Para aparecer en el mapa mandá tu ubicación 📍 desde el teléfono. Mandá *FIN* para dejar de recibir ofertas.\n\n` +
      `You're *available to work*. Send your location 📍 from your phone to show on the map. Send *END* to stop receiving job offers.`)];
  }
  if (event === "end") {
    return [text(st.wasOnShift
      ? `⏸️ Listo${name ? ", " + name : ""}: ya no vas a recibir ofertas. Mandá tu ubicación 📍 cuando quieras volver a trabajar.\n\nYou won't receive any more job offers. Send your location 📍 to start again.`
      : "Ya estabas fuera de turno. Mandá tu ubicación 📍 para empezar a trabajar.\n\nYou were already off. Send your location 📍 to start.")];
  }
  return [text(welcome + (st.onShift
    ? `Estás disponible ✅. Las ofertas llegan por acá. Mandá *FIN* para dejar de recibirlas.\n\nYou're available ✅. Send *END* to stop receiving job offers.`
    : `Para empezar a trabajar mandá tu *ubicación* 📍 (clip 📎 → Ubicación → Enviar tu ubicación actual), o escribí *START*.\n\n` +
      `To start working, send your *location* 📍 (📎 → Location → Send your current location), or type *START*.`))];
}
