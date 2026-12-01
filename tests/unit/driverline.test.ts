import { describe, expect, it } from "vitest";
import { handleDriverLine, isEnd, type DriverLineState } from "@shared/whatsapp/driverLine.ts";
import type { InboundMessage, Outbound } from "@shared/whatsapp/meta.ts";

const msg = (m: Partial<InboundMessage>): InboundMessage => ({ id: "w1", from: "5491124892915", timestamp: 0, rawType: m.type ?? "text", type: "text", ...m });
const textOf = (r: Outbound[]) => r.map((x) => (x.type === "text" || x.type === "cta" ? x.text : "")).join("\n");
function deps(state: DriverLineState) {
  const calls: unknown[] = [];
  return { calls, d: { appUrl: "https://x.test/soytutaxi", event: async (...a: unknown[]) => { calls.push(a); return state; },
    respond: async (_d: string, _o: string, a: boolean) => ({ outcome: a ? "accepted" : "declined", reference: "STT-AB12CD" }) } };
}

describe("driver line replies", () => {
  it("GPS → available, with the END instruction", async () => {
    const { d, calls } = deps({ known: true, allowed: true, driverId: "d1", name: "Ana Ruiz", wasOnShift: false, onShift: true });
    const r = textOf(await handleDriverLine(msg({ type: "location", location: { lat: -34.58, lng: -58.43 } }), d));
    expect(calls[0]).toEqual(["5491124892915", "location", -34.58, -58.43, undefined]);
    expect(r).toContain("disponible para trabajar");
    expect(r).toContain("Send *END* to stop receiving job offers");
  });
  it("END / FIN → no more offers", async () => {
    expect(isEnd("END")).toBe(true); expect(isEnd("fin")).toBe(true); expect(isEnd("Fin.")).toBe(true); expect(isEnd("fin de semana")).toBe(false);
    const { d, calls } = deps({ known: true, allowed: true, driverId: "d1", name: "Ana", wasOnShift: true, onShift: false });
    expect(textOf(await handleDriverLine(msg({ text: "END" }), d))).toContain("ya no vas a recibir ofertas");
    expect((calls[0] as unknown[])[1]).toBe("end");
  });
  it("offer buttons are answered on the line", async () => {
    const { d } = deps({ known: true, allowed: true, driverId: "d1", name: "Ana", onShift: true });
    const out = await handleDriverLine(msg({ type: "reply", replyId: "offer:6f1c2d3e-0000-4000-8000-000000000001:a" }), d);
    expect(textOf(out)).toContain("STT-AB12CD");
    expect(textOf(out)).not.toContain("http");
    expect(out[0]).toMatchObject({ type: "text" });                          // no link in the chat (1 Dec)
    expect(JSON.stringify(out[0])).not.toContain("http");
  });
  it("unknown number → how to sign up; anything else → how to start", async () => {
    expect(textOf(await handleDriverLine(msg({ text: "hola" }), deps({ known: false }).d))).toContain("/soytutaxi/chofer");
    expect(textOf(await handleDriverLine(msg({ text: "hola" }), deps({ known: true, allowed: true, onShift: false }).d))).toContain("ubicación");
  });
});

describe("START from a computer", () => {
  it("START / INICIO switch the driver on without GPS", async () => {
    const { isStart } = await import("@shared/whatsapp/driverLine.ts");
    expect(isStart("START")).toBe(true); expect(isStart("inicio")).toBe(true); expect(isStart("start please")).toBe(false);
    const { d, calls } = deps({ known: true, allowed: true, driverId: "d1", name: "Max", wasOnShift: false, onShift: true, created: true });
    const r = textOf(await handleDriverLine(msg({ text: "start" }), d));
    expect((calls[0] as unknown[])[1]).toBe("start");
    expect(r).toContain("Bienvenido");
    expect(r).toContain("disponible para trabajar");
  });
});
