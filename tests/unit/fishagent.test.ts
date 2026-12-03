import { describe, expect, it } from "vitest";
import { AGENT_REVISION, RESPONSE_MAX_WAIT_MS, RESPONSE_WAIT_MS, TOOLS, agentConfig, bodyTemplate, fasterTurns, fishArgs, setupFishAgent, toolPayload } from "@shared/whatsapp/fishAgent.ts";

/** What Fish does: replace {{name}} with the value (escaped inside JSON strings), empty when missing. */
const render = (tpl: string, vars: Record<string, string>) =>
  tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => JSON.stringify(vars[k] ?? "").slice(1, -1));

describe("Sofía on a Fish agent", () => {
  it("every tool body is valid JSON with the call token, even with optional arguments missing or quotes in text", () => {
    for (const t of TOOLS) {
      const body = JSON.parse(render(bodyTemplate(t), { call_id: "wacid.1", stt_token: "tok", language: "en", address: 'Hotel "Alvear"', passengers: "2" }));
      expect(body).toMatchObject({ callId: "wacid.1", token: "tok", action: t.action });
      expect(typeof body.args).toBe("object");
    }
    const q = JSON.parse(render(bodyTemplate(TOOLS[0]), { call_id: "c", stt_token: "t", address: 'Hotel "Alvear"' }));
    expect(q.args.address).toBe('Hotel "Alvear"');
    expect(q.args.flight).toBe("");
  });

  it("maps Fish's string arguments back to the voice tool's shapes", () => {
    expect(fishArgs("quote", { direction: "to_airport", passengers: "2", large_bags: "1", carry_on: "", address_confirmed: "false", vehicle: "" }))
      .toMatchObject({ direction: "to_airport", passengers: 2, largeBags: 1, carryOn: 0, addressConfirmed: false, vehicleClass: "" });
    expect(fishArgs("cancel", { reference: "STT-AB12CD", confirm: "true" })).toEqual({ reference: "STT-AB12CD", confirm: true });
    expect(fishArgs("note", { note: "x", callback: "sí" })).toEqual({ note: "x", callback: true });
    expect(fishArgs("book", { quote_id: "q", name: "Ana", payment_mode: "prepaid", notes: "" })).toMatchObject({ quoteId: "q", name: "Ana", paymentMode: "prepaid", notes: "" });
  });

  it("copies the source agent's voice and conversation, without its phone transfers, with our tools and hang-up", () => {
    const c = agentConfig({ voice: { voice_id: "clara", engine: "live3", speaking_language: "es", expressive: true, speed: null },
      conversation: { interruption_sensitivity: "low", transfer_destinations: [{ phone: "+54" }] }, llm: { model: "gpt-x" }, prompt: { system_prompt: "Camila…" } }, ["t1", "t2"]);
    expect(c.voice).toEqual({ voice_id: "clara", engine: "live3", speaking_language: "es", expressive: true });
    expect(c.conversation.transfer_destinations).toBeUndefined();
    expect(c.conversation.interruption_sensitivity).toBe("low");
    expect(c.prompt.system_prompt).toContain("Sofía");           // never BCU's Camila prompt
    expect(c.llm).toEqual({ model: "google/gemini-3.5-flash-lite" });   // included in Fish's rate, not BA's model
    expect(agentConfig({ llm: { model: "x", custom: { base_url: "https://x" }, fallback: { mode: "platform" } } }, []).llm)
      .toEqual({ model: "google/gemini-3.5-flash-lite", fallback: { mode: "platform" } });
    expect(c.tools).toEqual({ enabled: true, tool_ids: ["t1", "t2"], system_tools: { hang_up_call: true, hang_up_call_farewell_mode: "off" } });
    expect(toolPayload(TOOLS[0], "https://x/fish-tool")).toMatchObject({ tool_type: "webhook", method: "POST", url: "https://x/fish-tool", error_handling: "passthrough" });
  });

  it("turn-taking: Sofía answers sooner after the caller stops, but never slower than a faster value already set", () => {
    // BA's patient settings (900 ms, "relaxed") come down to ours; Fish's default max wait (wait + 0.5 s) too.
    const c = agentConfig({ conversation: { response_wait_ms: 900, response_max_wait_ms: 2500, eagerness: "relaxed", interruption_sensitivity: "low" } }, []);
    expect(c.conversation).toMatchObject({ response_wait_ms: RESPONSE_WAIT_MS, response_max_wait_ms: RESPONSE_MAX_WAIT_MS, speculative_response: true,
      interruption_sensitivity: "low" });
    expect(c.conversation.eagerness).toBeUndefined();
    expect(fasterTurns({})).toEqual({ response_wait_ms: 500, response_max_wait_ms: 1000, speculative_response: true });
    expect(fasterTurns({ response_wait_ms: 450, response_max_wait_ms: 800 })).toEqual({ response_wait_ms: 450, response_max_wait_ms: 800, speculative_response: true });
    // Fish refuses a max wait below the wait (422).
    expect(fasterTurns({ response_wait_ms: 400, response_max_wait_ms: 0 }).response_max_wait_ms).toBe(400);
  });

  it("setup: reads the BA agent, creates tools and the agent, publishes; second run updates instead of duplicating", async () => {
    const calls: string[] = [];
    const state = { tools: [] as { id: string; name: string }[], agents: [] as { id: string; name: string }[] };
    const fetchImpl = (async (u: string, init: RequestInit) => {
      const path = String(u).replace("https://api.fish.audio", ""), m = init.method!;
      calls.push(`${m} ${path.split("?")[0]}`);
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer K");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
      if (m === "GET" && path.includes("/e0011fc732fe495c9e745955ae83a4df/config")) return ok({ voice: { voice_id: "clara", engine: "live3" } });
      if (m === "GET" && path.startsWith("/v1/agent/tools")) return ok({ items: state.tools });
      if (m === "POST" && path === "/v1/agent/tools") { const t = { id: `tool${state.tools.length}`, name: body.name }; state.tools.push(t); return ok(t); }
      if (m === "GET" && path.startsWith("/v1/agent/agents")) return ok({ items: state.agents });
      if (m === "POST" && path === "/v1/agent/agents") { const a = { id: "agentsoytutaxi0001", name: body.name }; state.agents.push(a); return ok(a); }
      if (path.endsWith("/publish")) return ok({ version_number: 1 });
      return ok({});
    }) as unknown as typeof fetch;
    const r1 = await setupFishAgent({ key: "K", toolUrl: "https://x/fish-tool", fetchImpl });
    expect(r1).toMatchObject({ agentId: "agentsoytutaxi0001", created: true, version: 1, voice: { voice_id: "clara", engine: "live3" } });
    expect(r1.toolIds).toHaveLength(TOOLS.length);
    expect(r1.latency).toMatchObject({ responseWaitMs: 500, responseMaxWaitMs: 1000, speculative: true, llmReferenceMs: null });
    calls.length = 0;
    const r2 = await setupFishAgent({ key: "K", toolUrl: "https://x/fish-tool", fetchImpl });
    expect(r2.created).toBe(false);
    expect(calls.filter((c) => c.startsWith("POST /v1/agent/tools") || c === "POST /v1/agent/agents")).toEqual([]);
    expect(calls).toContain("PATCH /v1/agent/agents/agentsoytutaxi0001/config");
    expect(r2).toMatchObject({ revision: AGENT_REVISION, toolsUpdated: TOOLS.length, toolsFailed: [] });
  });

  it("reports a tool that Fish refused to update instead of hiding it (2 Dec)", async () => {
    const tools = TOOLS.map((t, i) => ({ id: `tool${i}`, name: t.name }));
    const fetchImpl = (async (u: string, init: RequestInit) => {
      const path = String(u).replace("https://api.fish.audio", ""), m = init.method!;
      const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
      if (m === "GET" && path.startsWith("/v1/agent/tools")) return ok({ items: tools });
      if (m === "PATCH" && path === "/v1/agent/tools/tool1") return new Response("{}", { status: 500 });
      if (path.endsWith("/publish")) return ok({ version_number: 3 });
      return ok({ voice: { voice_id: "clara" } });
    }) as unknown as typeof fetch;
    const r = await setupFishAgent({ key: "K", toolUrl: "https://x/fish-tool", existingAgentId: "agentsoytutaxi0001", fetchImpl });
    expect(r.toolsFailed).toEqual([TOOLS[1].name]);
    expect(r.toolErrors[0]).toMatch(new RegExp(`^${TOOLS[1].name} → 500`));
    expect(r.toolsUpdated).toBe(TOOLS.length - 1);
    expect(r.version).toBe(3);
  });

  it("retries an update without tool_type and name when Fish refuses them", async () => {
    const tools = TOOLS.map((t, i) => ({ id: `tool${i}`, name: t.name }));
    const patched: Record<string, unknown>[] = [];
    const fetchImpl = (async (u: string, init: RequestInit) => {
      const path = String(u).replace("https://api.fish.audio", ""), m = init.method!;
      const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
      if (m === "GET" && path.startsWith("/v1/agent/tools")) return ok({ items: tools });
      if (m === "PATCH" && path.startsWith("/v1/agent/tools/")) {
        const b = JSON.parse(String(init.body));
        if ("tool_type" in b) return new Response(JSON.stringify({ detail: "tool_type: extra fields not permitted" }), { status: 422 });
        patched.push(b);
        return ok({});
      }
      if (path.endsWith("/publish")) return ok({ version_number: 4 });
      return ok({ voice: { voice_id: "clara" } });
    }) as unknown as typeof fetch;
    const r = await setupFishAgent({ key: "K", toolUrl: "https://x/fish-tool", existingAgentId: "a1", fetchImpl });
    expect(r).toMatchObject({ toolsFailed: [], toolsUpdated: TOOLS.length, version: 4 });
    expect(patched[0]).not.toHaveProperty("name");
    expect(patched[0]).toHaveProperty("description");
  });
});

it("Sofía on Fish can change a booking: tool listed, arguments mapped (01/12)", async () => {
  const { TOOLS: tools, fishArgs: map } = await import("@shared/whatsapp/fishAgent.ts");
  const t = tools.find((x) => x.name === "stt_change_booking");
  expect(t).toMatchObject({ action: "change", required: ["reference", "quote_id", "confirm", "language"] });
  expect(map("change", { reference: " STT-3YTEAR ", quote_id: "q-1", confirm: "true" })).toEqual({ reference: "STT-3YTEAR", quoteId: "q-1", confirm: true });
  expect(map("change", { reference: "STT-3YTEAR", quote_id: "q-1", confirm: "false" })).toMatchObject({ confirm: false });
});

it("Sofía's word list has the other cities' airports and zones, ahead of the rest (3 Dec)", async () => {
  const { KEYTERMS: k, mergeKeyterms: merge } = await import("@shared/whatsapp/fishAgent.ts");
  for (const w of ["Bariloche", "Mendoza", "Córdoba", "El Plumerillo", "Pajas Blancas", "Godoy Cruz", "Cerro Catedral", "Villa Carlos Paz"]) expect(k).toContain(w);
  expect(k.length).toBeLessThanOrEqual(50);
  // Even with 20 street names already tuned in the Fish console, the airports stay in.
  const tuned = Array.from({ length: 20 }, (_, i) => `Calle ${i}`);
  expect(merge(tuned)).toEqual(expect.arrayContaining(["Bariloche", "El Plumerillo", "Godoy Cruz"]));
});

it("a word list already full of our old words still gets the new airports; console street names are kept (3 Dec)", async () => {
  const { KEYTERMS: k, mergeKeyterms: merge } = await import("@shared/whatsapp/fishAgent.ts");
  const streets = Array.from({ length: 13 }, (_, i) => `Calle ${i}`);
  // What the agent held after revision 4: console streets first, then our old Buenos Aires list, cut at 50.
  const saved = [...streets, ...k.filter((w) => !["Bariloche", "Mendoza", "Córdoba", "El Plumerillo", "Pajas Blancas", "Taravella", "Godoy Cruz",
    "Chacras de Coria", "Cerro Catedral", "Bustillo", "Nueva Córdoba", "Villa Carlos Paz", "Cerro de las Rosas"].includes(w))].slice(0, 50);
  const got = merge(saved);
  expect(got).toHaveLength(50);
  expect(got.slice(0, 16)).toEqual(k.slice(0, 16));                       // airports first
  for (const s of streets) expect(got).toContain(s);                       // street names tuned in the console kept
  expect(merge(got)).toEqual(got);                                          // stable when pressed again
});
