import { describe, expect, it } from "vitest";
import { keyProblem } from "../../src/lib/keyCheck";

describe("integration key checks", () => {
  it("catches autofilled e-mails and wrong pastes for Mercado Pago", () => {
    expect(keyProblem("MP_COLLECTOR_ID", "max.parsons@example.com")).toMatch(/solo un número/);
    expect(keyProblem("MP_COLLECTOR_ID", " 123456789 ")).toBeNull();
    expect(keyProblem("MP_ACCESS_TOKEN", "123456789")).toMatch(/APP_USR- o TEST-/);
    expect(keyProblem("MP_ACCESS_TOKEN", "APP_USR-1234567890123456-112915-abcdef")).toBeNull();
    expect(keyProblem("MP_ACCESS_TOKEN", "TEST-1234567890123456-112915-abcdef")).toBeNull();
    expect(keyProblem("MP_WEBHOOK_SECRET", "someone@example.com")).toMatch(/no es un e-mail/);
    expect(keyProblem("GOOGLE_MAPS_API_KEY", "anything")).toBeNull();
    expect(keyProblem("MP_COLLECTOR_ID", "")).toBeNull();
  });
});
