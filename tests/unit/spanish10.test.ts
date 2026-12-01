import { describe, expect, it } from "vitest";
import { extractAll, parseFlight } from "@shared/whatsapp/parse.ts";
import { doorOf } from "@shared/geo/google.ts";
import { demoOperatorConfig } from "@shared/domain/fixtures.ts";

// The 10 test messages of 1 Dec (typos, missing details, corrections), read on Tuesday 1 Dec 2026.
const z = demoOperatorConfig().zones;
const x = (t: string) => extractAll(t, z, "2026-12-01", "es-AR");

describe("Spanish WhatsApp bookings, as people really type them", () => {
  it("weekdays (with typos), 'oy' and 'aora' give the date", () => {
    expect(x("me mandas un auto para el vierne a las 21 hs?").date).toBe("2026-12-04");
    expect(x("para el lunes a las 7:45").date).toBe("2026-12-07");
    expect(x("El buelo sale a las 10:20 el sabado").date).toBe("2026-12-05");
    expect(x("el jueves a las 19:30").date).toBe("2026-12-03");
    expect(x("el martes").date).toBe("2026-12-08");              // today is Tuesday: next week's
    expect(x("un tazi para oy alas 17:15").date).toBe("2026-12-01");
    expect(x("Tazi para aora").date).toBe("2026-12-01");
  });

  it("an address after a street with a number in its name, a floor or a postcode keeps the right door", () => {
    expect(doorOf("Av. Santa Fe 3253")).toBe("3253");
    expect(doorOf("Av. 9 de Julio 1000")).toBe("1000");
    expect(doorOf("25 de Mayo 300, CABA")).toBe("300");
    expect(doorOf("Santa Fe 3253 piso 4 depto B")).toBe("3253");
    expect(doorOf("Gorriti 3944, C1414 CABA")).toBe("3944");
  });

  it("'Santa Fe 3253' is an address, not flight FE3253; a real flight still counts", () => {
    expect(parseFlight("Pasame a buscar por av santa fe 3253")).toBeNull();
    expect(parseFlight("en el vuelo AR1133")).toBe("AR1133");
    expect(parseFlight("llego con AR1303")).toBe("AR1303");
  });

  it("lower-case streets, corrections and airport typos", () => {
    expect(x("Salgo de corrientes 1659 y voy a puerto madero").placeText).toBe("Corrientes 1659");
    expect(x("Salgo de corrientes 1659 y voy a puerto madero")).toMatchObject({ direction: "city", dropoffText: "Puerto Madero" });   // no airport: a city trip
    expect(x("me buscas mañana a las 8 en san martin 850 y me llebas a ezeisa?")).toMatchObject({ placeText: "San Martin 850", airport: "EZE", direction: "to_airport" });
    expect(x("desde Av. Córdoba 1200 hasta el Obelisco. Perdón, me equivoqué: buscame en Córdoba 1280").placeText).toBe("Córdoba 1280");
    expect(x("a las 8. Bah, a las 8 y media mejor.").time).toBe("08:30");
  });

  it("'Retiro en el hotel' is picking up, not the Retiro area", () => {
    const e = x("Retiro en el Hotel Alvear Palace y voy al Aeroparque Jorge Newbery. Somos dos adultos con dos valijas.");
    expect(e).toMatchObject({ direction: "to_airport", airport: "AEP", placeText: "Hotel Alvear Palace", passengers: 2, largeBags: 2 });
    expect(e.zoneCode).toBeUndefined();
  });

  it("'the flight leaves at 10:20' is take-off, not the pickup time", () => {
    const e = x("traslado desde el hotel hilton de puerto madero al aeroparque. El buelo sale a las 10:20 el sabado.");
    expect(e.time).toBeUndefined();
    expect(e.flightDeparts).toBe("10:20");
    expect(x("Llegamos el 12 de diciembre a las 6:40 en el vuelo AR1133").time).toBe("06:40");   // arrivals: landing time is right
  });
});
