// supabase/functions/_shared/domain/airports.ts
var DEFAULT_CITY = "Buenos Aires";
var CITY_PLACE_IATA = "CIU";
var cityOfAirport = (a) => a?.city || DEFAULT_CITY;
var cityOfZone = (z) => z?.city || DEFAULT_CITY;
var order = (a) => a.sortOrder ?? (a.iata === "EZE" ? 10 : a.iata === "AEP" ? 20 : 100);
function offeredAirports(cfg) {
  return cfg.airports.filter((a) => a.active && a.iata !== CITY_PLACE_IATA).sort((a, b) => order(a) - order(b) || a.iata.localeCompare(b.iata));
}
function airportByIata(cfg, iata) {
  const code = String(iata ?? "").toUpperCase();
  return code ? cfg.airports.find((a) => a.iata === code) : void 0;
}
function zonesForAirport(cfg, iata) {
  const active = cfg.zones.filter((z) => z.active);
  const airport = airportByIata(cfg, iata);
  if (!airport) return active;
  const city = cityOfAirport(airport);
  return active.filter((z) => cityOfZone(z) === city);
}
function airportButton(a) {
  return (a.shortName || (a.iata === "EZE" ? "Ezeiza (EZE)" : a.iata === "AEP" ? "Aeroparque (AEP)" : a.iata)).slice(0, 20);
}
function airportSpokenName(a) {
  const short = a.shortName?.replace(/\s*\([A-Z]{3}\)\s*$/, "").trim();
  return short || (a.iata === "EZE" ? "Ezeiza" : a.iata === "AEP" ? "Aeroparque" : a.name);
}
function airportsSentence(cfg, lang2) {
  const names = offeredAirports(cfg).map(airportSpokenName);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} ${lang2 === "en" ? "or" : "o"} ${names[names.length - 1]}`;
}
function departureLeadMinutes(a) {
  if (a?.departureLeadMin) return a.departureLeadMin;
  return a?.iata === "AEP" ? 120 : 180;
}
var norm = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
var escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function airportFromAliases(text2, airports) {
  const t = norm(text2);
  const pairs = airports.filter((a) => a.active && a.iata !== CITY_PLACE_IATA).flatMap((a) => (a.aliases ?? []).map((al) => [norm(al), a.iata])).filter(([al]) => al.length >= 3).sort((a, b) => b[0].length - a[0].length);
  for (const [alias, iata] of pairs) if (new RegExp(`\\b${escape(alias)}\\b`).test(t)) return iata;
  return null;
}
function arrivalBuffers(cfg, policy) {
  const out = {};
  for (const a of cfg.airports) if (a.arrivalBufferMin != null) out[a.iata] = a.arrivalBufferMin;
  return { ...out, ...policy };
}
function airportForZone(cfg, zoneCode) {
  const zone = cfg.zones.find((z) => z.code === zoneCode);
  if (!zone) return void 0;
  const same = offeredAirports(cfg).filter((a) => cityOfAirport(a) === cityOfZone(zone));
  return same.length === 1 ? same[0] : void 0;
}

// supabase/functions/_shared/whatsapp/meta.ts
var GRAPH_VERSION = "v22.0";
var enc = new TextEncoder();
function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function verifySignature(rawBody, header, appSecret) {
  if (!header || !header.startsWith("sha256=") || !appSecret) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode(rawBody)));
  return timingSafeEqual(sig, header.slice(7).toLowerCase());
}
function parseWebhook(body) {
  const out = { phoneNumberId: null, messages: [], statuses: [], calls: [] };
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value ?? {};
      if (v?.metadata?.phone_number_id) out.phoneNumberId = String(v.metadata.phone_number_id);
      const names = /* @__PURE__ */ new Map();
      for (const c of v.contacts ?? []) if (c?.wa_id) names.set(String(c.wa_id), String(c?.profile?.name ?? ""));
      for (const m of v.messages ?? []) {
        const from = String(m?.from ?? "").replace(/\D/g, "");
        if (!m?.id || !from) continue;
        const base = { id: String(m.id), from, profileName: names.get(from) || void 0, timestamp: Number(m.timestamp) || 0, rawType: String(m.type) };
        if (m.type === "text") {
          out.messages.push({ ...base, type: "text", text: String(m.text?.body ?? "").slice(0, 2e3) });
        } else if (m.type === "interactive" && m.interactive?.type === "nfm_reply") {
          let data = {};
          try {
            const j = JSON.parse(String(m.interactive?.nfm_reply?.response_json ?? "{}"));
            for (const [k, v2] of Object.entries(j ?? {})) if (k !== "flow_token" && (typeof v2 === "string" || typeof v2 === "number")) data[k] = String(v2).slice(0, 100);
          } catch {
            data = {};
          }
          out.messages.push({ ...base, type: "flow", flow: data });
        } else if (m.type === "interactive") {
          const r = m.interactive?.button_reply ?? m.interactive?.list_reply;
          out.messages.push({ ...base, type: "reply", replyId: String(r?.id ?? ""), replyTitle: String(r?.title ?? "") });
        } else if (m.type === "button") {
          out.messages.push({ ...base, type: "reply", replyId: String(m.button?.payload ?? ""), replyTitle: String(m.button?.text ?? "") });
        } else if (m.type === "location" && Number.isFinite(Number(m.location?.latitude))) {
          out.messages.push({
            ...base,
            type: "location",
            location: { lat: Number(m.location.latitude), lng: Number(m.location.longitude), name: m.location.name, address: m.location.address }
          });
        } else if (m.type === "audio" && m.audio?.id) {
          out.messages.push({ ...base, type: "audio", audio: { id: String(m.audio.id), mime: m.audio.mime_type ? String(m.audio.mime_type) : void 0 } });
        } else {
          out.messages.push({ ...base, type: "other" });
        }
      }
      for (const c of v.calls ?? []) {
        if (!c?.id || c.event !== "connect" && c.event !== "terminate") continue;
        const from = String(c.from ?? "").replace(/\D/g, "");
        out.calls.push({
          id: String(c.id),
          from,
          profileName: names.get(from) || void 0,
          event: c.event,
          sdp: c.event === "connect" && c.session?.sdp_type === "offer" ? String(c.session.sdp ?? "") : void 0,
          answerSdp: c.event === "connect" && c.session?.sdp_type === "answer" ? String(c.session.sdp ?? "") : void 0,
          status: c.status ? String(c.status) : void 0,
          duration: Number.isFinite(Number(c.duration)) ? Number(c.duration) : void 0,
          error: c.errors?.[0] ? `${c.errors[0].code}: ${c.errors[0].message ?? c.errors[0].title ?? ""}`.slice(0, 300) : void 0
        });
      }
      for (const s of v.statuses ?? []) {
        if (!s?.id || !["sent", "delivered", "read", "failed"].includes(s.status)) continue;
        out.statuses.push({
          id: String(s.id),
          status: s.status,
          recipient: String(s.recipient_id ?? ""),
          error: s.errors?.[0] ? `${s.errors[0].code}: ${s.errors[0].title ?? s.errors[0].message ?? ""}` : void 0
        });
      }
    }
  }
  return out;
}
var cut = (s, n) => s.length <= n ? s : s.slice(0, n - 1) + "\u2026";
function toGraphPayload(to, m) {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to };
  switch (m.type) {
    case "text":
      return { ...base, type: "text", text: { body: cut(m.text, 4096), preview_url: !!m.previewUrl } };
    case "call_permission":
      return { ...base, type: "interactive", interactive: {
        type: "call_permission_request",
        body: { text: cut(m.text, 1024) },
        action: { name: "call_permission_request" }
      } };
    case "buttons":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "button",
          ...m.headerImage ? { header: { type: "image", image: { link: m.headerImage } } } : {},
          body: { text: cut(m.text, 1024) },
          ...m.footer ? { footer: { text: cut(m.footer, 60) } } : {},
          action: { buttons: m.buttons.slice(0, 3).map((b) => ({ type: "reply", reply: { id: cut(b.id, 256), title: cut(b.title, 20) } })) }
        }
      };
    case "list":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "list",
          body: { text: cut(m.text, 1024) },
          ...m.footer ? { footer: { text: cut(m.footer, 60) } } : {},
          action: {
            button: cut(m.button, 20),
            sections: [{ title: cut(m.button, 24), rows: m.rows.slice(0, 10).map((r) => ({ id: cut(r.id, 200), title: cut(r.title, 24), ...r.description ? { description: cut(r.description, 72) } : {} })) }]
          }
        }
      };
    case "flow":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "flow",
          body: { text: cut(m.text, 1024) },
          ...m.footer ? { footer: { text: cut(m.footer, 60) } } : {},
          action: { name: "flow", parameters: {
            flow_message_version: "3",
            flow_id: m.flowId,
            flow_token: cut(m.token, 200),
            flow_cta: cut(m.cta, 20),
            flow_action: "navigate",
            flow_action_payload: { screen: m.screen, data: m.data }
          } }
        }
      };
    case "cta":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "cta_url",
          body: { text: cut(m.text, 1024) },
          ...m.footer ? { footer: { text: cut(m.footer, 60) } } : {},
          action: { name: "cta_url", parameters: { display_text: cut(m.button, 20), url: m.url } }
        }
      };
    case "template":
      return {
        ...base,
        type: "template",
        template: {
          name: m.name,
          language: { code: m.language },
          components: [
            ...m.params.length ? [{ type: "body", parameters: m.params.map((t) => ({ type: "text", text: cut(t, 1e3) })) }] : [],
            ...(m.buttonPayloads ?? []).map((p, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: p }] }))
          ]
        }
      };
  }
}
function previewOf(m) {
  switch (m.type) {
    case "text":
      return m.text;
    case "call_permission":
      return `\u{1F4DE} ${m.text}
[Permitir llamadas]`;
    case "buttons":
      return `${m.headerImage ? "\u{1F5BC}\uFE0F " : ""}${m.text}${m.footer ? `
${m.footer}` : ""}
[${m.buttons.map((b) => b.title).join("] [")}]`;
    case "flow":
      return `${m.text}
[\u{1F4C5} ${m.cta}]`;
    case "list":
      return `${m.text}
\u25B8 ${m.button}: ${m.rows.map((r) => r.title).join(" \xB7 ")}`;
    case "template":
      return `(plantilla ${m.name}) ${m.params.join(" \xB7 ")}`;
    case "cta":
      return `${m.text}
[\u{1F517} ${m.button}] ${m.url}`;
  }
}
function graphSender(phoneNumberId, accessToken, fetchImpl = fetch) {
  return {
    async send(to, m) {
      try {
        const r = await fetchImpl(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(toGraphPayload(to, m)),
          signal: AbortSignal.timeout(1e4)
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return { error: `${r.status} ${j?.error?.code ?? ""} ${j?.error?.message ?? ""}`.trim().slice(0, 300) };
        return { id: j?.messages?.[0]?.id };
      } catch (e) {
        return { error: `network: ${e.message}`.slice(0, 300) };
      }
    }
  };
}
function graphCalls(phoneNumberId, accessToken, fetchImpl = fetch) {
  return {
    async action(callId, action, sdp) {
      const body = { messaging_product: "whatsapp", call_id: callId, action };
      if (action === "pre_accept" || action === "accept") body.session = { sdp_type: "answer", sdp };
      try {
        const r = await fetchImpl(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/calls`, {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(1e4)
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j?.success === false) return { ok: false, error: `${r.status} ${j?.error?.code ?? ""} ${j?.error?.message ?? ""}`.trim().slice(0, 300) };
        return { ok: true };
      } catch (e) {
        return { ok: false, error: `network: ${e.message}`.slice(0, 300) };
      }
    }
  };
}

// supabase/functions/_shared/whatsapp/ai.ts
var LOVABLE_GATEWAY = "https://ai.gateway.lovable.dev/v1";
function aiRoute(cfg) {
  const key = cfg.apiKey.trim();
  const auto = key.startsWith("sk_") ? ["lovable", LOVABLE_GATEWAY, "google/gemini-3-flash-preview"] : key.startsWith("sk-or-") ? ["openrouter", "https://openrouter.ai/api/v1", "openai/gpt-4o-mini"] : key.startsWith("sk-") ? ["openai", "https://api.openai.com/v1", "gpt-4o-mini"] : key.startsWith("AIza") ? ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash"] : ["lovable", LOVABLE_GATEWAY, "google/gemini-3-flash-preview"];
  const base = (cfg.baseUrl || auto[1]).replace(/\/$/, "");
  const lovable = base.includes("ai.gateway.lovable.dev");
  const provider = cfg.baseUrl ? lovable ? "lovable" : new URL(base).hostname : auto[0];
  const model = cfg.model || (cfg.baseUrl ? lovable ? "google/gemini-3-flash-preview" : "gpt-4o-mini" : auto[2]);
  const headers = lovable ? { "Lovable-API-Key": key, "X-Lovable-AIG-SDK": "custom", "Content-Type": "application/json" } : { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  return { provider, base, model, headers };
}
function makeExtractor(cfg, fetchImpl = fetch) {
  const { provider, base, model, headers } = aiRoute(cfg);
  return {
    async extract(text2, ctx) {
      const system = [
        "You extract booking details for a taxi/transfer service in Argentina (mostly Buenos Aires) from one WhatsApp message (Rioplatense Spanish, often with typos, or English).",
        `Today is ${ctx.weekday} ${ctx.today} (America/Argentina/Buenos_Aires). The bot is currently asking for: ${ctx.awaiting}.`,
        `Airports (use the code): ${ctx.airports?.length ? ctx.airports.map((a) => `${a.code}=${a.name} (${a.city})`).join(", ") : "EZE=Ezeiza, AEP=Aeroparque Jorge Newbery"}. A city named only as where a flight goes to or comes from is not the airport of the trip; the trip's airport is where the passenger lands or takes off with us. direction is from_airport when the passenger lands/arrives and needs a ride into the city, to_airport when they are going to catch a flight, city when both places are in the city (no airport).`,
        `City zones (use the code): ${ctx.zones.map((z) => `${z.code}=${z.name}${z.city && z.city !== "Buenos Aires" ? ` (${z.city})` : ""}`).join(", ")}.`,
        "Return ONLY a JSON object with keys: direction, airport, zone, address, address_quote, dropoff, dropoff_quote, date (YYYY-MM-DD), time (HH:mm 24h), flight, passengers, large_bags, carry_on, asap, wheelchair, wheelchair_folding, wheelchair_transfer, child_seat, vehicles, split, language (es|en), wants_staff.",
        "address is the pickup (or the city end of an airport trip); dropoff is where a city trip goes. address_quote / dropoff_quote must be the EXACT words copied from the message that name that place (keep the house number as written).",
        "If the passenger corrects themselves (perd\xF3n, me equivoqu\xE9, mejor\u2026), use the corrected value only.",
        "asap is true for 'ahora', 'ya mismo', 'lo antes posible'. wheelchair is true if someone uses a wheelchair (wheelchair_folding: is it folding; wheelchair_transfer: can they move to the car seat). child_seat is true for sillita / baby or child seat. vehicles is how many cars they want (only if more than 1); split is how many people go in each car, e.g. [4,3]. A backpack (mochila) is carry_on. A baby counts as a passenger.",
        "Use null for anything not stated. Never guess or invent values. Resolve relative dates (ma\xF1ana, tomorrow, el viernes) against today. For arrivals, time is the flight's scheduled landing time.",
        "address is the street and number or hotel/building name exactly as written (not the zone)."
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
            messages: [{ role: "system", content: system }, { role: "user", content: text2.slice(0, 800) }]
          })
        });
        if (!r.ok) {
          console.warn(`ai extract (${provider} ${model}): HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 160)}`);
          return null;
        }
        const j = await r.json();
        const raw = String(j?.choices?.[0]?.message?.content ?? "").replace(/^```(?:json)?|```$/g, "").trim();
        const obj = JSON.parse(raw);
        return obj && typeof obj === "object" ? obj : null;
      } catch (err) {
        console.warn(`ai extract (${provider} ${model}) failed: ${err?.name ?? "error"}`);
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
function assistantPrompt(i) {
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
${i.awaiting !== "none" ? `The customer is in the middle of a booking; the bot is waiting for: ${i.awaiting}. Just answer their question ("answer"); the bot will repeat its question.
` : ""}
Return ONLY JSON: {"action": "...", "reply": "...", "reference": null, "language": "es"|"en"}

FACTS: ${JSON.stringify(i.facts)}
CUSTOMER: ${JSON.stringify(i.customer)}`;
}
function makeAssistant(cfg, fetchImpl = fetch) {
  const { provider, base, model, headers } = aiRoute(cfg);
  const ACTIONS = ["answer", "book", "bookings", "cancel", "change", "staff"];
  return {
    async reply(input) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs ?? 9e3);
      try {
        const r = await fetchImpl(`${base}/chat/completions`, {
          method: "POST",
          signal: ctrl.signal,
          headers,
          body: JSON.stringify({
            model,
            temperature: 0.2,
            response_format: { type: "json_object" },
            messages: [{ role: "system", content: assistantPrompt(input) }, { role: "user", content: input.text.slice(0, 1e3) }]
          })
        });
        if (!r.ok) {
          console.warn(`ai assistant (${provider} ${model}): HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 160)}`);
          return null;
        }
        const j = await r.json();
        const raw = String(j?.choices?.[0]?.message?.content ?? "").replace(/^```(?:json)?|```$/g, "").trim();
        const o = JSON.parse(raw);
        if (!o || !ACTIONS.includes(o.action)) return null;
        const reply = typeof o.reply === "string" ? o.reply.trim().slice(0, 1200) : "";
        if (o.action === "answer" && !reply) return null;
        const reference = typeof o.reference === "string" && /^[A-Z0-9-]{4,20}$/i.test(o.reference) ? o.reference.toUpperCase() : null;
        return { action: o.action, reply, reference, language: o.language === "en" || o.language === "es" ? o.language : null };
      } catch (err) {
        console.warn(`ai assistant (${provider} ${model}) failed: ${err?.name ?? "error"}`);
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

// supabase/functions/_shared/whatsapp/voiceNote.ts
var MAX_BYTES = 16 * 1024 * 1024;
var PROMPT = "Transcribe this WhatsApp voice note word for word, in the language it is spoken (usually Rioplatense Spanish or English). Return only the transcript text: no quotes, no labels, no translation, no comments. If there is no speech, return nothing.";
var clean = (s) => (s ?? "").replace(/<\|[^|]*\|>/g, " ").replace(/\s+/g, " ").trim() || null;
function base64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
async function fishAsr(f, key, m, language) {
  const form = new FormData();
  form.append("audio", new Blob([m.bytes], { type: m.mime }), `voice.${m.ext}`);
  form.append("ignore_timestamps", "true");
  form.append("tag_audio_events", "false");
  form.append("diarize", "false");
  if (language) form.append("language", language);
  const asr = await f("https://api.fish.audio/v1/asr", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, model: "transcribe-1-pro" },
    body: form
  });
  if (!asr.ok) throw new Error(`asr_${asr.status}`);
  const out = await asr.json();
  return clean(out.text);
}
async function aiAsr(f, cfg, m) {
  const r = aiRoute(cfg);
  const key = cfg.apiKey.trim();
  let res;
  if (r.provider === "openai") {
    const form = new FormData();
    form.append("file", new Blob([m.bytes], { type: m.mime }), `voice.${m.ext}`);
    form.append("model", "gpt-4o-mini-transcribe");
    res = await f(`${r.base}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
    if (!res.ok) throw new Error(`ai_asr_${res.status}`);
    return clean((await res.json()).text);
  }
  if (r.provider === "gemini") {
    res = await f("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent", {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: PROMPT }, { inline_data: { mime_type: m.mime.split(";")[0].trim(), data: base64(m.bytes) } }] }],
        generationConfig: { temperature: 0 }
      })
    });
    if (!res.ok) throw new Error(`ai_asr_${res.status}`);
    const out2 = await res.json();
    return clean(out2.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join(" "));
  }
  const model = r.provider === "lovable" || r.provider === "openrouter" ? "google/gemini-2.5-flash" : r.model;
  res = await f(`${r.base}/chat/completions`, {
    method: "POST",
    headers: r.headers,
    body: JSON.stringify({ model, temperature: 0, messages: [{ role: "user", content: [
      { type: "text", text: PROMPT },
      { type: "input_audio", input_audio: { data: base64(m.bytes), format: m.ext } }
    ] }] })
  });
  if (!res.ok) throw new Error(`ai_asr_${res.status}`);
  const out = await res.json();
  const c = out.choices?.[0]?.message?.content;
  return clean(typeof c === "string" ? c : c?.map((p) => p.text ?? "").join(" "));
}
function voiceNoteTranscriber(o) {
  const f = o.fetchImpl ?? fetch;
  return async function transcribe(mediaId) {
    if (!/^\d{5,30}$/.test(mediaId)) return null;
    const meta = await f(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, { headers: { authorization: `Bearer ${o.waToken}` } });
    if (!meta.ok) throw new Error(`media_meta_${meta.status}`);
    const info = await meta.json();
    if (!info.url) throw new Error("media_no_url");
    if ((info.file_size ?? 0) > MAX_BYTES) throw new Error("media_too_big");
    const media = await f(info.url, { headers: { authorization: `Bearer ${o.waToken}` } });
    if (!media.ok) throw new Error(`media_get_${media.status}`);
    const bytes = new Uint8Array(await media.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error("media_too_big");
    const mime = info.mime_type ?? "audio/ogg";
    const m = { bytes, mime, ext: mime.includes("mpeg") ? "mp3" : mime.includes("mp4") ? "m4a" : "ogg" };
    let fishError = null;
    if (o.fishKey) {
      try {
        return await fishAsr(f, o.fishKey, m, o.language);
      } catch (e) {
        fishError = e;
      }
    }
    if (!o.ai?.apiKey) {
      if (fishError) throw fishError;
      return null;
    }
    try {
      const text2 = await aiAsr(f, o.ai, m);
      o.log?.({ level: "info", where: "voice-note-backup", msg: mediaId, provider: aiRoute(o.ai).provider, fish: fishError?.message ?? "no_key", ok: !!text2 });
      return text2;
    } catch (e) {
      throw new Error(`${fishError?.message ?? "fish_no_key"}+${e?.message ?? e}`);
    }
  };
}

// supabase/functions/whatsapp/index.ts
import { createClient as createClient2 } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/api/store.ts
var ApiError = class extends Error {
  constructor(status3, code, message, fields, extra) {
    super(message ?? code);
    this.status = status3;
    this.code = code;
    this.fields = fields;
    this.extra = extra;
  }
};

// supabase/functions/_shared/api/supabaseStore.ts
import { createClient } from "npm:@supabase/supabase-js@2";

// supabase/functions/_shared/api/configMapping.ts
function parseDateRange(r) {
  const m = /^[[(]([^,]*),([^)\]]*)[)\]]$/.exec(r.trim());
  if (!m) throw new Error(`bad daterange ${r}`);
  return { from: m[1] || "0001-01-01", to: m[2] ? m[2] : null };
}
function rowsToConfig(op, vc, ap, zn, fr, pol) {
  const airports = ap.map((a) => ({
    id: a.id,
    iata: a.iata,
    name: a.name,
    meetingPointEs: a.meeting_point_es,
    meetingPointEn: a.meeting_point_en,
    lat: a.lat,
    lng: a.lng,
    active: a.active,
    // Per-airport settings (2 Dec); absent on databases before that migration.
    ...a.city !== void 0 ? { city: a.city } : {},
    ...a.short_name !== void 0 ? { shortName: a.short_name } : {},
    ...Array.isArray(a.aliases) ? { aliases: a.aliases } : {},
    ...a.arrival_buffer_minutes !== void 0 ? { arrivalBufferMin: a.arrival_buffer_minutes } : {},
    ...a.departure_lead_minutes !== void 0 ? { departureLeadMin: a.departure_lead_minutes } : {},
    ...a.mostly_international !== void 0 ? { mostlyInternational: a.mostly_international } : {},
    ...a.sort_order !== void 0 ? { sortOrder: a.sort_order } : {}
  }));
  const config = { ...pol.config, arrival_buffer_minutes: arrivalBuffers({ airports }, pol.config?.arrival_buffer_minutes ?? {}) };
  return {
    operatorId: op.id,
    slug: op.slug,
    name: op.name,
    timezone: op.timezone,
    demoMode: op.demo_mode,
    vehicleClasses: vc.map((v) => ({
      code: v.code,
      labelEs: v.label_es,
      labelEn: v.label_en,
      maxPassengers: v.max_passengers,
      maxLargeBags: v.max_large_bags,
      maxCarryOn: v.max_carry_on,
      maxBagUnits: v.max_bag_units,
      sortOrder: v.sort_order,
      active: v.active
    })),
    airports,
    zones: zn.map((z) => ({ id: z.id, code: z.code, name: z.name, polygon: z.polygon, active: z.active, ...z.city !== void 0 ? { city: z.city } : {} })),
    fareRules: fr.map((f) => {
      const eff = parseDateRange(String(f.effective));
      return {
        id: f.id,
        direction: f.direction,
        airportId: f.airport_id,
        zoneId: f.zone_id,
        vehicleClass: f.vehicle_class,
        rank: f.rank,
        amountMinor: Number(f.amount_minor),
        taxesMinor: Number(f.taxes_minor),
        currency: f.currency,
        estDurationMin: f.est_duration_min,
        effectiveFrom: eff.from,
        effectiveTo: eff.to,
        version: f.version,
        active: f.active,
        isDemo: f.is_demo,
        perKmMinor: f.per_km_minor == null ? null : Number(f.per_km_minor),
        minTotalMinor: f.min_total_minor == null ? null : Number(f.min_total_minor)
      };
    }),
    policy: { id: pol.id, version: pol.version, label: pol.label, isDemo: pol.is_demo, config }
  };
}

// supabase/functions/_shared/api/supabaseStore.ts
var CONFIG_TTL_MS = 6e4;
var SupabaseStore = class {
  db;
  cache = null;
  constructor(url, serviceRoleKey) {
    this.db = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  async loadConfig(slug) {
    if (this.cache && this.cache.slug === slug && Date.now() - this.cache.at < CONFIG_TTL_MS) return this.cache.cfg;
    const { data: op, error } = await this.db.from("operators").select("*").eq("slug", slug).maybeSingle();
    if (error) throw error;
    if (!op) return null;
    const [vc, ap, zn, fr, pol] = await Promise.all([
      this.db.from("vehicle_classes").select("*").eq("operator_id", op.id),
      this.db.from("airports").select("*").eq("operator_id", op.id),
      this.db.from("zones").select("*").eq("operator_id", op.id),
      this.db.from("fare_rules").select("*").eq("operator_id", op.id).eq("active", true),
      this.db.from("policies").select("*").eq("operator_id", op.id).lte("effective_from", (/* @__PURE__ */ new Date()).toISOString()).order("version", { ascending: false }).limit(1).maybeSingle()
    ]);
    for (const r of [vc, ap, zn, fr, pol]) if (r.error) throw r.error;
    if (!pol.data) return null;
    const cfg = rowsToConfig(op, vc.data, ap.data, zn.data, fr.data, pol.data);
    this.cache = { at: Date.now(), slug, cfg };
    return cfg;
  }
  async insertQuote(row) {
    const j = row.journey;
    const { data, error } = await this.db.from("quotes").insert({
      operator_id: row.operatorId,
      session_hash: row.sessionHash,
      source: row.source,
      kind: row.kind,
      direction: j.direction,
      airport_id: j.airportId,
      zone_id: j.zoneId,
      vehicle_class: row.vehicleClass,
      passengers: j.passengers,
      large_bags: j.largeBags,
      carry_on: j.carryOn,
      pickup_at: j.pickupAt,
      journey: j,
      fare: row.fare,
      amount_minor: row.fare?.totalMinor ?? null,
      currency: row.fare?.currency ?? null,
      fare_rule_id: row.fare?.fareRuleId ?? null,
      fare_rule_version: row.fare?.fareRuleVersion ?? null,
      policy_id: row.policyId,
      manual_reasons: row.manualReasons,
      expires_at: row.expiresAt
    }).select("id").single();
    if (error) throw error;
    return { id: data.id };
  }
  async createBooking(a) {
    const { data, error } = await this.db.rpc("create_booking_from_quote", {
      p_operator_id: a.operatorId,
      p_quote_id: a.quoteId,
      p_session_hash: a.sessionHash,
      p_idempotency_key: a.idempotencyKey,
      p_request_hash: a.requestHash,
      p_contact: a.contact,
      p_payment_mode: a.paymentMode,
      p_notes: a.notes,
      p_status_token_hash: a.statusTokenHash,
      p_actor_id: a.actorId,
      p_flight_exception_reason: a.flightExceptionReason,
      p_request_id: a.requestId
    });
    if (error) throw mapPgError(error);
    return { bookingId: data.booking_id, reference: data.reference, state: data.state, replay: data.replay };
  }
  async hotelByCode(code) {
    const { data, error } = await this.db.rpc("hotel_by_code", { p_code: code });
    if (error) throw mapPgError(error);
    return data ?? null;
  }
  async linkReturn(bookingId, outboundReference, outboundTokenHash) {
    const { data, error } = await this.db.rpc("booking_link_return", { p_booking: bookingId, p_outbound_ref: outboundReference, p_outbound_token_hash: outboundTokenHash });
    if (error) throw mapPgError(error);
    return data === true;
  }
  async tagReferral(bookingId, code) {
    const { data, error } = await this.db.rpc("booking_set_referral", { p_booking: bookingId, p_code: code });
    if (error) throw mapPgError(error);
    return data === true;
  }
  async getBookingStatus(reference, tokenHash) {
    const { data, error } = await this.db.rpc("get_booking_status", { p_reference: reference, p_status_token_hash: tokenHash });
    if (error) throw mapPgError(error);
    return data ?? null;
  }
  async cancelTerms(reference, tokenHash) {
    const { data, error } = await this.db.rpc("passenger_cancel_preview", { p_reference: reference, p_token_hash: tokenHash });
    if (error) throw mapPgError(error);
    return data;
  }
  async cancelBooking(reference, tokenHash, reason) {
    const { data, error } = await this.db.rpc("passenger_cancel", { p_reference: reference, p_token_hash: tokenHash, p_reason: reason });
    if (error) throw mapPgError(error);
    return data;
  }
  async rateBooking(reference, tokenHash, score, comment) {
    const { data, error } = await this.db.rpc("passenger_rate", { p_reference: reference, p_token_hash: tokenHash, p_score: score, p_comment: comment });
    if (error) throw mapPgError(error);
    return data;
  }
  async pointByCode(code) {
    const { data, error } = await this.db.rpc("pickup_point_public", { p_code: code });
    if (error) throw mapPgError(error);
    return data ?? null;
  }
  async atPoint(reference, tokenHash, code) {
    const { data, error } = await this.db.rpc("passenger_at_point", { p_reference: reference, p_token_hash: tokenHash, p_code: code });
    if (error) throw mapPgError(error);
    return data;
  }
  async arrivalUpdate(reference, tokenHash, status3, door) {
    const { data, error } = await this.db.rpc("passenger_arrival", { p_reference: reference, p_token_hash: tokenHash, p_status: status3, p_door: door });
    if (error) throw mapPgError(error);
    return data;
  }
  async resolveActor(bearer, operatorId) {
    const { data, error } = await this.db.auth.getUser(bearer);
    if (error || !data?.user) return null;
    const { data: rows } = await this.db.from("memberships").select("role").eq("operator_id", operatorId).eq("user_id", data.user.id).eq("active", true);
    const roles = (rows ?? []).map((r) => r.role);
    return roles.length ? { userId: data.user.id, roles } : null;
  }
};
function mapPgError(e) {
  if (e.code === "P0001" && e.message) {
    const status3 = Number(e.details) || 422;
    return new ApiError(status3, e.message, e.hint ?? e.message);
  }
  if (e.code === "23P01") return new ApiError(409, "schedule_conflict", "Driver or vehicle already has an overlapping job.");
  return new Error(`db_error:${e.code ?? "unknown"}`);
}

// supabase/functions/_shared/domain/crypto.ts
var enc2 = new TextEncoder();
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function toBase64Url(buf) {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256Hex(input) {
  return toHex(await crypto.subtle.digest("SHA-256", enc2.encode(input)));
}
async function hmacBase64Url(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc2.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBase64Url(await crypto.subtle.sign("HMAC", key, enc2.encode(message)));
}
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value;
  const keys = Object.keys(obj).filter((k) => obj[k] !== void 0).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
async function deriveStatusToken(secret, operatorId, idempotencyKey) {
  return hmacBase64Url(secret, `status:${operatorId}:${idempotencyKey}`);
}
async function sessionHash(sessionId) {
  return sha256Hex(`session:${sessionId}`);
}

// supabase/functions/_shared/domain/route.ts
function routeLabel(r) {
  const short = (s) => (s ?? "").split(",")[0].trim();
  if (r.direction === "city") {
    const a = short(r.pickup) || r.zone || "Ciudad", b = short(r.dropoff);
    return b ? `\u{1F3D9}\uFE0F ${a} \u2192 ${b}` : `\u{1F3D9}\uFE0F ${a}`;
  }
  return r.direction === "from_airport" ? `${r.airport ?? ""} \u2192 ${r.zone ?? ""}` : `${r.zone ?? ""} \u2192 ${r.airport ?? ""}`;
}

// supabase/functions/_shared/domain/capacity.ts
var LARGE_BAG_UNITS = 2;
var CARRY_ON_UNITS = 1;
function eligibilityReasons(vc, load) {
  const reasons = [];
  if (!vc.active) reasons.push("class_inactive");
  if (load.passengers > vc.maxPassengers) reasons.push("too_many_passengers");
  if (load.largeBags > vc.maxLargeBags) reasons.push("too_many_large_bags");
  if (load.carryOn > vc.maxCarryOn) reasons.push("too_many_carry_on");
  if (vc.maxBagUnits !== null) {
    const units = load.largeBags * LARGE_BAG_UNITS + load.carryOn * CARRY_ON_UNITS;
    if (units > vc.maxBagUnits) reasons.push("combined_baggage_exceeded");
  }
  return reasons;
}
function orderedClasses(classes) {
  return [...classes].filter((c) => c.active).sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
}

// supabase/functions/_shared/domain/fare.ts
function effectiveOn(rule, date) {
  return rule.effectiveFrom <= date && (rule.effectiveTo === null || date < rule.effectiveTo);
}
function matchFare(rules, q) {
  const candidates = rules.filter(
    (r) => r.active && r.direction === q.direction && r.airportId === q.airportId && r.vehicleClass === q.vehicleClass && (r.zoneId === null || r.zoneId === q.zoneId) && effectiveOn(r, q.pickupLocalDate)
  );
  if (candidates.length === 0) return { ok: false, reason: "no_fare_rule", candidates: [] };
  const specificity = (r) => r.zoneId === null ? 1 : 0;
  candidates.sort((a, b) => a.rank - b.rank || specificity(a) - specificity(b) || a.id.localeCompare(b.id));
  const [best, second] = candidates;
  if (second && second.rank === best.rank && specificity(second) === specificity(best)) {
    return { ok: false, reason: "ambiguous_fare_rules", candidates: candidates.map((c) => c.id) };
  }
  return {
    ok: true,
    rule: best,
    fare: {
      baseMinor: best.amountMinor,
      taxesMinor: best.taxesMinor,
      totalMinor: best.amountMinor + best.taxesMinor,
      currency: best.currency,
      fareRuleId: best.id,
      fareRuleVersion: best.version,
      estDurationMin: best.estDurationMin,
      isDemo: best.isDemo
    }
  };
}
function formatMoney(amountMinor, currency, locale) {
  return new Intl.NumberFormat(locale === "en" ? "en-US" : "es-AR", {
    style: "currency",
    currency,
    currencyDisplay: "code"
  }).format(amountMinor / 100);
}

// supabase/functions/_shared/domain/geo.ts
function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects = yi > lat !== yj > lat && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}
function pointInZone(lng, lat, zone) {
  return zone.polygon.length > 0 && pointInRing(lng, lat, zone.polygon[0]);
}
function zonesContaining(lng, lat, zones) {
  return zones.filter((z) => z.active && pointInZone(lng, lat, z));
}
function kmToZone(lng, lat, zone) {
  if (pointInZone(lng, lat, zone)) return 0;
  const ring = zone.polygon[0] ?? [];
  const kx = 111.32 * Math.cos(lat * Math.PI / 180), ky = 110.57;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ax = (ring[j][0] - lng) * kx, ay = (ring[j][1] - lat) * ky, bx = (ring[i][0] - lng) * kx, by = (ring[i][1] - lat) * ky;
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
function zoneFor(lng, lat, zones, maxKm = 1.5) {
  const inside = zonesContaining(lng, lat, zones)[0];
  if (inside) return inside;
  let best, bestKm = Infinity;
  for (const z of zones) {
    if (!z.active || !z.polygon.length) continue;
    const km2 = kmToZone(lng, lat, z);
    if (km2 < bestKm) {
      bestKm = km2;
      best = z;
    }
  }
  return bestKm <= maxKm ? best : void 0;
}
function isValidLatLng(lat, lng) {
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

// supabase/functions/_shared/domain/time.ts
var OPERATOR_TZ = "America/Argentina/Buenos_Aires";
var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
var TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function isValidLocalDate(s) {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
function isValidLocalTime(s) {
  return TIME_RE.test(s);
}
var fmtCache = /* @__PURE__ */ new Map();
function fmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short"
    });
    fmtCache.set(tz, f);
  }
  return f;
}
var WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function zonedParts(instant, tz = OPERATOR_TZ) {
  const out = {};
  for (const p of fmt(tz).formatToParts(instant)) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WD[out.weekday]
  };
}
function offsetMs(instant, tz) {
  const p = zonedParts(instant, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1e3) * 1e3;
}
function localToUtc(date, time, tz = OPERATOR_TZ) {
  if (!isValidLocalDate(date) || !isValidLocalTime(time)) throw new Error(`invalid local date/time ${date} ${time}`);
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wall - offsetMs(new Date(wall), tz);
  guess = wall - offsetMs(new Date(guess), tz);
  return new Date(guess);
}
function utcToLocalDate(instant, tz = OPERATOR_TZ) {
  const p = zonedParts(instant, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
function utcToLocalTime(instant, tz = OPERATOR_TZ) {
  const p = zonedParts(instant, tz);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}
function addMinutes(d, minutes) {
  return new Date(d.getTime() + minutes * 6e4);
}
function addDaysLocal(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

// supabase/functions/_shared/domain/quote.ts
var FLIGHT_RE = /^[A-Z0-9]{2}[A-Z]?[0-9]{1,4}[A-Z]?$/;
function normalizeFlight(raw) {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}
var int = (v) => typeof v === "number" && Number.isInteger(v);
function computeQuote(input, cfg, opts) {
  if (input.direction === "city") return computeCityQuote(input, cfg, opts);
  const errors = [];
  const pol = cfg.policy.config;
  const tz = cfg.timezone;
  if (input.direction !== "from_airport" && input.direction !== "to_airport") errors.push({ field: "direction", code: "invalid" });
  const airport = cfg.airports.find((a) => a.active && a.iata === String(input.airport ?? "").toUpperCase());
  if (!airport) errors.push({ field: "airport", code: "unsupported_airport" });
  const zone = cfg.zones.find((z) => z.active && z.code === input.zoneCode);
  if (!zone) errors.push({ field: "zoneCode", code: "outside_service_area" });
  else if (airport && cityOfZone(zone) !== cityOfAirport(airport)) errors.push({ field: "zoneCode", code: "zone_not_served_from_airport" });
  const text2 = String(input.place?.text ?? "").trim();
  if (text2.length < 3) errors.push({ field: "place.text", code: "required" });
  if (text2.length > 300) errors.push({ field: "place.text", code: "too_long" });
  for (const [f, max] of [["passengers", 60], ["largeBags", 60], ["carryOn", 60]]) {
    const v = input[f];
    if (!int(v) || v < (f === "passengers" ? 1 : 0) || v > max) errors.push({ field: f, code: "invalid_count" });
  }
  if (!isValidLocalDate(input.date)) errors.push({ field: "date", code: "invalid_date" });
  if (!isValidLocalTime(input.time)) errors.push({ field: "time", code: "invalid_time" });
  let flight = null;
  if (input.flightDesignator) {
    flight = normalizeFlight(input.flightDesignator);
    if (!FLIGHT_RE.test(flight)) errors.push({ field: "flightDesignator", code: "invalid_flight" });
  }
  let verified = false;
  const lat = input.place?.lat ?? null;
  const lng = input.place?.lng ?? null;
  if (lat !== null || lng !== null) {
    if (!isValidLatLng(lat, lng)) {
      errors.push({ field: "place.coordinates", code: "invalid_coordinates" });
    } else if (zone) {
      if (pointInZone(lng, lat, zone) || zoneFor(lng, lat, cfg.zones)?.id === zone.id) {
        verified = true;
      } else {
        const actual = zonesContaining(lng, lat, cfg.zones);
        errors.push({ field: "place.coordinates", code: actual.length ? "location_zone_mismatch" : "outside_service_area" });
      }
    }
  }
  if (errors.length || !airport || !zone) return { kind: "invalid", errors };
  let pickupAt;
  let flightInfo = null;
  if (input.direction === "from_airport") {
    const arrival = localToUtc(input.date, input.time, tz);
    let buffer = pol.arrival_buffer_minutes[airport.iata] ?? airport.arrivalBufferMin ?? 45;
    if (input.pickupTime && isValidLocalTime(input.pickupTime)) {
      for (const day2 of [input.date, addDaysLocal(input.date, 1)]) {
        const asked = localToUtc(day2, input.pickupTime, tz);
        const mins = Math.round((asked.getTime() - arrival.getTime()) / 6e4);
        if (mins >= 0 && mins <= 360) {
          buffer = mins;
          break;
        }
      }
    }
    pickupAt = addMinutes(arrival, buffer);
    if (flight) {
      flightInfo = {
        designator: flight,
        localArrivalDate: input.date,
        scheduledArrivalAt: arrival.toISOString(),
        scheduledArrivalLocal: input.time,
        bufferMinutes: buffer
      };
    }
  } else {
    pickupAt = localToUtc(input.date, input.time, tz);
  }
  const earliest = addMinutes(opts.now, pol.lead_time_minutes);
  if (pickupAt < earliest) errors.push({ field: "time", code: pickupAt < opts.now ? "in_past" : "inside_lead_time" });
  const latestDate = addDaysLocal(utcToLocalDate(opts.now, tz), pol.max_advance_days);
  if (input.date > latestDate) errors.push({ field: "date", code: "too_far_ahead" });
  if (errors.length) return { kind: "invalid", errors };
  const cityPlace = {
    label: text2,
    originalText: String(input.place.text),
    lat,
    lng,
    verified,
    zoneCode: zone.code,
    kind: "address"
  };
  const airportPlace = {
    label: `${airport.name} (${airport.iata})`,
    originalText: airport.iata,
    lat: airport.lat,
    lng: airport.lng,
    verified: true,
    zoneCode: null,
    kind: "airport"
  };
  const journey = {
    direction: input.direction,
    airportIata: airport.iata,
    airportId: airport.id,
    zoneId: zone.id,
    zoneCode: zone.code,
    pickup: input.direction === "from_airport" ? airportPlace : cityPlace,
    dropoff: input.direction === "from_airport" ? cityPlace : airportPlace,
    pickupAt: pickupAt.toISOString(),
    pickupLocalDate: utcToLocalDate(pickupAt, tz),
    pickupLocalTime: utcToLocalTime(pickupAt, tz),
    flight: flightInfo,
    passengers: input.passengers,
    largeBags: input.largeBags,
    carryOn: input.carryOn,
    locale: input.locale === "en" ? "en" : "es-AR"
  };
  const load = { passengers: input.passengers, largeBags: input.largeBags, carryOn: input.carryOn };
  const options = orderedClasses(cfg.vehicleClasses).map((vc) => {
    const reasons = eligibilityReasons(vc, load);
    const match2 = matchFare(cfg.fareRules, {
      direction: input.direction,
      airportId: airport.id,
      zoneId: zone.id,
      vehicleClass: vc.code,
      pickupLocalDate: journey.pickupLocalDate
    });
    return {
      code: vc.code,
      eligible: reasons.length === 0,
      reasons,
      amountMinor: match2.ok ? match2.fare.totalMinor : null,
      currency: match2.ok ? match2.fare.currency : null
    };
  });
  let chosen = null;
  if (input.vehicleClass) {
    const opt = options.find((o) => o.code === input.vehicleClass);
    if (!opt) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "unknown_vehicle_class" }], options };
    if (!opt.eligible) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "vehicle_not_eligible" }], options };
    chosen = opt.code;
  } else {
    chosen = options.find((o) => o.eligible && o.amountMinor !== null)?.code ?? options.find((o) => o.eligible)?.code ?? null;
  }
  if (!chosen) return { kind: "manual", journey, vehicleClass: null, reasons: ["no_vehicle_fits"], options };
  const match = matchFare(cfg.fareRules, {
    direction: input.direction,
    airportId: airport.id,
    zoneId: zone.id,
    vehicleClass: chosen,
    pickupLocalDate: journey.pickupLocalDate
  });
  if (!match.ok) return { kind: "manual", journey, vehicleClass: chosen, reasons: [match.reason], options };
  return { kind: "priced", journey, vehicleClass: chosen, fare: match.fare, options };
}
var CITY_ROAD_FACTOR = 1.35;
var CITY_IATA = "CIU";
var CITY_CENTRE = { lat: -34.6037, lng: -58.3816 };
var CITY_MAX_KM_FROM_CENTRE = 60;
var CITY_MAX_TRIP_KM = 120;
function kmBetween(a, b) {
  const r = (x) => x * Math.PI / 180, R = 6371;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function cityFare(rule, km2) {
  const ride = rule.amountMinor + Math.round((rule.perKmMinor ?? 0) * km2);
  return Math.max(ride, rule.minTotalMinor ?? 0) + rule.taxesMinor;
}
function computeCityQuote(input, cfg, opts) {
  const errors = [];
  const pol = cfg.policy.config, tz = cfg.timezone;
  const city = cfg.airports.find((a2) => a2.iata === CITY_IATA);
  if (!city) errors.push({ field: "direction", code: "city_trips_off" });
  const from = String(input.place?.text ?? "").trim(), to = String(input.dropoff?.text ?? "").trim();
  if (from.length < 3) errors.push({ field: "place.text", code: "required" });
  if (to.length < 3) errors.push({ field: "dropoff.text", code: "required" });
  if (from.length > 300) errors.push({ field: "place.text", code: "too_long" });
  if (to.length > 300) errors.push({ field: "dropoff.text", code: "too_long" });
  for (const [f, max] of [["passengers", 60], ["largeBags", 60], ["carryOn", 60]]) {
    const v = input[f];
    if (!int(v) || v < (f === "passengers" ? 1 : 0) || v > max) errors.push({ field: f, code: "invalid_count" });
  }
  if (!isValidLocalDate(input.date)) errors.push({ field: "date", code: "invalid_date" });
  if (!isValidLocalTime(input.time)) errors.push({ field: "time", code: "invalid_time" });
  const pt = (p) => p && isValidLatLng(p.lat ?? null, p.lng ?? null) ? { lat: p.lat, lng: p.lng } : null;
  const a = pt(input.place), b = pt(input.dropoff);
  for (const [field, p] of [["place.coordinates", a], ["dropoff.coordinates", b]]) {
    if (p && kmBetween(p, CITY_CENTRE) > CITY_MAX_KM_FROM_CENTRE) errors.push({ field, code: "outside_service_area" });
  }
  const raw = typeof input.distanceKm === "number" && input.distanceKm > 0 ? input.distanceKm : input.distanceKm !== null && a && b ? kmBetween(a, b) * CITY_ROAD_FACTOR : null;
  const km2 = raw !== null ? Math.round(raw * 10) / 10 : null;
  if (km2 !== null && km2 > CITY_MAX_TRIP_KM) errors.push({ field: "dropoff.text", code: "outside_service_area" });
  if (errors.length || !city) return { kind: "invalid", errors };
  const pickupAt = localToUtc(input.date, input.time, tz);
  if (pickupAt < addMinutes(opts.now, pol.lead_time_minutes)) {
    errors.push({ field: "time", code: pickupAt < opts.now ? "in_past" : "inside_lead_time" });
  }
  if (input.date > addDaysLocal(utcToLocalDate(opts.now, tz), pol.max_advance_days)) errors.push({ field: "date", code: "too_far_ahead" });
  if (errors.length) return { kind: "invalid", errors };
  const zone = (input.zoneCode ? cfg.zones.find((z) => z.active && z.code === input.zoneCode) : void 0) ?? (a ? zoneFor(a.lng, a.lat, cfg.zones, 3) : void 0);
  const place = (p, at, zoneCode) => ({
    label: String(p.text).trim(),
    originalText: String(p.text),
    lat: at?.lat ?? null,
    lng: at?.lng ?? null,
    verified: !!at,
    zoneCode,
    kind: "address"
  });
  const journey = {
    direction: "city",
    airportIata: city.iata,
    airportId: city.id,
    zoneId: zone?.id ?? null,
    zoneCode: zone?.code ?? "",
    pickup: place(input.place, a, zone?.code ?? null),
    dropoff: place(input.dropoff, b, b ? zoneFor(b.lng, b.lat, cfg.zones, 3)?.code ?? null : null),
    pickupAt: pickupAt.toISOString(),
    pickupLocalDate: utcToLocalDate(pickupAt, tz),
    pickupLocalTime: utcToLocalTime(pickupAt, tz),
    flight: null,
    passengers: input.passengers,
    largeBags: input.largeBags,
    carryOn: input.carryOn,
    locale: input.locale === "en" ? "en" : "es-AR",
    distanceKm: km2
  };
  const load = { passengers: input.passengers, largeBags: input.largeBags, carryOn: input.carryOn };
  const rule = (code) => {
    const m = matchFare(cfg.fareRules, { direction: "city", airportId: city.id, zoneId: zone?.id ?? "", vehicleClass: code, pickupLocalDate: journey.pickupLocalDate });
    return m.ok ? m.rule : null;
  };
  const options = orderedClasses(cfg.vehicleClasses).map((vc) => {
    const reasons = eligibilityReasons(vc, load);
    const r2 = rule(vc.code);
    return {
      code: vc.code,
      eligible: reasons.length === 0,
      reasons,
      amountMinor: r2 && km2 !== null ? cityFare(r2, km2) : null,
      currency: r2 && km2 !== null ? r2.currency : null
    };
  });
  let chosen;
  if (input.vehicleClass) {
    const opt = options.find((o) => o.code === input.vehicleClass);
    if (!opt) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "unknown_vehicle_class" }], options };
    if (!opt.eligible) return { kind: "invalid", errors: [{ field: "vehicleClass", code: "vehicle_not_eligible" }], options };
    chosen = opt.code;
  } else {
    chosen = options.find((o) => o.eligible && o.amountMinor !== null)?.code ?? options.find((o) => o.eligible)?.code ?? null;
  }
  if (!chosen) return { kind: "manual", journey, vehicleClass: null, reasons: ["no_vehicle_fits"], options };
  if (km2 === null) return { kind: "manual", journey, vehicleClass: chosen, reasons: ["address_not_on_map"], options };
  const r = rule(chosen);
  if (!r) return { kind: "manual", journey, vehicleClass: chosen, reasons: ["no_fare_rule"], options };
  const total = cityFare(r, km2);
  return { kind: "priced", journey, vehicleClass: chosen, options, fare: {
    baseMinor: total - r.taxesMinor,
    taxesMinor: r.taxesMinor,
    totalMinor: total,
    currency: r.currency,
    fareRuleId: r.id,
    fareRuleVersion: r.version,
    isDemo: r.isDemo,
    estDurationMin: Math.max(10, Math.round(input.durationMin ?? km2 / 22 * 60 + 5))
  } };
}

// supabase/functions/_shared/geo/areas.ts
var fold = (x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
var BARRIOS = [
  "agronomia",
  "almagro",
  "balvanera",
  "barracas",
  "belgrano",
  "boedo",
  "caballito",
  "chacarita",
  "coghlan",
  "colegiales",
  "constitucion",
  "flores",
  "floresta",
  "la boca",
  "boca",
  "la paternal",
  "paternal",
  "liniers",
  "mataderos",
  "monte castro",
  "montserrat",
  "monserrat",
  "nueva pompeya",
  "pompeya",
  "nunez",
  "palermo",
  "palermo soho",
  "palermo hollywood",
  "palermo chico",
  "parque avellaneda",
  "parque chacabuco",
  "parque chas",
  "parque patricios",
  "puerto madero",
  "recoleta",
  "retiro",
  "saavedra",
  "san cristobal",
  "san nicolas",
  "san telmo",
  "velez sarsfield",
  "versalles",
  "villa crespo",
  "villa del parque",
  "villa devoto",
  "devoto",
  "villa general mitre",
  "villa lugano",
  "lugano",
  "villa luro",
  "villa ortuzar",
  "villa pueyrredon",
  "villa real",
  "villa riachuelo",
  "villa santa rita",
  "villa soldati",
  "villa urquiza",
  "microcentro",
  "centro",
  "once",
  "abasto",
  "las canitas",
  "barrio norte",
  "congreso",
  "tribunales",
  "capital",
  "capital federal",
  "caba"
];
function areaOnly(text2, zoneNames = []) {
  const t = fold(text2).replace(/^(a |al |en |por |el |la |barrio (de )?)+/, "").replace(/[.,!?]+$/, "").trim();
  const zone = zoneNames.find((z) => fold(z) === t);
  if (zone) return zone;
  return BARRIOS.includes(t) ? text2.trim().replace(/^(a |al |en |por |el |la )/i, "").replace(/^\p{L}/u, (c) => c.toUpperCase()) : null;
}

// supabase/functions/_shared/whatsapp/parse.ts
function parsePickupTime(text2) {
  const t = strip(text2);
  const m = /\b(?:pasa(?:me|nos)? a buscar|pasen a buscar(?:me|nos)?|busca(?:me|nos)|me busques|nos busques|me buscas|nos buscas|retira(?:me|nos)|pick (?:me|us) up)\b/.exec(t);
  if (!m) return bookedCarTime(text2);
  const rest = t.slice(m.index + m[0].length).split(/[.?!;]/)[0];
  if (!/\d|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce/.test(rest)) return null;
  return parseTime(rest.startsWith(" a l") || rest.startsWith(" at") ? rest : ` a las ${rest.replace(/^\s*(?:a |at )?/, "")}`) ?? null;
}
function bookedCarTime(text2) {
  const plain = String(text2 ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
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
var ASAP = /\b(?:(?:para|tazi|taxi|auto|remis|uno|un auto)\s+(?:ahora|aora|ahorita)\b|(?:ahora|aora) mismo|ya mismo|lo antes posible|lo mas pronto posible|cuanto antes|lo antes que se pueda|asap|as soon as possible|right now|right away)/;
var SMALL_NUM = {
  un: 1,
  uno: 1,
  una: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8
};
var numWord = (w) => /^\d{1,2}$/.test(w) ? +w : SMALL_NUM[w] ?? null;
function parseSpecial(text2) {
  const t = strip(text2), out = {};
  if (ASAP.test(t)) out.asap = true;
  if (/silla de ruedas|sillas de ruedas|wheel ?chair/.test(t)) {
    const w = {};
    if (/no (?:es )?plegable|not fold|doesn'?t fold|no se pliega/.test(t)) w.folding = false;
    else if (/plegable|se pliega|folding|folds/.test(t)) w.folding = true;
    if (/no puede (?:pasar(?:se)?|subir(?:se)?) al asiento|can'?t (?:transfer|move) to|cannot (?:transfer|move) to/.test(t)) w.transfer = false;
    else if (/(?:puede|pueden) (?:pasar(?:se)?|subir(?:se)?) al asiento|transfer to (?:a |the )?seat|move to (?:a |the )?seat/.test(t)) w.transfer = true;
    out.wheelchair = w;
  }
  if (/\bsillita|silla (?:de |para )?(?:bebe|nene|nena|chico|auto|infantil|nino)|butaca|booster|huevito|child ?seat|baby ?seat|car ?seat/.test(t)) out.childSeat = true;
  const v = /\b(\d|dos|tres|cuatro|two|three|four)\s+(?:taxis|tazis|autos|coches|remises|remis|vehiculos|cars|cabs|camionetas|vans)\b/.exec(t);
  if (v && (numWord(v[1]) ?? 0) >= 2) out.vehicles = numWord(v[1]);
  const sp = /\b(\w+)\s+(?:en|in)\s+(?:un|uno|one|el primer|the first)\s*(?:auto|taxi|car|coche)?\b[^.?!]*?\b(?:y|and)\s+(\w+)\s+(?:en|in)\s+(?:el otro|otro|the other|another)/.exec(t);
  if (sp && numWord(sp[1]) && numWord(sp[2])) {
    out.split = [numWord(sp[1]), numWord(sp[2])];
    out.vehicles ??= 2;
  }
  return out;
}
var strip = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
var MONTHS = {
  ene: 1,
  enero: 1,
  jan: 1,
  january: 1,
  feb: 2,
  febrero: 2,
  february: 2,
  mar: 3,
  marzo: 3,
  march: 3,
  abr: 4,
  abril: 4,
  apr: 4,
  april: 4,
  may: 5,
  mayo: 5,
  jun: 6,
  junio: 6,
  june: 6,
  jul: 7,
  julio: 7,
  july: 7,
  ago: 8,
  agosto: 8,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  septiembre: 9,
  setiembre: 9,
  september: 9,
  oct: 10,
  octubre: 10,
  october: 10,
  nov: 11,
  noviembre: 11,
  november: 11,
  dic: 12,
  diciembre: 12,
  dec: 12,
  december: 12
};
var WEEKDAYS = {
  domingo: 0,
  sunday: 0,
  lunes: 1,
  monday: 1,
  martes: 2,
  tuesday: 2,
  miercoles: 3,
  wednesday: 3,
  jueves: 4,
  jueve: 4,
  thursday: 4,
  viernes: 5,
  vierne: 5,
  friday: 5,
  sabado: 6,
  saturday: 6
};
var iso = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
function withYear(today, m, d) {
  const y = Number(today.slice(0, 4));
  const a = iso(y, m, d);
  if (!isValidLocalDate(a)) return null;
  return a >= today ? a : isValidLocalDate(iso(y + 1, m, d)) ? iso(y + 1, m, d) : null;
}
function parseDate(text2, today, locale) {
  const t = strip(text2);
  if (/\bpasado manana\b|\bday after tomorrow\b/.test(t)) return { date: addDaysLocal(today, 2) };
  if (/\bmanana\b|\btomorrow\b|\btmrw\b/.test(t)) return { date: addDaysLocal(today, 1) };
  if (/\b(hoy|oy|ahora|aora|ya mismo|today|tonight|now|asap)\b|\besta noche\b/.test(t)) return { date: today };
  const wd = /\b(lunes|martes|miercoles|jueves?|viernes?|sabado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.exec(t);
  if (wd) {
    const n = WEEKDAYS[wd[1]];
    const now = (/* @__PURE__ */ new Date(`${today}T12:00:00Z`)).getUTCDay();
    return { date: addDaysLocal(today, (n - now + 7) % 7 || 7) };
  }
  let m = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/.exec(t);
  if (m) {
    const d = iso(+m[1], +m[2], +m[3]);
    return isValidLocalDate(d) ? { date: d } : null;
  }
  for (const x of t.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:de\s+)?([a-z]{3,10})\b/g)) {
    if (MONTHS[x[2]]) {
      const d = withYear(today, MONTHS[x[2]], +x[1]);
      return d ? { date: d } : null;
    }
  }
  for (const x of t.matchAll(/\b([a-z]{3,10})\s+(\d{1,2})(?:st|nd|rd|th)?\b/g)) {
    if (MONTHS[x[1]]) {
      const d = withYear(today, MONTHS[x[1]], +x[2]);
      return d ? { date: d } : null;
    }
  }
  m = /\b(\d{1,2})([/.-])(\d{1,2})(?:[/.-](\d{2,4}))?\b/.exec(t);
  if (m && m[2] === "." && !m[4] && +m[1] <= 23 && m[3].length === 2 && +m[3] <= 59) m = null;
  if (m) {
    m = [m[0], m[1], m[3], m[4]];
    const a = +m[1], b = +m[2];
    const year = m[3] ? m[3].length === 2 ? 2e3 + +m[3] : +m[3] : null;
    const mk = (mo, d) => year ? isValidLocalDate(iso(year, mo, d)) ? iso(year, mo, d) : null : withYear(today, mo, d);
    const dayFirst = mk(b, a), monthFirst = mk(a, b);
    if (locale === "en" && dayFirst && monthFirst && dayFirst !== monthFirst) return { options: [dayFirst, monthFirst] };
    const pick = locale === "en" ? monthFirst ?? dayFirst : dayFirst ?? monthFirst;
    return pick ? { date: pick } : null;
  }
  return null;
}
function parseTime(text2) {
  const t = clockWords(strip(text2));
  let m = /\b([01]?\d|2[0-3])[:.h]([0-5]\d)\s*(am|pm|a\.?m\.?|p\.?m\.?)?\b/.exec(t);
  if (m) return fmt2(+m[1], +m[2], m[3]);
  m = /\b(1[0-2]|0?[1-9])\s*(am|pm|a\.m\.|p\.m\.)\b/.exec(t);
  if (m) return fmt2(+m[1], 0, m[2]);
  m = /\b([01]?\d|2[0-3])\s*(?:hs|hrs|h|horas)\b/.exec(t);
  if (m) return fmt2(+m[1], 0);
  m = /\ba las\s+([01]?\d|2[0-3])\b/.exec(t);
  if (m) return fmt2(+m[1], 0);
  m = /^\s*([01]?\d|2[0-3])\s*$/.exec(t);
  if (m) return fmt2(+m[1], 0);
  return null;
}
var HOURS = {
  una: 1,
  uno: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
  trece: 13,
  catorce: 14,
  quince: 15,
  dieciseis: 16,
  diecisiete: 17,
  dieciocho: 18,
  diecinueve: 19,
  veinte: 20,
  veintiuna: 21,
  veintiuno: 21,
  veintidos: 22,
  veintitres: 23
};
var MINUTES = {
  "y media": 30,
  "y cuarto": 15,
  "menos cuarto": -15,
  "y diez": 10,
  "y veinte": 20,
  "y cinco": 5,
  "y quince": 15,
  "y cuarenta": 40,
  "y cuarenta y cinco": 45,
  "menos diez": -10,
  "menos cinco": -5
};
function clockWords(t) {
  const hourWord = Object.keys(HOURS).sort((x, y) => y.length - x.length).join("|");
  const minWord = Object.keys(MINUTES).sort((x, y) => y.length - x.length).join("|");
  const re = new RegExp(`\\ba (?:las|la)\\s+(${hourWord}|\\d{1,2})(?:\\s+(${minWord}))?(?:\\s+(?:hs|horas))?(?:\\s+(?:de la|a la|por la)\\s+(manana|madrugada|tarde|noche))?\\b(?![:.]\\d)`, "g");
  return t.replace(re, (m, h, mins, part) => {
    let hh = HOURS[h] ?? Number(h);
    if (!(hh >= 0 && hh <= 23)) return m;
    if (!mins && !part && /^\d+$/.test(h)) return m;
    let mm = mins ? MINUTES[mins] : 0;
    if (part === "tarde" && hh < 12) hh += 12;
    if (part === "noche" && hh < 12 && hh >= 6) hh += 12;
    if (part === "noche" && hh === 12) hh = 0;
    if (mm < 0) {
      hh = (hh + 23) % 24;
      mm += 60;
    }
    return `a las ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  });
}
var CORRECTION = /\b(?:perd[oó]n|me equivoqu[eé]|en realidad|corrijo|correcci[oó]n|bah|mejor dicho)\b/i;
function parsePlace(text2) {
  const parts = text2.split(CORRECTION);
  for (let i = parts.length - 1; i > 0; i--) {
    const p = parsePlaceOnce(parts.slice(i).join(" "));
    if (p) return p;
  }
  return parsePlaceOnce(text2);
}
function parsePlaceOnce(text2) {
  const stop = String.raw`(?=\s*(?:[.,;!?]|$|\s(?:en|de|del|para|por|somos|y|con|a las|que|mañana|manana|hoy|el|la|hasta|hacia|desde|al|a)\b))`;
  let m = new RegExp(String.raw`\b((?:hotel|hostel|apart(?:\s*hotel)?|edificio)\s+[\p{L}\d'&-]+(?:\s+[\p{L}\d'&-]+){0,4}?)` + stop, "iu").exec(text2);
  if (m) return m[1].replace(/\s+/g, " ").trim().replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase()).slice(0, 120);
  m = /\b(?:[Hh]asta|[Hh]acia|[Aa]|[Ee]n|[Pp]ara|[Dd]esde|[Pp]or)\s+(?:la\s+|el\s+)?(?:([Aa]v\.?|[Aa]venida|[Cc]alle|[Pp]asaje)\s+([\p{L}.']+(?:\s+[\p{L}.']+){0,3}?)|((?:\p{Lu}[\p{L}.']+)(?:\s+\p{Lu}[\p{L}.']+){0,3}))\s+(?:al\s+|n(?:ro|°|º|umero)?\.?\s*)?(\d{2,5})\b(?![:.]\d|\s*(?:hs|h|horas|am|pm|a\.m|p\.m)\b)/u.exec(text2);
  if (m) {
    const kind = (m[1] ?? "").toLowerCase();
    const name = (m[2] ?? m[3]).replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase());
    if (!/^(EZE|AEP|AR|LA|Las|La|El|Ezeiza|Aeroparque)$/i.test(name) && !/^(aeropuerto|vuelo)\b/i.test(name)) {
      return `${kind.startsWith("av") ? "Av. " : ""}${name} ${m[4]}`.trim().slice(0, 120);
    }
  }
  m = /\b(?:de|del|en|desde|hasta|hacia|por|a)\s+((?:[a-záéíóúñü.']{2,}\s+){0,3}?[a-záéíóúñü.']{3,})\s+(?:al\s+)?(\d{3,5})\b(?![:.]\d|\s*(?:hs|h|horas|am|pm)\b)/iu.exec(text2);
  if (m && !/^(las|los|el|la|un|una|vuelo|buelo|aeropuerto|ezeiza|aeroparque|terminal)\b/i.test(m[1])) {
    return `${m[1].replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase())} ${m[2]}`.slice(0, 120);
  }
  return null;
}
function fmt2(h, min, ampm) {
  const ap = ampm?.replace(/\./g, "");
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}
var NOT_AIRLINES = /* @__PURE__ */ new Set(["AT", "TO", "ON", "IN", "BY", "ME", "MY", "US", "WE", "AL", "EL", "DE", "EN", "UN", "SI", "NO", "OR", "AS", "IS", "IT", "OF", "UP", "SO", "AM", "PM", "HS", "YO", "MI", "SE", "LO", "TE", "ES", "ID"]);
var KNOWN_AIRLINES = /* @__PURE__ */ new Set([
  "AR",
  "LA",
  "JJ",
  "FO",
  "WJ",
  "JA",
  "H2",
  "G3",
  "AD",
  "O6",
  "2Z",
  "4M",
  "XL",
  "LP",
  "AA",
  "UA",
  "DL",
  "IB",
  "UX",
  "AF",
  "KL",
  "LH",
  "BA",
  "AZ",
  "EK",
  "QR",
  "TK",
  "AM",
  "AV",
  "CM",
  "ZP",
  "OB",
  "ET",
  "LX",
  "TP",
  "EY",
  "DT",
  "PZ",
  "Z8",
  "JR",
  "5U"
]);
function parseFlight(text2, asked = false) {
  const up = spokenFlight(text2, asked).toUpperCase();
  const said = asked || /\b(vuelo|buelo|flight|vuelos|flights)\b/.test(strip(text2));
  const ok = (code) => !NOT_AIRLINES.has(code) && (said || KNOWN_AIRLINES.has(code));
  for (const x of up.matchAll(/\b([A-Z][A-Z0-9]|[0-9][A-Z])([A-Z]?)(\d{1,4})([A-Z]?)\b/g)) {
    const f = normalizeFlight(x[0]);
    if (FLIGHT_RE.test(f) && ok(x[1])) return f;
  }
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
var AIRLINE_NAMES = [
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
  [/\bboliviana de aviacion\b/g, "OB"]
];
var NUM = {
  cero: 0,
  uno: 1,
  un: 1,
  una: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
  trece: 13,
  catorce: 14,
  quince: 15,
  dieciseis: 16,
  diecisiete: 17,
  dieciocho: 18,
  diecinueve: 19,
  veinte: 20,
  veintiuno: 21,
  veintiun: 21,
  veintidos: 22,
  veintitres: 23,
  veinticuatro: 24,
  veinticinco: 25,
  veintiseis: 26,
  veintisiete: 27,
  veintiocho: 28,
  veintinueve: 29,
  treinta: 30,
  cuarenta: 40,
  cincuenta: 50,
  sesenta: 60,
  setenta: 70,
  ochenta: 80,
  noventa: 90,
  cien: 100,
  ciento: 100,
  doscientos: 200,
  trescientos: 300,
  cuatrocientos: 400,
  quinientos: 500,
  seiscientos: 600,
  setecientos: 700,
  ochocientos: 800,
  novecientos: 900,
  zero: 0,
  oh: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90
};
var NUM_WORD = `(?:y|and|mil|thousand|hundred|${Object.keys(NUM).sort((x, y) => y.length - x.length).join("|")})`;
var NUM_RUN = new RegExp(`\\b([a-z][a-z0-9]|[0-9][a-z]|vuelo|flight|numero|number)((?:\\s+${NUM_WORD}\\b)+)`, "g");
function wordsToDigits(words) {
  const groups = [];
  let cur = null, afterY = false;
  const close = () => {
    if (cur !== null) groups.push(cur);
    cur = null;
    afterY = false;
  };
  for (const w of words) {
    if (w === "y" || w === "and") {
      afterY = cur !== null && cur % 10 === 0 && cur % 100 >= 20;
      continue;
    }
    if (w === "mil" || w === "thousand") {
      cur = (cur ?? 1) * 1e3;
      continue;
    }
    if (w === "hundred") {
      cur = (cur ?? 1) * 100;
      continue;
    }
    const v = NUM[w];
    if (v === void 0) continue;
    const roundHundreds = cur !== null && cur > 0 && cur % 100 === 0;
    if (v >= 100) {
      if (cur !== null && cur >= 1e3 && cur % 1e3 === 0) cur += v;
      else {
        close();
        cur = v;
      }
    } else if (v >= 20 && v % 10 === 0) {
      if (roundHundreds) cur += v;
      else {
        close();
        cur = v;
      }
    } else if (v < 10) {
      if (afterY || cur !== null && cur % 10 === 0 && cur % 100 >= 20 && words.includes("-")) {
        cur += v;
        afterY = false;
      } else if (roundHundreds) cur += v;
      else {
        close();
        cur = v;
      }
    } else {
      if (roundHundreds) cur += v;
      else {
        close();
        cur = v;
      }
    }
  }
  close();
  return groups.map(String).join("");
}
function spokenFlight(text2, asked = false) {
  let t = strip(text2).replace(/(\d)-(\d)/g, "$1 $2");
  for (const [re, code] of AIRLINE_NAMES) t = t.replace(re, ` ${code.toLowerCase()} `);
  t = t.replace(/\b([a-z])\.?\s+(erre|[a-z])\.?\s+(?=(\d|[a-z]+))/g, (m, a, b, _n, off, all) => {
    const rest = all.slice(off + m.length);
    const first2 = rest.split(/\s+/)[0];
    if (!/^\d/.test(first2) && NUM[first2] === void 0 && first2 !== "mil" && first2 !== "thousand") return m;
    if (!asked && b !== "erre" && !/\b(vuelo|flight|numero|number)\b/.test(all) && !/^\d/.test(first2)) return m;
    return `${a}${b === "erre" ? "r" : b} `;
  });
  t = t.replace(NUM_RUN, (m, head, run) => {
    const words = run.trim().split(/\s+/);
    let n = 0;
    while (n < words.length && (NUM[words[n]] !== void 0 || ["y", "and", "mil", "thousand", "hundred"].includes(words[n]))) n++;
    while (n > 0 && ["y", "and"].includes(words[n - 1])) n--;
    if (!words.slice(0, n).some((w) => NUM[w] !== void 0)) return m;
    const digits = wordsToDigits(words.slice(0, n));
    return `${head} ${digits}${n < words.length ? " " + words.slice(n).join(" ") : ""}`;
  });
  return t;
}
function parseAirport(text2, airports) {
  const t = strip(text2);
  if (/\b(eze|ezeiza|ezeisa|ezeyza|esesa|eseiza|ministro pistarini)\b/.test(t)) return "EZE";
  if (/\b(aep|aeroparque|aeroparqe|aeroparke|jorge newbery|newbery)\b/.test(t)) return "AEP";
  return airports ? airportFromAliases(text2, airports) : null;
}
function parseDirection(text2) {
  const t = strip(text2);
  if (/\b(llego|llegamos|llega|aterrizo|aterrizamos|aterriza|arrive|arriving|arrival|landing|land at|i land|we land)\b/.test(t)) return "from_airport";
  if (/\b(al aeropuerto|hacia el aeropuerto|hasta el aeropuerto|a ezeiza|a aeroparque|al aeroparque|para ezeiza|para aeroparque|hasta ezeiza|hasta aeroparque|hacia ezeiza|hacia aeroparque|to the airport|to eze|to aep|to ezeiza|to aeroparque|mi vuelo sale|el vuelo sale|vuelo sale|el buelo sale|sale mi vuelo|sale el vuelo|tomo el vuelo|tengo que tomar un vuelo|my flight leaves|flight leaves|catch (a|my) flight|departure|departing)\b/.test(t)) return "to_airport";
  if (/\b(a|al|para|para el|hasta|hasta el|hacia|hacia el)\s+(ezeiza|ezeisa|ezeyza|eseiza|esesa|aeroparque|aeroparqe|aeroparke|aep|eze)\b/.test(t) && !/\b(desde|de)\s+(el\s+)?(ezeiza|ezeisa|aeroparque|aeropuerto)\b/.test(t)) return "to_airport";
  if (/\b(salgo|me voy|voy al|voy a)\b/.test(t) && parseAirport(text2) && !/\b(desde|de) (ezeiza|aeroparque|el aeropuerto)\b/.test(t)) return "to_airport";
  if (/\b(desde el aeropuerto|del aeropuerto|desde ezeiza|desde aeroparque|de ezeiza|de aeroparque|from the airport|from eze|from aep|from ezeiza|from aeroparque|llego|aterrizo|aterriza|arrive|arriving|arrival|landing|land at|pick me up at (the )?airport|recoger en)\b/.test(t)) return "from_airport";
  return null;
}
var ZONE_ALIASES = {
  palermo: ["palermo", "palermo soho", "palermo hollywood", "las canitas"],
  recoleta: ["recoleta", "barrio norte"],
  microcentro: ["microcentro", "retiro", "centro", "downtown", "san nicolas", "city centre", "city center", "obelisco"],
  puerto_madero: ["puerto madero"],
  belgrano: ["belgrano", "nunez", "colegiales"],
  tigre: ["tigre", "nordelta"]
};
function parseZone(text2, zones) {
  const t = strip(text2);
  const active = zones.filter((z) => z.active);
  const pairs = active.flatMap((z) => [...ZONE_ALIASES[z.code] ?? [], strip(z.name)].map((a) => [a, z.code])).sort((a, b) => b[0].length - a[0].length);
  const text22 = t.replace(/\b(retiro|retiramos|retirame|retirenme)\s+(en|de|del|por|a)\b/g, " ");
  for (const [alias, code] of pairs) if (new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text22)) return code;
  return null;
}
function parseCount(text2, kind) {
  const t = strip(text2);
  const words = { un: 1, una: 1, uno: 1, one: 1, dos: 2, two: 2, tres: 3, three: 3, cuatro: 4, four: 4, cinco: 5, five: 5, seis: 6, six: 6, siete: 7, seven: 7, ocho: 8, eight: 8, nueve: 9, nine: 9, diez: 10, ten: 10 };
  const num = "(\\d{1,2}|" + Object.keys(words).join("|") + ")";
  const nouns = kind === "passengers" ? "(?:pasajeros?|personas?|people|persons?|pax|adults?|adultos?|passengers?)" : kind === "large" ? "(?:valijas?|maletas?|suitcases?|bags?|luggage|equipajes? grandes?)" : "(?:(?:equipajes? |bolsos? )?de mano|carry[- ]?ons?|hand luggage|mochilas?|backpacks?)";
  const adj = kind === "large" ? "(?:(?:large|big|checked|grandes?)\\s+)?" : "";
  let m = new RegExp(`\\b${num}\\s+${adj}${nouns}\\b`).exec(t);
  if (!m && kind === "passengers") m = new RegExp(`\\b(?:somos|seremos|vamos|viajamos|we are|we're|were|party of|group of)\\s+${num}\\b`).exec(t);
  if (!m && kind === "passengers" && /\b(?:(?:voy|viajo|vengo|estoy|ando|llego|salgo) (?:solo|sola)|solo yo|sola yo|soy (?:uno|una) sol[oa]|just me|only me|travell?ing alone|i'?m alone|on my own)\b/.test(t)) return 1;
  if (!m) return null;
  const v = /^\d+$/.test(m[1]) ? +m[1] : words[m[1]];
  return v >= 0 && v <= 60 ? v : null;
}
function mentionsDay(text2) {
  const t = strip(text2);
  return /\b(hoy|manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|esta noche|este finde|fin de semana|next week|semana que viene|proxima semana)\b/.test(t) || /\b\d{1,2}\s*[/.-]\s*\d{1,2}\b/.test(t) || new RegExp(`\\b\\d{1,2}\\s*(de\\s+)?(${Object.keys(MONTHS).join("|")})\\b|\\b(${Object.keys(MONTHS).join("|")})\\s+\\d{1,2}\\b`).test(t);
}
function detectLanguage(text2) {
  const t = strip(text2);
  const en2 = (t.match(/\b(hi|hello|hey|please|airport|tomorrow|today|from|to the|flight|pick|need|want|book|taxi to|people|bags|thanks|thank you|english)\b/g) ?? []).length;
  const es2 = (t.match(/\b(hola|buen[oa]s|aeropuerto|manana|hoy|desde|hacia|vuelo|quiero|necesito|reservar|personas|valijas|gracias|por favor|espanol)\b/g) ?? []).length;
  if (en2 > es2) return "en";
  if (es2 > en2) return "es-AR";
  return null;
}
var wantsStaff = (text2) => /\b(humano|persona real|hablar con (una )?persona|operador|operadora|agente|hablar con alguien|atencion humana|staff|human|agent|real person|a person|speak to someone|talk to someone)\b/.test(strip(text2));
var noFlight = (text2) => {
  const p = strip(text2).replace(/[!.?¿¡,]/g, " ").replace(/\s+/g, " ").trim();
  return /^(no|nop|nope|no se|ni idea|todavia no|aun no|no todavia|idk|dunno)$/.test(p) || /\b(no (lo |la )?tengo|no tengo (el |la )?(numero|nro|vuelo|pasaje|dato)|no (lo |me )?(se|acuerdo|recuerdo|encuentro)|no lo sabemos|no sabemos|(te |se )?(lo |la )?(paso|mando|envio|confirmo) (despues|mas tarde|luego)|despues (te )?(lo )?(paso|mando|envio)|mas tarde|no (lo )?tengo a mano|todavia no (lo )?(tengo|se)|aun no (lo )?(tengo|se)|(do ?n.?t|do not) (have|know|remember)|not sure|no idea|(i.?ll|will) (send|give|tell)( it| you)?( it)? later|later)\b/.test(p);
};
var saysNoFlightNumber = (text2) => /\b(no (tengo|se|sabemos|tenemos|me acuerdo (del?|el))( (el|un|mi))? (numero|nro|n) de vuelo|no tengo (el )?vuelo|sin (el )?(numero|nro) de vuelo|todavia no (tengo|se) (el )?(numero|nro) de vuelo|(do ?n.?t|do not) (have|know) (the|my|our) flight( number)?|no flight number|without (a|the) flight number)\b/.test(strip(text2).replace(/[!.?¿¡,°º]/g, " ").replace(/\s+/g, " "));
var wantsMenu = (text2) => /^(menu|menú|hola|hi|hello|hey|buenas|buen dia|buenos dias|buenas tardes|buenas noches|inicio|start|empezar)[!. ]*$/.test(strip(text2));
var wantsCancel = (text2) => /^(cancelar|cancel|salir|exit|reset|empezar de nuevo|start over)[!. ]*$/.test(strip(text2));
var wantsBooking = (text2) => {
  const p = strip(text2);
  if (/\b(mi reserva|mis reservas|my booking|cancel)/.test(p)) return false;
  return /\b(reserv\w*|book\w*|taxi|remis\w*|traslado\w*|transfer\w*|viaje|un auto|un coche|ride|cab)\b/.test(p);
};
var wantsStatus = (text2) => /\b(mi reserva|estado|status|my booking|check booking|consultar)\b/.test(strip(text2));
var TO_WORDS = String.raw`(?:hasta|asta|hacia|llevame|llebame|llevarme|me llevas|me llebas|me llevás|llevanos|vamos|voy|vamos al|voy al|destino)`;
var FROM_WORDS = String.raw`(?:desde|dsd|de|del|buscame|buscanos|pasame a buscar|retirame|me buscas|me buscás|salgo|salimos|retiro)`;
function namedPlace(seg) {
  const m = /^\s*(?:a|al|en|por|de|del|el|la|los|las|a la|al restaurante|en el|en la|por el|por la)?\s*([^.,;!?¿]+)/iu.exec(seg);
  if (!m) return null;
  let p = m[1].replace(/\s+(?:y|para|somos|con|a las|el (?:lunes|martes|miercoles|miércoles|jueves|viernes|sabado|sábado|domingo)|mañana|manana|hoy|que|porque)\b.*$/iu, "").trim();
  p = p.replace(/^(?:el|la|los|las)\s+/i, "").trim();
  if (p.length < 3 || p.length > 80 || /^(aeropuerto|ezeiza|aeroparque|vuelo|hotel)$/i.test(p)) return null;
  return p.replace(/(?<![\p{L}\p{N}'])\p{L}/gu, (c) => c.toUpperCase()).replace(/ (En|De|Del|La|Las|Los|El|Y)(?= )/g, (w) => w.toLowerCase());
}
function parseCityTrip(text2) {
  if (parseAirport(text2) || /\baeropuerto\b/i.test(strip(text2))) return null;
  const plain = text2.split(CORRECTION).at(-1);
  for (const m of plain.matchAll(/(?:^|[\s,.;:¿¡])((?:vamos|voy|ir|salgo|salimos|quiero ir|vengo|venimos) )?(de|desde|del)\s+([^.,;!?¿]+?)\s+(?:a|al|hasta|hacia)\s+(?!las?\b|eso\b|ese\b|esa\b|partir\b|que\b)([^.;!?¿]+)/gi)) {
    const fromSeg = m[3].trim(), toSeg = m[4];
    if (!m[1] && m[2].toLowerCase() !== "desde" && !/\d/.test(fromSeg) && !areaOnly(fromSeg)) continue;
    const from = parsePlaceOnce(` en ${fromSeg}`) ?? (/\d/.test(fromSeg) ? null : namedPlace(fromSeg));
    const to = parsePlaceOnce(` a ${toSeg}`) ?? namedPlace(toSeg);
    if (from && to && strip(from) !== strip(to) && !/^(manana|hoy|las?|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/.test(strip(from))) return { from, to };
  }
  const parts = text2.split(CORRECTION);
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i];
    const m = new RegExp(String.raw`\b${TO_WORDS}\s+(?:a\s+|al\s+|hasta\s+)?`, "iu").exec(seg);
    if (!m) continue;
    const before = seg.slice(0, m.index), after = seg.slice(m.index + m[0].length);
    const to = parsePlaceOnce(` a ${after}`) ?? namedPlace(after);
    let from = parsePlaceOnce(before);
    if (!from) {
      const f = new RegExp(String.raw`\b${FROM_WORDS}\s+(?:en\s+|por\s+)?`, "iu").exec(before);
      if (f) from = parsePlaceOnce(before.slice(f.index)) ?? namedPlace(before.slice(f.index + f[0].length));
    }
    for (let j = parts.length - 1; j > i && to; j--) {
      const p = parsePlaceOnce(parts[j]);
      if (p && strip(p) !== strip(to)) {
        from = p;
        break;
      }
    }
    if (to && from && strip(to) !== strip(from)) return { from, to };
    if (to && i > 0) {
      const earlier = parseCityTrip(parts.slice(0, i).join(" "));
      if (earlier) return { from: from ?? earlier.from, to };
    }
  }
  return null;
}
function extractAll(text2, zones, today, locale, airports) {
  const e = {};
  const dir = parseDirection(text2);
  if (dir) e.direction = dir;
  const ap = parseAirport(text2, airports);
  if (ap) e.airport = ap;
  const z = parseZone(text2, zones);
  if (z) e.zoneCode = z;
  const d = parseDate(text2, today, locale);
  if (d?.date) e.date = d.date;
  else if (d?.options) e.dateOptions = d.options;
  const noDates = text2.replace(/\b\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b/g, " ");
  const dep = /\b(?:(?:mi|el|my|the)\s+)?(?:vuelo|buelo|flight)\s+(?:sale|despega|parte|leaves|departs|takes off)\b[^.;!?]*|\b(?:sale|despega)\s+(?:mi|el)\s+(?:vuelo|buelo)\b[^.;!?]*/i.exec(noDates);
  if (dep) {
    const d2 = parseTime(dep[0]);
    if (d2) e.flightDeparts = d2;
  }
  const tm = parseTime(dep ? noDates.replace(dep[0], " ") : noDates);
  if (tm && !/^\s*\d{1,2}\s*$/.test(text2)) e.time = tm;
  const f = parseFlight(text2);
  if (f) e.flight = f;
  const place = parsePlace(text2);
  if (place) e.placeText = place;
  if (!e.direction && !e.airport) {
    const trip = parseCityTrip(text2);
    if (trip) {
      e.direction = "city";
      e.placeText = trip.from;
      e.dropoffText = trip.to;
      delete e.zoneCode;
    }
  }
  const p = parseCount(text2, "passengers");
  if (p !== null) e.passengers = p;
  const l = parseCount(text2, "large");
  if (l !== null) e.largeBags = l;
  const c = parseCount(text2, "carry");
  if (c !== null) e.carryOn = c;
  const st = strip(text2);
  const NEG = "(?:sin|no (?:llevo|llevamos|tengo|tenemos|traigo|traemos|hay|vamos con|voy con))";
  const noLuggage = new RegExp(`\\b(?:${NEG} (?:nada de )?equipajes?|no (?:luggage|bags)|without (?:luggage|bags)|no (?:llevamos|llevo|tenemos|tengo) nada)\\b`).test(st);
  if (e.largeBags === void 0 && (noLuggage || new RegExp(`\\b${NEG} (?:valijas?|maletas?|valija grande)\\b`).test(st))) e.largeBags = 0;
  if (e.carryOn === void 0 && (noLuggage || new RegExp(`\\b(?:${NEG}|ni) (?:bolsos?|bolsitos?|mochilas?|equipaje de mano)\\b`).test(st))) e.carryOn = 0;
  if (e.carryOn !== void 0 && e.largeBags === void 0 && e.carryOn > 0) e.largeBags = 0;
  if (e.largeBags !== void 0 && e.carryOn === void 0 && e.largeBags > 0) e.carryOn = 0;
  const lang2 = detectLanguage(text2);
  if (lang2) e.language = lang2;
  if (wantsStaff(text2)) e.wantsStaff = true;
  Object.assign(e, parseSpecial(text2));
  const pt = parsePickupTime(text2);
  if (pt) e.pickupTime = pt;
  return e;
}

// supabase/functions/_shared/domain/special.ts
function needsText(n, lang2 = "es") {
  const out = [], en2 = lang2 === "en";
  if (n?.wheelchair) {
    const w = n.wheelchair;
    out.push([
      en2 ? "\u267F Wheelchair" : "\u267F Silla de ruedas",
      w.folding === true ? en2 ? "folding" : "plegable" : w.folding === false ? en2 ? "NOT folding" : "NO plegable" : "",
      w.transfer === true ? en2 ? "can move to the seat" : "puede pasar al asiento" : w.transfer === false ? en2 ? "can't move to the seat" : "no puede pasar al asiento" : ""
    ].filter(Boolean).join(", "));
  }
  if (n?.childSeat) out.push(en2 ? "\u{1F476} Child seat" : "\u{1F476} Sillita para beb\xE9");
  return out.join(" \xB7 ");
}
var needsAdaptedVehicle = (n) => n?.wheelchair?.folding === false || n?.wheelchair?.transfer === false;
function earliestPickup(now, leadMinutes, tz) {
  const at = new Date(Math.ceil(addMinutes(now, Math.max(leadMinutes, 20)).getTime() / 3e5) * 3e5);
  return { date: utcToLocalDate(at, tz), time: utcToLocalTime(at, tz) };
}

// supabase/functions/_shared/whatsapp/facts.ts
function localWhen(iso2, tz, lc) {
  const l = lc === "en" ? "en-GB" : "es-AR";
  const d = new Date(iso2);
  return `${new Intl.DateTimeFormat(l, { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(d)}, ${new Intl.DateTimeFormat(l, { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d)}`;
}
var STATE = {
  requested: ["recibida", "received"],
  needs_driver: ["buscando chofer", "looking for a driver"],
  held: ["chofer reservado, falta el pago", "driver reserved, waiting for payment"],
  confirmed: ["confirmada", "confirmed"],
  closed: ["viaje realizado", "trip completed"],
  cancelled: ["cancelada", "cancelled"]
};
var STAGE = {
  scheduled: ["todav\xEDa no sali\xF3", "not on the way yet"],
  en_route: ["en camino", "on the way"],
  at_pickup: ["ya lleg\xF3 al punto de encuentro", "has arrived at the pickup point"],
  onboard: ["viaje en curso", "trip in progress"],
  complete: ["viaje terminado", "trip finished"],
  no_show: ["marcado como pasajero no presentado", "marked as no-show"]
};
var PAY = {
  prepaid: ["prepago online", "prepaid online"],
  pay_on_pickup_cash: ["efectivo al chofer", "cash to the driver"],
  pay_on_pickup_card: ["tarjeta al chofer", "card to the driver"],
  account: ["a cuenta de su hotel/agencia", "billed to their hotel/agency"]
};
function operatorFacts(cfg, now) {
  const pc = cfg.policy.config;
  return {
    demo: cfg.demoMode || cfg.policy.isDemo,
    now: localWhen(now.toISOString(), cfg.timezone, "es-AR"),
    today: utcToLocalDate(now, cfg.timezone),
    // Each airport serves the zones of its own city (Buenos Aires, Bariloche, Mendoza, Córdoba…).
    airports: offeredAirports(cfg).map((a) => ({ code: a.iata, name: a.name, city: cityOfAirport(a), meetingPointEs: a.meetingPointEs, meetingPointEn: a.meetingPointEn })),
    zones: cfg.zones.filter((z) => z.active).map((z) => ({ code: z.code, name: z.name, city: cityOfZone(z) })),
    vehicles: cfg.vehicleClasses.filter((v) => v.active).map((v) => ({
      code: v.code,
      es: v.labelEs,
      en: v.labelEn,
      maxPassengers: v.maxPassengers,
      maxLargeBags: v.maxLargeBags,
      maxCarryOn: v.maxCarryOn
    })),
    rules: {
      leadTimeHours: Math.round(pc.lead_time_minutes / 60),
      maxAdvanceDays: pc.max_advance_days,
      freeCancellationHoursBefore: pc.cancellation.free_until_hours_before,
      refundPercentAfter: pc.cancellation.refund_percent_after,
      freeWaitAirportMinutes: pc.waiting.free_wait_minutes_airport,
      freeWaitCityMinutes: pc.waiting.free_wait_minutes_city,
      arrivalPickupBufferMinutes: arrivalBuffers(cfg, pc.arrival_buffer_minutes),
      paymentModes: pc.allowed_payment_modes,
      flightTracked: true
    }
  };
}
function customerFacts(c, cfg, lc) {
  if (!c) return null;
  const en2 = lc === "en" ? 1 : 0;
  const w = (iso2) => iso2 ? localWhen(iso2, cfg.timezone, lc) : null;
  return {
    name: c.name,
    bookings: c.bookings.map((b) => ({
      reference: b.reference,
      status: (STATE[b.state] ?? [b.state, b.state])[en2],
      route: b.direction === "from_airport" ? `${b.airport} \u2192 ${b.dropoffPlace ?? b.zone ?? ""}` : `${b.pickupPlace ?? b.zone ?? ""} \u2192 ${b.airport}`,
      pickup: w(b.pickupAt),
      proposedNewPickup: w(b.proposedPickupAt),
      flight: b.flight ? { number: b.flight, status: b.flightStatus, estimatedArrival: w(b.flightEstimatedArrivalAt) } : null,
      party: `${b.passengers} pax, ${b.largeBags} large bags, ${b.carryOn} carry-on`,
      vehicle: b.vehicleClass,
      price: b.amountMinor != null && b.currency ? formatMoney(b.amountMinor, b.currency, lc) : null,
      payment: (PAY[b.paymentMode] ?? [b.paymentMode, b.paymentMode])[en2] + (b.paid ? en2 ? " (paid)" : " (pagado)" : ""),
      driver: b.driver ? { name: b.driver.firstName, car: b.driver.vehicle, plate: b.driver.plate, status: (STAGE[b.driver.stage] ?? [b.driver.stage, b.driver.stage])[en2] } : null,
      cancelledReason: b.cancelledReason,
      rating: b.rating
    })),
    recentWhatsApp: c.messages.map((m) => `${w(m.at)} \xB7 ${m.from}: ${m.text}`),
    previousCalls: c.calls.map((k) => ({
      when: w(k.at),
      answeredBy: k.handledBy,
      transferredToStaff: k.transferred,
      minutes: k.durationS ? Math.round(k.durationS / 60) : null,
      note: k.note,
      callbackPending: k.callbackPending,
      booking: k.booking,
      transcriptEnd: k.transcript
    }))
  };
}

// supabase/functions/_shared/geo/google.ts
function nearAirport(cfg, iata) {
  const a = airportByIata(cfg, iata);
  const city = cityOfAirport(a);
  return a && city !== "Buenos Aires" && Number.isFinite(a.lat) && Number.isFinite(a.lng) ? { city, lat: a.lat, lng: a.lng } : void 0;
}
var BA = { latitude: -34.6037, longitude: -58.3816 };
var POI_TYPES = ["establishment", "point_of_interest", "airport", "premise", "subpremise", "transit_station", "train_station", "intersection", "lodging"];
var PLACE_TYPES = [
  "airport",
  "train_station",
  "transit_station",
  "bus_station",
  "subway_station",
  "ferry_terminal",
  "establishment",
  "point_of_interest",
  "hospital",
  "university",
  "stadium",
  "lodging",
  "shopping_mall",
  "tourist_attraction",
  // City trips go to squares, parks, theatres, restaurants… (1 Dec: "Plaza Serrano" wasn't accepted).
  "park",
  "plaza",
  "square",
  "historical_landmark",
  "monument",
  "museum",
  "art_gallery",
  "church",
  "place_of_worship",
  "performing_arts_theater",
  "movie_theater",
  "cultural_center",
  "restaurant",
  "bar",
  "cafe",
  "night_club",
  "food",
  "store",
  "market",
  "library",
  "school",
  "embassy",
  "city_hall",
  "local_government_office",
  "casino",
  "zoo",
  "amusement_park",
  "gym",
  "event_venue",
  "convention_center",
  "hotel"
];
var BROAD_TYPES = [
  "route",
  "locality",
  "sublocality",
  "sublocality_level_1",
  "neighborhood",
  "political",
  "administrative_area_level_1",
  "administrative_area_level_2",
  "country",
  "postal_code",
  "colloquial_area"
];
function looksLikePlace(q) {
  const s = q.trim();
  return !!s && !/\d/.test(s) && !/\b(y|esquina)\b|\s&\s/i.test(s) && !/^\s*(av\.?|avenida|calle|pasaje|boulevard|bv\.?)\s/i.test(s);
}
function isPrecise(q, top) {
  const types = top?.types ?? [];
  const comps = top?.address_components ?? [];
  const hasDoor2 = comps.some((c) => (c.types ?? []).includes("street_number"));
  const isPoi = types.some((t) => POI_TYPES.includes(t));
  if (/\d/.test(q) && !/\by\b|\besquina\b|\s&\s/i.test(q)) {
    if (!hasDoor2 && !isPoi) return false;
    const want = doorOf(q);
    const got = comps.find((c) => (c.types ?? []).includes("street_number"))?.long_name;
    if (hasDoor2 && want && got && !String(got).split(/\D+/).includes(want) && !isPoi) return false;
    return true;
  }
  if (/\by\b|\besquina\b|\s&\s/i.test(q)) return types.includes("intersection") || hasDoor2 || isPoi;
  if (top?.partial_match && !isPoi) return false;
  return isPoi || hasDoor2;
}
function doorOf(q) {
  if (/\by\b|\besquina\b|\s&\s/i.test(q)) return null;
  const s = String(q).split(/\b(?:piso|p\.|dpto\.?|depto\.?|departamento|timbre|torre|unidad|of\.|oficina|apto\.?|pb)\b/i)[0].replace(/\b[A-Z]\d{4}[A-Z]{0,3}\b/g, " ");
  const nums = [...s.matchAll(/\b(\d{1,5})\b(?!\s+de\s)/gi)].map((m) => m[1]);
  return nums.length ? nums[nums.length - 1] : null;
}
function hasDoor(addr, door) {
  return new RegExp(`(^|[^\\d])${door}([^\\d]|$)`).test(String(addr ?? "").replace(/\b[A-Z]\d{4}[A-Z]{0,3}\b/g, " "));
}
function placeLabel(name, addr) {
  const tidy = (x) => String(x ?? "").replace(/\s+/g, " ").replace(/\s*,\s*/g, ", ").trim().replace(/^,+|,+$/g, "").trim();
  const n = tidy(name), a = tidy(addr).replace(/, Argentina$/i, "");
  if (!n) return a;
  if (!a || a.toLowerCase().startsWith(n.toLowerCase())) return a || n;
  return `${n}, ${a}`;
}
var ABBR = {
  av: "avenida",
  avda: "avenida",
  sta: "santa",
  sto: "santo",
  gral: "general",
  pres: "presidente",
  pte: "presidente",
  dr: "doctor",
  dra: "doctora",
  tte: "teniente",
  cnel: "coronel",
  ing: "ingeniero",
  cap: "capitan",
  mtro: "maestro",
  hno: "hermano",
  fray: "fray",
  sgto: "sargento",
  cmte: "comandante",
  alte: "almirante",
  bme: "bartolome"
};
var fold2 = (x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\b([a-z]{2,5})\./g, (m, w) => ABBR[w] ? ABBR[w] + " " : m).replace(/\b(av|sta|gral|pte|dr|tte|cnel)\b/g, (w) => ABBR[w] ?? w);
var GENERIC = new Set("avenida av avda calle pasaje pje boulevard bulevar diagonal plaza plazoleta hotel hostel restaurante restaurant bar cafe ciudad autonoma buenos aires capital federal provincia argentina caba barrio entre esquina altura numero frente cerca del las los para desde hasta casa depto departamento piso local edificio torre terminal estacion hospital sanatorio clinica teatro museo iglesia shopping centro street road".split(" "));
var SAID_TOWNS = /\b(tigre|olivos|vicente lopez|san isidro|martinez|acassuso|beccar|florida|munro|sarandi|avellaneda|lanus|quilmes|banfield|lomas de zamora|adrogue|moron|haedo|ramos mejia|san justo|castelar|ituzaingo|hurlingham|caseros|san martin|villa ballester|pilar|nordelta|escobar|la plata|bernal|wilde|temperley|burzaco|canning|monte grande)\b/;
function nameWords(typed) {
  return fold2(typed).replace(/,\s*(ciudad autonoma de buenos aires|buenos aires|caba|capital federal|argentina)\b.*$/, "").split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 4 && !/\d/.test(w) && !GENERIC.has(w));
}
function matchesTyped(typed, label) {
  const l = fold2(label), words = nameWords(typed);
  const town = SAID_TOWNS.exec(fold2(typed))?.[1];
  if (town && !l.includes(town)) return false;
  if (!words.length) return true;
  const lw = l.split(/[^a-z0-9ñ]+/).filter(Boolean);
  return words.some((w) => lw.includes(w) || lw.some((x) => w.length >= 5 && Math.abs(x.length - w.length) <= 2 && editDistance(w, x) <= (w.length >= 8 ? 2 : 1)));
}
function matchesPlaceName(typed, label) {
  if (!looksLikePlace(typed)) return true;
  const parts = String(label ?? "").split(",");
  if (parts.length < 2 || /\d/.test(parts[0])) return true;
  const words = nameWords(typed.split(",")[0]);
  if (!words.length) return true;
  const nw = fold2(parts[0]).split(/[^a-z0-9ñ]+/).filter(Boolean);
  return words.some((w) => nw.includes(w) || nw.some((x) => w.length >= 5 && Math.abs(x.length - w.length) <= 2 && editDistance(w, x) <= (w.length >= 8 ? 2 : 1)));
}
function onlyCityName(typed, near) {
  if (!looksLikePlace(typed)) return false;
  const words = nameWords(typed.split(",")[0]);
  const city = fold2(near?.city ?? "Buenos Aires").split(/[^a-z0-9ñ]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => city.includes(w));
}
function sameName(typed, label) {
  const key = (x) => fold2(x).split(/[^a-z0-9ñ]+/).filter((w) => w && !GENERIC.has(w)).sort().join(" ");
  return key(typed.split(",")[0]) === key(String(label ?? "").split(",")[0]);
}
function editDistance(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length];
}
var LOCAL_PLACES = [
  { names: /^(la )?(plaza serrano|plazoleta (julio )?cortazar|plaza cortazar)\b/, name: "Plaza Serrano", search: "Jorge Luis Borges y Honduras, Ciudad Aut\xF3noma de Buenos Aires" }
];
function localPlace(q) {
  const t = q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  return LOCAL_PLACES.find((p) => p.names.test(t)) ?? null;
}
function googleGeocoder(key, fetchImpl = fetch) {
  let warned = "";
  function warn(what, status3, msg) {
    if (warned !== `${what}:${status3}`) {
      warned = `${what}:${status3}`;
      console.warn(`google ${what}: ${status3}${msg ? ` (${String(msg).slice(0, 160)})` : ""}`);
    }
  }
  const bias = (near) => ({ circle: { center: near ? { latitude: near.lat, longitude: near.lng } : BA, radius: near ? 4e4 : 5e4 } });
  async function places(q, near) {
    const r = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key, "x-goog-fieldmask": "places.displayName,places.formattedAddress,places.location,places.types" },
      body: JSON.stringify({ textQuery: q, regionCode: "ar", languageCode: "es", maxResultCount: 5, locationBias: bias(near) }),
      signal: AbortSignal.timeout(6e3)
    }).catch(() => null);
    if (r && !r.ok) warn("places", String(r.status), await r.text().catch(() => ""));
    const j = r?.ok ? await r.json().catch(() => null) : null;
    const list = (j?.places ?? []).filter((x) => x.location);
    const door = doorOf(q);
    const tidy = (p2, differs = false) => ({
      label: placeLabel(p2.displayName?.text ?? "", p2.formattedAddress ?? ""),
      lat: p2.location.latitude,
      lng: p2.location.longitude,
      ...differs ? { differs: true } : {}
    });
    if (door) {
      const same = list.find((x) => hasDoor(x.formattedAddress ?? "", door));
      if (same) return tidy(same);
      const other = list.find((x) => (x.types ?? []).some((t) => PLACE_TYPES.includes(t)));
      return other ? tidy(other, true) : null;
    }
    const named = (x) => matchesPlaceName(q, placeLabel(x.displayName?.text ?? "", x.formattedAddress ?? ""));
    const isPlace = (x) => (x.types ?? []).some((t) => PLACE_TYPES.includes(t));
    const p = list.find((x) => isPlace(x) && named(x)) ?? list.find((x) => isPlace(x)) ?? list.find((x) => (x.types ?? []).length > 0 && !(x.types ?? []).every((t) => BROAD_TYPES.includes(t)));
    if (!p) console.log(JSON.stringify({ geo: "places_miss", q: q.slice(0, 80), got: list.slice(0, 3).map((x) => ({ name: x.displayName?.text ?? "", types: (x.types ?? []).slice(0, 5) })) }));
    return p ? tidy(p) : null;
  }
  async function geocode(q, near) {
    const u = new URL("https://maps.googleapis.com/maps/api/geocode/json");
    const plain = (x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    u.searchParams.set("address", near ? plain(q).includes(plain(near.city)) || /argentina/i.test(q) ? q : `${q}, ${near.city}, Argentina` : /buenos aires|argentina|caba|tigre/i.test(q) ? q : `${q}, Buenos Aires, Argentina`);
    u.searchParams.set("region", "ar");
    u.searchParams.set("components", "country:AR");
    u.searchParams.set("language", "es");
    u.searchParams.set("key", key);
    const r = await fetchImpl(u, { signal: AbortSignal.timeout(6e3) }).catch(() => null);
    const j = r?.ok ? await r.json().catch(() => null) : null;
    if (!r?.ok) warn("geocode", String(r?.status ?? "no answer"));
    else if (j?.status && j.status !== "OK" && j.status !== "ZERO_RESULTS") warn("geocode", j.status, j.error_message);
    const top = j?.results?.[0];
    if (top && !isPrecise(q, top)) console.log(JSON.stringify({ geo: "geocode_imprecise", q: q.slice(0, 80), types: (top.types ?? []).slice(0, 5) }));
    if (!top || !isPrecise(q, top)) return null;
    return { label: placeLabel("", top.formatted_address), lat: top.geometry.location.lat, lng: top.geometry.location.lng };
  }
  async function route(a, b) {
    const r = await fetchImpl("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key, "x-goog-fieldmask": "routes.distanceMeters,routes.duration" },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: a.lat, longitude: a.lng } } },
        destination: { location: { latLng: { latitude: b.lat, longitude: b.lng } } },
        travelMode: "DRIVE",
        routingPreference: "TRAFFIC_UNAWARE"
      }),
      signal: AbortSignal.timeout(6e3)
    }).catch(() => null);
    if (r && !r.ok) warn("routes", String(r.status), await r.text().catch(() => ""));
    const j = r?.ok ? await r.json().catch(() => null) : null;
    const rt = j?.routes?.[0];
    if (!rt?.distanceMeters) return null;
    return { km: rt.distanceMeters / 1e3, min: Math.round(parseFloat(String(rt.duration ?? "0")) / 60) };
  }
  async function findRaw(q, near) {
    const local = near ? null : localPlace(q);
    if (local) {
      const hit = await geocode(local.search);
      if (hit) return { ...hit, label: `${local.name}, ${hit.label}` };
    }
    if (looksLikePlace(q)) {
      const p = await places(q, near);
      if (p) return p;
    }
    return await geocode(q, near) ?? (looksLikePlace(q) ? null : await places(q, near));
  }
  return {
    route,
    async find(text2, near) {
      const q = String(text2 ?? "").trim().slice(0, 200);
      if (q.length < 3) return null;
      const hit = await findRaw(q, near);
      if (hit && !hit.differs && !matchesTyped(q, hit.label)) {
        console.log(JSON.stringify({ geo: "name_mismatch", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      if (hit && !hit.differs && !matchesPlaceName(q, hit.label)) {
        console.log(JSON.stringify({ geo: "place_name_mismatch", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      if (hit && !hit.differs && onlyCityName(q, near) && !sameName(q, hit.label)) {
        console.log(JSON.stringify({ geo: "place_name_generic", q: q.slice(0, 80), got: hit.label.slice(0, 80) }));
        return { ...hit, differs: true };
      }
      return hit;
    },
    async area(name) {
      const u = new URL("https://maps.googleapis.com/maps/api/geocode/json");
      u.searchParams.set("address", `${name}, Ciudad Aut\xF3noma de Buenos Aires, Argentina`);
      u.searchParams.set("components", "country:AR");
      u.searchParams.set("language", "es");
      u.searchParams.set("key", key);
      const r = await fetchImpl(u, { signal: AbortSignal.timeout(6e3) }).catch(() => null);
      const top = (r?.ok ? await r.json().catch(() => null) : null)?.results?.[0];
      if (!top?.geometry?.location) return null;
      return { label: `${name} (barrio)`, lat: top.geometry.location.lat, lng: top.geometry.location.lng };
    },
    async candidates(text2, near) {
      const q = String(text2 ?? "").trim().slice(0, 200);
      if (q.length < 3) return [];
      const r = await fetchImpl("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key, "x-goog-fieldmask": "places.displayName,places.formattedAddress,places.location,places.types" },
        body: JSON.stringify({ textQuery: q, regionCode: "ar", languageCode: "es", maxResultCount: 6, locationBias: bias(near) }),
        signal: AbortSignal.timeout(6e3)
      }).catch(() => null);
      const j = r?.ok ? await r.json().catch(() => null) : null;
      const seen = /* @__PURE__ */ new Set();
      return (j?.places ?? []).filter((x) => x.location && (x.types ?? []).length && !(x.types ?? []).every((t) => BROAD_TYPES.includes(t))).map((x) => ({ label: placeLabel(x.displayName?.text ?? "", x.formattedAddress ?? ""), lat: x.location.latitude, lng: x.location.longitude })).filter((c) => !seen.has(c.label) && seen.add(c.label)).slice(0, 3);
    }
  };
}
function keepTyped(result, side, typed) {
  const j = result.journey;
  if (j && typed.trim()) j[side].originalText = typed.trim().slice(0, 300);
}
async function quoteWithPlace(input, cfg, opts, geo, zoneName, keepZone = false) {
  const plain = () => computeQuote(input, cfg, opts);
  if (!geo || !input.place?.text) return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false };
  const near = nearAirport(cfg, input.airport);
  const cityZones = zonesForAirport(cfg, input.airport);
  const query = zoneName && !new RegExp(zoneName.split(/[ /(]/)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(input.place.text) ? `${input.place.text}, ${zoneName}` : input.place.text;
  let found = await geo.find(query, near).catch(() => null) ?? (query !== input.place.text ? await geo.find(input.place.text, near).catch(() => null) : null);
  if (found?.differs) {
    return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false, suggestion: found.label };
  }
  found = found ?? null;
  if (!found) return { result: plain(), found: null, zoneChangedTo: null, outsideZones: false };
  const at = { ...input, place: { text: found.label, lat: found.lat, lng: found.lng } };
  let result = computeQuote(at, cfg, opts);
  let zoneChangedTo = null, outsideZones = false;
  const unknownZone = !cfg.zones.some((z) => z.active && z.code === input.zoneCode);
  if (result.kind === "invalid" && result.errors.some((e) => e.field === "place.coordinates" || unknownZone && e.field === "zoneCode")) {
    const inside = keepZone ? [] : zonesContaining(found.lng, found.lat, cityZones);
    const nearest = keepZone || inside.length ? void 0 : zoneFor(found.lng, found.lat, cityZones);
    if (inside.length) {
      zoneChangedTo = inside[0].code;
      result = computeQuote({ ...at, zoneCode: inside[0].code }, cfg, opts);
    } else if (nearest) {
      if (nearest.code !== input.zoneCode) zoneChangedTo = nearest.code;
      result = computeQuote({ ...input, zoneCode: nearest.code, place: { text: found.label } }, cfg, opts);
      if (result.kind !== "invalid") {
        const city = result.journey.direction === "from_airport" ? result.journey.dropoff : result.journey.pickup;
        city.lat = found.lat;
        city.lng = found.lng;
        city.verified = true;
      }
    } else {
      outsideZones = !keepZone;
      result = computeQuote({ ...input, place: { text: found.label } }, cfg, opts);
      if (result.kind !== "invalid") {
        const city = result.journey.direction === "from_airport" ? result.journey.dropoff : result.journey.pickup;
        city.lat = found.lat;
        city.lng = found.lng;
        city.verified = false;
      }
    }
  }
  keepTyped(result, input.direction === "from_airport" ? "dropoff" : "pickup", input.place.text);
  return { result, found, zoneChangedTo, outsideZones };
}
async function areaCentre(name, cfg, geo) {
  const fromGoogle = await geo.area?.(name).catch(() => null);
  if (fromGoogle) return fromGoogle;
  const zone = cfg.zones.find((z) => z.name.toLowerCase() === name.toLowerCase());
  const ring = zone?.polygon?.[0];
  if (!ring?.length) return null;
  const lng = ring.reduce((a, p) => a + p[0], 0) / ring.length, lat = ring.reduce((a, p) => a + p[1], 0) / ring.length;
  return { label: `${name} (barrio)`, lat, lng };
}
var inCaba = (g) => !!g && /\bC\d{4}[A-Z]{0,3}\b|aut[oó]noma de buenos aires|\bCABA\b/i.test(g.label) && !/provincia de buenos aires/i.test(g.label);
var NAMES_A_PLACE = /\b(buenos aires|caba|capital federal|ciudad autonoma|provincia|argentina|tigre|olivos|vicente lopez|san isidro|martinez|acassuso|beccar|florida|munro|sarandi|avellaneda|lanus|quilmes|banfield|lomas de zamora|adrogue|ezeiza|moron|haedo|ramos mejia|san justo|castelar|ituzaingo|hurlingham|caseros|san martin|villa ballester|pilar|nordelta|escobar|la plata|bernal|wilde|temperley|burzaco|canning|monte grande)\b/;
async function quoteCity(input, cfg, opts, geo, confirmed = false) {
  if (!geo) return { result: computeQuote(input, cfg, opts), found: null, dropoffFound: null, zoneChangedTo: null, outsideZones: false };
  const look = async (t) => {
    const q = t.trim();
    if (q.length < 3) return null;
    const find = (x) => geo.find(x).catch(() => null);
    if (NAMES_A_PLACE.test(q.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""))) return find(q);
    const caba = `, Ciudad Aut\xF3noma de Buenos Aires`;
    const first2 = await find(`${q}${caba}`);
    if (inCaba(first2)) return first2;
    if (!/^(av\.?|avda\.?|avenida|calle|pasaje|pje\.?|bv\.?|boulevard|bulevar|diagonal|diag\.?)\s/i.test(q)) {
      const avenida = await find(`Avenida ${q}${caba}`);
      if (inCaba(avenida)) return avenida;
    }
    return first2 ?? find(`${q}, Buenos Aires`);
  };
  const given = (p) => p && typeof p.lat === "number" && typeof p.lng === "number" ? { label: String(p.text ?? ""), lat: p.lat, lng: p.lng } : null;
  const ga = given(input.place);
  const dropArea = !given(input.dropoff) && input.dropoff?.text ? areaOnly(String(input.dropoff.text), cfg.zones.map((z) => z.name)) : null;
  const gb = given(input.dropoff) ?? (dropArea ? await areaCentre(dropArea, cfg, geo) : null);
  const [a, b] = await Promise.all([ga ?? look(String(input.place?.text ?? "")), gb ?? look(String(input.dropoff?.text ?? ""))]);
  const sure = (g) => g && !g.differs ? g : null;
  const pa = sure(a), pb = sure(b);
  if ((!pa || !pb) && !confirmed) {
    return {
      result: computeQuote({ ...input, distanceKm: null }, cfg, opts),
      found: pa,
      dropoffFound: pb,
      zoneChangedTo: null,
      outsideZones: false,
      suggestion: a?.differs ? a.label : null,
      dropoffSuggestion: b?.differs ? b.label : null
    };
  }
  const km2 = pa && pb ? kmBetween(pa, pb) * CITY_ROAD_FACTOR : null, min = null;
  const result = computeQuote({
    ...input,
    place: pa ? { text: pa.label, lat: pa.lat, lng: pa.lng } : input.place,
    dropoff: pb ? { text: pb.label, lat: pb.lat, lng: pb.lng } : input.dropoff,
    distanceKm: km2,
    durationMin: min
  }, cfg, opts);
  keepTyped(result, "pickup", String(input.place?.text ?? ""));
  if (input.dropoff) keepTyped(result, "dropoff", String(input.dropoff.text ?? ""));
  return { result, found: pa, dropoffFound: pb, zoneChangedTo: null, outsideZones: false };
}

// supabase/functions/_shared/whatsapp/voice.ts
var voiceToken = (secret, providerCallId) => hmacBase64Url(secret, `voice:${providerCallId}`);
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
var enc3 = new TextEncoder();
var b64url = (data) => {
  const bytes = typeof data === "string" ? enc3.encode(data) : data;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
async function connectorJwt(apiKey, apiSecret, now = /* @__PURE__ */ new Date()) {
  const iat = Math.floor(now.getTime() / 1e3);
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({
    iss: apiKey,
    sub: "soytutaxi-webhook",
    nbf: iat - 5,
    iat,
    exp: iat + 600,
    video: { roomCreate: true, roomAdmin: true },
    sip: { call: true, admin: true }
  }));
  const key = await crypto.subtle.importKey("raw", enc3.encode(apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc3.encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}
var VOICE_AGENT_NAME = "bcu-taxi";
var VOICE_ASSISTANT = "soytutaxi";
function liveKitVoiceBot(cfg, fetchImpl = fetch) {
  const base = cfg.url.replace(/^wss?:/, "https:").replace(/\/$/, "");
  async function call(method, body) {
    const r = await fetchImpl(`${base}/twirp/livekit.Connector/${method}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await connectorJwt(cfg.apiKey, cfg.apiSecret)}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(9e3)
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`livekit ${method} ${r.status}: ${t.slice(0, 200)}`);
    return t ? JSON.parse(t) : {};
  }
  return {
    async accept(a) {
      await call("AcceptWhatsAppCall", {
        whatsapp_phone_number_id: cfg.phoneNumberId,
        whatsapp_api_key: cfg.waToken,
        whatsapp_cloud_api_version: "23.0",
        whatsapp_call_id: a.callId,
        sdp: { type: "offer", sdp: a.sdp },
        room_name: a.room,
        agents: [{ agent_name: VOICE_AGENT_NAME }],
        participant_identity: `caller-${a.callerPhone.replace(/\D/g, "")}`,
        participant_attributes: a.attributes
      });
    },
    async disconnect(callId) {
      await call("DisconnectWhatsAppCall", { whatsapp_call_id: callId, whatsapp_api_key: cfg.waToken });
    },
    async dial(a) {
      const r = await call("DialWhatsAppCall", {
        whatsapp_phone_number_id: cfg.phoneNumberId,
        whatsapp_to_phone_number: a.to.replace(/\D/g, ""),
        whatsapp_api_key: cfg.waToken,
        whatsapp_cloud_api_version: "23.0",
        room_name: a.room,
        participant_identity: a.identity,
        participant_name: a.name,
        ringing_timeout: `${a.ringSeconds}s`,
        ...a.attributes ? { participant_attributes: a.attributes } : {}
      });
      return r?.whatsapp_call_id ?? r?.whatsappCallId ?? null;
    },
    async connect(callId, sdp) {
      await call("ConnectWhatsAppCall", { whatsapp_call_id: callId, sdp: { type: "answer", sdp } });
    }
  };
}
var TRIP_TALK = /aeropuerto|ezeiza|aeroparque|reserv|traslado|vuelo|aterriz|\bairport\b|\bbook|\bflight\b|\btaxi\b/i;
function callbackFollowUp(call, lang2) {
  if (!call.wantsCallback || call.bookingId || call.transferRequested) return null;
  const first2 = (call.name ?? "").trim().split(/\s+/)[0] ?? "";
  const note = (call.note ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  return lang2 === "en" ? `Hi${first2 ? " " + first2 : ""}! We got your request from your call with Sof\xEDa${note ? `:
_${note}_` : "."}

A team member will message you here to finish it. If something was missing (for example the flight number), just send it in this chat.` : `\xA1Hola${first2 ? " " + first2 : ""}! Recibimos tu pedido de la llamada con Sof\xEDa${note ? `:
_${note}_` : "."}

Una persona del equipo te escribe por ac\xE1 para terminarlo. Si falt\xF3 alg\xFAn dato (por ejemplo el n\xFAmero de vuelo), mandalo en este chat.`;
}
var CLOSING = /\b(chau|chao|adi[oó]s|hasta luego|buen[ao]s? (d[ií]as?|tardes?|noches?)|buen d[ií]a|que tengas|que est[eé]s|gracias por llamar|bye|goodbye|have a (good|nice|great)|thanks for calling|take care)\b/i;
var PROMISED = /\b(te (lo )?anot(o|amos|é)|lo anoto|ya (lo )?anot|qued[oó] registrad|te (contacta|contactan|escrib(e|en|imos))|nuestro equipo te|we'?ll (message|contact|text|write)|a team member will (message|contact|write)|i'?ve noted)\b/i;
var endedWithGoodbye = (transcript) => transcript.split("\n").map((l) => l.trim()).filter(Boolean).slice(-2).some((l) => CLOSING.test(l));
var sofiaPromisedContact = (transcript) => transcript.split("\n").some((l) => /^Sof[ií]a:/.test(l.trim()) && PROMISED.test(l));
function hangUpFollowUp(call, transcript, lang2) {
  if (call.bookingId || call.wantsCallback || call.transferRequested) return null;
  if (endedWithGoodbye(transcript)) return null;
  const lines = transcript.split("\n").map((l) => l.trim()).filter(Boolean);
  const caller = lines.filter((l) => /^(Cliente|Caller):/i.test(l));
  if (caller.length < 3 || !TRIP_TALK.test(lines.join(" "))) return null;
  const first2 = (call.name ?? "").trim().split(/\s+/)[0] ?? "";
  return lang2 === "en" ? `Hi${first2 ? " " + first2 : ""}! Your call with Sof\xEDa ended before we finished your booking. Shall we finish it here? Reply to this message and we'll carry on where we left off.` : `\xA1Hola${first2 ? " " + first2 : ""}! Se cort\xF3 la llamada con Sof\xEDa antes de terminar tu reserva. \xBFLa terminamos por ac\xE1? Respond\xE9 este mensaje y seguimos donde quedamos.`;
}
var PAY_ES = {
  prepaid: ["pago online con link", "online payment link"],
  pay_on_pickup_cash: ["efectivo al chofer", "cash to the driver"],
  pay_on_pickup_card: ["tarjeta al chofer", "card to the driver"],
  account: ["a cuenta (facturaci\xF3n mensual)", "on account (monthly invoice)"]
};
var spellReference = (ref) => {
  const [a, b] = ref.split("-");
  return `${a.split("").join(" ")}, ${(b ?? "").split("").join(" ")}`;
};
function when(iso2, tz, lc) {
  const l = lc === "en" ? "en-GB" : "es-AR";
  const d = new Date(iso2);
  return `${new Intl.DateTimeFormat(l, { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(d)}, ${new Intl.DateTimeFormat(l, { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d)}`;
}
var str = (v, max = 200) => typeof v === "string" ? v.trim().slice(0, max) : "";
var int2 = (v) => Number.isInteger(v) ? v : typeof v === "string" && /^\d{1,2}$/.test(v) ? Number(v) : NaN;
var PROBLEM = {
  outside_service_area: ["esa zona no est\xE1 en nuestro servicio", "that area isn't in our service zones"],
  unsupported_airport: ["ese aeropuerto no lo operamos (solo los aeropuertos de la lista)", "we don't serve that airport (only the airports listed)"],
  zone_not_served_from_airport: ["esa zona es de otra ciudad: cada aeropuerto lleva a las zonas de su ciudad", "that area is in another city: each airport serves its own city's areas"],
  invalid_flight: ["el n\xFAmero de vuelo no parece v\xE1lido", "the flight number doesn't look valid"],
  required: ["falta un dato", "a detail is missing"],
  invalid_date: ["la fecha no es v\xE1lida", "the date isn't valid"],
  invalid_time: ["la hora no es v\xE1lida", "the time isn't valid"],
  invalid_count: ["la cantidad de pasajeros o valijas no es v\xE1lida", "the number of passengers or bags isn't valid"],
  in_past: ["ese horario ya pas\xF3", "that time has already passed"],
  inside_lead_time: ["necesitamos m\xE1s anticipaci\xF3n", "we need more notice"],
  too_far_ahead: ["es demasiado adelante", "that's too far ahead"],
  vehicle_not_eligible: ["ese veh\xEDculo no alcanza para el grupo", "that vehicle is too small for the group"]
};
function needsFromArgs(args) {
  const n = {}, w = String(args.wheelchair ?? "").toLowerCase(), t = String(args.wheelchairTransfer ?? "").toLowerCase();
  if (["folding", "not_folding", "yes", "true"].includes(w) || ["yes", "no", "true", "false"].includes(t)) {
    n.wheelchair = {
      ...w === "folding" ? { folding: true } : w === "not_folding" ? { folding: false } : {},
      ...t === "yes" || t === "true" ? { transfer: true } : t === "no" || t === "false" ? { transfer: false } : {}
    };
  }
  if (args.childSeat === true || args.childSeat === "true") n.childSeat = true;
  return n;
}
async function voiceTool(deps2, input) {
  const callId = str(input.callId, 300);
  const token = str(input.token, 200);
  if (!callId || !token || !safeEqual(token, await voiceToken(deps2.secret, callId))) return { status: 401, body: { error: { code: "unauthenticated" } } };
  const call = await deps2.call(callId);
  if (!call || call.handledBy !== "bot") return { status: 404, body: { error: { code: "call_not_found" } } };
  if (call.endedAt && deps2.now.getTime() - new Date(call.endedAt).getTime() > 10 * 6e4) return { status: 410, body: { error: { code: "call_over" } } };
  const cfg = deps2.cfg;
  const lang2 = input.language === "en" ? "en" : "es-AR";
  const L2 = (es2, en2) => lang2 === "en" ? en2 : es2;
  const args = input.args && typeof input.args === "object" ? input.args : {};
  const pc = cfg.policy.config;
  const web = call.channel === "web";
  const webOnly = { status: 200, body: { ok: false, say: L2(
    "Desde la web s\xF3lo puedo tomar reservas nuevas. Para ver, cambiar o cancelar una reserva, que nos escriba por WhatsApp o lo paso con una persona.",
    "From the website I can only take new bookings. To see, change or cancel a booking, message us on WhatsApp, or I can put you through to a person."
  ) } };
  switch (String(input.action)) {
    case "config": {
      const bookings = web ? [] : await deps2.bookingsForPhone(call.phone);
      const memory = !web && deps2.customerContext ? await deps2.customerContext(call.phone).catch(() => null) : null;
      return { status: 200, body: {
        ...operatorFacts(cfg, deps2.now),
        callerName: call.name,
        callerPhoneLast4: call.phone.slice(-4),
        // Only bookings still ahead and active: old test bookings stuck in "finding a driver" aren't "upcoming".
        upcomingBookings: bookings.filter((b) => ["requested", "needs_driver", "held", "confirmed"].includes(b.state) && new Date(b.pickupAt).getTime() > deps2.now.getTime() - 30 * 6e4).map((b) => ({
          reference: b.reference,
          spoken: spellReference(b.reference),
          state: b.state,
          pickup: when(b.pickupAt, cfg.timezone, "es-AR"),
          route: routeLabel(b)
        })),
        customer: customerFacts(memory, cfg, "es-AR")
      } };
    }
    case "transcript": {
      const transcript = str(args.transcript, 8e3);
      await deps2.saveTranscript?.(callId, transcript);
      const said = transcript.split("\n").filter((l) => /^Cliente:/.test(l)).join(" ");
      const english = (said.match(/\b(the|please|thanks|thank you|want|need|from|to the|I'm|my)\b/gi) ?? []).length > (said.match(/\b(quiero|por favor|gracias|desde|para|necesito|el|la|mi)\b/gi) ?? []).length;
      const lc = lang2 === "en" || english ? "en" : "es-AR";
      if (!call.bookingId && !call.wantsCallback && !call.transferRequested && sofiaPromisedContact(transcript)) {
        const said2 = transcript.split("\n").map((l) => l.trim()).filter((l) => /^Cliente:/.test(l)).map((l) => l.replace(/^Cliente:\s*/, "")).join(" \xB7 ");
        await deps2.note(callId, `Sof\xEDa le dijo que el equipo le escribe (sin nota). El cliente dijo: ${said2.slice(-380)}`.slice(0, 500), true);
        call.wantsCallback = true;
      }
      const text2 = deps2.followUp ? hangUpFollowUp(call, transcript, lc) ?? callbackFollowUp(call, lc) : null;
      const followUp = text2 ? await deps2.followUp(call, text2).catch(() => "not_sent") : null;
      return { status: 200, body: { ok: true, ...followUp ? { followUp } : {} } };
    }
    case "quote": {
      const cars = int2(args.vehicles ?? 1);
      if (cars >= 2) {
        return { status: 200, body: { ok: false, staff: true, say: L2(
          `Para ${cars} autos lo organiza una persona del equipo. Ofrec\xE9 pasarle con una persona (transfer_to_person) o dejar una nota con callback que diga cu\xE1ntos autos, cu\xE1ntas personas en cada uno, el recorrido, el d\xEDa y la hora.`,
          `${cars} cars are arranged by a team member. Offer to put them through to a person (transfer_to_person) or leave a note with callback saying how many cars, how many people in each, the route, day and time.`
        ) } };
      }
      const voiceNeeds = needsFromArgs(args);
      if (needsAdaptedVehicle(voiceNeeds)) {
        return { status: 200, body: { ok: false, staff: true, say: L2(
          "Una silla de ruedas que no se pliega, o un pasajero que no puede pasar al asiento, necesita un veh\xEDculo adaptado: lo organiza una persona. Ofrec\xE9 pasarle con una persona (transfer_to_person) o dejar nota con callback.",
          "A wheelchair that doesn't fold, or a passenger who can't move to the seat, needs an adapted vehicle: a team member arranges it. Offer transfer_to_person or a note with callback."
        ) } };
      }
      const asap = args.asap === true || args.asap === "true";
      if (asap) Object.assign(args, earliestPickup(deps2.now, pc.lead_time_minutes, cfg.timezone));
      const city = args.direction === "city";
      const direction = city ? "city" : args.direction === "from_airport" || args.direction === "to_airport" ? args.direction : null;
      const zone = cfg.zones.find((z) => z.active && (z.code === str(args.zone) || z.name.toLowerCase() === str(args.zone).toLowerCase()));
      if (!direction) return { status: 200, body: { ok: false, problems: [L2("falta saber si es desde o hacia el aeropuerto, o un viaje dentro de la ciudad", "need to know if it's from or to the airport, or a trip within the city")] } };
      const geo = deps2.geocoder ?? null;
      if (city) {
        for (const [which, text2] of [["pickup", str(args.address)]]) {
          const area = text2 ? areaOnly(text2, cfg.zones.map((z) => z.name)) : null;
          if (area) {
            return { status: 200, body: { ok: false, askExactAddress: { which, area }, say: L2(
              `${which === "pickup" ? "La partida" : "El destino"} es solo un barrio (${area}). Pregunt\xE1 en qu\xE9 calle y altura, o qu\xE9 lugar de ${area} (un hotel, un restaurante\u2026), y llam\xE1 a get_quote de nuevo con esa direcci\xF3n.`,
              `The ${which} is only a neighbourhood (${area}). Ask for the street and number, or which place in ${area} (a hotel, a restaurant\u2026), and call get_quote again with that address.`
            ) } };
          }
        }
      }
      const airportCode = city ? "" : str(args.airport, 3).toUpperCase() || (zone ? airportForZone(cfg, zone.code)?.iata ?? "" : "");
      const journey = {
        direction,
        airport: airportCode,
        zoneCode: zone?.code ?? str(args.zone, 40),
        place: { text: str(args.address), lat: null, lng: null },
        date: str(args.date, 10),
        time: str(args.time, 5),
        ...city ? { dropoff: { text: str(args.dropoffAddress) } } : {},
        flightDesignator: direction === "from_airport" ? str(args.flight, 10) || null : null,
        // Arrivals: a pickup time the caller asked for ("pasanos a buscar a las 8:15"); used when after the landing.
        pickupTime: direction === "from_airport" && /^\d{1,2}:\d{2}$/.test(str(args.pickupTime, 5)) ? str(args.pickupTime, 5).padStart(5, "0") : null,
        passengers: int2(args.passengers),
        largeBags: int2(args.largeBags),
        carryOn: int2(args.carryOn ?? 0),
        vehicleClass: str(args.vehicleClass, 30) || null,
        locale: lang2
      };
      const placed = city ? await quoteCity(journey, cfg, { now: deps2.now }, geo, !!args.addressConfirmed) : await quoteWithPlace(journey, cfg, { now: deps2.now }, geo, zone?.name ?? (str(args.zone, 40) || void 0));
      if (city && geo && !args.addressConfirmed) {
        const end = !placed.found ? "address" : !placed.dropoffFound ? "dropoff_address" : null;
        const sug = end === "address" ? placed.suggestion : end ? placed.dropoffSuggestion : null;
        if (end) {
          const which = end === "address" ? L2("la direcci\xF3n de origen", "the pickup address") : L2("la direcci\xF3n de destino", "the drop-off address");
          return { status: 200, body: { ok: false, addressNotFound: true, which: end, ...sug ? { didYouMean: sug } : {}, problems: [sug ? L2(
            `${which}: esa altura no figura en el mapa, pero est\xE1 \xAB${sug}\xBB. Pregunt\xE1 \xAB\xBFQuisiste decir ${sug}?\xBB; si dice que s\xED, llam\xE1 a get_quote con esa direcci\xF3n.`,
            `${which}: that number isn't on the map, but "${sug}" is. Ask "Did you mean ${sug}?"; if yes, call get_quote with that address.`
          ) : L2(
            `no encontr\xE9 ${which} en el mapa: ped\xED calle y altura (o el nombre del lugar) y el barrio. Si insiste, volv\xE9 a llamar con address_confirmed=true (lo cotiza el equipo).`,
            `couldn't find ${which} on the map: ask for the street and number (or the place's name) and the area. If they insist, call again with address_confirmed=true (the team will price it).`
          )] } };
        }
      }
      if (!city && geo && !placed.found && placed.suggestion && !args.addressConfirmed) {
        return { status: 200, body: { ok: false, addressNotFound: true, didYouMean: placed.suggestion, problems: [L2(
          `esa altura no figura en el mapa, pero est\xE1 \xAB${placed.suggestion}\xBB. Pregunt\xE1 \xAB\xBFQuisiste decir ${placed.suggestion}?\xBB. Si dice que s\xED, llam\xE1 a get_quote con esa direcci\xF3n; si no, ped\xED la calle y la altura de nuevo, n\xFAmero por n\xFAmero. Si insiste en lo que dijo, address_confirmed=true`,
          `that house number isn't on the map, but "${placed.suggestion}" is. Ask "Did you mean ${placed.suggestion}?". If yes, call get_quote with that address; if not, ask for the street and number again, digit by digit. If they insist on what they said, address_confirmed=true`
        )] } };
      }
      if (!city && geo && !placed.found && !args.addressConfirmed) {
        return { status: 200, body: { ok: false, addressNotFound: true, problems: [L2(
          "no encontr\xE9 esa direcci\xF3n en el mapa: ped\xED calle y altura (o el nombre del hotel) y el barrio. Si el pasajero insiste en esa direcci\xF3n, volv\xE9 a llamar a get_quote con address_confirmed=true",
          "couldn't find that address on the map: ask for the street and number (or the hotel's name) and the area. If the caller insists on it, call get_quote again with address_confirmed=true"
        )] } };
      }
      const r = placed.result;
      if (r.kind === "invalid") {
        return { status: 200, body: {
          ok: false,
          problems: r.errors.map((e) => `${e.field}: ${(PROBLEM[e.code] ?? [e.code, e.code])[lang2 === "en" ? 1 : 0]}`),
          hint: pc.lead_time_minutes > 0 ? L2(
            `Record\xE1: m\xEDnimo ${Math.round(pc.lead_time_minutes / 60)} h de anticipaci\xF3n y hasta ${pc.max_advance_days} d\xEDas.`,
            `Remember: at least ${Math.round(pc.lead_time_minutes / 60)} h notice and up to ${pc.max_advance_days} days ahead.`
          ) : L2(
            `Se puede reservar para cualquier horario desde ahora y hasta ${pc.max_advance_days} d\xEDas.`,
            `Any time from now on, up to ${pc.max_advance_days} days ahead.`
          )
        } };
      }
      if (r.kind === "manual") {
        return { status: 200, body: {
          ok: false,
          manual: true,
          say: L2(
            "Ese viaje lo cotiza una persona del equipo. Ofrec\xE9 que lo llamen por WhatsApp y us\xE1 note con callback.",
            "A team member has to quote this trip. Offer a WhatsApp callback and use note with callback."
          )
        } };
      }
      const expiresAt = addMinutes(deps2.now, pc.quote_expiry_minutes).toISOString();
      const { id } = await deps2.store.insertQuote({
        operatorId: cfg.operatorId,
        sessionHash: await sessionHash(`voice:${callId}`),
        source: "voice",
        kind: "priced",
        journey: r.journey,
        vehicleClass: r.vehicleClass,
        fare: r.fare,
        policyId: cfg.policy.id,
        manualReasons: [],
        expiresAt
      });
      const label = (code) => {
        const v = cfg.vehicleClasses.find((x) => x.code === code);
        return v ? lang2 === "en" ? v.labelEn : v.labelEs : code;
      };
      return { status: 200, body: {
        ok: true,
        quoteId: id,
        price: formatMoney(r.fare.totalMinor, r.fare.currency, lang2),
        demoFare: r.fare.isDemo,
        // What Google found: read it back so the caller confirms the exact place.
        address: placed.found?.label ?? null,
        ...city ? {
          dropoffAddress: placed.dropoffFound?.label ?? null,
          distanceKm: r.journey.distanceKm ?? null
        } : {},
        zone: placed.zoneChangedTo ? cfg.zones.find((z) => z.code === placed.zoneChangedTo)?.name ?? null : void 0,
        zoneNote: placed.zoneChangedTo ? zone ? L2(
          "La direcci\xF3n queda en otra zona: el precio es el de esa zona; dec\xEDselo al pasajero.",
          "The address is in another area: the price is for that area; tell the caller."
        ) : L2(
          "Vamos a esa direcci\xF3n: el precio es la tarifa fija de la zona m\xE1s cercana. No digas que no hay servicio.",
          "We go to that address: the price is the fixed fare of the nearest area. Don't say there's no service."
        ) : void 0,
        vehicle: label(r.vehicleClass),
        pickup: when(r.journey.pickupAt, cfg.timezone, lang2),
        pickupNote: r.journey.flight ? L2(
          `El chofer espera ${r.journey.flight.bufferMinutes} minutos despu\xE9s del aterrizaje programado y sigue el vuelo.`,
          `The driver meets you ${r.journey.flight.bufferMinutes} minutes after the scheduled landing and tracks the flight.`
        ) : r.journey.direction === "from_airport" ? (() => {
          const mins = pc.arrival_buffer_minutes[r.journey.airportIata] ?? 45;
          return L2(
            `Sin n\xFAmero de vuelo: el chofer espera ${mins} minutos despu\xE9s de la hora de aterrizaje que dijo. Decile que mande el n\xFAmero de vuelo por WhatsApp cuando lo tenga, as\xED lo seguimos.`,
            `No flight number: the driver meets them ${mins} minutes after the landing time they gave. Tell them to send the flight number on WhatsApp when they have it, so we can track it.`
          );
        })() : null,
        otherVehicles: r.options.filter((o) => o.eligible && o.amountMinor !== null && o.code !== r.vehicleClass).map((o) => ({ code: o.code, vehicle: label(o.code), price: formatMoney(o.amountMinor, o.currency, lang2) })),
        validMinutes: pc.quote_expiry_minutes,
        ...asap ? { asapNote: pc.lead_time_minutes > 60 ? L2(
          `Es lo antes posible: pedimos ${Math.round(pc.lead_time_minutes / 60)} h de anticipaci\xF3n. Dec\xEDselo; si lo necesita ya, ofrec\xE9 pasarle con una persona.`,
          `That's the earliest possible: we need ${Math.round(pc.lead_time_minutes / 60)} h notice. Tell them; if they need it right now, offer a person.`
        ) : L2("Es lo antes posible. Dec\xED la hora.", "That's the earliest possible. Say the time.") } : {},
        ...needsText(voiceNeeds) ? {
          specialRequests: needsText(voiceNeeds, lang2 === "en" ? "en" : "es"),
          specialNote: L2("Le\xE9 los pedidos especiales en el resumen y pasalos a book_trip.", "Read the special requests back and pass them to book_trip.")
        } : {},
        paymentModes: pc.allowed_payment_modes.map((m) => ({ code: m, say: PAY_ES[m][lang2 === "en" ? 1 : 0] }))
      } };
    }
    case "book": {
      const quoteId = str(args.quoteId, 40);
      const name = str(args.name, 120);
      const paymentMode = pc.allowed_payment_modes.includes(args.paymentMode) ? args.paymentMode : null;
      if (!/^[0-9a-f-]{36}$/.test(quoteId) || name.length < 2 || !paymentMode) {
        return { status: 200, body: { ok: false, say: L2("Faltan datos: necesito el precio confirmado, el nombre y la forma de pago.", "Missing details: I need the confirmed price, the name and the payment method.") } };
      }
      const idempotencyKey = `voice:${callId}:${quoteId}`;
      const contact = { name, phone: call.phone, email: null, locale: lang2 };
      const notes = [needsText(needsFromArgs(args), "es"), str(args.notes, 300)].filter(Boolean).join(" \xB7 ").slice(0, 400) || null;
      const statusToken = await deriveStatusToken(deps2.statusTokenSecret, cfg.operatorId, idempotencyKey);
      try {
        const b = await deps2.store.createBooking({
          operatorId: cfg.operatorId,
          quoteId,
          sessionHash: await sessionHash(`voice:${callId}`),
          idempotencyKey,
          requestHash: await sha256Hex(canonicalJson({ quoteId, contact, paymentMode, notes })),
          contact,
          paymentMode,
          notes,
          statusTokenHash: await sha256Hex(statusToken),
          actorId: null,
          flightExceptionReason: null,
          requestId: `voice-${callId}`.slice(0, 120)
        });
        if (b.bookingId) await deps2.linkBooking?.(callId, b.bookingId).catch(() => void 0);
        const url = `${deps2.publicAppUrl.replace(/\/$/, "")}/reserva/${b.reference}?t=${statusToken}`;
        let returnOf = null;
        if (!b.replay && b.bookingId && deps2.store.linkReturn) {
          const mine = await deps2.bookingsForPhone(call.phone).catch(() => []);
          const self = mine.find((x) => x.reference === b.reference);
          const out = mine.find((x) => x.reference !== b.reference && x.idempotencyKey.startsWith(`voice:${callId}:`) && (!self || x.direction !== self.direction));
          if (out) {
            const outTok = await deriveStatusToken(deps2.statusTokenSecret, cfg.operatorId, out.idempotencyKey);
            if (await deps2.store.linkReturn(b.bookingId, out.reference, await sha256Hex(outTok)).catch(() => false)) returnOf = out.reference;
          }
        }
        const sent = b.replay ? true : await deps2.sendWhatsApp(call, { type: "text", text: L2(
          `\u2705 *Recibimos tu solicitud ${b.reference}* (por llamada)

Todav\xEDa *no est\xE1 confirmada*: estamos asignando un chofer y te avisamos por ac\xE1.

Ver estado: ${url}`,
          `\u2705 *We've received your request ${b.reference}* (by phone)

It is *not confirmed yet*: we're assigning a driver and will message you here.

Status: ${url}`
        ) });
        return { status: 200, body: {
          ok: true,
          reference: b.reference,
          spoken: spellReference(b.reference),
          whatsappSent: sent,
          ...returnOf ? { returnOf } : {},
          say: L2(
            "La solicitud qued\xF3 registrada. No est\xE1 confirmada hasta que un chofer la acepte; le avisamos por WhatsApp.",
            "The request is registered. It isn't confirmed until a driver accepts it; we'll let them know on WhatsApp."
          ),
          next: returnOf ? L2(`Es la vuelta de ${returnOf}: quedaron vinculadas.`, `This is the return of ${returnOf}: the two are linked.`) : L2(
            "Pregunt\xE1 si tambi\xE9n necesita el viaje de vuelta. Si dice que s\xED: misma direcci\xF3n, pasajeros y valijas; ped\xED la fecha y la hora (si vuelve al aeropuerto: a qu\xE9 hora sale su vuelo, y suger\xED que lo busquemos unas 3 horas antes si es internacional o 2 si es de cabotaje, m\xE1s el viaje; si vuelve desde el aeropuerto: n\xFAmero de vuelo y hora programada de llegada). Llam\xE1 a get_quote con la direcci\xF3n al rev\xE9s, le\xE9 el precio, y con un s\xED llam\xE1 a book_trip con el mismo nombre y forma de pago: se vincula sola con esta reserva.",
            "Ask if they also need the return trip. If yes: same address, passengers and bags; ask the date and time (going back to the airport: what time their flight leaves, and suggest pickup about 3 hours before for international or 2 for domestic, plus the drive; coming back from the airport: flight number and scheduled landing time). Call get_quote with the direction reversed, read back the price, and after a yes call book_trip with the same name and payment: it links itself to this booking."
          )
        } };
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const msg = {
          quote_expired: ["El precio venci\xF3; volv\xE9 a cotizar.", "The price expired; quote again."],
          pickup_too_soon: ["Ya no hay anticipaci\xF3n suficiente para ese horario.", "There's no longer enough notice for that time."],
          quote_not_found: ["No encuentro ese precio; volv\xE9 a cotizar.", "I can't find that price; quote again."],
          quote_already_used: ["Ese precio ya se us\xF3 para una reserva.", "That price was already used for a booking."]
        };
        return { status: 200, body: { ok: false, code: e.code, say: (msg[e.code] ?? ["No se pudo registrar; ofrec\xE9 que lo llame una persona.", "It couldn't be registered; offer a callback."])[lang2 === "en" ? 1 : 0] } };
      }
    }
    case "flight": {
      const flight = str(args.flight, 10).toUpperCase().replace(/\s+/g, "");
      if (!/^[A-Z0-9]{2}\d{1,4}[A-Z]?$/.test(flight)) return { status: 200, body: { ok: false, say: L2("N\xFAmero de vuelo inv\xE1lido; ped\xED que lo repita (ej. AR1303).", "Invalid flight number; ask them to repeat it (e.g. AR1303).") } };
      const date = /^\d{4}-\d\d-\d\d$/.test(str(args.date, 10)) ? str(args.date, 10) : new Intl.DateTimeFormat("en-CA", { timeZone: cfg.timezone }).format(deps2.now);
      const info = deps2.flightStatus ? await deps2.flightStatus(flight, date).catch(() => null) : null;
      if (!info) return { status: 200, body: { ok: false, say: L2(
        "No tengo datos de ese vuelo; pedile al pasajero el aeropuerto y el horario programado de llegada. Nunca inventes datos de vuelos.",
        "No data for that flight; ask the caller for the airport and the scheduled landing time. Never invent flight data."
      ) } };
      return { status: 200, body: { ok: true, ...info, note: L2(
        "Dec\xED solo lo que devolvi\xF3 la herramienta. Para reservar us\xE1 el horario PROGRAMADO de llegada.",
        "Only say what the tool returned. For booking use the SCHEDULED landing time."
      ) } };
    }
    case "bookings": {
      if (web) return webOnly;
      const list = await deps2.bookingsForPhone(call.phone);
      const ST = {
        needs_driver: ["buscando chofer", "finding a driver"],
        held: ["chofer reservado", "driver reserved"],
        confirmed: ["confirmada", "confirmed"],
        cancelled: ["cancelada", "cancelled"],
        requested: ["solicitada", "requested"],
        closed: ["finalizada", "completed"]
      };
      return { status: 200, body: { bookings: list.map((b) => ({
        reference: b.reference,
        spoken: spellReference(b.reference),
        state: (ST[b.state] ?? [b.state, b.state])[lang2 === "en" ? 1 : 0],
        pickup: when(b.pickupAt, cfg.timezone, lang2),
        route: routeLabel(b)
      })) } };
    }
    case "cancel": {
      if (web) return webOnly;
      if (!deps2.cancel) return { status: 200, body: { ok: false, say: L2("No puedo cancelar por tel\xE9fono; ofrec\xE9 que lo llame una persona.", "I can't cancel by phone; offer a callback.") } };
      const reference = str(args.reference, 20).toUpperCase().replace(/\s+/g, "");
      if (!/^[A-Z0-9-]{4,20}$/.test(reference)) return { status: 200, body: { ok: false, say: L2("Ped\xED el c\xF3digo de la reserva.", "Ask for the booking reference.") } };
      const confirm = args.confirm === true;
      const why = {
        driver_on_the_way: ["el chofer ya est\xE1 en camino", "the driver is already on the way"],
        trip_started: ["el viaje ya empez\xF3", "the trip has started"],
        already_cancelled: ["ya estaba cancelada", "it was already cancelled"],
        already_closed: ["el viaje ya termin\xF3", "the trip has finished"],
        booking_not_found: ["no hay una reserva con ese c\xF3digo para este n\xFAmero", "there's no booking with that reference for this number"]
      };
      const money = (n, c) => c ? formatMoney(n, c, lang2) : String(n);
      try {
        const t = await deps2.cancel(call.phone, reference, confirm);
        if (t.cancelled) {
          return { status: 200, body: {
            ok: true,
            cancelled: true,
            refund: t.refundMinor > 0 ? money(t.refundMinor, t.currency) : null,
            say: t.refundMinor > 0 ? L2(`Listo, qued\xF3 cancelada. El reembolso de ${money(t.refundMinor, t.currency)} se procesa solo.`, `Done, it's cancelled. The ${money(t.refundMinor, t.currency)} refund is processed automatically.`) : L2("Listo, qued\xF3 cancelada.", "Done, it's cancelled.")
          } };
        }
        if (!t.allowed) {
          const w = (why[t.reason ?? ""] ?? [String(t.reason), String(t.reason)])[lang2 === "en" ? 1 : 0];
          return { status: 200, body: { ok: false, say: L2(`No se puede cancelar por ac\xE1: ${w}. Ofrec\xE9 que lo llame una persona.`, `It can't be cancelled here: ${w}. Offer a callback.`) } };
        }
        const refund = t.paidMinor <= 0 ? L2("sin cargo", "no charge") : t.refundMinor > 0 ? L2(`se devuelve ${money(t.refundMinor, t.currency)} (${t.refundPercent}%)`, `${money(t.refundMinor, t.currency)} is refunded (${t.refundPercent}%)`) : L2(`no hay reembolso porque faltan menos de ${t.freeUntilHoursBefore} horas`, `no refund, as it's less than ${t.freeUntilHoursBefore} hours before`);
        return { status: 200, body: {
          ok: true,
          needsConfirm: true,
          pickup: when(t.pickupAt, cfg.timezone, lang2),
          refund,
          say: L2(
            `Confirm\xE1 con el cliente: cancelar ${spellReference(reference)} del ${when(t.pickupAt, cfg.timezone, lang2)}; ${refund}. Si dice que s\xED, llam\xE1 de nuevo con confirm=true.`,
            `Confirm with the caller: cancel ${spellReference(reference)} on ${when(t.pickupAt, cfg.timezone, lang2)}; ${refund}. If yes, call again with confirm=true.`
          )
        } };
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const w = (why[e.code] ?? [e.code, e.code])[lang2 === "en" ? 1 : 0];
        return { status: 200, body: { ok: false, say: L2(`No se pudo cancelar: ${w}.`, `It couldn't be cancelled: ${w}.`) } };
      }
    }
    case "change": {
      if (web) return webOnly;
      if (!deps2.change) return { status: 200, body: { ok: false, say: L2("No puedo modificar por tel\xE9fono; ofrec\xE9 pasarlo con una persona.", "I can't change bookings by phone; offer a person.") } };
      const reference = str(args.reference, 20).toUpperCase().replace(/\s+/g, "");
      const quoteId = str(args.quoteId, 40);
      if (!/^[A-Z0-9-]{4,20}$/.test(reference)) return { status: 200, body: { ok: false, say: L2("Ped\xED el c\xF3digo de la reserva (o us\xE1 my_bookings).", "Ask for the booking reference (or use my_bookings).") } };
      if (!/^[0-9a-f-]{36}$/.test(quoteId)) return { status: 200, body: { ok: false, say: L2("Primero cotiz\xE1 el viaje nuevo con get_quote (con todos los datos, los que cambian y los que siguen igual) y pas\xE1 su quoteId.", "First price the new trip with get_quote (all details, changed and unchanged) and pass its quoteId.") } };
      const confirm = args.confirm === true;
      const why = {
        driver_on_the_way: ["el chofer ya est\xE1 en camino", "the driver is already on the way"],
        trip_started: ["el viaje ya empez\xF3", "the trip has started"],
        already_cancelled: ["la reserva est\xE1 cancelada", "the booking is cancelled"],
        already_closed: ["el viaje ya termin\xF3", "the trip has finished"],
        booking_not_found: ["no hay una reserva con ese c\xF3digo para este n\xFAmero", "there's no booking with that reference for this number"],
        paid_price_change: ["ya est\xE1 pagada online y el precio cambia; eso lo resuelve una persona", "it's paid online and the price changes; a person has to do that"],
        quote_expired: ["el precio nuevo venci\xF3; volv\xE9 a cotizar", "the new price expired; quote again"],
        quote_not_found: ["no encuentro el precio nuevo; volv\xE9 a cotizar", "I can't find the new price; quote again"],
        quote_already_used: ["ese precio ya se us\xF3; volv\xE9 a cotizar", "that price was already used; quote again"],
        pickup_too_soon: ["ese horario ya pas\xF3", "that time has already passed"],
        flight_required: ["falta el n\xFAmero de vuelo", "the flight number is missing"],
        manual_quote_required: ["ese viaje lo cotiza una persona", "a person has to quote that trip"]
      };
      const money = (n, c) => n != null && c ? formatMoney(n, c, lang2) : "";
      try {
        const t = await deps2.change(call.phone, reference, quoteId, await sessionHash(`voice:${callId}`), confirm);
        const oldWhen = when(t.old.pickupAt, cfg.timezone, lang2), newWhen = when(t.new.pickupAt, cfg.timezone, lang2);
        const oldP = money(t.old.amountMinor, t.old.currency), newP = money(t.new.amountMinor, t.new.currency);
        const price = oldP === newP ? L2(`el precio sigue en ${newP}`, `the price stays ${newP}`) : L2(`el precio pasa de ${oldP} a ${newP}`, `the price goes from ${oldP} to ${newP}`);
        if (t.changed) {
          const key = (await deps2.bookingsForPhone(call.phone).catch(() => [])).find((x) => x.reference === t.reference)?.idempotencyKey;
          const url = key ? `${deps2.publicAppUrl.replace(/\/$/, "")}/reserva/${t.reference}?t=${await deriveStatusToken(deps2.statusTokenSecret, cfg.operatorId, key)}` : null;
          await deps2.sendWhatsApp(call, { type: "text", text: L2(
            `\u270F\uFE0F *Modificamos tu reserva ${t.reference}* (por llamada)

\u{1F550} ${newWhen}
\u{1F4B0} ${newP}${t.driverAssigned ? "\n\nEstamos confirmando el chofer de nuevo con los datos nuevos; te avisamos por ac\xE1." : ""}${url ? `

Ver estado: ${url}` : ""}`,
            `\u270F\uFE0F *We've changed your booking ${t.reference}* (by phone)

\u{1F550} ${newWhen}
\u{1F4B0} ${newP}${t.driverAssigned ? "\n\nWe're confirming a driver again with the new details; we'll message you here." : ""}${url ? `

Status: ${url}` : ""}`
          ) }).catch(() => false);
          return { status: 200, body: {
            ok: true,
            changed: true,
            reference: t.reference,
            spoken: spellReference(t.reference),
            say: L2(
              `Listo, la reserva ${spellReference(t.reference)} qued\xF3 modificada: ${newWhen}, ${price}. Le mandamos el detalle por WhatsApp.${t.driverAssigned ? " Como cambi\xF3, volvemos a confirmar el chofer." : ""}`,
              `Done, booking ${spellReference(t.reference)} is changed: ${newWhen}, ${price}. The details are on WhatsApp.${t.driverAssigned ? " As it changed, we're confirming the driver again." : ""}`
            )
          } };
        }
        return { status: 200, body: {
          ok: true,
          needsConfirm: true,
          reference: t.reference,
          before: { pickup: oldWhen, price: oldP },
          after: { pickup: newWhen, price: newP },
          say: L2(
            `Confirm\xE1 con el cliente: la reserva ${spellReference(t.reference)} pasa del ${oldWhen} al ${newWhen} (y los datos nuevos que cotizaste); ${price}.${t.driverAssigned ? " Ya ten\xEDa chofer: con el cambio se vuelve a confirmar." : ""} Si dice que s\xED, llam\xE1 de nuevo con confirm=true y el mismo quoteId.`,
            `Confirm with the caller: booking ${spellReference(t.reference)} moves from ${oldWhen} to ${newWhen} (with the new details you quoted); ${price}.${t.driverAssigned ? " It had a driver: after the change it's confirmed again." : ""} If yes, call again with confirm=true and the same quoteId.`
          )
        } };
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        const w = (why[e.code] ?? [e.code, e.code])[lang2 === "en" ? 1 : 0];
        return { status: 200, body: { ok: false, code: e.code, say: L2(`No se pudo modificar: ${w}. Si hace falta, ofrec\xE9 pasarlo con una persona.`, `It couldn't be changed: ${w}. If needed, offer a person.`) } };
      }
    }
    case "transfer": {
      if (!deps2.transfer) return { status: 200, body: { ok: false, say: L2("No hay transferencia disponible; ofrec\xE9 que lo llamen por WhatsApp.", "Transfer isn't available; offer a WhatsApp callback.") } };
      const reason = str(args.reason, 300);
      const r = await deps2.transfer(callId, reason);
      if (r.ok && deps2.ringStaff) await deps2.ringStaff(call, reason).catch(() => ({ ok: false }));
      return { status: 200, body: r.ok ? { ok: true, waitSeconds: 45, say: L2("Dec\xED que lo pas\xE1s con una persona del equipo y que aguarde un momento en l\xEDnea.", "Say you're putting them through to a team member and to hold on a moment.") } : { ok: false, say: L2("No se pudo transferir; ofrec\xE9 que lo llamen por WhatsApp.", "The transfer failed; offer a WhatsApp callback.") } };
    }
    case "transfer_answered": {
      await deps2.transferAnswered?.(callId, str(args.by, 80));
      return { status: 200, body: { ok: true } };
    }
    case "transfer_failed": {
      await deps2.transferFailed?.(callId);
      return { status: 200, body: { ok: true } };
    }
    case "note": {
      const note = str(args.note, 500);
      const callback = args.callback === true;
      if (!note && !callback) return { status: 200, body: { ok: false } };
      await deps2.note(callId, note, callback);
      return { status: 200, body: { ok: true } };
    }
  }
  return { status: 400, body: { error: { code: "invalid_action" } } };
}

// supabase/functions/_shared/whatsapp/fishAgent.ts
var FISH_API = "https://api.fish.audio";
var BA_AGENT_ID = "e0011fc732fe495c9e745955ae83a4df";
var AGENT_NAME = "SoyTuTaxi \xB7 Sof\xEDa";
var S = (description, e) => e ? { type: "string", description, enum: e } : { type: "string", description };
var LANG = S('"es" or "en": the language the caller speaks.', ["es", "en"]);
var TOOLS = [
  {
    name: "stt_get_quote",
    action: "quote",
    timeout: 15,
    description: "Price a SoyTuTaxi airport transfer. Call it once you have all the trip details. Returns the price, the address found on the map, payment options and quoteId.",
    params: {
      direction: S('"from_airport" (arriving, going into the city), "to_airport" (catching a flight) or "city" (a ride between two addresses in the city, no airport).', ["from_airport", "to_airport", "city"]),
      airport: S('IATA code of the airport from the airports in the facts: "EZE" (Ezeiza) or "AEP" (Aeroparque) in Buenos Aires, or another listed airport such as "BRC" (Bariloche), "MDZ" (Mendoza), "COR" (C\xF3rdoba); empty for "city".'),
      zone: S('City zone or neighbourhood the caller named (pickup area for "city").'),
      address: S('Street and number, or hotel/place name. For "city": the PICKUP address.'),
      dropoff_address: S('Only for "city": the DROP-OFF address (street and number, or place name); empty otherwise.'),
      date: S("YYYY-MM-DD."),
      time: S("HH:MM 24h. For arrivals, the flight's SCHEDULED landing time; otherwise the pickup time."),
      passengers: S('Number of people, digits only (e.g. "2").'),
      large_bags: S("Large suitcases, digits only."),
      carry_on: S('Carry-on bags, digits only ("0" if none).'),
      flight: S("Flight number for arrivals, e.g. AR1303; empty if the caller doesn't have it (the trip is still booked on the landing time) or for departures."),
      vehicle: S("Optional vehicle code from otherVehicles of a previous quote; empty otherwise."),
      address_confirmed: S('"true" only if the caller insisted on an address the map did not find; else "false".', ["true", "false"]),
      asap: S('"true" if they want it now / as soon as possible: the earliest time is used and returned; else "false".', ["true", "false"]),
      pickup_time: S('Arrivals only: the pickup time the caller asked for, HH:MM 24h ("pasanos a buscar a las 8:15" = "08:15"), if different from the usual wait after landing; else empty.'),
      vehicles: S('How many cars they want, digits ("1" normally).'),
      wheelchair: S('"folding" or "not_folding" if someone uses a wheelchair ("yes" if not said); empty if none.', ["", "folding", "not_folding", "yes"]),
      wheelchair_transfer: S('"yes" / "no": can the wheelchair user move to the car seat; empty if not said.', ["", "yes", "no"]),
      child_seat: S('"true" if they ask for a child or baby seat; else "false".', ["true", "false"]),
      language: LANG
    },
    required: ["direction", "address", "date", "time", "passengers", "large_bags", "carry_on", "language"]
  },
  {
    name: "stt_book_trip",
    action: "book",
    description: "Register the booking. ONLY after the caller clearly said yes to the price read-back.",
    params: {
      quote_id: S("quoteId from stt_get_quote."),
      name: S("Name for the booking."),
      payment_mode: S("One of the paymentModes codes from stt_get_quote."),
      notes: S("Short note for the driver, or empty."),
      wheelchair: S("Same as in stt_get_quote; empty if none.", ["", "folding", "not_folding", "yes"]),
      wheelchair_transfer: S("Same as in stt_get_quote; empty if not said.", ["", "yes", "no"]),
      child_seat: S("Same as in stt_get_quote.", ["true", "false"]),
      language: LANG
    },
    required: ["quote_id", "name", "payment_mode", "language"]
  },
  {
    name: "stt_my_bookings",
    action: "bookings",
    description: "List the caller's upcoming bookings (for the number they are calling from).",
    params: { language: LANG },
    required: ["language"]
  },
  {
    name: "stt_cancel_booking",
    action: "cancel",
    description: `Cancel one of the caller's bookings. First with confirm="false" to get the terms, read them, and only after a clear yes call again with confirm="true".`,
    params: { reference: S('Booking reference, e.g. "STT-AB12CD".'), confirm: S('"false" = only the terms; "true" = cancel now.', ["true", "false"]), language: LANG },
    required: ["reference", "confirm", "language"]
  },
  {
    name: "stt_change_booking",
    action: "change",
    description: `Change one of the caller's bookings (day, time, address, passengers, bags, flight or vehicle), keeping its reference. First call stt_get_quote with ALL the trip details (the changed ones and the ones that stay the same), then call this with confirm="false" to get the before/after, read it to the caller, and only after a clear yes call again with confirm="true" and the same quote_id.`,
    params: {
      reference: S('Booking reference, e.g. "STT-AB12CD" (from stt_my_bookings).'),
      quote_id: S("quoteId from stt_get_quote for the new trip."),
      confirm: S('"false" = only show before/after; "true" = change it now.', ["true", "false"]),
      language: LANG
    },
    required: ["reference", "quote_id", "confirm", "language"]
  },
  {
    name: "stt_leave_note",
    action: "note",
    description: "Leave a note for the SoyTuTaxi team (changes, complaints, special requests, wants a person to call back).",
    params: { note: S("One-line summary of what the caller needs."), callback: S('"true" if a person should contact them on WhatsApp.', ["true", "false"]) },
    required: ["note", "callback"]
  },
  {
    name: "stt_transfer_to_person",
    action: "transfer",
    description: "Put the caller through, live, to a person at the SoyTuTaxi Central. Tell them to hold on first.",
    params: { reason: S("One-line summary for the person who picks up."), language: LANG },
    required: ["reason", "language"]
  },
  {
    name: "stt_flight_status",
    action: "flight",
    timeout: 15,
    description: "Live status of a flight: airline, origin, scheduled/estimated landing, terminal. Never invent flight data.",
    params: { flight: S("Flight number, e.g. AR1303."), date: S("Local date YYYY-MM-DD of the flight (today if unknown)."), language: LANG },
    required: ["flight", "language"]
  }
];
function bodyTemplate(t) {
  const args = Object.keys(t.params).filter((k) => k !== "language").map((k) => `"${k}":"{{${k}}}"`).join(",");
  const lang2 = "language" in t.params ? "{{language}}" : "es";
  return `{"callId":"{{call_id}}","token":"{{stt_token}}","action":"${t.action}","language":"${lang2}","args":{${args}}}`;
}
function toolPayload(t, url) {
  return {
    tool_type: "webhook",
    name: t.name,
    description: t.description,
    parameters: { type: "object", properties: t.params, required: t.required, additionalProperties: false },
    parameter_mode: "legacy",
    method: "POST",
    url,
    content_type: "application/json",
    body_template: bodyTemplate(t),
    headers: [],
    execution_mode: "blocking",
    timeout_seconds: t.timeout ?? 10,
    error_handling: "passthrough"
  };
}
function fishArgs(action, raw) {
  const s = (k) => typeof raw[k] === "string" ? raw[k].trim() : raw[k] == null ? "" : String(raw[k]);
  const n = (k) => {
    const v = s(k).replace(/\D/g, "");
    return v ? Number(v) : 0;
  };
  const b = (k) => /^(true|sí|si|yes|1)$/i.test(s(k));
  switch (action) {
    case "quote":
      return {
        direction: s("direction"),
        airport: s("airport"),
        zone: s("zone"),
        address: s("address"),
        date: s("date"),
        time: s("time"),
        passengers: n("passengers"),
        largeBags: n("large_bags"),
        carryOn: n("carry_on"),
        flight: s("flight"),
        vehicleClass: s("vehicle"),
        dropoffAddress: s("dropoff_address"),
        addressConfirmed: b("address_confirmed"),
        asap: b("asap"),
        pickupTime: s("pickup_time"),
        vehicles: n("vehicles") || 1,
        wheelchair: s("wheelchair"),
        wheelchairTransfer: s("wheelchair_transfer"),
        childSeat: b("child_seat")
      };
    case "book":
      return {
        quoteId: s("quote_id"),
        name: s("name"),
        paymentMode: s("payment_mode"),
        notes: s("notes"),
        wheelchair: s("wheelchair"),
        wheelchairTransfer: s("wheelchair_transfer"),
        childSeat: s("child_seat") === "true"
      };
    case "cancel":
      return { reference: s("reference"), confirm: b("confirm") };
    case "change":
      return { reference: s("reference"), quoteId: s("quote_id"), confirm: b("confirm") };
    case "note":
      return { note: s("note"), callback: b("callback") };
    case "transfer":
      return { reason: s("reason") };
    case "flight":
      return { flight: s("flight"), date: s("date") };
    default:
      return {};
  }
}
var KEYTERMS = [
  "Ezeiza",
  "Aeroparque",
  "Jorge Newbery",
  "Bariloche",
  "Mendoza",
  "C\xF3rdoba",
  "El Plumerillo",
  "Pajas Blancas",
  "Taravella",
  "Godoy Cruz",
  "Chacras de Coria",
  "Cerro Catedral",
  "Bustillo",
  "Nueva C\xF3rdoba",
  "Villa Carlos Paz",
  "Cerro de las Rosas",
  "Aerol\xEDneas Argentinas",
  "LATAM",
  "Flybondi",
  "JetSMART",
  "Palermo",
  "Recoleta",
  "Microcentro",
  "Retiro",
  "Puerto Madero",
  "Belgrano",
  "Tigre",
  "San Telmo",
  "Caballito",
  "Almagro",
  "Villa Crespo",
  "Boedo",
  "Balvanera",
  "Colegiales",
  "Chacarita",
  "N\xFA\xF1ez",
  "Saavedra",
  "Villa Urquiza",
  "Villa Devoto",
  "Flores",
  "Barracas",
  "La Boca",
  "Monserrat",
  "San Nicol\xE1s",
  "Vicente L\xF3pez",
  "Olivos",
  "San Isidro",
  "Mart\xEDnez",
  "valijas",
  "equipaje de mano"
];
var PRIORITY = 16;
function mergeKeyterms(current) {
  const ours = new Set(KEYTERMS.map((k) => k.toLowerCase()));
  const tuned = (Array.isArray(current) ? current : []).map((t) => String(t ?? "").trim()).filter((t) => t && !ours.has(t.toLowerCase()));
  const out = [];
  for (const s of [...KEYTERMS.slice(0, PRIORITY), ...tuned, ...KEYTERMS.slice(PRIORITY)]) {
    if (s && s.length <= 100 && !/[,;]/.test(s) && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, 50);
}
function clean2(v) {
  if (Array.isArray(v)) return v.map(clean2);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== void 0).map(([k, x]) => [k, clean2(x)]));
  return v;
}
function agentConfig(src, toolIds) {
  const conv = { ...src?.conversation ?? {} };
  delete conv.transfer_destinations;
  delete conv.outbound;
  delete conv.keypad_menu;
  delete conv.keypad_input;
  return clean2({
    prompt: {
      system_prompt: "You are Sof\xEDa, the phone assistant of an airport transfer service in Buenos Aires. (Replaced on every call.)",
      first_message_mode: "fixed",
      first_message: "\xA1Hola! Traslados al aeropuerto, soy Sof\xEDa. \xBFEn qu\xE9 te ayudo?",
      first_message_start: "agent_first",
      first_message_interruptible: true
    },
    voice: src?.voice ?? { voice_id: "clara", speaking_language: "es" },
    asr: src?.asr,
    conversation: { ...conv, max_duration_seconds: 900, hangup_farewell_mode: "off" },
    llm: src?.llm,
    guardrails: src?.guardrails,
    context: { current_time: true },
    variables: { on_missing: "empty" },
    tools: { enabled: true, tool_ids: toolIds, system_tools: { hang_up_call: true, hang_up_call_farewell_mode: "off" } }
  });
}
var AGENT_REVISION = 6;
var AGENT_REVISION_NOTE = "3 dic: nombres de Bariloche, Mendoza y C\xF3rdoba (lista llena)";
async function setupFishAgent(opts) {
  const f = opts.fetchImpl ?? fetch;
  async function api(method, path, body) {
    const r = await f(`${FISH_API}${path}`, {
      method,
      headers: { authorization: `Bearer ${opts.key}`, "content-type": "application/json" },
      body: body === void 0 ? void 0 : JSON.stringify(body),
      signal: AbortSignal.timeout(2e4)
    });
    const text2 = await r.text();
    let data = null;
    try {
      data = text2 ? JSON.parse(text2) : null;
    } catch {
      data = text2;
    }
    if (!r.ok) throw Object.assign(new Error(`fish_${r.status}`), { status: r.status, path, data });
    return data;
  }
  const items = (d) => Array.isArray(d) ? d : d?.items ?? d?.data ?? d?.tools ?? d?.agents ?? [];
  const srcRaw = await api("GET", `/v1/agent/agents/${opts.sourceAgentId ?? BA_AGENT_ID}/config`);
  const src = srcRaw?.config ?? srcRaw;
  const existing = items(await api("GET", "/v1/agent/tools?limit=100").catch(() => []));
  const toolIds = [];
  const toolsFailed = [];
  const toolErrors = [];
  let toolsUpdated = 0;
  for (const t of TOOLS) {
    const payload = toolPayload(t, opts.toolUrl);
    const found = existing.find((x) => x?.name === t.name);
    const id = found?.id ?? found?.tool_id;
    if (id) {
      const { tool_type: _type, name: _name, ...changes } = payload;
      let why = "";
      const ok = await api("PATCH", `/v1/agent/tools/${id}`, payload).then(() => true, (e1) => api("PATCH", `/v1/agent/tools/${id}`, changes).then(() => true, (e2) => {
        why = `${e2?.status ?? e1?.status ?? "?"}: ${JSON.stringify(e2?.data ?? e1?.data ?? "").slice(0, 300)}`;
        return false;
      }));
      if (ok) toolsUpdated++;
      else {
        toolsFailed.push(t.name);
        toolErrors.push(`${t.name} \u2192 ${why}`);
      }
      toolIds.push(id);
    } else {
      const c = await api("POST", "/v1/agent/tools", payload);
      toolIds.push(c?.id ?? c?.tool_id);
      toolsUpdated++;
    }
  }
  let agentId = opts.existingAgentId ?? null;
  if (!agentId) {
    const list = items(await api("GET", "/v1/agent/agents?limit=100").catch(() => []));
    const mine = list.find((a) => a?.name === AGENT_NAME);
    agentId = mine?.id ?? mine?.agent_id ?? null;
  }
  const config = agentConfig(src, toolIds);
  let created = false;
  if (agentId) {
    const mineRaw = await api("GET", `/v1/agent/agents/${agentId}/config`).catch(() => null);
    const mine = mineRaw?.config ?? mineRaw;
    if (mine?.asr) config.asr = mine.asr;
    if (mine?.prompt && typeof mine.prompt.first_message_interruptible === "boolean") config.prompt.first_message_interruptible = mine.prompt.first_message_interruptible;
  }
  config.asr = { ...config.asr ?? {}, keyterms: mergeKeyterms(config.asr?.keyterms) };
  if (agentId) {
    await api("PATCH", `/v1/agent/agents/${agentId}/config`, config);
  } else {
    const a = await api("POST", "/v1/agent/agents", { name: AGENT_NAME, description: "SoyTuTaxi WhatsApp calls (Sof\xEDa). Voice copied from the BA agent.", config });
    agentId = a?.id ?? a?.agent_id;
    created = true;
  }
  if (!agentId) throw new Error("fish_agent_not_created");
  const pub = await api(
    "POST",
    `/v1/agent/agents/${agentId}/publish`,
    { version_title: `SoyTuTaxi r${AGENT_REVISION} ${(/* @__PURE__ */ new Date()).toISOString().slice(0, 16)}` }
  );
  return {
    agentId,
    toolIds,
    version: pub?.version_number ?? null,
    voice: config.voice,
    created,
    revision: AGENT_REVISION,
    revisionNote: AGENT_REVISION_NOTE,
    toolsUpdated,
    toolsFailed,
    toolErrors
  };
}

// supabase/functions/_shared/domain/livekit.ts
var enc4 = new TextEncoder();
function b64url2(data) {
  const bytes = typeof data === "string" ? enc4.encode(data) : data;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function mintLiveKitToken(g) {
  const iat = Math.floor((g.now ?? /* @__PURE__ */ new Date()).getTime() / 1e3);
  const payload = {
    iss: g.apiKey,
    sub: g.identity,
    name: g.name,
    nbf: iat - 10,
    iat,
    exp: iat + (g.ttlSeconds ?? 4 * 3600),
    metadata: g.metadata ? JSON.stringify(g.metadata) : void 0,
    attributes: g.attributes,
    roomConfig: g.agents?.length ? { agents: g.agents.map((agentName) => ({ agentName })) } : void 0,
    video: {
      room: g.room,
      roomJoin: true,
      canPublish: g.canPublish,
      canPublishSources: g.canPublish ? ["microphone"] : [],
      canSubscribe: true,
      canPublishData: false,
      ...g.canUpdateOwnMetadata ? { canUpdateOwnMetadata: true } : {}
    }
  };
  const head = b64url2(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url2(JSON.stringify(payload));
  const key = await crypto.subtle.importKey("raw", enc4.encode(g.apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc4.encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url2(sig)}`;
}

// supabase/functions/_shared/whatsapp/setup.ts
function graph(token, fetchImpl = fetch) {
  return async (method, path, body) => {
    const r = await fetchImpl(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...body ? { "content-type": "application/json" } : {} },
      body: body ? JSON.stringify(body) : void 0
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok && !data?.error, status: r.status, data };
  };
}
var metaError = (d) => ({
  code: d?.error?.code ?? null,
  subcode: d?.error?.error_subcode ?? null,
  message: String(d?.error?.error_user_msg || d?.error?.message || "Meta error").slice(0, 400)
});
var PHONE_FIELDS = "id,display_phone_number,verified_name,name_status,code_verification_status,quality_rating,status,platform_type,messaging_limit_tier,webhook_configuration";
var TEMPLATES = [
  {
    kind: "notify.passenger.confirmed",
    name: "stt_trip_confirmed",
    category: "UTILITY",
    body: "\u2705 Tu viaje {{1}} del {{2}} est\xE1 confirmado. Tu chofer es {{3}} ({{4}}). Detalles y estado: {{5}} \xA1Buen viaje!",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 10:30", "Carlos", "Toyota Corolla AB123CD", "https://bcuproject.github.io/soytutaxi/reserva/STT-AB12CD"]
  },
  {
    kind: "notify.passenger.cancelled",
    name: "stt_trip_cancelled",
    category: "UTILITY",
    body: "Tu reserva {{1}} fue cancelada. Si es un error o necesit\xE1s ayuda, respond\xE9 a este mensaje.",
    example: ["STT-AB12CD"]
  },
  {
    kind: "notify.passenger.payment_due",
    name: "stt_payment_due",
    category: "UTILITY",
    body: "Reservamos un chofer para tu viaje {{1}} del {{2}}. Para confirmarlo, pag\xE1 {{3}} ac\xE1: {{4}} \xA1Gracias!",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 10:30", "$ 50.000", "https://bcuproject.github.io/soytutaxi/reserva/STT-AB12CD"]
  },
  {
    kind: "notify.passenger.pickup_changed",
    name: "stt_pickup_changed",
    category: "UTILITY",
    body: "Tu vuelo cambi\xF3 de horario: actualizamos la b\xFAsqueda de tu viaje {{1}} a las {{2}}. Detalles: {{3}} \xA1Gracias!",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 11:15", "https://bcuproject.github.io/soytutaxi/reserva/STT-AB12CD"]
  },
  {
    kind: "notify.passenger.reminder",
    name: "stt_trip_reminder",
    category: "UTILITY",
    body: "\u23F0 Recordatorio: tu viaje {{1}} es el {{2}}. Si necesit\xE1s cambiar o cancelar, respond\xE9 ac\xE1 o entr\xE1 a {{3}} \xA1Te esperamos!",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 10:30", "https://bcuproject.github.io/soytutaxi/reserva/STT-AB12CD"]
  },
  {
    kind: "notify.passenger.on_the_way",
    name: "stt_driver_on_the_way",
    category: "UTILITY",
    body: "\u{1F698} Tu chofer {{1}} ya sali\xF3 a buscarte en {{2}}. Segu\xED el auto en vivo y mir\xE1 cu\xE1nto falta: {{3}} \xA1Hasta pronto!",
    example: ["Carlos", "Toyota Corolla \xB7 AB123CD", "https://bcuproject.github.io/soytutaxi/reserva/STT-AB12CD"]
  },
  {
    kind: "notify.passenger.arrived",
    name: "stt_driver_arrived",
    category: "UTILITY",
    body: "\u{1F4CD} Tu chofer {{1}} lleg\xF3 al punto de encuentro con {{2}}. Estado y mapa: {{3}} \xA1Te esperamos!",
    example: ["Carlos", "Toyota Corolla \xB7 AB123CD", "https://bcuproject.github.io/soytutaxi/reserva/STT-AB12CD"]
  },
  {
    kind: "notify.passenger.landed",
    name: "stt_flight_landed",
    category: "UTILITY",
    body: "\u{1F6EC} \xA1Bienvenido! Tu vuelo aterriz\xF3. Tu chofer {{1}} te espera con {{2}}. Avisale c\xF3mo ven\xEDs con los botones y se entera al instante.",
    example: ["Carlos", "Toyota Corolla \xB7 AB123CD"],
    buttons: ["Pas\xE9 migraciones", "Retirando equipaje", "Ya sal\xED"]
  },
  {
    kind: "notify.passenger.driver_spot",
    name: "stt_driver_spot",
    category: "UTILITY",
    body: "\u{1F4CD} Tu chofer {{1}} te espera en: {{2}}. Estado y mapa: {{3}} \xA1Te esperamos!",
    example: ["Carlos", "Puerta 5, Terminal A", "https://bcuproject.github.io/soytutaxi/reserva/STT-AB12CD"]
  },
  {
    kind: "notify.passenger.rating",
    name: "stt_trip_rating",
    category: "UTILITY",
    body: "\xA1Gracias por viajar con nosotros! \xBFC\xF3mo estuvo tu viaje {{1}}? Pod\xE9s calificarlo desde el link de tu reserva.",
    example: ["STT-AB12CD"]
  },
  {
    kind: "notify.passenger.call_followup",
    name: "stt_call_followup",
    category: "UTILITY",
    body: "Hola {{1}}, tu llamada con nosotros se cort\xF3 antes de terminar la reserva. Respond\xE9 este mensaje y la terminamos por ac\xE1.",
    example: ["Estefan\xEDa"]
  },
  {
    kind: "notify.passenger.refund",
    name: "stt_refund",
    category: "UTILITY",
    body: "Procesamos el reembolso de tu reserva {{1}}. Puede tardar unos d\xEDas h\xE1biles en verse en tu medio de pago.",
    example: ["STT-AB12CD"]
  },
  {
    kind: "notify.driver.offer",
    name: "stt_driver_offer_v2",
    category: "UTILITY",
    body: "\u{1F695} Viaje disponible {{1}}: {{2}}. Ganancia {{3}}. Aceptalo con el bot\xF3n o desde la app de choferes.",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 10:30", "$ 35.000"],
    buttons: ["Aceptar", "Rechazar"]
  },
  {
    kind: "notify.driver.invite",
    name: "stt_driver_invite",
    category: "UTILITY",
    body: "Hola {{1}}, te sumamos como chofer. Cre\xE1 tu acceso a la app de choferes ac\xE1: {{2}} El link vence en 7 d\xEDas.",
    example: ["Pedro", "https://bcuproject.github.io/soytutaxi/chofer?invite=abc"]
  },
  {
    kind: "notify.driver.approved",
    name: "stt_driver_approved",
    category: "UTILITY",
    body: "\xA1Hola {{1}}! Tu solicitud para manejar con nosotros fue aprobada. Entr\xE1 a la app de choferes: {{2}} y activ\xE1 tu turno para recibir viajes.",
    example: ["Ana", "https://bcuproject.github.io/soytutaxi/chofer"]
  },
  {
    kind: "notify.staff.alert",
    name: "stt_staff_alert",
    category: "UTILITY",
    body: "Aviso de la Central de reservas: {{1}} Revisalo en la Central.",
    example: ["Sin chofer y la b\xFAsqueda es en menos de 3 h \xB7 STT-AB12CD \xB7 01/12 23:00 \xB7 EZE (TK15) \u2192 Talcahuano 1253 \xB7 4 pax"]
  },
  {
    kind: "notify.staff.message",
    name: "stt_staff_message",
    category: "UTILITY",
    body: "Mensaje sobre tu reserva {{1}}: {{2}} Si necesit\xE1s algo, respond\xE9 a este mensaje.",
    example: ["STT-AB12CD", "Tu chofer llega en 10 minutos."]
  },
  {
    kind: "notify.driver.assigned",
    name: "stt_driver_assigned",
    category: "UTILITY",
    body: "Ten\xE9s asignado el viaje {{1}} del {{2}}. Los detalles est\xE1n en la app de choferes.",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 10:30"]
  },
  {
    kind: "notify.driver.pickup_changed",
    name: "stt_driver_pickup_changed",
    category: "UTILITY",
    body: "Cambi\xF3 el horario del viaje {{1}}: nueva b\xFAsqueda {{2}}. Revisalo en la app de choferes.",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 11:15"]
  },
  {
    kind: "notify.driver.arrival",
    name: "stt_driver_arrival",
    category: "UTILITY",
    body: "\u{1F6EC} Novedad del viaje {{1}}: {{2}}. Revis\xE1 la app de choferes.",
    example: ["STT-AB12CD", "Emma ya sali\xF3 \xB7 Puerta 5"]
  },
  {
    kind: "notify.driver.passenger_pin",
    name: "stt_driver_passenger_pin",
    category: "UTILITY",
    body: "\u{1F4CD} Ubicaci\xF3n del pasajero del viaje {{1}}: {{2}}. Abr\xED el mapa: {{3}} Gracias.",
    example: ["STT-AB12CD", "Emma \xB7 Bah\xEDa A3, Terminal A", "https://www.google.com/maps/search/?api=1&query=-34.8155,-58.5348"]
  },
  {
    kind: "notify.driver.released",
    name: "stt_driver_released",
    category: "UTILITY",
    body: "El viaje {{1}} del {{2}} ya no est\xE1 asignado a vos. Gracias.",
    example: ["STT-AB12CD", "s\xE1bado 28/11, 10:30"]
  }
];
var DATETIME_FLOW_NAME = "stt_datetime_v2";
var two = (n) => String(n).padStart(2, "0");
var DATETIME_FLOW_JSON = {
  version: "7.1",
  screens: [{
    id: "WHEN",
    title: "Fecha y hora",
    terminal: true,
    success: true,
    data: {
      intro: { type: "string", __example__: "Eleg\xED el d\xEDa y la hora programada de aterrizaje de tu vuelo." },
      min_date: { type: "string", __example__: "2026-11-28" },
      max_date: { type: "string", __example__: "2027-05-27" },
      date_label: { type: "string", __example__: "Fecha" },
      hour_label: { type: "string", __example__: "Hora de aterrizaje" },
      minute_label: { type: "string", __example__: "Minutos" }
    },
    layout: {
      type: "SingleColumnLayout",
      children: [
        { type: "TextBody", text: "${data.intro}" },
        { type: "CalendarPicker", name: "date", mode: "single", label: "${data.date_label}", "min-date": "${data.min_date}", "max-date": "${data.max_date}", required: true },
        {
          type: "Dropdown",
          name: "hour",
          label: "${data.hour_label}",
          required: true,
          "data-source": Array.from({ length: 24 }, (_, h) => ({ id: two(h), title: `${two(h)} h` }))
        },
        {
          type: "Dropdown",
          name: "minute",
          label: "${data.minute_label}",
          required: true,
          "data-source": Array.from({ length: 12 }, (_, i) => ({ id: two(i * 5), title: `:${two(i * 5)}` }))
        },
        { type: "Footer", label: "OK", "on-click-action": { name: "complete", payload: { date: "${form.date}", hour: "${form.hour}", minute: "${form.minute}" } } }
      ]
    }
  }]
};
async function runSetup(action, args, env2, g) {
  const fail = (status3, code, extra = {}) => ({ ok: false, status: status3, body: { error: { code, ...extra } } });
  const str2 = (v, max = 100) => typeof v === "string" ? v.trim().slice(0, max) : "";
  const phone = str2(args.phoneNumberId, 30) || env2.phoneNumberId || "";
  const waba = str2(args.wabaId, 30) || env2.wabaId || "";
  if (!env2.token) return fail(503, "token_missing");
  switch (action) {
    case "status": {
      const dbg = await g("GET", `debug_token?input_token=${encodeURIComponent(env2.token)}`);
      const scopes = dbg.data?.data?.granular_scopes ?? [];
      const wabas = [...new Set(scopes.filter((s) => s.scope.startsWith("whatsapp_business")).flatMap((s) => s.target_ids ?? []))];
      const permissions = scopes.map((s) => s.scope);
      const accounts = [];
      for (const id of (waba ? [waba, ...wabas.filter((w) => w !== waba)] : wabas).slice(0, 5)) {
        const a = await g("GET", `${id}?fields=id,name,currency,timezone_id,account_review_status`);
        const p = await g("GET", `${id}/phone_numbers?fields=${PHONE_FIELDS}`);
        accounts.push({ ...a.ok ? a.data : { id, error: metaError(a.data) }, phoneNumbers: p.ok ? p.data?.data ?? [] : [] });
      }
      let calling = null;
      if (phone) {
        const s = await g("GET", `${phone}/settings`);
        calling = s.ok ? s.data?.calling ?? null : metaError(s.data);
      }
      let appWebhook = null;
      const appId = dbg.data?.data?.app_id;
      if (appId && env2.appSecret) {
        try {
          const r = await (env2.fetchImpl ?? fetch)(`https://graph.facebook.com/${GRAPH_VERSION}/${appId}/subscriptions?access_token=${encodeURIComponent(`${appId}|${env2.appSecret}`)}`);
          const j = await r.json().catch(() => ({}));
          const sub = (j?.data ?? []).find((x) => x.object === "whatsapp_business_account");
          appWebhook = { fields: (sub?.fields ?? []).map((f) => f.name ?? f), defaultCallback: sub?.callback_url ?? null };
        } catch {
          appWebhook = null;
        }
      }
      const me = await g("GET", "me?fields=id,name");
      const discovered = {};
      if (me.ok && me.data?.id) {
        const a = await g("GET", `${me.data.id}/assigned_whatsapp_business_accounts?fields=id,name`);
        discovered.assigned = a.ok ? a.data?.data ?? [] : metaError(a.data);
        const b = await g("GET", `${me.data.id}/businesses?fields=id,name`);
        const biz = b.ok ? (b.data?.data ?? []).slice(0, 3) : [];
        if (!b.ok) discovered.businessesError = metaError(b.data);
        discovered.businesses = [];
        for (const x of biz) {
          const o = await g("GET", `${x.id}/owned_whatsapp_business_accounts?fields=id,name`);
          const c = await g("GET", `${x.id}/client_whatsapp_business_accounts?fields=id,name`);
          discovered.businesses.push({
            id: x.id,
            name: x.name,
            owned: o.ok ? o.data?.data ?? [] : metaError(o.data),
            client: c.ok ? c.data?.data ?? [] : metaError(c.data)
          });
        }
      }
      return { ok: true, status: 200, body: {
        appWebhook,
        tokenOwner: me.ok ? me.data : metaError(me.data),
        discovered,
        tokenScopes: scopes.map((s) => ({ scope: s.scope, targets: s.target_ids ?? null })),
        tokenValid: !!dbg.data?.data?.is_valid,
        appId: dbg.data?.data?.app_id ?? null,
        expiresAt: dbg.data?.data?.expires_at ?? null,
        permissions,
        accounts,
        selected: { wabaId: waba || null, phoneNumberId: phone || null },
        calling,
        callbackUrl: env2.callbackUrl
      } };
    }
    case "add_number": {
      const cc = str2(args.countryCode, 4).replace(/\D/g, "");
      const number = str2(args.phoneNumber, 20).replace(/\D/g, "");
      const name = str2(args.displayName, 60);
      if (!waba) return fail(422, "waba_required");
      if (!cc || number.length < 6 || name.length < 3) return fail(422, "invalid_number");
      const r = await g("POST", `${waba}/phone_numbers`, { cc, phone_number: number, verified_name: name });
      return r.ok ? { ok: true, status: 200, body: { phoneNumberId: r.data.id }, save: { phoneNumberId: r.data.id, wabaId: waba } } : fail(400, "meta_error", { meta: metaError(r.data) });
    }
    case "request_code": {
      if (!phone) return fail(422, "phone_required");
      const method = args.method === "VOICE" ? "VOICE" : "SMS";
      const r = await g("POST", `${phone}/request_code`, { code_method: method, language: str2(args.language, 10) || "es" });
      return r.ok ? { ok: true, status: 200, body: { sent: true, method } } : fail(400, "meta_error", { meta: metaError(r.data) });
    }
    case "verify_code": {
      const code = str2(args.code, 10).replace(/\D/g, "");
      if (!phone || code.length !== 6) return fail(422, "invalid_code");
      const r = await g("POST", `${phone}/verify_code`, { code });
      return r.ok ? { ok: true, status: 200, body: { verified: true } } : fail(400, "meta_error", { meta: metaError(r.data) });
    }
    case "register": {
      const pin = str2(args.pin, 10).replace(/\D/g, "");
      if (!phone || pin.length !== 6) return fail(422, "invalid_pin");
      const r = await g("POST", `${phone}/register`, { messaging_product: "whatsapp", pin });
      return r.ok ? { ok: true, status: 200, body: { registered: true }, save: { phoneNumberId: phone, ...waba ? { wabaId: waba } : {} } } : fail(400, "meta_error", { meta: metaError(r.data) });
    }
    case "use_number": {
      if (!phone) return fail(422, "phone_required");
      const r = await g("GET", `${phone}?fields=${PHONE_FIELDS}`);
      return r.ok ? { ok: true, status: 200, body: { number: r.data }, save: { phoneNumberId: phone, ...waba ? { wabaId: waba } : {} } } : fail(400, "meta_error", { meta: metaError(r.data) });
    }
    case "webhook": {
      if (!phone) return fail(422, "phone_required");
      if (!env2.verifyToken) return fail(503, "verify_token_missing");
      if (waba) {
        const sub = await g("POST", `${waba}/subscribed_apps`);
        if (!sub.ok) return fail(400, "meta_error", { step: "subscribe_app", meta: metaError(sub.data) });
      }
      const r = await g("POST", phone, { webhook_configuration: { override_callback_uri: env2.callbackUrl, verify_token: env2.verifyToken } });
      if (!r.ok) return fail(400, "meta_error", { step: "override_callback", meta: metaError(r.data) });
      const check = await g("GET", `${phone}?fields=webhook_configuration`);
      return { ok: true, status: 200, body: { webhook: check.data?.webhook_configuration ?? null } };
    }
    case "calling": {
      if (!phone) return fail(422, "phone_required");
      const enable = args.enable !== false;
      const r = await g("POST", `${phone}/settings`, { calling: enable ? { status: "ENABLED", call_icon_visibility: "DEFAULT", sip: { status: "DISABLED" } } : { status: "DISABLED" } });
      if (!r.ok) return fail(400, "meta_error", { meta: metaError(r.data) });
      const s = await g("GET", `${phone}/settings`);
      return { ok: true, status: 200, body: { calling: s.data?.calling ?? null } };
    }
    case "test_send": {
      if (!phone) return fail(422, "phone_required");
      const to = str2(args.to, 20).replace(/\D/g, "");
      if (to.length < 8) return fail(422, "to_required");
      const r = await g("POST", `${phone}/messages`, {
        messaging_product: "whatsapp",
        to,
        type: "template",
        template: { name: "hello_world", language: { code: "en_US" } }
      });
      return r.ok ? { ok: true, status: 200, body: { sent: r.data } } : fail(400, "meta_error", { meta: metaError(r.data) });
    }
    case "flows": {
      if (!waba) return fail(422, "waba_required");
      const list = await g("GET", `${waba}/flows?fields=id,name,status&limit=100`);
      let flow = list.ok ? (list.data?.data ?? []).find((f) => f.name === DATETIME_FLOW_NAME) : null;
      if (!flow) {
        const c = await g("POST", `${waba}/flows`, { name: DATETIME_FLOW_NAME, categories: ["APPOINTMENT_BOOKING"], flow_json: JSON.stringify(DATETIME_FLOW_JSON), publish: true });
        if (!c.ok) return fail(400, "meta_error", { step: "create_flow", meta: metaError(c.data) });
        if (c.data?.validation_errors?.length) return fail(400, "flow_invalid", { id: c.data.id, errors: c.data.validation_errors });
        flow = { id: c.data.id, name: DATETIME_FLOW_NAME, status: "PUBLISHED" };
      } else if (flow.status === "DRAFT") {
        const pub = await g("POST", `${flow.id}/publish`);
        if (!pub.ok) return fail(400, "meta_error", { step: "publish_flow", id: flow.id, meta: metaError(pub.data) });
        flow.status = "PUBLISHED";
      }
      return { ok: true, status: 200, body: { flow }, save: { templates: { "flow.datetime": { name: String(flow.id), language: "flow" } } } };
    }
    case "templates": {
      if (!waba) return fail(422, "waba_required");
      const existing = await g("GET", `${waba}/message_templates?fields=name,status,language&limit=200`);
      const have = new Map((existing.data?.data ?? []).map((t) => [t.name, t]));
      const results = [];
      const map = {};
      const prefix = typeof args.kindPrefix === "string" ? args.kindPrefix : "";
      for (const t of TEMPLATES.filter((x) => x.kind.startsWith(prefix))) {
        const ex = have.get(t.name);
        if (ex) {
          results.push({ kind: t.kind, name: t.name, status: ex.status });
          map[t.kind] = { name: t.name, language: ex.language };
          continue;
        }
        const r = await g("POST", `${waba}/message_templates`, {
          name: t.name,
          language: "es_AR",
          category: t.category,
          components: [
            { type: "BODY", text: t.body, example: { body_text: [t.example] } },
            ...t.buttons ? [{ type: "BUTTONS", buttons: t.buttons.map((text2) => ({ type: "QUICK_REPLY", text: text2 })) }] : []
          ]
        });
        if (r.ok) {
          results.push({ kind: t.kind, name: t.name, status: r.data.status ?? "PENDING" });
          map[t.kind] = { name: t.name, language: "es_AR" };
        } else results.push({ kind: t.kind, name: t.name, status: "ERROR", error: metaError(r.data) });
      }
      return { ok: true, status: 200, body: { templates: results }, ...args.save === false ? {} : { save: { templates: map } } };
    }
  }
  return fail(400, "unknown_action");
}

// supabase/functions/_shared/whatsapp/webCall.ts
function typedPhone(text2) {
  const raw = String(text2 ?? "").trim();
  if (!raw || /[a-z]/i.test(raw.replace(/whats?app|wsp|tel|cel/gi, ""))) return null;
  let d = raw.replace(/\D/g, "");
  const intl = raw.startsWith("+") || raw.startsWith("00");
  if (raw.startsWith("00")) d = d.slice(2);
  if (!intl) {
    d = d.replace(/^0/, "");
    const m = /^(\d{2,4})15(\d{6,8})$/.exec(d);
    if (m && (m[1] + m[2]).length === 10) d = m[1] + m[2];
    if (d.length === 10) d = `549${d}`;
  }
  if (d.startsWith("54") && !d.startsWith("549") && d.length === 12) d = `549${d.slice(2)}`;
  return d.length >= 10 && d.length <= 15 ? d : null;
}
async function startWebCall(input, deps2) {
  const phone = typedPhone(String(input.phone ?? ""));
  if (!phone) return { ok: false, status: 400, code: "invalid_phone" };
  const callId = `web-${crypto.randomUUID()}`;
  const room = `stt-web-${Date.now().toString(36)}-${callId.slice(4, 12)}`;
  const id = await deps2.start(callId, phone, room);
  if (!id) return { ok: false, status: 429, code: "rate_limited" };
  const token = await mintLiveKitToken({
    apiKey: deps2.livekit.apiKey,
    apiSecret: deps2.livekit.apiSecret,
    identity: `caller-web-${phone}`,
    name: "Web",
    room,
    canPublish: true,
    ttlSeconds: 1800,
    agents: [VOICE_AGENT_NAME],
    attributes: {
      bcu_assistant: VOICE_ASSISTANT,
      caller_phone: `+${phone}`,
      caller_name: "",
      wa_call_id: callId,
      call_channel: "web",
      stt_token: await voiceToken(deps2.voiceSecret, callId),
      stt_api: deps2.voiceToolUrl,
      ...deps2.voiceAttrs
    }
  });
  return { ok: true, url: deps2.livekit.url, token, room };
}

// supabase/functions/_shared/secrets.ts
function secretSource(db2, env2, ttlMs = 3e4) {
  let vault = {};
  let at = 0;
  return {
    async refresh(force = false) {
      if (!force && Date.now() - at < ttlMs) return;
      at = Date.now();
      try {
        const { data, error } = await db2.rpc("secrets_for_functions");
        if (!error && data && typeof data === "object") vault = data;
      } catch {
      }
    },
    get(name) {
      return env2(name) || vault[name] || "";
    }
  };
}

// supabase/functions/_shared/geo/known.ts
function typedName(q) {
  return q.replace(/,\s*(ciudad aut[oó]noma de buenos aires|buenos aires|caba|capital federal|argentina)\b.*$/i, "").replace(/^avenida\s+/i, "").trim();
}
function withKnownPlaces(geo, lookup) {
  return {
    ...geo,
    async find(text2) {
      const name = typedName(String(text2 ?? ""));
      if (name.length >= 3 && !/\d/.test(name)) {
        const hit = await lookup(name).catch(() => null);
        if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) return { label: hit.label, lat: hit.lat, lng: hit.lng };
      }
      return geo.find(text2);
    }
  };
}

// supabase/functions/_shared/flights/aerodatabox.ts
var STATUS = {
  Expected: "scheduled",
  CheckIn: "scheduled",
  Unknown: "unknown",
  Boarding: "boarding",
  GateClosed: "boarding",
  Departed: "departed",
  EnRoute: "en_route",
  Delayed: "delayed",
  Approaching: "approaching",
  Arrived: "landed",
  Canceled: "cancelled",
  CanceledUncertain: "cancelled",
  Diverted: "diverted"
};
var utc = (t) => t?.utc ? new Date(String(t.utc).replace(" ", "T").replace(/Z?$/, "Z")).toISOString() : null;
function normalise(f, side, other) {
  const scheduled = utc(side?.scheduledTime);
  if (!f?.number || !scheduled) return null;
  const estimated = utc(side?.revisedTime) ?? utc(side?.predictedTime);
  return {
    number: String(f.number).trim(),
    airline: String(f.airline?.name ?? "").trim(),
    other: { iata: other?.airport?.iata ?? null, city: String(other?.airport?.municipalityName ?? other?.airport?.shortName ?? other?.airport?.name ?? "") },
    scheduled,
    estimated: estimated && estimated !== scheduled ? estimated : null,
    actual: utc(side?.runwayTime),
    status: STATUS[String(f.status)] ?? "unknown",
    terminal: side?.terminal ?? null,
    gate: side?.gate ?? null,
    belt: side?.baggageBelt ?? null
  };
}
function parseBoard(body, dir) {
  const list = (dir === "arr" ? body?.arrivals : body?.departures) ?? [];
  return list.filter((f) => !f?.isCargo && f?.codeshareStatus !== "IsCodeshared").map((f) => dir === "arr" ? normalise(f, f.arrival ?? f.movement, f.departure ?? { airport: f.movement?.airport }) : normalise(f, f.departure ?? f.movement, f.arrival ?? { airport: f.movement?.airport })).filter((x) => !!x).sort((a, b) => a.scheduled.localeCompare(b.scheduled));
}
function parseFlight2(body) {
  return (Array.isArray(body) ? body : []).map((f) => {
    const n = normalise(f, f.arrival, f.departure);
    if (!n) return null;
    const local = String(f.arrival?.scheduledTime?.local ?? "").slice(0, 10);
    return { ...n, airport: f.arrival?.airport?.iata ?? "", date: local };
  }).filter((x) => !!x);
}
function aeroDataBox(cfg, fetchImpl = fetch) {
  const base = cfg.via === "rapidapi" ? "https://aerodatabox.p.rapidapi.com" : "https://prod.api.market/api/v1/aedbx/aerodatabox";
  const headers = cfg.via === "rapidapi" ? { "x-rapidapi-key": cfg.key, "x-rapidapi-host": "aerodatabox.p.rapidapi.com" } : { "x-api-market-key": cfg.key };
  async function get(path) {
    const r = await fetchImpl(`${base}${path}`, { headers: { ...headers, accept: "application/json" }, signal: AbortSignal.timeout(1e4) });
    if (r.status === 204) return null;
    if (!r.ok) throw new Error(`flights_provider_${r.status}`);
    return await r.json();
  }
  return {
    async board(iata, dir, offsetMinutes, durationMinutes) {
      const q = new URLSearchParams({
        offsetMinutes: String(offsetMinutes),
        durationMinutes: String(durationMinutes),
        direction: dir === "arr" ? "Arrival" : "Departure",
        withLeg: "true",
        withCancelled: "true",
        withCodeshared: "false",
        withCargo: "false",
        withPrivate: "false",
        withLocation: "false"
      });
      return parseBoard(await get(`/flights/airports/iata/${encodeURIComponent(iata)}?${q}`), dir);
    },
    async flight(number, localDate2) {
      const q = new URLSearchParams({ dateLocalRole: "Arrival", withAircraftImage: "false", withLocation: "false" });
      return parseFlight2(await get(`/flights/number/${encodeURIComponent(number)}/${localDate2}?${q}`));
    }
  };
}

// supabase/functions/_shared/flights/aviationstack.ts
function localWallToUtc(stamp, tz) {
  if (!stamp) return null;
  const m = String(stamp).match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?/);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  if (!tz) return new Date(wall).toISOString();
  try {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const off = (t2) => {
      const p = Object.fromEntries(f.formatToParts(new Date(t2)).map((x) => [x.type, x.value]));
      return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t2;
    };
    let t = wall - off(wall);
    t = wall - off(t);
    return new Date(t).toISOString();
  } catch {
    return new Date(wall).toISOString();
  }
}
var localDate = (stamp) => String(stamp ?? "").slice(0, 10);
function status(f, side) {
  const s = String(f?.flight_status ?? "");
  const leg = side === "arr" ? f?.arrival : f?.departure;
  if (s === "cancelled") return "cancelled";
  if (s === "diverted") return "diverted";
  if (s === "landed") return side === "arr" ? "landed" : "departed";
  if (s === "active") return side === "arr" ? "en_route" : "departed";
  if (s === "scheduled") return (leg?.delay ?? 0) >= 15 ? "delayed" : "scheduled";
  return "unknown";
}
function normaliseAs(f, side) {
  const leg = side === "arr" ? f?.arrival : f?.departure;
  const far = side === "arr" ? f?.departure : f?.arrival;
  const scheduled = localWallToUtc(leg?.scheduled, leg?.timezone);
  const code = f?.flight?.iata ?? (f?.airline?.iata && f?.flight?.number ? `${f.airline.iata}${f.flight.number}` : null);
  if (!code || !scheduled) return null;
  const estimated = localWallToUtc(leg?.estimated_runway ?? leg?.estimated, leg?.timezone);
  const actual = localWallToUtc(leg?.actual_runway ?? leg?.actual, leg?.timezone);
  const pretty = String(code).toUpperCase().replace(/^([A-Z0-9]{2})(\d+[A-Z]?)$/, "$1 $2");
  return {
    number: pretty,
    airline: String(f?.airline?.name ?? "").trim(),
    other: { iata: far?.iata ?? null, city: String(far?.airport ?? "") },
    scheduled,
    estimated: estimated && estimated !== scheduled ? estimated : null,
    actual,
    status: status(f, side),
    terminal: leg?.terminal ?? null,
    gate: leg?.gate ?? null,
    belt: side === "arr" ? leg?.baggage ?? null : null
  };
}
function parseBoardAs(body, dir, from, to) {
  const seen = /* @__PURE__ */ new Set();
  return (body?.data ?? []).filter((f) => !f?.flight?.codeshared).map((f) => normaliseAs(f, dir)).filter((x) => {
    if (!x) return false;
    const t = new Date(x.estimated ?? x.scheduled).getTime();
    const k = `${x.number}|${x.scheduled}`;
    if (t < from || t > to || seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => a.scheduled.localeCompare(b.scheduled));
}
function parseFlightAs(body, wantDate) {
  return (body?.data ?? []).map((f) => {
    const n = normaliseAs(f, "arr");
    if (!n) return null;
    return { ...n, airport: f?.arrival?.iata ?? "", date: localDate(f?.arrival?.scheduled) || f?.flight_date || "" };
  }).filter((x) => !!x && (!wantDate || x.date === wantDate));
}
function parseDepartureAs(body, airport, wantDate) {
  for (const f of body?.data ?? []) {
    if (String(f?.departure?.iata ?? "").toUpperCase() !== airport.toUpperCase()) continue;
    if (wantDate && localDate(f?.departure?.scheduled) !== wantDate) continue;
    const n = normaliseAs(f, "dep");
    if (!n) continue;
    return {
      number: n.number,
      airline: n.airline,
      scheduled: n.scheduled,
      estimated: n.estimated,
      destination: f?.arrival?.iata ?? null,
      destinationCity: String(f?.arrival?.airport ?? ""),
      terminal: n.terminal
    };
  }
  return null;
}
function parseRouteAs(body) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const f of body?.data ?? []) {
    if (f?.flight?.codeshared) continue;
    const a = normaliseAs(f, "arr");
    const departs = localWallToUtc(f?.departure?.scheduled, f?.departure?.timezone);
    if (!a || !departs || seen.has(a.number)) continue;
    seen.add(a.number);
    out.push({
      number: a.number,
      airline: a.airline,
      from: String(f?.departure?.iata ?? ""),
      to: String(f?.arrival?.iata ?? ""),
      departs,
      arrives: a.scheduled
    });
  }
  return out.sort((x, y) => x.arrives.localeCompare(y.arrives));
}
function aviationStack(cfg, fetchImpl = fetch, now = () => Date.now()) {
  let scheme = "https";
  async function get(path, params) {
    const q = new URLSearchParams({ access_key: cfg.key, ...params });
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetchImpl(`${scheme}://api.aviationstack.com/v1/${path}?${q}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(1e4) });
      const body = await r.json().catch(() => null);
      const code = body?.error?.code;
      if (code === "https_access_restricted" && scheme === "https") {
        scheme = "http";
        continue;
      }
      if (code) throw new Error(`flights_provider_${code}`);
      if (!r.ok) throw new Error(`flights_provider_${r.status}`);
      return body;
    }
    throw new Error("flights_provider_unreachable");
  }
  return {
    async board(iata, dir, offsetMinutes, durationMinutes) {
      const body = await get("flights", { [dir === "arr" ? "arr_iata" : "dep_iata"]: iata.toUpperCase(), limit: "100" });
      const from = now() + offsetMinutes * 6e4, to = from + durationMinutes * 6e4;
      return parseBoardAs(body, dir, from, to);
    },
    async flight(number, date) {
      const code = number.toUpperCase().replace(/\s+/g, "");
      const body = await get("flights", { flight_iata: code, limit: "10" });
      const hit = parseFlightAs(body, date);
      if (hit.length) return hit;
      try {
        return parseFlightAs(await get("flights", { flight_iata: code, flight_date: date, limit: "10" }), date);
      } catch {
        return [];
      }
    },
    async route(dep, arr) {
      const body = await get("flights", { dep_iata: dep.toUpperCase(), arr_iata: arr.toUpperCase(), limit: "100" });
      return parseRouteAs(body);
    },
    async departure(number, airport, date) {
      const code = number.toUpperCase().replace(/\s+/g, "");
      const hit = parseDepartureAs(await get("flights", { flight_iata: code, limit: "10" }), airport, date);
      if (hit) return hit;
      try {
        return parseDepartureAs(await get("flights", { flight_iata: code, flight_date: date, limit: "10" }), airport, date);
      } catch {
        return null;
      }
    }
  };
}

// supabase/functions/_shared/flights/search.ts
var CITIES = [
  { iata: "EZE", name: "Buenos Aires", country: "AR", lat: -34.82, lng: -58.54, words: ["buenos aires", "bs as", "bsas", "ezeiza", "capital federal", "caba"] },
  { iata: "AEP", name: "Buenos Aires (Aeroparque)", country: "AR", lat: -34.56, lng: -58.42, words: ["aeroparque", "jorge newbery"] },
  { iata: "BRC", name: "Bariloche", country: "AR", lat: -41.15, lng: -71.16, words: ["bariloche", "san carlos de bariloche"] },
  { iata: "MDZ", name: "Mendoza", country: "AR", lat: -32.83, lng: -68.79, words: ["mendoza"] },
  { iata: "COR", name: "C\xF3rdoba", country: "AR", lat: -31.32, lng: -64.21, words: ["cordoba"] },
  { iata: "SLA", name: "Salta", country: "AR", lat: -24.86, lng: -65.49, words: ["salta"] },
  { iata: "IGR", name: "Iguaz\xFA", country: "AR", lat: -25.74, lng: -54.47, words: ["iguazu", "cataratas", "puerto iguazu"] },
  { iata: "USH", name: "Ushuaia", country: "AR", lat: -54.84, lng: -68.3, words: ["ushuaia"] },
  { iata: "FTE", name: "El Calafate", country: "AR", lat: -50.28, lng: -72.05, words: ["calafate", "el calafate"] },
  { iata: "NQN", name: "Neuqu\xE9n", country: "AR", lat: -38.95, lng: -68.16, words: ["neuquen"] },
  { iata: "TUC", name: "Tucum\xE1n", country: "AR", lat: -26.84, lng: -65.1, words: ["tucuman"] },
  { iata: "MDQ", name: "Mar del Plata", country: "AR", lat: -37.93, lng: -57.57, words: ["mar del plata"] },
  { iata: "ROS", name: "Rosario", country: "AR", lat: -32.9, lng: -60.79, words: ["rosario"] },
  { iata: "MVD", name: "Montevideo", country: "UY", lat: -34.84, lng: -56.03, words: ["montevideo"] },
  { iata: "PDP", name: "Punta del Este", country: "UY", lat: -34.86, lng: -55.09, words: ["punta del este"] },
  { iata: "SCL", name: "Santiago de Chile", en: "Santiago", country: "CL", lat: -33.39, lng: -70.79, words: ["santiago de chile", "santiago", "chile"] },
  { iata: "GRU", name: "S\xE3o Paulo", country: "BR", lat: -23.43, lng: -46.47, words: ["sao paulo", "san pablo"] },
  { iata: "GIG", name: "R\xEDo de Janeiro", en: "Rio de Janeiro", country: "BR", lat: -22.81, lng: -43.25, words: ["rio de janeiro", "rio"] },
  { iata: "FLN", name: "Florian\xF3polis", country: "BR", lat: -27.67, lng: -48.55, words: ["florianopolis", "floripa"] },
  { iata: "SSA", name: "Salvador de Bah\xEDa", country: "BR", lat: -12.91, lng: -38.33, words: ["salvador de bahia", "salvador", "bahia"] },
  { iata: "LIM", name: "Lima", country: "PE", lat: -12.02, lng: -77.11, words: ["lima", "peru"] },
  { iata: "BOG", name: "Bogot\xE1", country: "CO", lat: 4.7, lng: -74.15, words: ["bogota", "colombia"] },
  { iata: "ASU", name: "Asunci\xF3n", country: "PY", lat: -25.24, lng: -57.52, words: ["asuncion", "paraguay"] },
  { iata: "PTY", name: "Panam\xE1", en: "Panama City", country: "PA", lat: 9.07, lng: -79.38, words: ["panama"] },
  { iata: "MEX", name: "Ciudad de M\xE9xico", en: "Mexico City", country: "MX", lat: 19.44, lng: -99.07, words: ["ciudad de mexico", "mexico df", "mexico city", "mexico"] },
  { iata: "CUN", name: "Canc\xFAn", country: "MX", lat: 21.04, lng: -86.87, words: ["cancun"] },
  { iata: "PUJ", name: "Punta Cana", country: "DO", lat: 18.57, lng: -68.36, words: ["punta cana"] },
  { iata: "MIA", name: "Miami", country: "US", lat: 25.79, lng: -80.29, words: ["miami"] },
  { iata: "JFK", name: "Nueva York", en: "New York", country: "US", lat: 40.64, lng: -73.78, words: ["nueva york", "new york", "nyc", "ny"] },
  { iata: "ATL", name: "Atlanta", country: "US", lat: 33.64, lng: -84.43, words: ["atlanta"] },
  { iata: "DFW", name: "Dallas", country: "US", lat: 32.9, lng: -97.04, words: ["dallas"] },
  { iata: "IAH", name: "Houston", country: "US", lat: 29.99, lng: -95.34, words: ["houston"] },
  { iata: "MAD", name: "Madrid", country: "ES", lat: 40.49, lng: -3.57, words: ["madrid", "espana", "spain"] },
  { iata: "BCN", name: "Barcelona", country: "ES", lat: 41.3, lng: 2.08, words: ["barcelona"] },
  { iata: "FCO", name: "Roma", en: "Rome", country: "IT", lat: 41.8, lng: 12.25, words: ["roma", "rome", "italia", "italy"] },
  { iata: "CDG", name: "Par\xEDs", en: "Paris", country: "FR", lat: 49.01, lng: 2.55, words: ["paris", "francia", "france"] },
  { iata: "LHR", name: "Londres", en: "London", country: "GB", lat: 51.47, lng: -0.45, words: ["londres", "london", "inglaterra", "england"] },
  { iata: "FRA", name: "Fr\xE1ncfort", en: "Frankfurt", country: "DE", lat: 50.03, lng: 8.57, words: ["francfort", "frankfurt", "alemania", "germany"] },
  { iata: "AMS", name: "\xC1msterdam", en: "Amsterdam", country: "NL", lat: 52.31, lng: 4.76, words: ["amsterdam", "holanda"] },
  { iata: "DOH", name: "Doha", country: "QA", lat: 25.27, lng: 51.61, words: ["doha", "qatar"] },
  { iata: "DXB", name: "Dub\xE1i", en: "Dubai", country: "AE", lat: 25.25, lng: 55.36, words: ["dubai"] }
];
var norm2 = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
var cityByIata = (iata) => CITIES.find((c) => c.iata === String(iata ?? "").toUpperCase());
var cityName = (c, lang2) => lang2 === "en" && c.en || c.name;
function citiesIn(text2) {
  const t = ` ${norm2(text2)} `;
  const hits = [];
  for (const c of CITIES) {
    for (const w of [...c.words, c.iata.toLowerCase()]) {
      if (w.length < 3 && w !== c.iata.toLowerCase()) continue;
      const i = t.indexOf(` ${w} `);
      if (i >= 0 && (w !== c.iata.toLowerCase() || /\b[A-Z]{3}\b/.test(text2))) hits.push({ at: i, len: w.length, city: c });
    }
  }
  hits.sort((a, b) => a.at - b.at || b.len - a.len);
  const out = [];
  let end = -1;
  for (const h of hits) {
    if (h.at < end) continue;
    if (!out.some((c) => c.iata === h.city.iata)) out.push(h.city);
    end = h.at + h.len + 1;
  }
  return out;
}
function routeIn(text2, home = "EZE") {
  const t = norm2(text2);
  const cities = citiesIn(text2);
  if (!cities.length) return {};
  const fromKw = /\b(de|desde|from|saliendo de|leaving)\s+([a-z ]+)/.exec(t);
  const toKw = /\b(a|hacia|para|hasta|to|rumbo a)\s+([a-z ]+)/.exec(t);
  let from, to;
  if (cities.length >= 2) {
    [from, to] = cities;
    if (fromKw && toKw && toKw.index < fromKw.index) [to, from] = cities;
  } else if (fromKw && citiesIn(fromKw[2]).length && !(toKw && citiesIn(toKw[2]).length && toKw.index < fromKw.index)) {
    from = cities[0];
  } else {
    to = cities[0];
  }
  if (!from && to && to.iata !== home && to.iata !== "AEP") from = cityByIata(home);
  if (!to && from && from.iata !== home && from.iata !== "AEP") to = cityByIata(home);
  return { from, to };
}
var domestic = (a, b) => a.country === "AR" && b.country === "AR";
function buenosAiresFor(other) {
  return cityByIata(other.country === "AR" || ["MVD", "PDP"].includes(other.iata) ? "AEP" : "EZE");
}
function km(a, b) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
function seed(s) {
  let h = 2166136261;
  for (const ch of s) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h = Math.imul(h ^ h >>> 15, 2246822507);
    h = Math.imul(h ^ h >>> 13, 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}
var AIRLINES = {
  AR: [{ code: "AR", name: "Aerol\xEDneas Argentinas" }, { code: "FO", name: "Flybondi" }, { code: "WJ", name: "JetSMART" }],
  SA: [{ code: "AR", name: "Aerol\xEDneas Argentinas" }, { code: "LA", name: "LATAM" }, { code: "G3", name: "GOL" }, { code: "H2", name: "SKY" }, { code: "JA", name: "JetSMART" }, { code: "AV", name: "Avianca" }, { code: "CM", name: "Copa Airlines" }],
  US: [{ code: "AA", name: "American Airlines" }, { code: "DL", name: "Delta" }, { code: "UA", name: "United" }, { code: "AR", name: "Aerol\xEDneas Argentinas" }],
  EU: [{ code: "IB", name: "Iberia" }, { code: "UX", name: "Air Europa" }, { code: "AR", name: "Aerol\xEDneas Argentinas" }, { code: "AF", name: "Air France" }, { code: "KL", name: "KLM" }, { code: "LH", name: "Lufthansa" }, { code: "BA", name: "British Airways" }, { code: "AZ", name: "ITA Airways" }],
  ME: [{ code: "QR", name: "Qatar Airways" }, { code: "EK", name: "Emirates" }]
};
var region = (c) => c.country === "AR" ? "AR" : ["US"].includes(c.country) ? "US" : ["ES", "IT", "FR", "GB", "DE", "NL"].includes(c.country) ? "EU" : ["QA", "AE"].includes(c.country) ? "ME" : "SA";
var pad = (n) => String(n).padStart(2, "0");
function zonedToUtc(date, time, tz) {
  const guess = /* @__PURE__ */ new Date(`${date}T${time}:00Z`);
  const local = new Date(guess.toLocaleString("en-US", { timeZone: tz }));
  const utcAsLocal = new Date(guess.toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess.getTime() - (local.getTime() - utcAsLocal.getTime())).toISOString();
}
function localParts(iso2, tz) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(iso2)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
var TZ = {
  AR: "America/Argentina/Buenos_Aires",
  UY: "America/Montevideo",
  CL: "America/Santiago",
  BR: "America/Sao_Paulo",
  PE: "America/Lima",
  CO: "America/Bogota",
  PY: "America/Asuncion",
  PA: "America/Panama",
  MX: "America/Mexico_City",
  DO: "America/Santo_Domingo",
  US: "America/New_York",
  ES: "Europe/Madrid",
  IT: "Europe/Rome",
  FR: "Europe/Paris",
  GB: "Europe/London",
  DE: "Europe/Berlin",
  NL: "Europe/Amsterdam",
  QA: "Asia/Qatar",
  AE: "Asia/Dubai"
};
var tzOf = (c) => c.iata === "CUN" ? "America/Cancun" : c.iata === "DFW" || c.iata === "IAH" ? "America/Chicago" : TZ[c.country] ?? "UTC";
function simulatedRoute(from, to, date) {
  if (from.iata === to.iata) return [];
  const r = seed(`${from.iata}-${to.iata}-${date}`);
  const dist = km(from, to);
  const minutes = Math.round(dist / 820 * 60 + 35 + (dist > 3e3 ? 30 : 0));
  const reg = region(from.country === "AR" ? to : from);
  const lines = domestic(from, to) ? AIRLINES.AR : AIRLINES[reg];
  const count = dist > 6e3 ? 2 + Math.floor(r() * 2) : 3 + Math.floor(r() * 3);
  const out = [];
  const used = /* @__PURE__ */ new Set();
  for (let i = 0; i < count; i++) {
    const al = lines[Math.floor(r() * lines.length)];
    const hour = dist > 6e3 ? [9, 12, 20, 22, 23][Math.floor(r() * 5)] : 6 + Math.floor(i * 16 / count + r() * 3);
    const min = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55][Math.floor(r() * 12)];
    let num = `${al.code} ${(domestic(from, to) ? 1e3 : 100) + Math.floor(r() * (domestic(from, to) ? 900 : 8900))}`;
    while (used.has(num)) num = `${al.code} ${Number(num.split(" ")[1]) + 2}`;
    used.add(num);
    const departs = zonedToUtc(date, `${pad(Math.min(hour, 23))}:${pad(min)}`, tzOf(from));
    out.push({
      number: num,
      airline: al.name,
      from: from.iata,
      to: to.iata,
      departs,
      arrives: new Date(new Date(departs).getTime() + minutes * 6e4).toISOString(),
      simulated: true
    });
  }
  return out.sort((a, b) => a.departs.localeCompare(b.departs));
}
async function arrivalsOn(from, to, date, live) {
  const onDay = (f) => localParts(f.arrives, tzOf(to)).date === date;
  if (live) {
    try {
      const got = (await live(from.iata, to.iata)).filter(onDay);
      if (got.length) return { flights: got, simulated: false };
    } catch {
    }
  }
  const prev = /* @__PURE__ */ new Date(`${date}T12:00:00Z`);
  prev.setUTCDate(prev.getUTCDate() - 1);
  const flights = [...simulatedRoute(from, to, prev.toISOString().slice(0, 10)), ...simulatedRoute(from, to, date)].filter(onDay);
  return { flights, simulated: true };
}
function simulatedOffers(from, to, date) {
  const dist = km(from, to);
  return simulatedRoute(from, to, date).map((f, i) => {
    const r = seed(`${f.number}-${date}-fare`);
    const base = domestic(from, to) ? 45 + dist * 0.07 : 120 + dist * 0.085;
    const usd = Math.round(base * (0.8 + r() * 0.5) / 5) * 5;
    return {
      ...f,
      id: `${f.number.replace(" ", "")}-${date}-${i}`,
      priceMinor: usd * 100,
      currency: "USD",
      cabin: "economy",
      bags: domestic(from, to) ? "equipaje de mano" : "1 valija de 23 kg"
    };
  }).sort((a, b) => a.priceMinor - b.priceMinor);
}
function demoPnr(id) {
  const r = seed(id), abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 6 }, () => abc[Math.floor(r() * abc.length)]).join("");
}
function simulatedStatus(number, date, now, home = "EZE") {
  const code = number.toUpperCase().replace(/\s+/g, "");
  const r = seed(`${code}-${date}-status`);
  const pool = CITIES.filter((c) => !["EZE", "AEP", home].includes(c.iata));
  const from = pool[Math.floor(r() * pool.length)];
  const to = cityByIata(domestic(from, cityByIata(home) ?? from) ? "AEP" : home) ?? cityByIata("EZE");
  const time = `${pad(5 + Math.floor(r() * 18))}:${pad([0, 10, 15, 25, 30, 40, 45, 55][Math.floor(r() * 8)])}`;
  const sched = zonedToUtc(date, time, tzOf(to));
  const delay = r() < 0.3 ? 15 + Math.floor(r() * 60) : 0;
  const eta = new Date(new Date(sched).getTime() + delay * 6e4).toISOString();
  const diff = (new Date(eta).getTime() - now.getTime()) / 6e4;
  const status3 = diff < -20 ? "landed" : diff < 240 ? "en_route" : delay ? "delayed" : "scheduled";
  return {
    flight: code.replace(/^([A-Z0-9]{2})(\d+)$/, "$1 $2"),
    airline: null,
    from: from.iata,
    to: to.iata,
    date,
    status: status3,
    scheduled: time,
    estimated: delay ? localParts(eta, tzOf(to)).time : null,
    landed: status3 === "landed" ? localParts(eta, tzOf(to)).time : null,
    terminal: to.iata === "EZE" ? ["A", "B", "C"][Math.floor(r() * 3)] : null,
    belt: status3 === "landed" ? String(1 + Math.floor(r() * 8)) : null,
    simulated: true
  };
}

// supabase/functions/_shared/whatsapp/driverLine.ts
var END_RE = /^\W*(end|fin|finish|stop|salir|terminar|termin[eé]|basta|off)\W*$/i;
var START_RE = /^\W*(start|inicio|iniciar|empezar|empiezo|comenzar|on|arranco|disponible)\W*$/i;
var first = (name) => (name ?? "").trim().split(/\s+/)[0] ?? "";
function isEnd(text2) {
  return END_RE.test(String(text2 ?? "").trim());
}
function isStart(text2) {
  return START_RE.test(String(text2 ?? "").trim());
}
async function handleDriverLine(msg, deps2) {
  const text2 = (s) => ({ type: "text", text: s });
  const app = `${deps2.appUrl.replace(/\/$/, "")}/chofer`;
  const reply = msg.type === "reply" ? String(msg.replyId ?? "") : "";
  const offer = /^offer:([0-9a-f-]{36}):(a|d)$/.exec(reply);
  const loc = msg.type === "location" && msg.location && Number.isFinite(msg.location.lat) && Number.isFinite(msg.location.lng) ? msg.location : null;
  const event = loc ? "location" : isEnd(msg.text) ? "end" : isStart(msg.text) ? "start" : "message";
  const st = await deps2.event(msg.from, event, loc?.lat, loc?.lng, msg.profileName ?? void 0);
  if (!st.known) {
    return [text2(`\u{1F695} Este n\xFAmero no est\xE1 registrado como chofer.
Anotate ac\xE1 y te avisamos cuando te aprobemos: ${app}

This number isn't registered as a driver. Sign up here: ${app}`)];
  }
  if (!st.allowed) {
    return [text2(st.status === "pending" ? "\u23F3 Tu solicitud de chofer todav\xEDa est\xE1 en revisi\xF3n. Te avisamos por WhatsApp cuando te aprueben.\n\nYour driver application is still under review." : "\u26D4 Tu cuenta de chofer no est\xE1 activa. Escribile a la central.\n\nYour driver account isn't active. Please contact the office.")];
  }
  const name = first(st.name);
  const welcome = st.created ? `\u{1F44B} \xA1Bienvenido${name ? ", " + name : ""}! Ya est\xE1s dado de alta como chofer.

` : "";
  if (offer && st.driverId) {
    try {
      const r = await deps2.respond(st.driverId, offer[1], offer[2] === "a");
      if (r.outcome === "accepted") {
        return [{ type: "text", text: `\u2705 \xA1El viaje ${r.reference ?? ""} es tuyo! Lo ves en la app de choferes.

The trip is yours! It's in the drivers' app.` }];
      }
      return [text2(r.outcome === "declined" ? "Listo, rechazaste la oferta. / Offer declined." : r.outcome === "expired" ? "\u231B Esa oferta ya venci\xF3. / That offer has expired." : "Otro chofer tom\xF3 ese viaje primero. / Another driver took it first.")];
    } catch {
      return [text2("No se pudo responder la oferta; prob\xE1 de nuevo o abr\xED la app. / Couldn't answer the offer; try again.")];
    }
  }
  if (event === "location") {
    return [text2(`${welcome}\u2705 \xA1Listo${name ? ", " + name : ""}! Est\xE1s *disponible para trabajar*: te mandamos las ofertas de viaje por ac\xE1.
Mand\xE1 *FIN* cuando quieras dejar de recibir ofertas. Si te mov\xE9s mucho, mand\xE1 tu ubicaci\xF3n \u{1F4CD} de nuevo.

You're *available to work*: job offers will arrive here. Send *END* to stop receiving job offers.`)];
  }
  if (event === "start") {
    return [text2(`${welcome}\u2705 \xA1Listo${name ? ", " + name : ""}! Est\xE1s *disponible para trabajar*: te mandamos las ofertas de viaje por ac\xE1.
Para aparecer en el mapa mand\xE1 tu ubicaci\xF3n \u{1F4CD} desde el tel\xE9fono. Mand\xE1 *FIN* para dejar de recibir ofertas.

You're *available to work*. Send your location \u{1F4CD} from your phone to show on the map. Send *END* to stop receiving job offers.`)];
  }
  if (event === "end") {
    return [text2(st.wasOnShift ? `\u23F8\uFE0F Listo${name ? ", " + name : ""}: ya no vas a recibir ofertas. Mand\xE1 tu ubicaci\xF3n \u{1F4CD} cuando quieras volver a trabajar.

You won't receive any more job offers. Send your location \u{1F4CD} to start again.` : "Ya estabas fuera de turno. Mand\xE1 tu ubicaci\xF3n \u{1F4CD} para empezar a trabajar.\n\nYou were already off. Send your location \u{1F4CD} to start.")];
  }
  return [text2(welcome + (st.onShift ? `Est\xE1s disponible \u2705. Las ofertas llegan por ac\xE1. Mand\xE1 *FIN* para dejar de recibirlas.

You're available \u2705. Send *END* to stop receiving job offers.` : `Para empezar a trabajar mand\xE1 tu *ubicaci\xF3n* \u{1F4CD} (clip \u{1F4CE} \u2192 Ubicaci\xF3n \u2192 Enviar tu ubicaci\xF3n actual), o escrib\xED *START*.

To start working, send your *location* \u{1F4CD} (\u{1F4CE} \u2192 Location \u2192 Send your current location), or type *START*.`))];
}

// supabase/functions/_shared/whatsapp/copy.ts
var es = {
  welcome: '\xA1Hola{name}! \u{1F695} Soy tu asistente de traslados. Reservo traslados entre {airports} y la ciudad, con tarifa fija.\n\nPod\xE9s escribirme todo junto, por ejemplo: _"Llego a Ezeiza ma\xF1ana 10:30 en AR1303, voy a Palermo, somos 2 con 2 valijas"_.\n\nO toc\xE1 un bot\xF3n (o escrib\xED *1* reservar \xB7 *2* mi reserva \xB7 *3* hablar con alguien).\n\n\u2708\uFE0F Tambi\xE9n: escrib\xED *\xBFlleg\xF3 el AR1303?* para ver un vuelo, o *pasaje a Madrid* para buscar vuelos (demo).',
  nPayDueCta: "\u{1F695} *\xA1Tenemos chofer para {ref}!*\n\n{route}\n\u{1F5D3}\uFE0F {when}\n\nPara confirmarlo, pag\xE1 *{price}* con el bot\xF3n (el chofer queda reservado unos minutos).",
  btnPayNow: "\u{1F4B3} Pagar ahora",
  nPayDue: "\u{1F695} *\xA1Tenemos chofer para {ref}!*\n\n{route}\n\u{1F5D3}\uFE0F {when}\n\nPara confirmarlo, pag\xE1 *{price}* en este link de pago seguro (el chofer queda reservado unos minutos):\n{url}",
  nPickupChanged: "\u{1F552} *Cambi\xF3 el horario de b\xFAsqueda de {ref}*\n\nSeg\xFAn tu vuelo, ahora te buscamos el {when}.\n\nDetalle: {url}",
  nDriverPickupChanged: "\u{1F552} *{ref}*: nueva hora de b\xFAsqueda {when} (vuelo {flight}).",
  nRefund: "\u{1F4B8} Procesamos el reembolso de tu reserva *{ref}*. Puede tardar unos d\xEDas h\xE1biles en verse en tu medio de pago.",
  nConfirmed: "\u2705 *Tu viaje {ref} est\xE1 confirmado*\n\n{route}\n\u{1F5D3}\uFE0F {when}\n\u{1F698} {driver} \xB7 {vehicle} \xB7 {plate}\n\nVer estado: {url}",
  nCancelled: "\u274C Tu reserva *{ref}* fue cancelada. Si es un error, respond\xE9 este mensaje y te ayudamos.",
  nOffer: "\u{1F695} *Nueva oferta {ref}*\n{route}\n\u{1F5D3}\uFE0F {when}\n\u{1F465} {pax} \xB7 \u{1F9F3} {bags}\n\u{1F4B0} Gan\xE1s *{earn}*\n\u23F3 Respond\xE9 antes de las {expires}",
  btnAccept: "\u2705 Aceptar",
  btnDecline: "\u274C Rechazar",
  nAssigned: "\u{1F4CB} *Viaje asignado {ref}*\n{route}\n\u{1F5D3}\uFE0F {when}\nLos detalles est\xE1n en la app de choferes.",
  nReleased: "\u21A9\uFE0F El viaje *{ref}* se quit\xF3 de tu agenda.",
  menuShort: "\xBFEn qu\xE9 te ayudo? Toc\xE1 un bot\xF3n o escrib\xED *1* reservar \xB7 *2* mi reserva \xB7 *3* hablar con alguien.",
  menuBook: "\u{1F695} Reservar",
  menuCheck: "\u{1F50E} Mi reserva",
  menuStaff: "\u{1F464} Hablar c/ alguien",
  langHint: "Write in English? Reply *EN*.",
  askDirection: "\xBFTu viaje es *desde* el aeropuerto o *hacia* el aeropuerto?",
  btnFrom: "\u2708\uFE0F\u2192\u{1F3D9}\uFE0F Desde aerop.",
  btnTo: "\u{1F3D9}\uFE0F\u2192\u2708\uFE0F Hacia aerop.",
  btnCity: "\u{1F3D9}\uFE0F En la ciudad",
  askPickupCity: "\xBFD\xF3nde te buscamos? (calle y n\xFAmero, o nombre del lugar)\nTambi\xE9n pod\xE9s mandar tu ubicaci\xF3n \u{1F4CD}",
  askDropoff: "\xBFA d\xF3nde vas? (calle y n\xFAmero, o nombre del lugar)",
  addrNotFoundDrop: "\u{1F4CD} No encontr\xE9 el destino en el mapa. Mandame *calle y altura* o el *nombre del lugar*.",
  askAirport: "\xBFQu\xE9 aeropuerto?",
  btnEZE: "Ezeiza (EZE)",
  btnAEP: "Aeroparque (AEP)",
  airportButton: "Elegir aeropuerto",
  askZone: "\xBFEn qu\xE9 zona de la ciudad es {endpoint}?",
  zoneButton: "Elegir zona",
  endpointFrom: "el destino",
  endpointTo: "la b\xFAsqueda",
  askAddress: "\xBFCu\xE1l es la direcci\xF3n o el hotel en *{zone}*? (calle y n\xFAmero, o nombre del hotel)\nTambi\xE9n pod\xE9s mandar tu ubicaci\xF3n \u{1F4CD}",
  askDate: "\xBFQu\xE9 d\xEDa {what}?",
  dateFrom: "lleg\xE1s",
  dateTo: "viaj\xE1s",
  btnToday: "Hoy",
  btnTomorrow: "Ma\xF1ana",
  dateHint: "O escrib\xED la fecha, ej. *28/11*",
  flowCta: "Elegir fecha y hora",
  flowHint: "Toc\xE1 *\u{1F4C5} Elegir fecha y hora*, o escrib\xED la fecha y la hora, ej. *28/11 14:30*.",
  flowIntroFrom: "Eleg\xED el d\xEDa y la hora programada de aterrizaje de tu vuelo.",
  flowIntroTo: "Eleg\xED el d\xEDa y la hora en que te buscamos.",
  flowDate: "Fecha",
  flowHourFrom: "Hora de aterrizaje",
  flowHourTo: "Hora de b\xFAsqueda",
  flowMinute: "Minutos",
  askDateWhich: "\xBFQu\xE9 fecha quisiste decir?",
  askTimeFrom: "\xBFA qu\xE9 hora *aterriza* tu vuelo? (hora programada, ej. *14:30*)",
  askTimeTo: "\xBFA qu\xE9 hora te buscamos? (ej. *06:15*)",
  askTimeFlight: "Tu vuelo sale a las *{departs}*: te conviene salir unas {hours} h antes. \xBFA qu\xE9 hora te buscamos? (ej. *{suggest}*)",
  askFlight: "\xBFCu\xE1l es el n\xFAmero de vuelo? (ej. *AR1303*). Lo seguimos y ajustamos la b\xFAsqueda si se demora. Si no lo ten\xE9s, escrib\xED *no lo tengo* y seguimos igual.",
  noFlightOk: "Sin problema \u{1F642} Seguimos con la hora de aterrizaje que nos diste ({time}). Cuando tengas el n\xFAmero de vuelo, mandalo por ac\xE1 as\xED lo seguimos y te esperamos aunque se atrase.",
  reviewFlightPending: "\u2708\uFE0F *Vuelo:* pendiente (mandalo por ac\xE1 cuando lo tengas) \xB7 aterriza {time}\n",
  askPassengers: "\xBFCu\xE1ntos pasajeros?",
  paxButton: "Pasajeros",
  askBags: "\xBFCu\xE1ntas *valijas grandes*?",
  bagsButton: "Valijas",
  askCarry: "\xBFY cu\xE1ntos *bolsos de mano*?",
  carryButton: "De mano",
  badDate: "No entend\xED la fecha \u{1F914} Escribila as\xED: *28/11*.",
  pastDate: "Esa fecha ya pas\xF3. \xBFQu\xE9 d\xEDa viaj\xE1s?",
  tooFar: "Solo tomamos reservas hasta {days} d\xEDas adelante.",
  badTime: "No entend\xED la hora. Escribila as\xED: *14:30*.",
  badFlight: "Ese n\xFAmero de vuelo no parece v\xE1lido. Ej.: *AR1303*, *LA4521*.",
  amendNone: "No encuentro una reserva activa a tu nombre para cambiar. Si quer\xE9s, escrib\xED *staff* y te ayuda una persona.",
  amendWhich: "\xBFQu\xE9 reserva quer\xE9s cambiar?",
  amendWhat: "\u270F\uFE0F Vamos a cambiar tu reserva *{ref}* ({when}). \xBFQu\xE9 cambiamos? Pod\xE9s escribirlo o mandar un audio: por ejemplo *somos 3*, *2 valijas*, *a las 8:30*, *el jueves*, *la direcci\xF3n es Gorriti 4000* o el vuelo nuevo.",
  amendWhatAgain: "No entend\xED qu\xE9 cambiar \u{1F64F} Decime por ejemplo *somos 3*, *a las 8:30* o la direcci\xF3n nueva. O escrib\xED *staff* y te ayuda una persona.",
  amendHeader: "\u270F\uFE0F *Cambio de la reserva {ref}* (antes: {was})\n_As\xED queda con el cambio:_\n\n",
  btnConfirmChange: "\u2705 Confirmar cambio",
  btnKeepBooking: "\u21A9\uFE0F Dejar como estaba",
  btnChangeBooking: "\u270F\uFE0F Cambiar",
  amendDone: "\u2705 Listo, modificamos tu reserva *{ref}*: {when} \xB7 {price}.",
  amendDriverAgain: "\nComo cambi\xF3 el viaje, volvemos a confirmar el chofer con los datos nuevos; te avisamos por ac\xE1.",
  amendKept: "Ok, tu reserva *{ref}* sigue como estaba.",
  amendFailed: "No pude cambiar la reserva *{ref}*: {why}.",
  noFlightOnce: "Sin problema \u{1F642} Lo usamos para seguir tu vuelo y esperarte aunque se atrase. Est\xE1 en tu pasaje o en el mail de la aerol\xEDnea (ej. *AR1303*).\n\nSi lo ten\xE9s, mand\xE1melo ac\xE1. Si no, escrib\xED *no lo tengo* y una persona del equipo termina la reserva con vos.",
  noFlightStaff: "Listo, le paso tu reserva a una persona del equipo para terminarla sin el n\xFAmero de vuelo. Te escribe por ac\xE1 en breve \u{1F64C} Si lo consegu\xEDs antes, mandalo por ac\xE1.",
  tooSoon: "Necesitamos al menos {hours} h de anticipaci\xF3n \u23F1\uFE0F Eleg\xED otro horario, o escrib\xED *staff* y te ayuda una persona.",
  timePassed: "Ese horario ya pas\xF3 \u23F1\uFE0F Eleg\xED otro, o escrib\xED *staff* y te ayuda una persona.",
  outside: "Esa ubicaci\xF3n est\xE1 fuera de nuestras zonas. Eleg\xED la zona m\xE1s cercana o escrib\xED *staff*.",
  addrNotFound: "\u{1F4CD} No encontr\xE9 esa direcci\xF3n en el mapa. Mandame *calle y altura* (ej. Honduras 5600) o el *nombre del hotel*. Tambi\xE9n pod\xE9s mandar tu ubicaci\xF3n \u{1F4CE}.",
  zoneMoved: "\u{1F4CD} Esa direcci\xF3n queda en *{zone}*: uso esa zona para el precio.",
  noVehicle: "Para {pax} pasajeros y ese equipaje necesitamos cotizar a mano. Te contacta una persona del equipo \u{1F64C}",
  manual: "Para ese recorrido la tarifa se cotiza a mano. Ya avis\xE9 al equipo y te escriben por ac\xE1 en breve \u{1F64C}",
  review: "\u{1F695} *Resumen de tu reserva*\n\n\u{1F4CD} *Origen:* {from}\n\u{1F4CD} *Destino:* {to}\n{flight}\u{1F464} *Pasajeros:* {people}\n\u{1F697} *Veh\xEDculo:* {vehicle}\n\u{1F550} *Cu\xE1ndo:* {when}\n\n\u{1F4B0} *Tu tarifa fija: {price}*{demo}\n{pay}\n_La tarifa fija es para el viaje reservado. Precio v\xE1lido {mins} min._",
  reviewFlight: "\u2708\uFE0F *Vuelo:* {flight} \xB7 aterriza {time}\n",
  preview: "\u{1F695} *Tu traslado*\n\n\u{1F4CD} *Origen:* {from}\n\u{1F4CD} *Destino:* {to}\n\u{1F464} *Pasajeros:* {people}\n\u{1F697} *Veh\xEDculo:* {vehicle}\n\u{1F550} *Cu\xE1ndo:* _eleg\xED el d\xEDa y la hora_ \u{1F447}\n\n\u{1F4B0} *Tarifa fija: {price}*{demo}\n_Toc\xE1 *\u{1F4C5} Fecha y hora* o escribilo (ej. *ma\xF1ana 06:00*). Despu\xE9s te pido el vuelo y confirm\xE1s._",
  previewPeople: "{pax} \xB7 \u{1F9F3} {bags} valijas",
  previewPeopleGuess: "{pax} \xB7 \u{1F9F3} {bags} valija _(si son m\xE1s, toc\xE1 \u270F\uFE0F Cambiar)_",
  reviewPeople: "{pax} \xB7 \u{1F9F3} {bags} valijas \xB7 \u{1F392} {carry} de mano",
  reviewPay: "Pag\xE1s {modes} (lo eleg\xEDs al confirmar)",
  reviewPayOr: " o ",
  reviewFooter: "Siempre a tu lado",
  unverified: "\u26A0\uFE0F _(sin confirmar en el mapa)_",
  payMode_prepaid: "online con link",
  payMode_pay_on_pickup_cash: "en efectivo al chofer",
  payMode_pay_on_pickup_card: "con tarjeta al chofer",
  pickupNote: "\n_Te esperamos {buffer} min despu\xE9s del aterrizaje._",
  pickupAskedOff: "\u26A0\uFE0F Pediste que te busquemos a las *{asked}*, pero el vuelo aterriza a las *{landing}*: es m\xE1s de 6 h despu\xE9s, as\xED que te esperamos al aterrizar ({at}). Si la hora del vuelo o la del traslado no es esa, toc\xE1 *\u270F\uFE0F Cambiar*.",
  demo: " (tarifa de prueba)",
  btnConfirm: "\u2705 Confirmar",
  btnChange: "\u270F\uFE0F Cambiar",
  btnStaff: "\u{1F464} Staff",
  btnWhen: "\u{1F4C5} Fecha y hora",
  reviewStaff: "\n_\xBFQuer\xE9s hablar con una persona? Escrib\xED *staff*._",
  askChange: "\xBFQu\xE9 quer\xE9s cambiar?",
  changeButton: "Cambiar",
  chRoute: "Recorrido",
  chWhen: "Fecha y hora",
  chFlight: "Vuelo",
  chPeople: "Pasajeros y equipaje",
  chVehicle: "Veh\xEDculo",
  chCancel: "Cancelar todo",
  askVehicle: "Eleg\xED el veh\xEDculo:",
  vehButton: "Veh\xEDculos",
  askName: "\xBFA nombre de qui\xE9n hacemos la reserva?",
  btnUseName: 'Usar "{name}"',
  askPay: "\xBFC\xF3mo vas a pagar?",
  payHint: "Toc\xE1 uno de los botones de abajo, o escrib\xED *online* o *efectivo*.",
  pay_prepaid: "\u{1F4B3} Pago online",
  pay_pay_on_pickup_cash: "\u{1F4B5} Efectivo chofer",
  pay_pay_on_pickup_card: "\u{1F4B3} Tarjeta chofer",
  payNote: "Con pago online te enviamos el link cuando un chofer acepte el viaje.",
  booked: "\u2705 *Recibimos tu solicitud {ref}*\n\nTodav\xEDa *no est\xE1 confirmada*: estamos asignando un chofer y te avisamos por ac\xE1 apenas se confirme.\n\nVer estado: {url}",
  repriced: "El precio anterior venci\xF3; lo actualic\xE9 \u{1F447}",
  staffOn: "Listo, una persona del equipo te responde por ac\xE1 en breve \u{1F64C}",
  asapNow: "\u{1F550} Lo antes posible: te buscamos a las *{time}*{day}.",
  asapLater: "\u{1F550} Lo antes posible que podemos reservar es a las *{time}*{day} (pedimos {hours} h de anticipaci\xF3n). Si lo necesit\xE1s ya, escrib\xED *staff*.",
  asapTomorrow: " de ma\xF1ana",
  newOrEdit: "\xBFEs un viaje nuevo o quer\xE9s cambiar el anterior?",
  pickWhich: "\u{1F4CD} No encontr\xE9 exactamente \xAB{typed}\xBB en el mapa. \xBFEs alguno de estos? Si no, eleg\xED *Otra direcci\xF3n*.",
  pickButton: "Ver opciones",
  askExactIn: "\u{1F4CD} \xBFA qu\xE9 direcci\xF3n en *{area}*? (calle y altura, o el nombre del lugar)",
  askExactFrom: "\u{1F4CD} \xBFEn qu\xE9 direcci\xF3n de *{area}* te buscamos? (calle y altura, o el nombre del lugar)",
  pickOther: "\u270F\uFE0F Otra direcci\xF3n",
  btnNewTrip: "\u{1F195} Viaje nuevo",
  btnEditTrip: "\u270F\uFE0F Cambiar anterior",
  twoCars: "\u{1F695}\u{1F695} Para {n} autos{split} te ayuda una persona del equipo: ya le pas\xE9 tu pedido y te escribe por ac\xE1 en breve \u{1F64C}",
  wheelchairStaff: "\u267F Para una silla de ruedas que no se pliega, o si no puede pasar al asiento, necesitamos un veh\xEDculo adaptado: una persona del equipo te escribe por ac\xE1 en breve \u{1F64C}",
  reviewNeeds: "\n\u{1F4DD} *Pedidos especiales:* {needs}\n_Se lo avisamos al chofer._",
  staffWait: "Ya avisamos al equipo; en breve te responde una persona.",
  cancelled: "Listo, empezamos de nuevo.",
  bookedFooter: "Para cancelar, toc\xE1 el bot\xF3n o escrib\xED *cancelar*.",
  bookedFooterReturn: "\xBFNecesit\xE1s la vuelta? Toc\xE1 el bot\xF3n o escrib\xED *vuelta*.",
  bookedReturn: "\u2705 *Recibimos tu viaje de vuelta {ref}* (vuelta de {out})\n\nTodav\xEDa *no est\xE1 confirmado*: te avisamos por ac\xE1 apenas tenga chofer.\n\nVer estado: {url}",
  btnAddReturn: "\u21A9\uFE0F Agregar la vuelta",
  returnStartTo: "\u21A9\uFE0F *Viaje de vuelta* de {ref}: te buscamos en {place} y te llevamos a {airport}. Mismo veh\xEDculo, pasajeros y forma de pago.",
  returnStartFrom: "\u21A9\uFE0F *Viaje de vuelta* de {ref}: te esperamos en {airport} y te llevamos a {place}. Mismo veh\xEDculo, pasajeros y forma de pago.",
  returnExpired: "Para agregar una vuelta, primero hac\xE9 la reserva de ida.",
  noBookings: "No encontr\xE9 reservas activas con este n\xFAmero.",
  bookingsHeader: "Tus reservas:",
  bookingLine: "\u2022 *{ref}* \u2014 {when} \u2014 {route} \u2014 {state}\n  {url}",
  state_needs_driver: "buscando chofer",
  state_held: "chofer reservado",
  state_confirmed: "confirmada \u2705",
  state_cancelled: "cancelada",
  state_requested: "solicitada",
  state_closed: "finalizada",
  unsupported: "Por ahora entiendo texto, audios \u{1F3A4}, botones y ubicaci\xF3n \u{1F4CD}. Escribime o mandame un audio con los datos del viaje.",
  voiceFailed: "\u{1F3A4} No pude entender el audio. \xBFMe lo mand\xE1s de nuevo o lo escrib\xEDs?",
  error: "Uy, algo fall\xF3 de nuestro lado. Prob\xE1 de nuevo o escrib\xED *staff*.",
  people: "{pax} pas. \xB7 {bags} valijas \xB7 {carry} de mano",
  routeFrom: "{airport} \u2192 {place}",
  routeTo: "{place} \u2192 {airport}",
  driverHello: "Hola {name} \u{1F44B} Las ofertas de viajes te llegan por ac\xE1. Para tus trabajos, turnos y la bolsa us\xE1 la app: {url}",
  offerAccepted: "\u2705 \xA1El viaje {ref} es tuyo!",
  offerDeclined: "Listo, rechazaste la oferta.",
  offerTaken: "Otro chofer tom\xF3 ese viaje primero.",
  offerExpired: "Esa oferta ya venci\xF3.",
  offerError: "No se pudo tomar el viaje: {reason}",
  nReminder: "\u23F0 *Recordatorio de tu viaje {ref}*\n\n{route}\n\u{1F5D3}\uFE0F {when}{driver}\n\nSi necesit\xE1s cambiar o cancelar, respond\xE9 ac\xE1 o entr\xE1 a: {url}",
  nReminderDriver: "\n\u{1F698} {driver} \xB7 {vehicle} \xB7 {plate}",
  nLanded: "\u{1F6EC} *\xA1Bienvenido! Tu vuelo aterriz\xF3* ({ref})\n\nTu chofer {driver} te espera: {car}\n\u{1F4CD} {meet}\n\nAvisale c\xF3mo ven\xEDs con los botones \u{1F447} y \xE9l se entera al instante.\nEstado y mapa: {url}",
  arr_immigration: "Pas\xE9 migraciones",
  arr_baggage: "Retirando equipaje",
  arr_outside: "Ya sal\xED",
  arrThanks_immigration: "\u2705 Listo, le avisamos a {driver} que ya pasaste migraciones.",
  arrThanks_baggage: "\u2705 Listo, le avisamos a {driver} que est\xE1s retirando el equipaje.",
  arrThanks_outside: "\u2705 Le avisamos a {driver} que ya saliste.",
  arrAskDoor: "\xBFPor qu\xE9 puerta saliste o d\xF3nde est\xE1s? (ej. *Puerta 5* o *frente al Starbucks*). Si no sab\xE9s, escrib\xED *no s\xE9*.",
  arrDoorThanks: "\u2705 Le pasamos a tu chofer: *{door}*. Ya va para ah\xED.",
  arrError: "No pudimos avisarle al chofer ({reason}). Escrib\xED *operador* y te ayudamos.",
  nDriverSpot: "\u{1F4CD} *{driver} te espera en: {spot}* ({ref})\n{car}\n\nEstado y mapa: {url}",
  nDriverArrival: "\u{1F6EC} *{ref}*: {news}",
  nArr_immigration: "{name} ya pas\xF3 migraciones",
  nArr_baggage: "{name} est\xE1 retirando el equipaje",
  nArr_outside: "{name} ya sali\xF3",
  nArrDoor: " \xB7 \u{1F6AA} {door}",
  landedThanks: "\u{1F6EC} *\xA1Bienvenido!* Le avisamos a {driver} que aterrizaste ({ref}).\n\nAvisale c\xF3mo ven\xEDs con los botones \u{1F447} \u2014 o mand\xE1 tu ubicaci\xF3n \u{1F4CD} cuando est\xE9s afuera.",
  noCurrentTrip: "No encontramos un viaje tuyo para ahora con este n\xFAmero. Si reservaste con otro tel\xE9fono, escrib\xED *operador* y te ayudamos.",
  pinSent: "\u{1F4CD} Le mandamos tu ubicaci\xF3n a {driver} ({ref}). Quedate cerca de ese punto; si te mov\xE9s, mand\xE1 la ubicaci\xF3n de nuevo.",
  pinSaved: "\u{1F4CD} Guardamos tu ubicaci\xF3n para el viaje {ref}. En cuanto tengas chofer, la va a ver.",
  pointSent: "\u2705 Le avisamos a tu chofer que est\xE1s en: *{place}*. Esper\xE1 ah\xED, ya va.",
  pointSaved: "\u2705 Guardamos que est\xE1s en: *{place}*. En cuanto tengas chofer, lo va a ver.",
  pointUnknown: "No reconocemos ese c\xF3digo QR. Mand\xE1 tu ubicaci\xF3n \u{1F4CD} o escrib\xED *operador*.",
  nDriverPin: "\u{1F4CD} *{ref}*: {name} est\xE1 ac\xE1{place}\nhttps://www.google.com/maps/search/?api=1&query={lat},{lng}",
  nArr_landed: "{name} avisa que aterriz\xF3",
  nOnTheWay: "\u{1F698} *{driver} ya sali\xF3 a buscarte* ({ref})\n{car}\n\nSegu\xED el auto en vivo: {url}",
  nArrived: "\u{1F4CD} *{driver} lleg\xF3 al punto de encuentro* ({ref})\n{car}\n\nEstado y mapa: {url}",
  nRating: "\u{1F64F} \xA1Gracias por viajar con nosotros! \xBFC\xF3mo estuvo tu viaje *{ref}*?",
  rateButton: "Calificar",
  rate_5: "\u2B50\u2B50\u2B50\u2B50\u2B50 Excelente",
  rate_4: "\u2B50\u2B50\u2B50\u2B50 Muy bueno",
  rate_3: "\u2B50\u2B50\u2B50 Bien",
  rate_2: "\u2B50\u2B50 Regular",
  rate_1: "\u2B50 Malo",
  rateThanks: "\xA1Gracias por tu calificaci\xF3n! \u{1F64C}",
  rateAskComment: "Lamentamos que no haya salido bien \u{1F614} \xBFNos cont\xE1s qu\xE9 pas\xF3? Lo lee una persona del equipo.",
  rateCommentThanks: "Gracias por contarnos. Alguien del equipo lo va a revisar y, si hace falta, te escribe.",
  rateError: "No pude guardar la calificaci\xF3n ({reason}).",
  btnCancelRef: "\u274C Cancelar {ref}",
  btnCancelBooking: "\u274C Cancelar reserva",
  cancelAsk: "\xBFQuer\xE9s cancelar la reserva *{ref}* ({when})?\n\n{refund}",
  cancelFree: "Es sin cargo.",
  cancelRefundFull: "Te devolvemos el total pagado ({amount}).",
  cancelRefundPart: "Seg\xFAn la pol\xEDtica de cancelaci\xF3n (menos de {hours} h antes) te devolvemos el {pct}% ({amount}).",
  cancelNoRefund: "Faltan menos de {hours} h: seg\xFAn la pol\xEDtica de cancelaci\xF3n no hay reembolso.",
  btnCancelYes: "S\xED, cancelar",
  btnCancelNo: "No, mantener",
  cancelKept: "Perfecto, tu reserva sigue en pie \u{1F44D}",
  cancelDone: "\u2705 Listo, cancelamos la reserva *{ref}*.",
  cancelDoneRefund: "\u2705 Listo, cancelamos la reserva *{ref}*. El reembolso de {amount} se procesa autom\xE1ticamente; puede tardar unos d\xEDas h\xE1biles.",
  cancelRefused: "No puedo cancelar *{ref}* por ac\xE1: {why}. Escrib\xED *staff* y te ayuda una persona.",
  why_driver_on_the_way: "el chofer ya est\xE1 en camino",
  why_trip_started: "el viaje ya empez\xF3",
  why_already_cancelled: "ya estaba cancelada",
  why_already_closed: "el viaje ya termin\xF3",
  why_booking_not_found: "no encuentro esa reserva con este n\xFAmero"
};
var en = {
  welcome: `Hi{name}! \u{1F695} I'm your transfer assistant. I book fixed-fare transfers between {airports} and the city.

You can send everything at once, e.g. _"Landing at Ezeiza tomorrow 10:30 on AR1303, going to Palermo, 2 people with 2 suitcases"_.

Or tap a button (or type *1* book \xB7 *2* my booking \xB7 *3* talk to a person).

\u2708\uFE0F Also: type *is AR1303 on time?* to check a flight, or *flights to Madrid* to search flights (demo).`,
  nPayDueCta: "\u{1F695} *We have a driver for {ref}!*\n\n{route}\n\u{1F5D3}\uFE0F {when}\n\nTo confirm, pay *{price}* with the button (the driver is held for a few minutes).",
  btnPayNow: "\u{1F4B3} Pay now",
  nPayDue: "\u{1F695} *We have a driver for {ref}!*\n\n{route}\n\u{1F5D3}\uFE0F {when}\n\nTo confirm, pay *{price}* with this secure payment link (the driver is held for a few minutes):\n{url}",
  nPickupChanged: "\u{1F552} *Pickup time changed for {ref}*\n\nBased on your flight, we'll now meet you on {when}.\n\nDetails: {url}",
  nDriverPickupChanged: "\u{1F552} *{ref}*: new pickup time {when} (flight {flight}).",
  nRefund: "\u{1F4B8} We've processed the refund for your booking *{ref}*. It can take a few business days to show on your payment method.",
  nConfirmed: "\u2705 *Your trip {ref} is confirmed*\n\n{route}\n\u{1F5D3}\uFE0F {when}\n\u{1F698} {driver} \xB7 {vehicle} \xB7 {plate}\n\nStatus: {url}",
  nCancelled: "\u274C Your booking *{ref}* was cancelled. If that's a mistake, reply here and we'll help.",
  nOffer: "\u{1F695} *New offer {ref}*\n{route}\n\u{1F5D3}\uFE0F {when}\n\u{1F465} {pax} \xB7 \u{1F9F3} {bags}\n\u{1F4B0} You earn *{earn}*\n\u23F3 Reply before {expires}",
  btnAccept: "\u2705 Accept",
  btnDecline: "\u274C Decline",
  nAssigned: "\u{1F4CB} *Trip assigned {ref}*\n{route}\n\u{1F5D3}\uFE0F {when}\nThe details are in the drivers' app.",
  nReleased: "\u21A9\uFE0F Trip *{ref}* was removed from your schedule.",
  menuShort: "How can I help? Tap a button or type *1* book \xB7 *2* my booking \xB7 *3* talk to a person.",
  menuBook: "\u{1F695} Book a transfer",
  menuCheck: "\u{1F50E} My booking",
  menuStaff: "\u{1F464} Talk to a person",
  langHint: "\xBFPrefer\xEDs espa\xF1ol? Respond\xE9 *ES*.",
  askDirection: "Is your trip *from* the airport or *to* the airport?",
  btnFrom: "\u2708\uFE0F\u2192\u{1F3D9}\uFE0F From airport",
  btnTo: "\u{1F3D9}\uFE0F\u2192\u2708\uFE0F To airport",
  btnCity: "\u{1F3D9}\uFE0F Around the city",
  askPickupCity: "Where should we pick you up? (street and number, or place name)\nYou can also share your location \u{1F4CD}",
  askDropoff: "Where are you going? (street and number, or place name)",
  addrNotFoundDrop: "\u{1F4CD} I couldn't find the destination on the map. Send me the *street and number* or the *place name*.",
  askAirport: "Which airport?",
  btnEZE: "Ezeiza (EZE)",
  btnAEP: "Aeroparque (AEP)",
  airportButton: "Choose airport",
  askZone: "Which city area is {endpoint} in?",
  zoneButton: "Choose area",
  endpointFrom: "your destination",
  endpointTo: "your pickup",
  askAddress: "What's the address or hotel in *{zone}*? (street and number, or hotel name)\nYou can also share your location \u{1F4CD}",
  askDate: "What day {what}?",
  dateFrom: "do you land",
  dateTo: "is your pickup",
  btnToday: "Today",
  btnTomorrow: "Tomorrow",
  dateHint: "Or type the date, e.g. *Nov 28*",
  flowCta: "Pick date & time",
  flowHint: "Tap *\u{1F4C5} Pick date & time*, or type the date and time, e.g. *Nov 28 2:30pm*.",
  flowIntroFrom: "Pick the day and your flight's scheduled landing time.",
  flowIntroTo: "Pick the day and the time we should pick you up.",
  flowDate: "Date",
  flowHourFrom: "Landing hour",
  flowHourTo: "Pickup hour",
  flowMinute: "Minutes",
  askDateWhich: "Which date did you mean?",
  askTimeFrom: "What time does your flight *land*? (scheduled, e.g. *2:30pm*)",
  askTimeTo: "What time should we pick you up? (e.g. *6:15am*)",
  askTimeFlight: "Your flight leaves at *{departs}*: best to leave about {hours} h before. What time should we pick you up? (e.g. *{suggest}*)",
  askFlight: "What's your flight number? (e.g. *AR1303*). We track it and adjust pickup if it's late. If you don't have it, type *I don't have it* and we'll carry on.",
  noFlightOk: "No problem \u{1F642} We'll go with the landing time you gave ({time}). When you have the flight number, send it here so we can track it and wait for you even if it's late.",
  reviewFlightPending: "\u2708\uFE0F *Flight:* to follow (send it here when you have it) \xB7 lands {time}\n",
  askPassengers: "How many passengers?",
  paxButton: "Passengers",
  askBags: "How many *large suitcases*?",
  bagsButton: "Suitcases",
  askCarry: "And how many *carry-on bags*?",
  carryButton: "Carry-on",
  badDate: "I didn't get the date \u{1F914} Try *Nov 28* or *2026-11-28*.",
  pastDate: "That date has passed. What day are you travelling?",
  tooFar: "We take bookings up to {days} days ahead.",
  badTime: "I didn't get the time. Try *14:30* or *2:30pm*.",
  badFlight: "That flight number doesn't look right. E.g. *AR1303*, *LA4521*.",
  amendNone: "I can't find an active booking in your name to change. Type *staff* if you'd like a person to help.",
  amendWhich: "Which booking do you want to change?",
  amendWhat: "\u270F\uFE0F Let's change your booking *{ref}* ({when}). What should change? Type it or send a voice note: e.g. *we're 3*, *2 bags*, *at 8:30*, *on Thursday*, *the address is Gorriti 4000* or the new flight.",
  amendWhatAgain: "I didn't catch what to change \u{1F64F} Tell me e.g. *we're 3*, *at 8:30* or the new address. Or type *staff* for a person.",
  amendHeader: "\u270F\uFE0F *Change to booking {ref}* (was: {was})\n_With the change it's:_\n\n",
  btnConfirmChange: "\u2705 Confirm change",
  btnKeepBooking: "\u21A9\uFE0F Keep as it was",
  btnChangeBooking: "\u270F\uFE0F Change",
  amendDone: "\u2705 Done, we've changed your booking *{ref}*: {when} \xB7 {price}.",
  amendDriverAgain: "\nAs the trip changed, we're confirming the driver again with the new details; we'll message you here.",
  amendKept: "OK, your booking *{ref}* stays as it was.",
  amendFailed: "I couldn't change booking *{ref}*: {why}.",
  noFlightOnce: "No problem \u{1F642} We use it to track your flight and wait for you even if it's late. It's on your ticket or in the airline's email (e.g. *AR1303*).\n\nIf you have it, send it here. If not, type *I don't have it* and someone from the team will finish the booking with you.",
  noFlightStaff: "OK, I'm passing your booking to someone from the team to finish without the flight number. They'll message you here shortly \u{1F64C} If you find it before then, just send it here.",
  tooSoon: "We need at least {hours} h notice \u23F1\uFE0F Pick another time, or type *staff* for a person.",
  timePassed: "That time has already passed \u23F1\uFE0F Pick another one, or type *staff* for a person.",
  outside: "That location is outside our service areas. Choose the nearest area or type *staff*.",
  addrNotFound: "\u{1F4CD} I couldn't find that address on the map. Send me the *street and number* (e.g. Honduras 5600) or the *hotel's name*. You can also share your location \u{1F4CE}.",
  zoneMoved: "\u{1F4CD} That address is in *{zone}*: I'm using that area for the price.",
  noVehicle: "For {pax} passengers and that luggage we need a manual quote. Someone from the team will message you \u{1F64C}",
  manual: "That route is quoted manually. I've told the team and they'll message you here shortly \u{1F64C}",
  review: "\u{1F695} *Booking Summary*\n\n\u{1F4CD} *Pickup:* {from}\n\u{1F4CD} *Drop-off:* {to}\n{flight}\u{1F464} *Passengers:* {people}\n\u{1F697} *Vehicle:* {vehicle}\n\u{1F550} *When:* {when}\n\n\u{1F4B0} *Your fixed fare: {price}*{demo}\n{pay}\n_The fixed fare applies to the booked journey. Price held for {mins} min._",
  reviewFlight: "\u2708\uFE0F *Flight:* {flight} \xB7 lands {time}\n",
  preview: "\u{1F695} *Your transfer*\n\n\u{1F4CD} *Pickup:* {from}\n\u{1F4CD} *Drop-off:* {to}\n\u{1F464} *Passengers:* {people}\n\u{1F697} *Vehicle:* {vehicle}\n\u{1F550} *When:* _pick the day and time_ \u{1F447}\n\n\u{1F4B0} *Fixed fare: {price}*{demo}\n_Tap *\u{1F4C5} Date & time* or type it (e.g. *tomorrow 06:00*). Then I'll ask for the flight and you confirm._",
  previewPeople: "{pax} \xB7 \u{1F9F3} {bags} suitcases",
  previewPeopleGuess: "{pax} \xB7 \u{1F9F3} {bags} suitcase _(if more, tap \u270F\uFE0F Change)_",
  reviewPeople: "{pax} \xB7 \u{1F9F3} {bags} suitcases \xB7 \u{1F392} {carry} carry-on",
  reviewPay: "Pay {modes} (you choose when you confirm)",
  reviewPayOr: " or ",
  reviewFooter: "Always here for you",
  unverified: "\u26A0\uFE0F _(not confirmed on the map)_",
  payMode_prepaid: "online by link",
  payMode_pay_on_pickup_cash: "cash to the driver",
  payMode_pay_on_pickup_card: "by card to the driver",
  pickupNote: "\n_Your driver meets you {buffer} min after landing._",
  pickupAskedOff: "\u26A0\uFE0F You asked to be picked up at *{asked}*, but the flight lands at *{landing}*: that is more than 6 h later, so your driver meets you after landing ({at}). If the flight or pickup time is wrong, tap *\u270F\uFE0F Change*.",
  demo: " (test fare)",
  btnConfirm: "\u2705 Confirm",
  btnChange: "\u270F\uFE0F Change",
  btnStaff: "\u{1F464} Staff",
  btnWhen: "\u{1F4C5} Date & time",
  reviewStaff: "\n_To talk to a person, type *staff*._",
  askChange: "What would you like to change?",
  changeButton: "Change",
  chRoute: "Route",
  chWhen: "Date and time",
  chFlight: "Flight",
  chPeople: "Passengers & bags",
  chVehicle: "Vehicle",
  chCancel: "Start over",
  askVehicle: "Choose a vehicle:",
  vehButton: "Vehicles",
  askName: "Whose name is the booking under?",
  btnUseName: 'Use "{name}"',
  askPay: "How would you like to pay?",
  payHint: "Tap one of the buttons below, or type *online* or *cash*.",
  pay_prepaid: "\u{1F4B3} Pay online",
  pay_pay_on_pickup_cash: "\u{1F4B5} Cash to driver",
  pay_pay_on_pickup_card: "\u{1F4B3} Card to driver",
  payNote: "For online payment we send the link once a driver accepts the trip.",
  booked: "\u2705 *We've received your request {ref}*\n\nIt is *not confirmed yet*: we're assigning a driver and will message you here as soon as it's confirmed.\n\nStatus: {url}",
  repriced: "The previous price expired; here's the updated one \u{1F447}",
  staffOn: "OK \u2014 someone from the team will reply here shortly \u{1F64C}",
  asapNow: "\u{1F550} As soon as possible: we'll pick you up at *{time}*{day}.",
  asapLater: "\u{1F550} The earliest we can book is *{time}*{day} (we need {hours} h notice). If you need it right now, type *staff*.",
  asapTomorrow: " tomorrow",
  newOrEdit: "Is this a new trip, or do you want to change the previous one?",
  pickWhich: "\u{1F4CD} I couldn't find exactly \xAB{typed}\xBB on the map. Is it one of these? If not, choose *Another address*.",
  pickButton: "See options",
  askExactIn: "\u{1F4CD} Where exactly in *{area}*? (street and number, or the place's name)",
  askExactFrom: "\u{1F4CD} Where in *{area}* should we pick you up? (street and number, or the place's name)",
  pickOther: "\u270F\uFE0F Another address",
  btnNewTrip: "\u{1F195} New trip",
  btnEditTrip: "\u270F\uFE0F Change previous",
  twoCars: "\u{1F695}\u{1F695} For {n} cars{split} someone from the team will help: I've passed on your request and they'll write here shortly \u{1F64C}",
  wheelchairStaff: "\u267F For a wheelchair that doesn't fold, or if the passenger can't move to the seat, we need an adapted vehicle: someone from the team will write here shortly \u{1F64C}",
  reviewNeeds: "\n\u{1F4DD} *Special requests:* {needs}\n_We'll tell the driver._",
  staffWait: "The team has been notified; a person will reply shortly.",
  cancelled: "OK, let's start again.",
  bookedFooter: "To cancel, tap the button or type *cancel*.",
  bookedFooterReturn: "Need the return trip? Tap the button or type *return*.",
  bookedReturn: "\u2705 *We've received your return trip {ref}* (return of {out})\n\nIt is *not confirmed yet*: we'll message you here as soon as it has a driver.\n\nStatus: {url}",
  btnAddReturn: "\u21A9\uFE0F Add return trip",
  returnStartTo: "\u21A9\uFE0F *Return trip* for {ref}: we pick you up at {place} and take you to {airport}. Same vehicle, passengers and payment.",
  returnStartFrom: "\u21A9\uFE0F *Return trip* for {ref}: we meet you at {airport} and take you to {place}. Same vehicle, passengers and payment.",
  returnExpired: "To add a return trip, book the outbound trip first.",
  noBookings: "I couldn't find active bookings for this number.",
  bookingsHeader: "Your bookings:",
  bookingLine: "\u2022 *{ref}* \u2014 {when} \u2014 {route} \u2014 {state}\n  {url}",
  state_needs_driver: "finding a driver",
  state_held: "driver reserved",
  state_confirmed: "confirmed \u2705",
  state_cancelled: "cancelled",
  state_requested: "requested",
  state_closed: "completed",
  unsupported: "For now I understand text, voice notes \u{1F3A4}, buttons and location \u{1F4CD}. Type or record your trip details.",
  voiceFailed: "\u{1F3A4} I couldn't make out the voice note. Could you send it again or type it?",
  error: "Oops, something failed on our side. Please try again or type *staff*.",
  people: "{pax} pax \xB7 {bags} suitcases \xB7 {carry} carry-on",
  routeFrom: "{airport} \u2192 {place}",
  routeTo: "{place} \u2192 {airport}",
  driverHello: "Hi {name} \u{1F44B} Trip offers arrive here. For jobs, shifts and the job board use the app: {url}",
  offerAccepted: "\u2705 Trip {ref} is yours!",
  offerDeclined: "OK, offer declined.",
  offerTaken: "Another driver took that trip first.",
  offerExpired: "That offer has expired.",
  offerError: "Couldn't take the trip: {reason}",
  nReminder: "\u23F0 *Reminder for your trip {ref}*\n\n{route}\n\u{1F5D3}\uFE0F {when}{driver}\n\nNeed to change or cancel? Reply here or open: {url}",
  nReminderDriver: "\n\u{1F698} {driver} \xB7 {vehicle} \xB7 {plate}",
  nLanded: "\u{1F6EC} *Welcome! Your flight has landed* ({ref})\n\nYour driver {driver} is waiting: {car}\n\u{1F4CD} {meet}\n\nLet them know how you're doing with the buttons \u{1F447} \u2014 they're told instantly.\nStatus and map: {url}",
  arr_immigration: "Past immigration",
  arr_baggage: "Getting luggage",
  arr_outside: "I'm outside",
  arrThanks_immigration: "\u2705 Done \u2014 we told {driver} you're through immigration.",
  arrThanks_baggage: "\u2705 Done \u2014 we told {driver} you're collecting your luggage.",
  arrThanks_outside: "\u2705 We told {driver} you're outside.",
  arrAskDoor: "Which door did you come out of, or where are you? (e.g. *Door 5* or *by the Starbucks*). If you don't know, type *don't know*.",
  arrDoorThanks: "\u2705 We sent your driver: *{door}*. They're on their way to you.",
  arrError: "We couldn't reach your driver ({reason}). Type *agent* and we'll help.",
  nDriverSpot: "\u{1F4CD} *{driver} is waiting for you at: {spot}* ({ref})\n{car}\n\nStatus and map: {url}",
  nDriverArrival: "\u{1F6EC} *{ref}*: {news}",
  nArr_immigration: "{name} is through immigration",
  nArr_baggage: "{name} is collecting their luggage",
  nArr_outside: "{name} is outside",
  nArrDoor: " \xB7 \u{1F6AA} {door}",
  landedThanks: "\u{1F6EC} *Welcome!* We told {driver} you've landed ({ref}).\n\nLet them know how you're doing with the buttons \u{1F447} \u2014 or send your location \u{1F4CD} once you're outside.",
  noCurrentTrip: "We can't find a trip for you right now with this number. If you booked with another phone, type *agent* and we'll help.",
  pinSent: "\u{1F4CD} We sent your location to {driver} ({ref}). Stay close to that spot; if you move, send your location again.",
  pinSaved: "\u{1F4CD} We saved your location for trip {ref}. Your driver will see it as soon as one is assigned.",
  pointSent: "\u2705 We told your driver you're at: *{place}*. Wait there, they're on their way.",
  pointSaved: "\u2705 We saved that you're at: *{place}*. Your driver will see it as soon as one is assigned.",
  pointUnknown: "We don't recognise that QR code. Send your location \u{1F4CD} or type *agent*.",
  nDriverPin: "\u{1F4CD} *{ref}*: {name} is here{place}\nhttps://www.google.com/maps/search/?api=1&query={lat},{lng}",
  nArr_landed: "{name} says they've landed",
  nOnTheWay: "\u{1F698} *{driver} is on the way to pick you up* ({ref})\n{car}\n\nFollow the car live: {url}",
  nArrived: "\u{1F4CD} *{driver} has arrived at the pickup point* ({ref})\n{car}\n\nStatus and map: {url}",
  nRating: "\u{1F64F} Thanks for riding with us! How was your trip *{ref}*?",
  rateButton: "Rate",
  rate_5: "\u2B50\u2B50\u2B50\u2B50\u2B50 Excellent",
  rate_4: "\u2B50\u2B50\u2B50\u2B50 Very good",
  rate_3: "\u2B50\u2B50\u2B50 Good",
  rate_2: "\u2B50\u2B50 Fair",
  rate_1: "\u2B50 Poor",
  rateThanks: "Thanks for your rating! \u{1F64C}",
  rateAskComment: "Sorry it didn't go well \u{1F614} Could you tell us what happened? A person on the team reads this.",
  rateCommentThanks: "Thanks for telling us. Someone on the team will review it and get back to you if needed.",
  rateError: "I couldn't save the rating ({reason}).",
  btnCancelRef: "\u274C Cancel {ref}",
  btnCancelBooking: "\u274C Cancel booking",
  cancelAsk: "Do you want to cancel booking *{ref}* ({when})?\n\n{refund}",
  cancelFree: "There's no charge.",
  cancelRefundFull: "We'll refund the full amount paid ({amount}).",
  cancelRefundPart: "Under the cancellation policy (less than {hours} h before) we refund {pct}% ({amount}).",
  cancelNoRefund: "It's less than {hours} h before pickup: under the cancellation policy there's no refund.",
  btnCancelYes: "Yes, cancel",
  btnCancelNo: "No, keep it",
  cancelKept: "Great, your booking stays as it is \u{1F44D}",
  cancelDone: "\u2705 Done, booking *{ref}* is cancelled.",
  cancelDoneRefund: "\u2705 Done, booking *{ref}* is cancelled. The {amount} refund is processed automatically; it can take a few business days.",
  cancelRefused: "I can't cancel *{ref}* here: {why}. Type *staff* and a person will help.",
  why_driver_on_the_way: "the driver is already on the way",
  why_trip_started: "the trip has already started",
  why_already_cancelled: "it was already cancelled",
  why_already_closed: "the trip has finished",
  why_booking_not_found: "I can't find that booking for this number"
};
function say(locale, key, vars = {}) {
  let s = (locale === "en" ? en : es)[key];
  for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

// supabase/functions/_shared/whatsapp/flightsChat.ts
var STATUS_WORDS = /\b(estado|status|como viene|demorad\w*|atrasad\w*|retrasad\w*|a horario|en horario|on time|delayed|late|cancelad\w*|cancel+ed|ya (llego|aterrizo|salio|despego)|(llego|aterrizo|salio|despego|llega|sale) (ya|el (vuelo )?[a-z0-9]{2} ?\d)|did \S+ (land|arrive|leave)|has \S+ (landed|arrived|left)|is \S+ (landed|late))\b/;
var BOOKING_HINT = /\b(voy|vamos|somos|valijas?|bags?|suitcases?|hotel|reserv\w*|traslado|taxi|remis\w*|going to|pick ?up|book\w*|personas|people|passengers?|a ezeiza|a aeroparque|al aeropuerto|to the airport|busca(me|nos)?)\b/;
var TICKET_WORDS = /\b(pasajes?|boletos? de avion|tickets? de avion|plane tickets?|flight tickets?|comprar (un )?vuelo|sacar (un )?vuelo|reservar (un )?vuelo|book a flight|buy a flight|cotizar (un )?vuelo|flights? to)\b/;
var TICKET_WEAK = /\b(vuelos? (baratos? )?(a|para|hacia)|volar (a|para|hacia)|fly to)\b/;
var TRANSFER_WORDS = /\b(traslado|taxi|remis\w*|transfer|chofer|driver|llego|llegamos|aterrizo|aterrizamos|land|landing|voy a|vamos a|pick ?up|a las \d)/;
var SEARCH_WORDS = /\b(busca\w*|buscame|search|find|look ?up|no se (cual|el numero)|no recuerdo el numero|vengo de|vengo desde|viene de|from)\b/;
var BOOKING_STEPS = [
  "direction",
  "airport",
  "zone",
  "address",
  "dropoff",
  "pick",
  "date",
  "date_pick",
  "time",
  "flight",
  "passengers",
  "bags",
  "carry",
  "review",
  "change",
  "vehicle",
  "name",
  "payment",
  "amend"
];
function L(c, es2, en2) {
  return c.locale === "en" ? en2 : es2;
}
var lang = (c) => c.locale === "en" ? "en" : "es";
var day = (c, date) => new Intl.DateTimeFormat(
  c.locale === "en" ? "en-GB" : "es-AR",
  { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }
).format(/* @__PURE__ */ new Date(`${date}T12:00:00Z`));
var hhmm = (iso2, tz) => localParts(iso2, tz).time;
var cut2 = (s, n) => s.length > n ? s.slice(0, n - 1) + "\u2026" : s;
async function flightChat(c) {
  const t = strip(c.text);
  if (c.id === "fl:search") return startSearch(c, "");
  if (c.id === "fl:none" && c.step === "flight") {
    c.draft.flightPending = true;
    delete c.draft.flight;
    text(c, L(
      c,
      `Sin problema \u{1F642} Seguimos con la hora de aterrizaje que nos diste (${c.draft.time ?? ""}). Cuando tengas el n\xFAmero de vuelo, mandalo por ac\xE1 as\xED lo seguimos y te esperamos aunque se atrase.`,
      `No problem \u{1F642} We'll go with the landing time you gave (${c.draft.time ?? ""}). When you have the flight number, send it here so we can track it and wait for you even if it's late.`
    ));
    await c.next();
    return true;
  }
  const fsPick = /^fs:pick:(\d)$/.exec(c.id);
  if (fsPick && c.draft.fs) return pickFlight(c, +fsPick[1]);
  if (c.id === "fs:none") {
    c.step = "flight";
    delete c.draft.fs;
    text(c, L(
      c,
      "Sin problema. Escrib\xED el n\xFAmero de vuelo si lo ten\xE9s, o *no lo tengo* y seguimos con la hora de llegada.",
      "No problem. Type the flight number if you have it, or *I don't have it* and we'll go with the landing time."
    ));
    return true;
  }
  const tkPick = /^tk:pick:(\d)$/.exec(c.id);
  if (tkPick && c.draft.tk?.offers) return pickOffer(c, +tkPick[1]);
  if (c.id === "tk:name:profile" && c.draft.tk && c.profileName) {
    c.draft.tk.name = c.profileName;
    return ticketSummary(c);
  }
  if (c.id === "tk:ok" && c.draft.tk?.name != null && c.draft.tk.pick != null) return ticketOrder(c);
  if (c.id === "tk:no") {
    delete c.draft.tk;
    c.step = "menu";
    text(c, L(c, "Listo, no reserv\xE9 nada. \xBFTe ayudo con algo m\xE1s?", "OK, nothing was booked. Anything else?"));
    return true;
  }
  const tr = /^tk:transfer:(dep|arr)$/.exec(c.id);
  if (tr && c.draft.tk?.done) return transferFromTicket(c, tr[1] === "dep");
  if (c.id === "tk:skip") {
    delete c.draft.tk;
    c.step = "done";
    text(c, L(c, "\xA1Buen viaje! \u2708\uFE0F", "Have a good trip! \u2708\uFE0F"));
    return true;
  }
  if (c.id) return false;
  if (!c.text) return false;
  const lg = !BOOKING_STEPS.includes(c.step) && c.text.split(/\s+/).length >= 3 ? detectLanguage(c.text) ?? flightLanguage(t) : null;
  const before = c.locale;
  if (lg) c.locale = lg;
  if (c.step === "fs_origin") {
    const found = citiesIn(c.text);
    const city = found.find((x) => x.iata !== c.draft.airport);
    if (city) return search(c, city);
    if (found.length) {
      text(c, L(
        c,
        "Ese es el aeropuerto donde aterriz\xE1s \u{1F642} \xBFDesde qu\xE9 ciudad *sale* el vuelo? (o escrib\xED el n\xFAmero de vuelo)",
        "That's the airport you land at \u{1F642} Which city does the flight *leave* from? (or type the flight number)"
      ));
      return true;
    }
    if (parseFlight(c.text, true)) {
      c.step = "flight";
      return false;
    }
    text(c, L(
      c,
      "No reconoc\xED la ciudad. Escrib\xED de d\xF3nde sale el vuelo (ej. *Madrid*, *Santiago*, *C\xF3rdoba*), o el n\xFAmero de vuelo.",
      "I didn't recognise the city. Type where the flight leaves from (e.g. *Madrid*, *Santiago*), or the flight number."
    ));
    return true;
  }
  if (c.step === "tk_route") {
    Object.assign(c.draft.tk ??= {}, readTicketRequest(c));
    return ticketNext(c);
  }
  if (c.step === "tk_date") {
    const d = parseDate(c.text, c.today, c.locale)?.date;
    if (!d) {
      text(c, L(c, "No entend\xED el d\xEDa. Escribilo as\xED: *15/12* o *el viernes*.", "I didn't get the day. Type e.g. *15/12* or *Friday*."));
      return true;
    }
    c.draft.tk.date = d;
    return ticketNext(c);
  }
  if (c.step === "tk_name") {
    if (c.text.trim().length < 3) {
      text(c, L(c, "Escrib\xED nombre y apellido del pasajero.", "Type the passenger's first and last name."));
      return true;
    }
    c.draft.tk.name = c.text.trim().slice(0, 80);
    return ticketSummary(c);
  }
  if (c.step === "tk_pick" || c.step === "tk_confirm" || c.step === "fs_pick") {
    text(c, L(c, "Eleg\xED una opci\xF3n de la lista \u{1F446} o escrib\xED *cancelar*.", "Pick an option from the list \u{1F446} or type *cancel*."));
    return true;
  }
  if (c.step === "flight" && c.draft.direction === "from_airport" && !parseFlight(c.text, true) && SEARCH_WORDS.test(t)) return startSearch(c, c.text);
  const flight = parseFlight(c.text, false);
  if (flight && c.step !== "flight" && !BOOKING_HINT.test(t) && (STATUS_WORDS.test(t) || /\?/.test(c.text) && t.split(" ").length <= 6)) return status2(c, flight);
  if (flight && !BOOKING_STEPS.includes(c.step) && /^\W*(vuelo|flight)?\s*[a-z0-9]{2}\s?\d{1,4}\W*$/i.test(c.text.trim())) return status2(c, flight);
  const ticket = TICKET_WORDS.test(t) || TICKET_WEAK.test(t) && !!routeIn(c.text).to && !TRANSFER_WORDS.test(t);
  if (ticket && !BOOKING_STEPS.includes(c.step) && c.step !== "handoff") {
    c.draft.tk = readTicketRequest(c);
    return ticketNext(c);
  }
  c.locale = before;
  return false;
}
function flightLanguage(t) {
  const en2 = (t.match(/\b(is|the|flights?|delayed|landed|late|on time|to|from|when|what|my|did|has|next|book|buy|tickets?|status|arrive\w*)\b/g) ?? []).length;
  const es2 = (t.match(/\b(el|la|los|vuelos?|pasajes?|a|de|para|cuando|que|mi|llego|esta|estado|proximo|quiero|comprar)\b/g) ?? []).length;
  return en2 >= 2 && en2 > es2 ? "en" : es2 >= 2 && es2 > en2 ? "es-AR" : null;
}
function text(c, s) {
  c.replies.push({ type: "text", text: s });
}
var isOurAirport = (c, iata) => offeredAirports(c.cfg).some((a) => a.iata === iata);
async function startSearch(c, said) {
  if (c.draft.direction !== "from_airport" || !c.draft.airport || !c.draft.date) {
    text(c, L(c, "Para buscar tu vuelo necesito primero el aeropuerto y el d\xEDa de llegada.", "To find your flight I first need the airport and the arrival day."));
    return true;
  }
  const city = citiesIn(said).find((x) => x.iata !== c.draft.airport);
  if (city) return search(c, city);
  c.step = "fs_origin";
  text(c, L(c, "\u{1F50E} \xBFDesde qu\xE9 ciudad sale tu vuelo? (ej. *Madrid*, *Santiago*, *C\xF3rdoba*)", "\u{1F50E} Which city does your flight leave from? (e.g. *Madrid*, *Santiago*, *Miami*)"));
  return true;
}
async function search(c, from) {
  const to = cityByIata(c.draft.airport) ?? { iata: c.draft.airport, name: c.draft.airport, country: "AR", lat: -34.8, lng: -58.5, words: [] };
  const { flights, simulated } = await arrivalsOn(from, to, c.draft.date, c.flights?.route);
  const tz = tzOf(to);
  const want = c.draft.time ? Number(c.draft.time.slice(0, 2)) * 60 + Number(c.draft.time.slice(3)) : null;
  const mins = (f) => {
    const [h, m] = hhmm(f.arrives, tz).split(":").map(Number);
    return h * 60 + m;
  };
  const list = [...flights].sort((a, b) => want == null ? a.arrives.localeCompare(b.arrives) : Math.abs(mins(a) - want) - Math.abs(mins(b) - want)).slice(0, 9).sort((a, b) => a.arrives.localeCompare(b.arrives));
  const fromName = cityName(from, lang(c)), toName = cityName(to, lang(c));
  if (!list.length) {
    c.step = "flight";
    text(c, L(
      c,
      `No encontr\xE9 vuelos de ${fromName} a ${toName} el ${day(c, c.draft.date)}. Escrib\xED el n\xFAmero de vuelo, o *no lo tengo* y seguimos con la hora de llegada.`,
      `I found no flights from ${fromName} to ${toName} on ${day(c, c.draft.date)}. Type the flight number, or *I don't have it* and we'll use the landing time.`
    ));
    return true;
  }
  c.draft.fs = list.map((f) => ({ n: f.number, a: f.airline, d: f.departs, r: f.arrives, sim: f.simulated }));
  c.step = "fs_pick";
  c.replies.push({
    type: "list",
    text: L(
      c,
      `\u2708\uFE0F Vuelos de *${fromName}* que llegan a *${toName}* el ${day(c, c.draft.date)}. \xBFCu\xE1l es el tuyo?`,
      `\u2708\uFE0F Flights from *${fromName}* landing at *${toName}* on ${day(c, c.draft.date)}. Which one is yours?`
    ) + (simulated ? L(
      c,
      "\n\n_\u26A0\uFE0F Horarios simulados (demo): para esa fecha todav\xEDa no tenemos datos en vivo._",
      "\n\n_\u26A0\uFE0F Simulated times (demo): we don't have live data for that date yet._"
    ) : ""),
    button: L(c, "Ver vuelos", "See flights"),
    rows: [
      ...list.map((f, i) => ({
        id: `fs:pick:${i}`,
        title: cut2(`${f.number} \xB7 ${L(c, "llega", "lands")} ${hhmm(f.arrives, tz)}`, 24),
        description: cut2(`${f.airline} \xB7 ${L(c, "sale", "leaves")} ${hhmm(f.departs, tzOf(from))} (${from.iata})`, 72)
      })),
      { id: "fs:none", title: L(c, "No est\xE1 en la lista", "Not in the list") }
    ]
  });
  return true;
}
async function pickFlight(c, i) {
  const f = c.draft.fs?.[i];
  if (!f) return false;
  const tz = tzOf(cityByIata(c.draft.airport) ?? cityByIata("EZE"));
  const landing = localParts(f.r, tz);
  const typed = c.draft.time;
  const typedDate = c.draft.date;
  c.draft.flight = f.n.replace(/\s+/g, "");
  c.draft.time = landing.time;
  if (landing.date !== c.draft.date) c.draft.date = landing.date;
  const dayMoved = typedDate && typedDate !== landing.date ? L(
    c,
    `
\u26A0\uFE0F Este vuelo llega el *${landing.date.split("-").reverse().join("/")}*, no el *${typedDate.split("-").reverse().join("/")}* que nos dijiste: cambiamos el d\xEDa del traslado. Si no es tu vuelo, toc\xE1 *\u270F\uFE0F Cambiar*.`,
    `
\u26A0\uFE0F This flight lands on *${landing.date.split("-").reverse().join("/")}*, not *${typedDate.split("-").reverse().join("/")}* as you told us: we moved the transfer to that day. If it isn't your flight, tap *\u270F\uFE0F Change*.`
  ) : "";
  delete c.draft.flightPending;
  delete c.draft.fs;
  delete c.draft.quoteId;
  delete c.draft.quoteExpiresAt;
  delete c.draft.options;
  c.step = "flight";
  const live = f.sim ? L(c, "", "") : L(c, " Lo seguimos en vivo y el chofer te espera aunque se atrase.", " We track it live and the driver waits even if it's late.");
  const differs = typed && typed !== landing.time ? L(
    c,
    `
\u26A0\uFE0F Nos hab\xEDas dicho que aterriza a las *${typed}*; usamos la hora de este vuelo (*${landing.time}*). Si no es tu vuelo, toc\xE1 *\u270F\uFE0F Cambiar*.`,
    `
\u26A0\uFE0F You told us it lands at *${typed}*; we use this flight's time (*${landing.time}*). If it isn't your flight, tap *\u270F\uFE0F Change*.`
  ) : "";
  text(c, L(c, `\u2708\uFE0F Listo: *${f.n}* (${f.a}), aterriza a las *${landing.time}*.${live}`, `\u2708\uFE0F Done: *${f.n}* (${f.a}), landing at *${landing.time}*.${live}`) + (f.sim ? L(c, "\n_\u26A0\uFE0F Horario simulado (demo): confirmalo con tu pasaje._", "\n_\u26A0\uFE0F Simulated time (demo): check it on your ticket._") : "") + differs + dayMoved);
  await c.next();
  return true;
}
var STATUS_ES = {
  scheduled: "Programado",
  en_route: "En vuelo",
  departed: "Despeg\xF3",
  landed: "Aterriz\xF3",
  arrived: "Aterriz\xF3",
  delayed: "Demorado",
  cancelled: "Cancelado",
  diverted: "Desviado",
  active: "En vuelo",
  unknown: "Sin datos"
};
var STATUS_EN = {
  scheduled: "Scheduled",
  en_route: "In the air",
  departed: "Departed",
  landed: "Landed",
  arrived: "Landed",
  delayed: "Delayed",
  cancelled: "Cancelled",
  diverted: "Diverted",
  active: "In the air",
  unknown: "No data"
};
var ICON = { landed: "\u{1F7E2}", arrived: "\u{1F7E2}", en_route: "\u{1F7E1}", active: "\u{1F7E1}", departed: "\u{1F7E1}", delayed: "\u{1F7E0}", cancelled: "\u{1F534}", diverted: "\u{1F534}" };
async function status2(c, flight) {
  const date = parseDate(c.text, c.today, c.locale)?.date ?? c.today;
  const pretty = flight.replace(/^([A-Z0-9]{2})(\d+)$/, "$1 $2");
  if (!c.flights?.status) {
    text(c, L(c, "Ahora no puedo consultar vuelos. Prob\xE1 m\xE1s tarde.", "I can't look up flights right now. Please try later."));
    return true;
  }
  const s = await c.flights.status(flight, date).catch(() => null);
  if (!s) {
    text(c, L(
      c,
      `No encontr\xE9 el vuelo *${pretty}* para el ${day(c, date)}. Revis\xE1 el n\xFAmero o decime el d\xEDa (ej. *${flight} ma\xF1ana*).`,
      `I couldn't find flight *${pretty}* on ${day(c, date)}. Check the number or tell me the day (e.g. *${flight} tomorrow*).`
    ));
    return true;
  }
  const names = (iata) => {
    const x = cityByIata(iata);
    return x ? `${cityName(x, lang(c))} (${x.iata})` : iata ?? "?";
  };
  const st = (c.locale === "en" ? STATUS_EN : STATUS_ES)[s.status] ?? s.status;
  const lines = [
    `\u2708\uFE0F *${pretty}*${s.airline ? ` \xB7 ${s.airline}` : ""}`,
    `${names(s.from)} \u2192 ${names(s.to)} \xB7 ${day(c, s.date)}`,
    `${ICON[s.status] ?? "\u26AA"} ${L(c, "Estado", "Status")}: *${st}*`,
    [
      s.scheduled && `${L(c, "Programado", "Scheduled")} ${s.scheduled}`,
      s.estimated && `${L(c, "Estimado", "Estimated")} ${s.estimated}`,
      s.landed && `${L(c, "Aterriz\xF3", "Landed")} ${s.landed}`
    ].filter(Boolean).join(" \xB7 "),
    [s.terminal && `Terminal ${s.terminal}`, s.belt && `${L(c, "Cinta", "Belt")} ${s.belt}`].filter(Boolean).join(" \xB7 ")
  ].filter(Boolean);
  text(c, lines.join("\n") + (s.simulated ? L(
    c,
    "\n\n_\u26A0\uFE0F Dato simulado (demo): ahora no hay datos en vivo de este vuelo._",
    "\n\n_\u26A0\uFE0F Simulated (demo): no live data for this flight right now._"
  ) : ""));
  return true;
}
function readTicketRequest(c) {
  const prev = c.draft.tk ?? {};
  const r = routeIn(c.text);
  const out = { ...prev };
  if (r.from) out.from = r.from.iata;
  if (r.to) out.to = r.to.iata;
  const d = parseDate(c.text, c.today, c.locale)?.date;
  if (d) out.date = d;
  const p = parseCount(c.text, "passengers");
  if (p) out.pax = Math.min(p, 9);
  const from = cityByIata(out.from), to = cityByIata(out.to);
  if (from && to) {
    if (["EZE", "AEP"].includes(from.iata)) out.from = buenosAiresFor(to).iata;
    if (["EZE", "AEP"].includes(to.iata)) out.to = buenosAiresFor(from).iata;
  }
  return out;
}
async function ticketNext(c) {
  const tk = c.draft.tk ??= {};
  if (!tk.to) {
    c.step = "tk_route";
    text(c, L(
      c,
      "\u2708\uFE0F *Pasajes (demo)* \u2014 \xBFA d\xF3nde quer\xE9s volar? (ej. *Madrid*, *de C\xF3rdoba a Buenos Aires*)",
      "\u2708\uFE0F *Flights (demo)* \u2014 Where do you want to fly? (e.g. *Madrid*, *from C\xF3rdoba to Buenos Aires*)"
    ));
    return true;
  }
  if (!tk.from) tk.from = buenosAiresFor(cityByIata(tk.to)).iata;
  if (tk.from === tk.to) {
    delete tk.to;
    return ticketNext(c);
  }
  if (!tk.date) {
    c.step = "tk_date";
    text(c, L(c, "\xBFQu\xE9 d\xEDa quer\xE9s viajar? (ej. *15/12*, *el viernes*)", "Which day do you want to fly? (e.g. *15/12*, *Friday*)"));
    return true;
  }
  if (tk.date < c.today) {
    delete tk.date;
    text(c, L(c, "Esa fecha ya pas\xF3.", "That date has passed."));
    return ticketNext(c);
  }
  const from = cityByIata(tk.from), to = cityByIata(tk.to);
  const offers = simulatedOffers(from, to, tk.date).slice(0, 8);
  tk.offers = offers;
  const pax = tk.pax ?? 1;
  c.step = "tk_pick";
  c.replies.push({
    type: "list",
    text: L(c, `\u2708\uFE0F Vuelos de *${cityName(from, "es")}* a *${cityName(to, "es")}* el ${day(c, tk.date)}`, `\u2708\uFE0F Flights from *${cityName(from, "en")}* to *${cityName(to, "en")}* on ${day(c, tk.date)}`) + L(c, ` \xB7 precio por persona${pax > 1 ? ` (${pax} pasajeros)` : ""}.`, ` \xB7 price per person${pax > 1 ? ` (${pax} passengers)` : ""}.`) + L(
      c,
      "\n\n_\u26A0\uFE0F DEMO: vuelos y precios simulados. No se cobra ni se emite un pasaje real._",
      "\n\n_\u26A0\uFE0F DEMO: simulated flights and prices. Nothing is charged and no real ticket is issued._"
    ),
    button: L(c, "Ver vuelos", "See flights"),
    rows: offers.map((o, i) => ({
      id: `tk:pick:${i}`,
      title: cut2(`${o.number} ${hhmm(o.departs, tzOf(from))}\u2192${hhmm(o.arrives, tzOf(to))}`, 24),
      description: cut2(`${o.airline} \xB7 ${formatMoney(o.priceMinor, o.currency, c.locale)} \xB7 ${c.locale === "en" ? o.bags === "equipaje de mano" ? "carry-on only" : "1 \xD7 23 kg bag" : o.bags}`, 72)
    }))
  });
  return true;
}
function pickOffer(c, i) {
  const tk = c.draft.tk;
  if (!tk.offers?.[i]) return false;
  tk.pick = i;
  c.step = "tk_name";
  const q = L(
    c,
    `\xBFNombre y apellido del pasajero${(tk.pax ?? 1) > 1 ? " principal" : ""}, como figura en el pasaporte o DNI?`,
    `The ${(tk.pax ?? 1) > 1 ? "lead " : ""}passenger's first and last name, as on the passport or ID?`
  );
  if (c.profileName) c.replies.push({ type: "buttons", text: q, buttons: [{ id: "tk:name:profile", title: cut2(c.profileName, 20) }] });
  else text(c, q);
  return true;
}
function ticketSummary(c) {
  const tk = c.draft.tk, o = tk.offers[tk.pick], pax = tk.pax ?? 1;
  const from = cityByIata(o.from), to = cityByIata(o.to);
  const dep = localParts(o.departs, tzOf(from)), arr = localParts(o.arrives, tzOf(to));
  c.step = "tk_confirm";
  c.replies.push({
    type: "buttons",
    text: [
      L(c, "\u{1F9FE} *Resumen del pasaje (DEMO)*", "\u{1F9FE} *Ticket summary (DEMO)*"),
      "",
      `\u2708\uFE0F ${o.number} \xB7 ${o.airline}`,
      `\u{1F6EB} ${cityName(from, lang(c))} (${from.iata}) \xB7 ${day(c, dep.date)} ${dep.time}`,
      `\u{1F6EC} ${cityName(to, lang(c))} (${to.iata}) \xB7 ${day(c, arr.date)} ${arr.time}`,
      `\u{1F464} ${tk.name}${pax > 1 ? ` + ${pax - 1}` : ""}`,
      `\u{1F9F3} ${c.locale === "en" ? o.bags === "equipaje de mano" ? "carry-on only" : "1 \xD7 23 kg bag" : o.bags}`,
      `\u{1F4B0} *${formatMoney(o.priceMinor * pax, o.currency, c.locale)}*${pax > 1 ? L(c, ` (${pax} pasajeros)`, ` (${pax} passengers)`) : ""}`,
      "",
      L(c, "_DEMO: no se cobra nada ni se emite un pasaje real._", "_DEMO: nothing is charged and no real ticket is issued._")
    ].join("\n"),
    buttons: [{ id: "tk:ok", title: L(c, "\u2705 Confirmar (demo)", "\u2705 Confirm (demo)") }, { id: "tk:no", title: L(c, "Cancelar", "Cancel") }]
  });
  return true;
}
async function ticketOrder(c) {
  const tk = c.draft.tk, o = tk.offers[tk.pick], pax = tk.pax ?? 1;
  const order2 = { phone: c.phone, name: tk.name, passengers: pax, offer: o, from: o.from, to: o.to, totalMinor: o.priceMinor * pax, currency: o.currency };
  const pnr = (await c.flights?.order?.(order2).catch(() => null))?.pnr ?? demoPnr(`${c.phone}-${o.id}`);
  tk.done = true;
  delete tk.offers;
  tk.offers = [o];
  tk.pick = 0;
  const from = cityByIata(o.from), to = cityByIata(o.to);
  text(c, L(
    c,
    `\u2705 *Reserva de prueba confirmada*
C\xF3digo: *${pnr}* \xB7 ${o.number} \xB7 ${day(c, localParts(o.departs, tzOf(from)).date)}

_DEMO: no es un pasaje real._`,
    `\u2705 *Test booking confirmed*
Code: *${pnr}* \xB7 ${o.number} \xB7 ${day(c, localParts(o.departs, tzOf(from)).date)}

_DEMO: this is not a real ticket._`
  ));
  const leaving = isOurAirport(c, from.iata), arriving = isOurAirport(c, to.iata);
  c.step = "done";
  if (leaving && arriving) {
    c.replies.push({
      type: "buttons",
      text: L(
        c,
        `\u{1F695} \xBFQuer\xE9s un traslado para ese vuelo? Te llevamos a ${cityName(from, "es")} o te esperamos al llegar a ${cityName(to, "es")}.`,
        `\u{1F695} Would you like a transfer for that flight? We take you to ${cityName(from, "en")} or pick you up at ${cityName(to, "en")}.`
      ),
      buttons: [
        { id: "tk:transfer:dep", title: cut2(L(c, `\u{1F695} A ${from.iata}`, `\u{1F695} To ${from.iata}`), 20) },
        { id: "tk:transfer:arr", title: cut2(L(c, `\u{1F695} Al llegar a ${to.iata}`, `\u{1F695} Arriving ${to.iata}`), 20) },
        { id: "tk:skip", title: L(c, "No, gracias", "No, thanks") }
      ]
    });
  } else if (leaving || arriving) {
    const ap = leaving ? from : to;
    c.replies.push({
      type: "buttons",
      text: leaving ? L(c, `\u{1F695} \xBFTe llevamos a ${cityName(ap, "es")} para ese vuelo? Ya cargo el vuelo y el d\xEDa.`, `\u{1F695} Shall we take you to ${cityName(ap, "en")} for that flight? I'll fill in the flight and day.`) : L(c, `\u{1F695} \xBFTe esperamos al llegar a ${cityName(ap, "es")}? Ya cargo el vuelo, el d\xEDa y la hora.`, `\u{1F695} Shall we pick you up when you land at ${cityName(ap, "en")}? I'll fill in the flight, day and time.`),
      buttons: [{ id: leaving ? "tk:transfer:dep" : "tk:transfer:arr", title: L(c, "\u{1F695} S\xED, el traslado", "\u{1F695} Yes, transfer") }, { id: "tk:skip", title: L(c, "No, gracias", "No, thanks") }]
    });
  }
  return true;
}
async function transferFromTicket(c, leaving) {
  const o = c.draft.tk.offers[0], pax = c.draft.tk.pax;
  const from = cityByIata(o.from), to = cityByIata(o.to);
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

// supabase/functions/_shared/whatsapp/engine.ts
var LANDED_RE = /^(ya\s+)?(aterrice|aterrizamos|aterrizo el (vuelo|avion)|llegue|llegamos)\b|^((i|we)\s*(have|'ve|ve)?\s*)?(just\s+)?landed\b/;
var POINT_RE = /\b(?:punto|point)\s+([a-z0-9]{6,24})\b/i;
var FIELD_ORDER = ["direction", "airport", "zoneCode", "placeText", "dropoffText", "date", "time", "flight", "passengers", "largeBags", "carryOn"];
var CITY_ORDER = ["direction", "placeText", "dropoffText", "date", "time", "passengers", "largeBags", "carryOn"];
var QUOTE_FIELDS = ["direction", "airport", "zoneCode", "placeText", "dropoffText", "lat", "lng", "date", "time", "flight", "passengers", "largeBags", "carryOn", "vehicleClass"];
function typedPayment(text2, allowed) {
  const p = strip(text2);
  const num = /^\s*([1-3])\s*$/.exec(p);
  if (num) return allowed[+num[1] - 1] ?? null;
  const want = /(online|on line|link|mercado ?pago|\bmp\b|internet|web|transfer|prepa)/.test(p) ? "prepaid" : /(efectivo|cash|plata|pesos|dolares|dollars)/.test(p) ? "pay_on_pickup_cash" : /(tarjeta|card|debito|credito|posnet)/.test(p) ? "pay_on_pickup_card" : null;
  if (want && allowed.includes(want)) return want;
  if (want === "pay_on_pickup_card" && allowed.includes("prepaid")) return "prepaid";
  return null;
}
var YES = /^(si|sí|s|yes|y|ok|okay|dale|confirmo|confirmar|confirm|listo|perfecto|correcto|de una)[!. ]*$/;
async function handleMessage(conv, msg, deps2) {
  const ctx = new Turn(conv, msg, deps2);
  try {
    if (conv.kind === "driver") await ctx.driver();
    else await ctx.passenger();
  } catch (e) {
    console.error(JSON.stringify({ level: "error", where: "wa-engine", conv: conv.id, error: String(e?.message ?? e).slice(0, 300) }));
    ctx.replies = [{ type: "text", text: say(ctx.locale, "error") }];
  }
  return { replies: ctx.replies, step: ctx.step, draft: ctx.draft, locale: ctx.locale, needsStaff: ctx.needsStaff, bookingId: ctx.bookingId };
}
var Turn = class {
  constructor(conv, msg, deps2) {
    this.conv = conv;
    this.msg = msg;
    this.deps = deps2;
    this.step = conv.step;
    this.draft = { ...conv.draft };
    this.locale = conv.locale;
    this.today = utcToLocalDate(deps2.now, deps2.cfg.timezone);
    this.text = msg.type === "text" ? (msg.text ?? "").trim() : "";
    this.id = msg.type === "reply" ? msg.replyId ?? "" : "";
  }
  replies = [];
  step;
  draft;
  locale;
  needsStaff;
  bookingId;
  today;
  text;
  id;
  t(key, vars = {}) {
    return say(this.locale, key, vars);
  }
  textOut(text2) {
    this.replies.push({ type: "text", text: text2 });
  }
  get phone() {
    return `+${this.conv.waId}`;
  }
  // ------------------------------------------------------------------------------- drivers
  async driver() {
    const m = /^offer:([0-9a-f-]{36}):(a|d)$/.exec(this.id);
    const app = `${this.deps.publicAppUrl.replace(/\/$/, "")}/chofer`;
    if (m && this.conv.driverId && this.deps.driverRespond) {
      try {
        const r = await this.deps.driverRespond(this.conv.driverId, m[1], m[2] === "a");
        if (r.outcome === "accepted") {
          this.replies.push({
            type: "cta",
            text: this.t("offerAccepted", { ref: r.reference ?? "" }),
            button: this.locale === "en" ? "Open the app" : "Abrir la app",
            url: app
          });
          return;
        }
        this.textOut(r.outcome === "declined" ? this.t("offerDeclined") : r.outcome === "expired" ? this.t("offerExpired") : this.t("offerTaken"));
      } catch (e) {
        this.textOut(this.t("offerError", { reason: e instanceof ApiError ? e.code : "error" }));
      }
      return;
    }
    this.textOut(this.t("driverHello", { name: this.conv.profileName ?? "", url: app }));
  }
  // ------------------------------------------------------------------------------- passengers
  async passenger() {
    const plain = strip(this.text);
    if (/^(en|english|ingles)$/.test(plain) || this.id === "lang:en") {
      this.locale = "en";
      return this.resume();
    }
    if (/^(es|espanol|castellano)$/.test(plain) || this.id === "lang:es") {
      this.locale = "es-AR";
      return this.resume();
    }
    const am = /^arr:([0-9a-f-]{36}):(immigration|baggage|outside)$/.exec(this.id);
    if (am && this.deps.arrival) return this.arrival(am[1], am[2], null);
    if (this.step === "arrival_door" && this.text && this.draft.arrivalBooking && this.deps.arrival && !wantsStaff(this.text)) {
      const unknown = /^(no s[eé]|nose|no lo s[eé]|ni idea|don'?t know|dont know|no idea|skip)\.?$/i.test(this.text.trim());
      return this.arrival(this.draft.arrivalBooking, "outside", unknown ? null : this.text.trim().slice(0, 40));
    }
    if (!this.id && this.deps.currentTrip) {
      const inBooking = !["menu", "done", "handoff", "rate_comment", "arrival_door"].includes(this.step);
      const pm = POINT_RE.exec(this.text);
      if (pm && this.deps.atPoint) return this.atPoint(pm[1].toLowerCase());
      const landed = !!this.text && LANDED_RE.test(strip(this.text));
      const pin = this.msg.type === "location" && this.msg.location && !inBooking;
      if (landed || pin) {
        const trip = await this.deps.currentTrip(this.phone).catch(() => null);
        if (trip && pin && this.deps.passengerPin) return this.pin(trip);
        if (trip && landed && trip.direction === "from_airport" && this.deps.arrival) return this.landed(trip);
        if (landed && !trip) {
          this.textOut(this.t("noCurrentTrip"));
          return;
        }
      }
    }
    if (!this.id && this.step === "done" && this.draft.retSeed && /\b(vuelta|regreso|volver|return|way back|go back)\b/.test(strip(this.text))) {
      return this.startReturn(this.draft.retSeed.ref);
    }
    const rm = /^rate:([0-9a-f-]{36}):([1-5])$/.exec(this.id);
    if (rm && this.deps.rate) return this.rate(rm[1], +rm[2], null);
    if (this.step === "rate_comment" && this.text && this.draft.rateBooking && this.deps.rate && !wantsStaff(this.text)) {
      return this.rate(this.draft.rateBooking, this.draft.rateScore ?? 1, this.text);
    }
    const cm = /^bk:(cancel|cancelok|keep):([A-Z0-9-]{4,20})$/.exec(this.id);
    if (cm && this.deps.cancelBooking) return this.selfCancel(cm[2], cm[1]);
    const chg = /^bk:change:([A-Z0-9-]{4,20})$/.exec(this.id);
    if (chg && this.canAmend()) return this.startAmend(chg[1], null);
    if (this.id === "amend:keep") return this.endAmend(true);
    if (this.id === "menu:staff" || this.id === "review:staff" || this.text && wantsStaff(this.text)) return this.handoff("staffOn");
    if (!this.id && this.text && wantsCancel(this.text) && this.step === "done" && this.draft.lastRef && this.deps.cancelBooking) {
      return this.selfCancel(this.draft.lastRef, "cancel");
    }
    if (this.draft.amendRef && ["amend", "review", "change"].includes(this.step) && (this.id === "change:cancel" || this.text && wantsCancel(this.text))) return this.endAmend(true);
    if (this.id === "change:cancel" || this.text && wantsCancel(this.text)) {
      this.resetDraft();
      this.textOut(this.t("cancelled"));
      return this.menu(false);
    }
    if (this.msg.type === "text" || this.msg.type === "reply") {
      const turn = this;
      const fc = {
        get step() {
          return turn.step;
        },
        set step(v) {
          turn.step = v;
        },
        get draft() {
          return turn.draft;
        },
        get locale() {
          return turn.locale;
        },
        set locale(v) {
          turn.locale = v;
        },
        replies: this.replies,
        text: this.text,
        id: this.id,
        today: this.today,
        cfg: this.deps.cfg,
        flights: this.deps.flights ?? void 0,
        profileName: this.conv.profileName,
        phone: this.phone,
        next: () => turn.next(),
        resetDraft: () => turn.resetDraft()
      };
      if (await flightChat(fc)) return;
    }
    if (this.id === "menu:check" || this.text && wantsStatus(this.text) && ["menu", "done", "handoff"].includes(this.step) && !(this.canAmend() && AMEND_WORDS.test(strip(this.text)))) return this.listBookings();
    if (this.step === "handoff" && !this.id.startsWith("menu:") && !wantsMenu(this.text)) {
      if (!this.draft.staffNotified) {
        this.draft.staffNotified = true;
        this.textOut(this.t("staffWait"));
      }
      return;
    }
    if (this.id === "menu:book") {
      this.resetDraft();
      this.step = "direction";
      return this.next();
    }
    if (!this.id && ["menu", "done"].includes(this.step)) {
      if (/^\s*1\s*$/.test(this.text)) {
        this.resetDraft();
        this.step = "direction";
        return this.next();
      }
      if (/^\s*2\s*$/.test(this.text)) return this.listBookings();
      if (/^\s*3\s*$/.test(this.text)) return this.handoff("staffOn");
    }
    if (this.msg.type === "flow") return this.applyDateTimeForm();
    if (this.id) return this.applyReply();
    if (this.msg.type === "location" && this.msg.location) return this.applyLocation();
    if (this.msg.type === "other") {
      this.textOut(this.t("unsupported"));
      return;
    }
    if (this.msg.type === "audio") {
      this.textOut(this.t("voiceFailed"));
      return;
    }
    if (this.deps.assistant && !["menu", "done", "handoff", "review"].includes(this.step) && looksLikeQuestion(this.text) && !hasTripDetails(extractAll(this.text, this.deps.cfg.zones, this.today, this.locale))) {
      const a = await this.askAssistant(this.step);
      if (a === "staff") return;
      if (a === "handled") return this.next();
    }
    let wantsNewTrip = false;
    if (this.deps.assistant && ["menu", "done"].includes(this.step) && !wantsMenu(this.text) && this.text.trim().length >= 3) {
      const r = await this.askAssistant("none");
      if (r === "handled" || r === "staff") return;
      wantsNewTrip = r === "book";
    }
    const extracted = await this.understand();
    if (extracted.language && (["menu", "done"].includes(this.step) && !this.hasAnyField() || this.text.split(/\s+/).filter(Boolean).length >= 6)) this.locale = extracted.language;
    if (this.step === "amend") return this.amendWith(extracted);
    if (["menu", "done"].includes(this.step) && this.canAmend() && !wantsNewTrip && looksLikeAmend(this.text, extracted, !!this.draft.lastRef)) {
      return this.startAmend(null, extracted);
    }
    if (!["name", "payment"].includes(this.step) && !this.draft.amendRef) {
      const now = routeKeyOf(extracted), before = routeKeyOf(this.draft);
      const d0 = this.draft;
      const clashes = !!now && !before && (!!d0.direction && d0.direction !== extracted.direction || !!d0.placeText && !!extracted.placeText && strip(d0.placeText) !== strip(extracted.placeText));
      if (clashes) {
        this.resetDraft();
        this.step = "direction";
      }
      if (now && now === before) {
        this.clearQuote();
        if (this.draft.lat == null || this.draft.geoLabel !== this.draft.placeText) {
          delete this.draft.geoLabel;
          delete this.draft.lat;
          delete this.draft.lng;
        }
        if (this.draft.dropLat == null || this.draft.dropGeoLabel !== this.draft.dropoffText) {
          delete this.draft.dropGeoLabel;
          delete this.draft.dropLat;
          delete this.draft.dropLng;
        }
        delete this.draft.geoAsked;
        delete this.draft.dropGeoAsked;
      }
      if (now && before && now !== before) {
        if (EDIT_WORDS.test(strip(this.text))) {
          this.draft.pendingRoute = extracted;
          this.step = "change";
          this.replies.push({
            type: "buttons",
            text: this.t("newOrEdit"),
            buttons: [{ id: "trip:new", title: this.t("btnNewTrip") }, { id: "trip:edit", title: this.t("btnEditTrip") }]
          });
          return;
        }
        this.resetDraft();
        this.step = "direction";
      }
    }
    if (!["menu", "done", "review", "name", "payment"].includes(this.step) && wantsBooking(this.text) && (extracted.direction || extracted.airport) && (extracted.placeText || extracted.zoneCode || extracted.date || extracted.time)) {
      this.resetDraft();
      this.step = "direction";
    }
    if (this.step === "flight" && !this.id && noFlight(this.text) && !parseFlight(this.text, true) && !extracted.flight) {
      this.draft.flightPending = true;
      this.textOut(this.t("noFlightOk", { time: this.draft.time ?? "" }));
      return this.next();
    }
    const stepBefore = this.step;
    const captured = this.applyStepText(extracted);
    if (!this.id && !extracted.flight && !this.draft.flight && saysNoFlightNumber(this.text)) this.draft.flightPending = true;
    if (stepBefore === "name" && captured) return this.confirm();
    if (stepBefore === "payment") {
      if (!captured && !YES.test(plain)) this.textOut(this.t("payHint"));
      return this.confirm();
    }
    const changed = this.merge(extracted);
    if (["menu", "done", "handoff"].includes(this.step) && !changed && !captured) {
      if (wantsNewTrip || this.step !== "handoff" && wantsBooking(this.text)) {
        this.resetDraft();
        this.step = "direction";
        return this.next();
      }
      if (this.step === "done" && this.draft.lastRef && !wantsMenu(this.text)) return this.menu(false);
      return this.menu(true);
    }
    if (this.step === "review" && YES.test(plain)) return this.confirm();
    if (["menu", "done", "handoff"].includes(this.step)) this.step = "direction";
    return this.next();
  }
  /** Ask the AI assistant. Returns false when it couldn't help (the classic menu takes over). */
  async askAssistant(awaiting) {
    const memory = this.deps.customerContext ? await this.deps.customerContext(this.phone).catch(() => null) : null;
    const r = await this.deps.assistant.reply({
      text: this.text,
      locale: this.locale,
      awaiting,
      facts: operatorFacts(this.deps.cfg, this.deps.now),
      customer: customerFacts(memory, this.deps.cfg, this.locale)
    });
    if (!r) return "none";
    if (r.language && ["menu", "done"].includes(this.step)) this.locale = r.language === "en" ? "en" : "es-AR";
    if (r.action === "staff") {
      this.handoff("staffOn");
      return "staff";
    }
    if (awaiting !== "none") {
      if (!r.reply) return "none";
      this.textOut(r.reply);
      return "handled";
    }
    switch (r.action) {
      case "answer":
        this.textOut(r.reply);
        if (this.step === "menu") this.step = "done";
        return "handled";
      case "bookings":
        if (r.reply) this.textOut(r.reply);
        await this.listBookings();
        return "handled";
      case "cancel":
        if (r.reference && this.deps.cancelBooking) {
          if (r.reply) this.textOut(r.reply);
          await this.selfCancel(r.reference, "cancel");
          return "handled";
        }
        if (r.reply) {
          this.textOut(r.reply);
          return "handled";
        }
        return "none";
      case "change":
        if (this.canAmend()) {
          if (r.reply) this.textOut(r.reply);
          await this.startAmend(r.reference ?? null, await this.understand());
          return "handled";
        }
        if (r.reply) this.textOut(r.reply);
        this.handoff("staffOn");
        return "handled";
      case "book":
        if (r.reply && !r.reply.includes("?") && r.reply.length <= 160) this.textOut(r.reply);
        return "book";
    }
    return "none";
  }
  hasAnyField() {
    return FIELD_ORDER.some((f) => this.draft[f] !== void 0);
  }
  resetDraft() {
    this.draft = { name: this.draft.name, lastRef: this.draft.lastRef, lastUrl: this.draft.lastUrl };
  }
  /** A "city" trip that turns out to start or end at one of our airports becomes an airport trip. */
  cityToAirport(direction, airport) {
    const d = this.draft;
    d.direction = direction;
    d.airport = airport;
    delete d.dropoffText;
    delete d.dropGeoLabel;
    delete d.dropLat;
    delete d.dropLng;
    delete d.dropArea;
    delete d.dropTyped;
    if (direction === "from_airport") {
      delete d.placeText;
      delete d.geoLabel;
      delete d.lat;
      delete d.lng;
      delete d.zoneCode;
      delete d.placeArea;
    }
    delete d.zoneLooked;
    this.clearQuote();
    return true;
  }
  clearQuote() {
    delete this.draft.quoteId;
    delete this.draft.quoteExpiresAt;
    delete this.draft.options;
  }
  /** Re-ask the current question in the new language, or show the menu. */
  async resume() {
    if (["menu", "done", "handoff"].includes(this.step) || !this.hasAnyField()) return this.menu(true);
    return this.next();
  }
  menu(withWelcome) {
    this.step = "menu";
    const name = this.conv.profileName ? ` ${this.conv.profileName.split(/\s+/)[0]}` : "";
    this.replies.push({
      type: "buttons",
      text: withWelcome ? this.t("welcome", { name, airports: airportsSentence(this.deps.cfg, this.locale === "en" ? "en" : "es") }) : this.t("menuShort"),
      footer: this.t("langHint"),
      buttons: [
        { id: "menu:book", title: this.t("menuBook") },
        { id: "menu:check", title: this.t("menuCheck") },
        { id: "menu:staff", title: this.t("menuStaff") }
      ]
    });
  }
  handoff(key, vars = {}) {
    this.step = "handoff";
    this.needsStaff = true;
    this.draft.staffNotified = true;
    this.textOut(this.t(key, vars));
  }
  statusUrl(reference, token) {
    return `${this.deps.publicAppUrl.replace(/\/$/, "")}/reserva/${reference}?t=${token}`;
  }
  async listBookings() {
    const list = await this.deps.bookingsForPhone(this.phone);
    if (!list.length) {
      this.textOut(this.t("noBookings"));
      return this.menu(false);
    }
    const lines = await Promise.all(list.map(async (b) => {
      const token = await deriveStatusToken(this.deps.statusTokenSecret, this.deps.cfg.operatorId, b.idempotencyKey);
      return this.t("bookingLine", {
        ref: b.reference,
        when: this.when(b.pickupAt),
        route: b.direction === "from_airport" ? `${b.airport} \u2192 ${b.zone ?? ""}` : `${b.zone ?? ""} \u2192 ${b.airport}`,
        state: this.t(`state_${b.state}`) || b.state,
        url: this.statusUrl(b.reference, token)
      });
    }));
    this.textOut(`${this.t("bookingsHeader")}

${lines.join("\n\n")}`);
    const open = list.filter((b) => !["cancelled", "closed"].includes(b.state)).slice(0, 3);
    if (this.deps.cancelBooking && open.length) {
      this.replies.push({
        type: "buttons",
        text: this.t("menuShort"),
        buttons: open.map((b) => ({ id: `bk:cancel:${b.reference}`, title: this.t("btnCancelRef", { ref: b.reference }) }))
      });
    }
    if (this.step !== "handoff") this.step = "done";
  }
  money(minor, currency) {
    return currency ? formatMoney(minor, currency, this.locale) : String(minor);
  }
  async selfCancel(reference, action) {
    this.step = "done";
    if (action === "keep") {
      this.textOut(this.t("cancelKept"));
      return;
    }
    try {
      const t = await this.deps.cancelBooking(this.phone, reference, action === "cancelok");
      if (!t.allowed && !t.cancelled) {
        this.textOut(this.t("cancelRefused", { ref: reference, why: this.t(`why_${t.reason}`) || String(t.reason) }));
        return;
      }
      if (t.cancelled) {
        this.textOut(t.refundMinor > 0 ? this.t("cancelDoneRefund", { ref: reference, amount: this.money(t.refundMinor, t.currency) }) : this.t("cancelDone", { ref: reference }));
        return;
      }
      const hours = t.freeUntilHoursBefore;
      const refund = t.paidMinor <= 0 ? t.refundPercent === 100 || t.paymentMode !== "prepaid" ? this.t("cancelFree") : this.t("cancelNoRefund", { hours }) : t.refundMinor <= 0 ? this.t("cancelNoRefund", { hours }) : t.refundPercent === 100 ? this.t("cancelRefundFull", { amount: this.money(t.refundMinor, t.currency) }) : this.t("cancelRefundPart", { hours, pct: t.refundPercent, amount: this.money(t.refundMinor, t.currency) });
      this.replies.push({
        type: "buttons",
        text: this.t("cancelAsk", { ref: reference, when: this.when(t.pickupAt), refund }),
        buttons: [{ id: `bk:cancelok:${reference}`, title: this.t("btnCancelYes") }, { id: `bk:keep:${reference}`, title: this.t("btnCancelNo") }]
      });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "error";
      this.textOut(this.t("cancelRefused", { ref: reference, why: this.t(`why_${code}`) || code }));
    }
  }
  async landed(trip) {
    const driver = trip.driverName ?? (this.locale === "en" ? "your driver" : "tu chofer");
    try {
      await this.deps.arrival(this.phone, trip.bookingId, "landed", null);
      this.replies.push({
        type: "buttons",
        text: this.t("landedThanks", { driver, ref: trip.reference }),
        buttons: ["immigration", "baggage", "outside"].map((st) => ({ id: `arr:${trip.bookingId}:${st}`, title: this.t(`arr_${st}`) }))
      });
      this.step = "done";
    } catch (e) {
      this.textOut(this.t("arrError", { reason: e instanceof ApiError ? e.code : "error" }));
    }
  }
  async pin(trip) {
    const { lat, lng, name, address } = this.msg.location;
    const place = [name, address].filter(Boolean).join(", ").slice(0, 160) || null;
    try {
      const r = await this.deps.passengerPin(this.phone, trip.bookingId, lat, lng, place);
      this.textOut(this.t(r.driverTold ? "pinSent" : "pinSaved", { driver: trip.driverName ?? (this.locale === "en" ? "your driver" : "tu chofer"), ref: trip.reference }));
      this.step = "done";
    } catch (e) {
      this.textOut(this.t("arrError", { reason: e instanceof ApiError ? e.code : "error" }));
    }
  }
  async atPoint(code) {
    try {
      const r = await this.deps.atPoint(this.phone, code);
      this.textOut(this.t(r.driverTold ? "pointSent" : "pointSaved", { place: r.place ?? "" }));
      this.step = "done";
    } catch (e) {
      const c = e instanceof ApiError ? e.code : "error";
      this.textOut(c === "no_current_trip" ? this.t("noCurrentTrip") : c === "point_not_found" ? this.t("pointUnknown") : this.t("arrError", { reason: c }));
    }
  }
  async arrival(bookingId, status3, door) {
    const driver = this.locale === "en" ? "your driver" : "tu chofer";
    try {
      await this.deps.arrival(this.phone, bookingId, status3, door);
      if (door) {
        this.textOut(this.t("arrDoorThanks", { door }));
        this.step = "done";
        delete this.draft.arrivalBooking;
        return;
      }
      if (this.step === "arrival_door") {
        this.textOut(this.t("arrThanks_outside", { driver }));
        this.step = "done";
        delete this.draft.arrivalBooking;
        return;
      }
      this.textOut(this.t(`arrThanks_${status3}`, { driver }));
      if (status3 === "outside") {
        this.textOut(this.t("arrAskDoor"));
        this.step = "arrival_door";
        this.draft.arrivalBooking = bookingId;
      }
    } catch (e) {
      this.textOut(this.t("arrError", { reason: e instanceof ApiError ? e.code : "error" }));
      this.step = "done";
      delete this.draft.arrivalBooking;
    }
  }
  async rate(bookingId, score, comment) {
    try {
      await this.deps.rate(this.phone, bookingId, score, comment);
      if (comment) {
        this.textOut(this.t("rateCommentThanks"));
        this.step = "done";
        delete this.draft.rateBooking;
        delete this.draft.rateScore;
      } else if (score <= 2) {
        this.textOut(this.t("rateAskComment"));
        this.step = "rate_comment";
        this.draft.rateBooking = bookingId;
        this.draft.rateScore = score;
      } else {
        this.textOut(this.t("rateThanks"));
        this.step = "done";
      }
    } catch (e) {
      this.textOut(this.t("rateError", { reason: e instanceof ApiError ? e.code : "error" }));
      this.step = "done";
      delete this.draft.rateBooking;
    }
  }
  // ------------------------------------------------------------------------------- understanding
  async understand() {
    const cfg = this.deps.cfg;
    const e = extractAll(this.text, cfg.zones, this.today, this.locale, cfg.airports);
    const words = this.text.split(/\s+/).filter(Boolean).length;
    const useAi = this.deps.ai && words >= 4 && this.step !== "name" && (words >= 8 || !["address", "time"].includes(this.step)) && !(this.step === "flight" && parseFlight(this.text, true));
    if (!useAi) return e;
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: cfg.timezone, weekday: "long" }).format(this.deps.now);
    const ai = await this.deps.ai.extract(this.text, {
      today: this.today,
      weekday,
      locale: this.locale,
      awaiting: this.step,
      zones: cfg.zones.filter((z) => z.active).map((z) => ({ code: z.code, name: z.name, city: cityOfZone(z) })),
      airports: offeredAirports(cfg).map((a) => ({ code: a.iata, name: a.name, city: cityOfAirport(a) }))
    });
    if (!ai) return e;
    if (!e.direction && (ai.direction === "from_airport" || ai.direction === "to_airport")) e.direction = ai.direction;
    if (!e.airport && ai.airport && offeredAirports(cfg).some((a) => a.iata === String(ai.airport).toUpperCase())) e.airport = String(ai.airport).toUpperCase();
    if (!e.zoneCode && ai.zone && cfg.zones.some((z) => z.active && z.code === ai.zone)) e.zoneCode = ai.zone;
    const grounded = (v, quote) => {
      const val = typeof v === "string" ? v.trim() : "", q = typeof quote === "string" && quote.trim() ? quote.trim() : val;
      if (val.length < 3 || q.length < 3 || !strip(this.text).includes(strip(q))) return "";
      const nums = (x) => (x.match(/\d+/g) ?? []).join(",");
      return nums(val) === nums(q) ? val : "";
    };
    const aiAddr = grounded(ai.address, ai.address_quote);
    if (aiAddr.length >= 3 && (!e.placeText || aiAddr.length > e.placeText.length && strip(aiAddr).includes(strip(e.placeText)))) e.placeText = aiAddr.slice(0, 200);
    if (!e.date && !e.dateOptions && ai.date && mentionsDay(this.text) && parseDate(String(ai.date), this.today, "es-AR")?.date) e.date = parseDate(String(ai.date), this.today, "es-AR").date;
    if (!e.time && ai.time) {
      const tm = parseTime(String(ai.time));
      if (tm) e.time = tm;
    }
    if (!e.flight && ai.flight) {
      const f = parseFlight(String(ai.flight));
      if (f) e.flight = f;
    }
    const n = (v, max) => Number.isInteger(v) && v >= 0 && v <= max ? v : void 0;
    if (e.passengers === void 0 && n(ai.passengers, 60)) e.passengers = n(ai.passengers, 60);
    if (e.largeBags === void 0 && n(ai.large_bags, 60) !== void 0) e.largeBags = n(ai.large_bags, 60);
    if (e.carryOn === void 0 && n(ai.carry_on, 60) !== void 0) e.carryOn = n(ai.carry_on, 60);
    if (!e.language && (ai.language === "en" || ai.language === "es")) e.language = ai.language === "en" ? "en" : "es-AR";
    if (ai.wants_staff === true) e.wantsStaff = true;
    const aiDrop = grounded(ai.dropoff, ai.dropoff_quote);
    if (!e.direction && !e.airport && ai.direction === "city" && aiAddr && aiDrop) {
      e.direction = "city";
      e.placeText = aiAddr.slice(0, 200);
      e.dropoffText = aiDrop.slice(0, 200);
      delete e.zoneCode;
    } else if (!e.dropoffText && aiDrop && (e.direction ?? "") === "city") e.dropoffText = aiDrop.slice(0, 200);
    if (!e.asap && ai.asap === true && !e.time) e.asap = true;
    if (!e.wheelchair && ai.wheelchair === true) e.wheelchair = {
      ...typeof ai.wheelchair_folding === "boolean" ? { folding: ai.wheelchair_folding } : {},
      ...typeof ai.wheelchair_transfer === "boolean" ? { transfer: ai.wheelchair_transfer } : {}
    };
    if (!e.childSeat && ai.child_seat === true) e.childSeat = true;
    if (e.vehicles === void 0 && n(ai.vehicles, 6) && ai.vehicles >= 2) e.vehicles = ai.vehicles;
    if (!e.split && Array.isArray(ai.split) && ai.split.length >= 2 && ai.split.every((x) => n(x, 20) && x >= 1)) e.split = ai.split;
    return e;
  }
  /** Text that answers exactly the question being asked (a bare number, an address, a name…). */
  applyStepText(e) {
    const t = this.text;
    switch (this.step) {
      case "address":
        if (this.draft.direction === "city" && e.airport && !e.placeText && offeredAirports(this.deps.cfg).some((a) => a.iata === e.airport)) {
          return this.cityToAirport("from_airport", e.airport);
        }
        if (this.draft.placeArea && t.length >= 3 && !hasTripDetails({ ...e, placeText: void 0, zoneCode: void 0 })) {
          const area = this.draft.placeArea;
          delete this.draft.placeArea;
          this.draft.placeText = (strip(t).includes(strip(area)) ? t : `${t}, ${area}`).slice(0, 200);
          delete this.draft.geoLabel;
          delete this.draft.lat;
          delete this.draft.lng;
          this.clearQuote();
          return true;
        }
        if (e.placeText && hasTripDetails({ ...e, placeText: void 0 })) {
          this.draft.placeText = e.placeText;
          this.clearQuote();
          return true;
        }
        const onlyArea = !!e.zoneCode && !hasTripDetails({ ...e, zoneCode: void 0, placeText: void 0 });
        if (!e.placeText && onlyArea && /\d/.test(t) && t.length >= 5) {
          this.draft.placeText = t.slice(0, 200);
          this.clearQuote();
          return true;
        }
        if (hasTripDetails(e) && !e.placeText) return false;
        if (t.length >= 3) {
          this.draft.placeText = t.slice(0, 200);
          this.clearQuote();
          return true;
        }
        return false;
      case "pick": {
        if (t.length < 3 || hasTripDetails({ ...e, placeText: void 0, dropoffText: void 0, zoneCode: void 0 })) return false;
        const side = this.draft.choiceSide;
        delete this.draft.choices;
        delete this.draft.choiceSide;
        this.clearQuote();
        if (side === "dropoff") {
          this.draft.dropoffText = t.slice(0, 200);
          this.draft.dropGeoAsked = true;
          delete this.draft.dropLat;
          delete this.draft.dropLng;
          delete this.draft.dropGeoLabel;
        } else {
          this.draft.placeText = t.slice(0, 200);
          this.draft.geoAsked = true;
          delete this.draft.lat;
          delete this.draft.lng;
          delete this.draft.geoLabel;
        }
        return true;
      }
      case "dropoff":
        if (this.draft.direction === "city" && e.airport && !e.dropoffText && offeredAirports(this.deps.cfg).some((a) => a.iata === e.airport)) {
          return this.cityToAirport("to_airport", e.airport);
        }
        if (this.draft.dropArea && t.length >= 3 && !hasTripDetails({ ...e, placeText: void 0, zoneCode: void 0 })) {
          const area = this.draft.dropArea;
          delete this.draft.dropArea;
          this.draft.dropoffText = (strip(t).includes(strip(area)) ? t : `${t}, ${area}`).slice(0, 200);
          delete this.draft.dropGeoLabel;
          delete this.draft.dropLat;
          delete this.draft.dropLng;
          this.clearQuote();
          return true;
        }
        if (e.dropoffText) {
          this.draft.dropoffText = e.dropoffText;
          delete this.draft.dropGeoLabel;
          delete this.draft.dropLat;
          delete this.draft.dropLng;
          this.clearQuote();
          return true;
        }
        if (e.placeText && hasTripDetails({ ...e, placeText: void 0, zoneCode: void 0 })) {
          this.draft.dropoffText = e.placeText;
          this.clearQuote();
          return true;
        }
        if (t.length >= 3 && !hasTripDetails({ ...e, placeText: void 0, zoneCode: void 0 })) {
          this.draft.dropoffText = t.slice(0, 200);
          delete this.draft.dropGeoLabel;
          delete this.draft.dropLat;
          delete this.draft.dropLng;
          this.clearQuote();
          return true;
        }
        return false;
      case "name":
        if (t.length >= 2) {
          this.draft.name = t.slice(0, 120);
          return true;
        }
        return false;
      case "payment": {
        const m = typedPayment(t, this.deps.cfg.policy.config.allowed_payment_modes);
        if (m) {
          this.draft.paymentMode = m;
          return true;
        }
        return false;
      }
      case "passengers":
      case "bags":
      case "carry": {
        const num = /^\s*(\d{1,2})\s*$/.exec(t);
        const key = this.step === "passengers" ? "passengers" : this.step === "bags" ? "largeBags" : "carryOn";
        const v = num ? +num[1] : parseCount(t, this.step === "passengers" ? "passengers" : this.step === "bags" ? "large" : "carry");
        if (v !== null && (this.step !== "passengers" || v >= 1)) {
          this.draft[key] = v;
          this.clearQuote();
          return true;
        }
        return false;
      }
      case "time": {
        const tm = parseTime(t);
        if (tm) {
          this.draft.time = tm;
          this.clearQuote();
          return true;
        }
        if (!e.date && !e.flight) this.textOut(this.t("badTime"));
        return false;
      }
      case "flight": {
        const f = parseFlight(t, true) ?? e.flight ?? null;
        if (f) {
          this.draft.flight = f;
          this.clearQuote();
          return true;
        }
        const other = e.direction || e.airport || e.zoneCode || e.placeText || e.date || e.time || e.passengers !== void 0 || e.largeBags !== void 0 || e.carryOn !== void 0 || e.wantsStaff;
        if (!other) this.textOut(this.t("badFlight"));
        return false;
      }
      case "date":
      case "date_pick": {
        if (!e.date && !e.dateOptions) {
          this.textOut(this.t("badDate"));
        }
        return false;
      }
      default:
        return false;
    }
  }
  /** Merge extracted details; the passenger's latest statement wins. Returns true if anything changed. */
  merge(e) {
    let changed = false;
    const set = (k, v) => {
      if (v === void 0 || this.draft[k] === v) return;
      this.draft[k] = v;
      changed = true;
      if (QUOTE_FIELDS.includes(k)) this.clearQuote();
    };
    set("direction", e.direction);
    set("airport", e.airport);
    const city = (e.direction ?? this.draft.direction) === "city";
    if (!city && e.zoneCode && e.zoneCode !== this.draft.zoneCode) {
      delete this.draft.lat;
      delete this.draft.lng;
    }
    if (!city) set("zoneCode", e.zoneCode);
    if (e.placeText && this.step !== "address" && this.step !== "dropoff") set("placeText", e.placeText);
    if (e.dropoffText && this.step !== "dropoff" && e.dropoffText !== this.draft.dropoffText) {
      set("dropoffText", e.dropoffText);
      delete this.draft.dropGeoLabel;
      delete this.draft.dropLat;
      delete this.draft.dropLng;
    }
    if (e.direction === "city") {
      delete this.draft.airport;
      delete this.draft.flight;
      delete this.draft.zoneCode;
    }
    if (e.dateOptions) {
      this.draft.dateOptions = e.dateOptions;
      changed = true;
    }
    set("date", e.date);
    const arriving = (e.direction ?? this.draft.direction) === "from_airport";
    if (e.pickupTime && arriving) {
      if (this.draft.pickupTime !== e.pickupTime) {
        this.draft.pickupTime = e.pickupTime;
        changed = true;
        this.clearQuote();
      }
    }
    if (e.pickupTime && arriving && !e.flight && this.draft.time === e.pickupTime && (!e.time || e.time === e.pickupTime)) {
      delete this.draft.time;
      changed = true;
      this.clearQuote();
    }
    if (!(arriving && e.pickupTime && e.time === e.pickupTime)) set("time", e.time);
    if (e.flightDeparts) {
      this.draft.flightDeparts = e.flightDeparts;
      changed = true;
    }
    set("flight", e.flight);
    set("passengers", e.passengers);
    set("largeBags", e.largeBags);
    set("carryOn", e.carryOn);
    if (e.wantsStaff) {
      this.needsStaff = true;
    }
    if (e.time) delete this.draft.asap;
    else if (e.asap && !this.draft.time) {
      this.draft.asap = true;
      changed = true;
    }
    if (e.wheelchair || e.childSeat) {
      const n = this.draft.needs ?? {};
      if (e.wheelchair) n.wheelchair = { ...n.wheelchair, ...e.wheelchair };
      if (e.childSeat) n.childSeat = true;
      this.draft.needs = n;
      changed = true;
    }
    if (e.vehicles) {
      this.draft.vehicles = e.vehicles;
      changed = true;
    }
    if (e.split) {
      this.draft.split = e.split;
      changed = true;
    }
    return changed;
  }
  applyLocation() {
    const { lat, lng, name, address } = this.msg.location;
    const label = [name, address].filter(Boolean).join(", ").slice(0, 200) || (this.locale === "en" ? "\u{1F4CD} Shared location" : "\u{1F4CD} Ubicaci\xF3n enviada");
    if (this.draft.direction === "city") {
      if (this.step === "dropoff") {
        this.draft.dropoffText = label;
        this.draft.dropLat = lat;
        this.draft.dropLng = lng;
        this.draft.dropGeoLabel = label;
      } else {
        this.draft.placeText = label;
        this.draft.lat = lat;
        this.draft.lng = lng;
        this.draft.geoLabel = label;
      }
      this.clearQuote();
      return this.next();
    }
    const z = zoneFor(lng, lat, zonesForAirport(this.deps.cfg, this.draft.airport));
    if (!z) {
      this.textOut(this.t("outside"));
      this.step = "zone";
      return this.next();
    }
    this.draft.zoneCode = z.code;
    if (!this.draft.airport) {
      const ap = airportForZone(this.deps.cfg, z.code);
      if (ap) this.draft.airport = ap.iata;
    }
    this.draft.lat = lat;
    this.draft.lng = lng;
    this.draft.placeText = [name, address].filter(Boolean).join(", ").slice(0, 200) || (this.locale === "en" ? "\u{1F4CD} Shared location" : "\u{1F4CD} Ubicaci\xF3n enviada");
    this.clearQuote();
    if (["menu", "done"].includes(this.step)) this.step = "direction";
    return this.next();
  }
  async applyReply() {
    const [kind, val] = [this.id.split(":")[0], this.id.slice(this.id.indexOf(":") + 1)];
    const cfg = this.deps.cfg;
    switch (kind) {
      case "dir":
        if (val === "from_airport" || val === "to_airport" || val === "city") {
          if (val === "city") {
            delete this.draft.airport;
            delete this.draft.flight;
            delete this.draft.zoneCode;
          } else delete this.draft.dropoffText;
          this.draft.direction = val;
          this.clearQuote();
        }
        break;
      case "ap":
        if (cfg.airports.some((a) => a.active && a.iata === val)) {
          this.draft.airport = val;
          this.clearQuote();
        }
        break;
      case "zone":
        if (cfg.zones.some((z) => z.active && z.code === val)) {
          if (this.draft.zoneCode !== val) {
            delete this.draft.lat;
            delete this.draft.lng;
            delete this.draft.placeText;
          }
          this.draft.zoneCode = val;
          this.clearQuote();
        }
        break;
      case "date":
        this.draft.date = val === "today" ? this.today : val === "tomorrow" ? addDaysLocal(this.today, 1) : val;
        delete this.draft.dateOptions;
        this.clearQuote();
        break;
      case "pax":
        if (val === "more") {
          this.step = "passengers";
          this.textOut(this.t("askPassengers"));
          return;
        }
        this.draft.passengers = +val;
        this.clearQuote();
        break;
      case "bags":
        this.draft.largeBags = +val;
        this.clearQuote();
        break;
      case "carry":
        this.draft.carryOn = +val;
        this.clearQuote();
        break;
      case "ret":
        if (val.startsWith("add:")) return this.startReturn(val.slice(4));
        break;
      case "pick": {
        const d = this.draft, side = d.choiceSide;
        const c = val === "other" ? void 0 : d.choices?.[Number(val)];
        if (c) {
          this.takeChoice(c);
          break;
        }
        delete d.choices;
        delete d.choiceSide;
        this.clearQuote();
        if (side === "dropoff") {
          d.dropGeoAsked = true;
          delete d.dropoffText;
          delete d.dropLat;
          delete d.dropLng;
          this.step = "dropoff";
          this.textOut(this.t("askDropoff"));
          return;
        }
        d.geoAsked = true;
        delete d.placeText;
        delete d.lat;
        delete d.lng;
        this.step = "address";
        this.textOut(d.direction === "city" ? this.t("askPickupCity") : this.t("addrNotFound"));
        return;
      }
      case "trip": {
        const pending = this.draft.pendingRoute;
        delete this.draft.pendingRoute;
        if (!pending) break;
        if (val === "new") {
          this.resetDraft();
          this.step = "direction";
        } else for (const k of ["direction", "airport", "zoneCode", "placeText", "lat", "lng", "dropoffText", "dropGeoLabel", "dropLat", "dropLng", "geoLabel", "geoAsked", "dropGeoAsked", "flight"]) delete this.draft[k];
        this.merge(pending);
        this.clearQuote();
        if (["menu", "done", "change"].includes(this.step)) this.step = "direction";
        return this.next();
      }
      case "review":
        if (val === "confirm") return this.confirm();
        if (val === "change") return this.askChange();
        break;
      case "change":
        if (val === "route") {
          for (const k of ["direction", "airport", "zoneCode", "placeText", "lat", "lng", "flight", "dropoffText", "dropGeoLabel", "dropGeoAsked", "geoAsked", "dropLat", "dropLng"]) delete this.draft[k];
        }
        if (val === "when") {
          delete this.draft.date;
          delete this.draft.time;
          delete this.draft.pickupTime;
          this.draft.previewed = this.routeKey();
        }
        if (val === "flight") {
          delete this.draft.flight;
          delete this.draft.flightPending;
        }
        if (val === "people") {
          delete this.draft.passengers;
          delete this.draft.largeBags;
          delete this.draft.carryOn;
          delete this.draft.vehicleClass;
        }
        if (val === "vehicle") return this.askVehicle();
        this.clearQuote();
        break;
      case "veh":
        this.draft.vehicleClass = val;
        this.clearQuote();
        break;
      case "name":
        if (val === "profile" && this.conv.profileName) this.draft.name = this.conv.profileName.slice(0, 120);
        return this.confirm();
      case "pay":
        if (cfg.policy.config.allowed_payment_modes.includes(val)) this.draft.paymentMode = val;
        return this.confirm();
      default:
        return this.menu(true);
    }
    if (["menu", "done"].includes(this.step)) this.step = "direction";
    return this.next();
  }
  // ------------------------------------------------------------------------------- asking
  validateDate() {
    const d = this.draft.date;
    if (!d) return true;
    if (d < this.today) {
      delete this.draft.date;
      this.textOut(this.t("pastDate"));
      return false;
    }
    if (d > addDaysLocal(this.today, this.deps.cfg.policy.config.max_advance_days)) {
      delete this.draft.date;
      this.textOut(this.t("tooFar", { days: this.deps.cfg.policy.config.max_advance_days }));
      return false;
    }
    return true;
  }
  async next() {
    const d = this.draft;
    this.validateDate();
    if (!d.staffNotified && (d.vehicles ?? 1) >= 2) {
      const split = d.split && d.split.length === d.vehicles ? ` (${d.split.join(" + ")})` : "";
      return this.handoff("twoCars", { n: d.vehicles, split });
    }
    if (!d.staffNotified && needsAdaptedVehicle(d.needs)) return this.handoff("wheelchairStaff");
    if (d.asap && !d.time) {
      const cfg = this.deps.cfg, lead = cfg.policy.config.lead_time_minutes;
      Object.assign(d, earliestPickup(this.deps.now, lead, cfg.timezone));
      delete d.asap;
      const day2 = d.date === this.today ? "" : this.t("asapTomorrow");
      this.textOut(lead > 60 ? this.t("asapLater", { time: d.time, day: day2, hours: Math.round(lead / 60) }) : this.t("asapNow", { time: d.time, day: day2 }));
    }
    if (d.dateOptions?.length && !d.date) {
      const max = addDaysLocal(this.today, this.deps.cfg.policy.config.max_advance_days);
      const ok = d.dateOptions.filter((o) => o >= this.today && o <= max);
      if (ok.length === 1) {
        d.date = ok[0];
        delete d.dateOptions;
      } else if (ok.length === 0) {
        delete d.dateOptions;
        this.textOut(this.t("badDate"));
        return this.ask("date");
      } else {
        d.dateOptions = ok;
        return this.askDatePick();
      }
    }
    if (d.direction !== "city" && !d.zoneCode && d.placeText && this.deps.geocoder && d.zoneLooked !== d.placeText) {
      d.zoneLooked = d.placeText;
      const hit = await this.deps.geocoder.find(d.placeText, nearAirport(this.deps.cfg, d.airport)).catch(() => null);
      const z = hit && !hit.differs ? zoneFor(hit.lng, hit.lat, zonesForAirport(this.deps.cfg, d.airport)) : void 0;
      if (z) d.zoneCode = z.code;
    }
    if (d.direction !== "city" && d.zoneCode) {
      const zone = this.deps.cfg.zones.find((z) => z.code === d.zoneCode);
      if (!d.airport) {
        const ap2 = airportForZone(this.deps.cfg, d.zoneCode);
        if (ap2) d.airport = ap2.iata;
      }
      const ap = offeredAirports(this.deps.cfg).find((a) => a.iata === d.airport);
      if (zone && ap && cityOfZone(zone) !== cityOfAirport(ap)) {
        delete d.zoneCode;
        delete d.lat;
        delete d.lng;
        delete d.geoLabel;
        this.clearQuote();
      }
    }
    if (d.direction !== "city" && !d.date && !d.dateOptions && d.direction && d.airport && d.zoneCode && d.placeText && d.previewed !== this.routeKey() && await this.preview()) return;
    for (const f of d.direction === "city" ? CITY_ORDER : FIELD_ORDER) {
      if (f === "flight" && (d.direction !== "from_airport" || d.flightPending)) continue;
      if (f === "dropoffText" && d.direction !== "city") continue;
      if (d[f] === void 0 || d[f] === "") return this.ask(f);
    }
    if (!d.quoteId || this.quoteExpired()) return this.quote(!!d.quoteId);
    return this.showReview();
  }
  quoteExpired() {
    return !this.draft.quoteExpiresAt || new Date(this.draft.quoteExpiresAt) <= this.deps.now;
  }
  ask(f) {
    const cfg = this.deps.cfg, d = this.draft;
    const n = (prefix, from, to, more) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `${prefix}:${from + i}`, title: String(from + i) })).concat(more ? [{ id: `${prefix}:more`, title: "10+" }] : []);
    switch (f) {
      case "direction":
        this.step = "direction";
        this.replies.push({ type: "buttons", text: this.t("askDirection"), buttons: [
          { id: "dir:from_airport", title: this.t("btnFrom") },
          { id: "dir:to_airport", title: this.t("btnTo") },
          { id: "dir:city", title: this.t("btnCity") }
        ] });
        return;
      case "airport":
        this.step = "airport";
        {
          const airports = offeredAirports(cfg);
          if (airports.length <= 3) {
            this.replies.push({
              type: "buttons",
              text: this.t("askAirport"),
              buttons: airports.map((a) => ({ id: `ap:${a.iata}`, title: a.iata === "EZE" ? this.t("btnEZE") : a.iata === "AEP" ? this.t("btnAEP") : airportButton(a) }))
            });
          } else {
            this.replies.push({
              type: "list",
              text: this.t("askAirport"),
              button: this.t("airportButton"),
              rows: airports.slice(0, 10).map((a) => ({
                id: `ap:${a.iata}`,
                title: a.iata === "EZE" ? this.t("btnEZE") : a.iata === "AEP" ? this.t("btnAEP") : airportButton(a),
                description: cityOfAirport(a)
              }))
            });
          }
        }
        return;
      case "zoneCode":
        this.step = "zone";
        this.replies.push({
          type: "list",
          text: this.t("askZone", { endpoint: this.t(d.direction === "to_airport" ? "endpointTo" : "endpointFrom") }),
          button: this.t("zoneButton"),
          rows: zonesForAirport(cfg, d.airport).slice(0, 10).map((z) => ({ id: `zone:${z.code}`, title: z.name.slice(0, 24) }))
        });
        return;
      case "placeText":
        this.step = "address";
        this.textOut(d.direction === "city" ? this.t("askPickupCity") : this.t("askAddress", { zone: cfg.zones.find((z) => z.code === d.zoneCode)?.name ?? "" }));
        return;
      case "dropoffText":
        this.step = "dropoff";
        this.textOut(this.t("askDropoff"));
        return;
      case "date":
        this.step = "date";
        if (this.deps.dateFlowId && !d.time) return this.askDateTimeForm();
        this.replies.push({
          type: "buttons",
          text: `${this.t("askDate", { what: this.t(d.direction === "to_airport" ? "dateTo" : "dateFrom") })}
${this.t("dateHint")}`,
          buttons: [{ id: "date:today", title: this.t("btnToday") }, { id: "date:tomorrow", title: this.t("btnTomorrow") }]
        });
        return;
      case "time":
        this.step = "time";
        if (d.direction === "to_airport" && d.flightDeparts) {
          const [h, m] = d.flightDeparts.split(":").map(Number);
          const back = departureLeadMinutes(offeredAirports(cfg).find((a) => a.iata === d.airport)), mins = ((h * 60 + m - back) % 1440 + 1440) % 1440;
          const sug = `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
          this.textOut(this.t("askTimeFlight", { departs: d.flightDeparts, suggest: sug, hours: String(back / 60) }));
          return;
        }
        this.textOut(this.t(d.direction === "to_airport" ? "askTimeTo" : "askTimeFrom"));
        return;
      case "flight":
        this.step = "flight";
        this.replies.push({ type: "buttons", text: this.t("askFlight"), buttons: [
          { id: "fl:search", title: this.locale === "en" ? "\u{1F50E} Find my flight" : "\u{1F50E} Buscar mi vuelo" },
          { id: "fl:none", title: this.locale === "en" ? "I don't have it" : "No lo tengo" }
        ] });
        return;
      case "passengers":
        this.step = "passengers";
        this.replies.push({ type: "list", text: this.t("askPassengers"), button: this.t("paxButton"), rows: n("pax", 1, 9, true) });
        return;
      case "largeBags":
        this.step = "bags";
        this.replies.push({ type: "list", text: this.t("askBags"), button: this.t("bagsButton"), rows: n("bags", 0, 9) });
        return;
      case "carryOn":
        this.step = "carry";
        this.replies.push({ type: "list", text: this.t("askCarry"), button: this.t("carryButton"), rows: n("carry", 0, 9) });
        return;
    }
  }
  /** One message with a "Pick date & time" button that opens the calendar form (typed answers still work). */
  askDateTimeForm() {
    const cfg = this.deps.cfg, d = this.draft, to = d.direction === "to_airport";
    this.replies.push({
      type: "flow",
      flowId: this.deps.dateFlowId,
      screen: "WHEN",
      token: `dt:${this.conv.id}`,
      cta: this.t("flowCta"),
      text: `${this.t("askDate", { what: this.t(to ? "dateTo" : "dateFrom") })}
${this.t("flowHint")}`,
      data: {
        intro: this.t(to ? "flowIntroTo" : "flowIntroFrom"),
        min_date: this.today,
        max_date: addDaysLocal(this.today, cfg.policy.config.max_advance_days),
        date_label: this.t("flowDate"),
        hour_label: this.t(to ? "flowHourTo" : "flowHourFrom"),
        minute_label: this.t("flowMinute")
      }
    });
  }
  applyDateTimeForm() {
    const f = this.msg.flow ?? {};
    const date = /^\d{4}-\d{2}-\d{2}$/.test(f.date ?? "") ? f.date : Number.isFinite(Number(f.date)) && f.date ? new Date(Number(f.date)).toISOString().slice(0, 10) : null;
    const hh = /^\d{1,2}$/.test(f.hour ?? "") ? f.hour.padStart(2, "0") : null;
    const mm = /^\d{1,2}$/.test(f.minute ?? "") ? f.minute.padStart(2, "0") : "00";
    if (date) this.draft.date = date;
    if (hh && +hh < 24 && +mm < 60) this.draft.time = `${hh}:${mm}`;
    delete this.draft.dateOptions;
    this.clearQuote();
    if (["menu", "done", "handoff"].includes(this.step)) this.step = "direction";
    return this.next();
  }
  askDatePick() {
    this.step = "date_pick";
    this.replies.push({
      type: "buttons",
      text: this.t("askDateWhich"),
      buttons: this.draft.dateOptions.slice(0, 3).map((o) => ({ id: `date:${o}`, title: this.longDate(o) }))
    });
  }
  askChange() {
    this.step = "change";
    const rows = [
      { id: "change:route", title: this.t("chRoute") },
      { id: "change:when", title: this.t("chWhen") },
      ...this.draft.direction === "from_airport" ? [{ id: "change:flight", title: this.t("chFlight") }] : [],
      { id: "change:people", title: this.t("chPeople") },
      ...(this.draft.options ?? []).filter((o) => o.eligible && o.amountMinor !== null).length > 1 ? [{ id: "change:vehicle", title: this.t("chVehicle") }] : [],
      { id: "change:cancel", title: this.t("chCancel") }
    ];
    this.replies.push({ type: "list", text: this.t("askChange"), button: this.t("changeButton"), rows });
  }
  askVehicle() {
    this.step = "vehicle";
    const rows = (this.draft.options ?? []).filter((o) => o.eligible && o.amountMinor !== null).map((o) => ({
      id: `veh:${o.code}`,
      title: this.vehicleLabel(o.code),
      description: formatMoney(o.amountMinor, o.currency, this.locale)
    }));
    this.replies.push({ type: "list", text: this.t("askVehicle"), button: this.t("vehButton"), rows });
  }
  // ------------------------------------------------------------------------------- quote & review
  async quote(repriced) {
    const d = this.draft, cfg = this.deps.cfg;
    if (d.direction === "city") return this.quoteCityTrip(repriced);
    const input = {
      direction: d.direction,
      airport: d.airport,
      zoneCode: d.zoneCode,
      place: { text: d.placeText, lat: d.lat ?? null, lng: d.lng ?? null },
      date: d.date,
      time: d.time,
      flightDesignator: d.direction === "from_airport" ? d.flight : null,
      pickupTime: d.direction === "from_airport" ? d.pickupTime ?? null : null,
      passengers: d.passengers,
      largeBags: d.largeBags,
      carryOn: d.carryOn,
      vehicleClass: d.vehicleClass ?? null,
      locale: this.locale
    };
    delete d.geoLabel;
    const geo = d.lat != null ? null : this.deps.geocoder ?? null;
    const placed = await quoteWithPlace(input, cfg, { now: this.deps.now }, geo, cfg.zones.find((z) => z.code === d.zoneCode)?.name);
    if (geo && !placed.found && !d.geoAsked) {
      if (await this.offerChoices("pickup", d.placeText)) return;
      d.geoAsked = true;
      delete d.placeText;
      this.textOut(this.t("addrNotFound"));
      return this.next();
    }
    if (placed.found) {
      d.geoLabel = placed.found.label;
      if (placed.zoneChangedTo && placed.zoneChangedTo !== d.zoneCode) {
        d.zoneCode = placed.zoneChangedTo;
        this.textOut(this.t("zoneMoved", { zone: cfg.zones.find((z) => z.code === placed.zoneChangedTo)?.name ?? placed.zoneChangedTo }));
      }
    }
    const r = placed.result;
    if (r.kind === "invalid") {
      const e = r.errors[0];
      if (e.field === "time" || e.field === "date") {
        delete d.time;
        if (e.code === "too_far_ahead") {
          delete d.date;
          this.textOut(this.t("tooFar", { days: cfg.policy.config.max_advance_days }));
        } else this.textOut(cfg.policy.config.lead_time_minutes > 0 ? this.t("tooSoon", { hours: Math.round(cfg.policy.config.lead_time_minutes / 60) }) : this.t("timePassed"));
      } else if (e.field === "flightDesignator") {
        delete d.flight;
        this.textOut(this.t("badFlight"));
      } else if (e.field === "vehicleClass") {
        delete d.vehicleClass;
      } else if (e.field.startsWith("place")) {
        delete d.placeText;
        delete d.lat;
        delete d.lng;
        this.textOut(this.t("outside"));
      } else if (e.field === "zoneCode") {
        delete d.zoneCode;
      } else if (["passengers", "largeBags", "carryOn"].includes(e.field)) {
        delete d[e.field];
      } else return this.handoff("staffOn");
      return this.next();
    }
    if (r.kind === "manual") {
      return r.reasons.includes("no_vehicle_fits") ? this.handoff("noVehicle", { pax: d.passengers }) : this.handoff("manual");
    }
    this.stampTyped(r.journey);
    const expiresAt = addMinutes(this.deps.now, cfg.policy.config.quote_expiry_minutes).toISOString();
    const { id } = await this.deps.store.insertQuote({
      operatorId: cfg.operatorId,
      sessionHash: await sessionHash(`wa:${this.conv.waId}`),
      source: "whatsapp",
      kind: "priced",
      journey: r.journey,
      vehicleClass: r.vehicleClass,
      fare: r.fare,
      policyId: cfg.policy.id,
      manualReasons: [],
      expiresAt
    });
    d.quoteId = id;
    d.quoteExpiresAt = expiresAt;
    d.vehicleClass = r.vehicleClass;
    d.options = r.options;
    d.fare = { total: r.fare.totalMinor, currency: r.fare.currency, demo: r.fare.isDemo };
    d.pickupAt = r.journey.pickupAt;
    d.buffer = r.journey.flight?.bufferMinutes ?? null;
    if (repriced) this.textOut(this.t("repriced"));
    if (d.direction === "from_airport" && d.pickupTime && d.time && this.when(r.journey.pickupAt).slice(-5) !== d.pickupTime) {
      this.textOut(this.t("pickupAskedOff", { asked: d.pickupTime, landing: d.time, at: this.when(r.journey.pickupAt).slice(-5) }));
    }
    return this.showReview();
  }
  /** A place chosen from the list keeps the passenger's own words on the booking (learned when the trip completes). */
  stampTyped(journey) {
    const d = this.draft;
    const placeSide = journey.direction === "from_airport" ? journey.dropoff : journey.pickup;
    if (d.placeTyped && d.geoLabel && d.geoLabel === d.placeText) placeSide.originalText = d.placeTyped;
    if (d.dropTyped && d.dropGeoLabel && d.dropGeoLabel === d.dropoffText && journey.direction === "city") journey.dropoff.originalText = d.dropTyped;
  }
  /** "¿Es alguno de estos?": up to 3 places Google offers for an address it couldn't confirm, plus "Otra dirección". */
  async offerChoices(side, typed) {
    const geo = this.deps.geocoder;
    if (!geo?.candidates || !typed) return false;
    const near = this.draft.direction !== "city" ? nearAirport(this.deps.cfg, this.draft.airport) : void 0;
    const cands = (await geo.candidates(typed, near).catch(() => [])).filter((c) => c.label && Number.isFinite(c.lat));
    if (!cands.length) return false;
    this.draft.choices = cands.map((c) => ({ label: c.label.slice(0, 200), lat: c.lat, lng: c.lng }));
    this.draft.choiceSide = side;
    this.step = "pick";
    const cut3 = (x, n) => x.length > n ? x.slice(0, n - 1) + "\u2026" : x;
    this.replies.push({
      type: "list",
      text: this.t("pickWhich", { typed: cut3(typed, 60) }),
      button: this.t("pickButton"),
      rows: [...this.draft.choices.map((c, i) => {
        const [name, ...rest] = c.label.split(", ");
        return { id: `pick:${i}`, title: cut3(name, 24), description: cut3(rest.join(", "), 72) };
      }), { id: "pick:other", title: this.t("pickOther") }]
    });
    return true;
  }
  /** The passenger chose one of Google's places (or typed another address) for the side being asked. */
  takeChoice(c) {
    const d = this.draft;
    if (d.choiceSide === "dropoff") {
      d.dropTyped = d.dropoffText;
      d.dropoffText = c.label;
      d.dropLat = c.lat;
      d.dropLng = c.lng;
      d.dropGeoLabel = c.label;
    } else {
      d.placeTyped = d.placeText;
      d.placeText = c.label;
      d.lat = c.lat;
      d.lng = c.lng;
      d.geoLabel = c.label;
      if (d.direction !== "city") {
        const z = zoneFor(c.lng, c.lat, zonesForAirport(this.deps.cfg, d.airport));
        if (z) d.zoneCode = z.code;
      }
    }
    delete d.choices;
    delete d.choiceSide;
    this.clearQuote();
  }
  /** City trip: both addresses on the map (each asked again once if not found), priced by road distance. */
  async quoteCityTrip(repriced) {
    const d = this.draft, cfg = this.deps.cfg;
    for (const side of ["pickup"]) {
      const text2 = side === "pickup" ? d.placeText : d.dropoffText;
      const hasPoint = side === "pickup" ? d.lat != null : d.dropLat != null;
      const area = !hasPoint && text2 ? areaOnly(text2, cfg.zones.map((z) => z.name)) : null;
      if (area) {
        if (side === "pickup") {
          d.placeArea = area;
          delete d.placeText;
          this.step = "address";
        } else {
          d.dropArea = area;
          delete d.dropoffText;
          this.step = "dropoff";
        }
        this.textOut(this.t(side === "pickup" ? "askExactFrom" : "askExactIn", { area }));
        return;
      }
    }
    const geo = this.deps.geocoder ?? null;
    delete d.geoLabel;
    delete d.dropGeoLabel;
    const placed = await quoteCity({
      direction: "city",
      airport: "",
      zoneCode: "",
      place: { text: d.placeText, lat: d.lat ?? null, lng: d.lng ?? null },
      dropoff: { text: d.dropoffText, lat: d.dropLat ?? null, lng: d.dropLng ?? null },
      date: d.date,
      time: d.time,
      passengers: d.passengers,
      largeBags: d.largeBags,
      carryOn: d.carryOn,
      vehicleClass: d.vehicleClass ?? null,
      locale: this.locale
    }, cfg, { now: this.deps.now }, geo, !!d.geoAsked && !!d.dropGeoAsked);
    if (geo && !placed.found && !d.geoAsked) {
      if (await this.offerChoices("pickup", d.placeText)) return;
      d.geoAsked = true;
      delete d.placeText;
      this.textOut(this.t("addrNotFound"));
      return this.next();
    }
    if (geo && !placed.dropoffFound && !d.dropGeoAsked) {
      if (await this.offerChoices("dropoff", d.dropoffText)) return;
      d.dropGeoAsked = true;
      delete d.dropoffText;
      this.textOut(this.t("addrNotFoundDrop"));
      return this.next();
    }
    if (placed.found) d.geoLabel = placed.found.label;
    if (placed.dropoffFound) d.dropGeoLabel = placed.dropoffFound.label;
    const r = placed.result;
    if (r.kind === "invalid") {
      const e = r.errors[0];
      if (e.field === "time" || e.field === "date") {
        delete d.time;
        if (e.code === "too_far_ahead") {
          delete d.date;
          this.textOut(this.t("tooFar", { days: cfg.policy.config.max_advance_days }));
        } else this.textOut(cfg.policy.config.lead_time_minutes > 0 ? this.t("tooSoon", { hours: Math.round(cfg.policy.config.lead_time_minutes / 60) }) : this.t("timePassed"));
      } else if (e.field.startsWith("dropoff")) {
        delete d.dropoffText;
        this.textOut(this.t("outside"));
      } else if (e.field.startsWith("place")) {
        delete d.placeText;
        delete d.lat;
        delete d.lng;
        this.textOut(this.t("outside"));
      } else if (e.field === "vehicleClass") {
        delete d.vehicleClass;
      } else if (["passengers", "largeBags", "carryOn"].includes(e.field)) {
        delete d[e.field];
      } else return this.handoff("staffOn");
      return this.next();
    }
    if (r.kind === "manual") return r.reasons.includes("no_vehicle_fits") ? this.handoff("noVehicle", { pax: d.passengers }) : this.handoff("manual");
    this.stampTyped(r.journey);
    const expiresAt = addMinutes(this.deps.now, cfg.policy.config.quote_expiry_minutes).toISOString();
    const { id } = await this.deps.store.insertQuote({
      operatorId: cfg.operatorId,
      sessionHash: await sessionHash(`wa:${this.conv.waId}`),
      source: "whatsapp",
      kind: "priced",
      journey: r.journey,
      vehicleClass: r.vehicleClass,
      fare: r.fare,
      policyId: cfg.policy.id,
      manualReasons: [],
      expiresAt
    });
    d.quoteId = id;
    d.quoteExpiresAt = expiresAt;
    d.vehicleClass = r.vehicleClass;
    d.options = r.options;
    d.fare = { total: r.fare.totalMinor, currency: r.fare.currency, demo: r.fare.isDemo };
    d.pickupAt = r.journey.pickupAt;
    d.buffer = null;
    if (repriced) this.textOut(this.t("repriced"));
    return this.showReview();
  }
  routeKey() {
    const d = this.draft;
    return [d.direction, d.airport, d.zoneCode, d.placeText, d.dropoffText ?? "", d.passengers ?? "", d.largeBags ?? ""].join("|");
  }
  /** The price card before the day and time. False if it can't be priced yet (the normal questions go on). */
  async preview() {
    const d = this.draft, cfg = this.deps.cfg;
    d.previewed = this.routeKey();
    const pax = d.passengers ?? 1, bags = d.largeBags ?? 1, carry = d.carryOn ?? 0;
    const input = {
      direction: d.direction,
      airport: d.airport,
      zoneCode: d.zoneCode,
      place: { text: d.placeText, lat: d.lat ?? null, lng: d.lng ?? null },
      date: addDaysLocal(this.today, 1),
      time: "12:00",
      flightDesignator: null,
      // any day: the fare doesn't change with it
      passengers: pax,
      largeBags: bags,
      carryOn: carry,
      vehicleClass: d.vehicleClass ?? null,
      locale: this.locale
    };
    const geo = d.lat != null ? null : this.deps.geocoder ?? null;
    const placed = await quoteWithPlace(
      input,
      cfg,
      { now: this.deps.now, allowMissingFlight: true },
      geo,
      cfg.zones.find((z) => z.code === d.zoneCode)?.name
    ).catch(() => null);
    if (!placed || placed.result.kind !== "priced") return false;
    if (placed.found) {
      d.geoLabel = placed.found.label;
      if (placed.zoneChangedTo && placed.zoneChangedTo !== d.zoneCode) d.zoneCode = placed.zoneChangedTo;
    }
    const r = placed.result;
    const { from, to } = this.places();
    const brand = cfg.name || "SoyTuTaxi";
    this.step = "date";
    this.replies.push({
      type: "buttons",
      ...this.deps.reviewImage ? { headerImage: this.deps.reviewImage } : {},
      text: this.t("preview", {
        brand,
        from,
        to,
        people: d.passengers !== void 0 ? this.t("previewPeople", { pax, bags }) : this.t("previewPeopleGuess", { pax, bags }),
        vehicle: this.vehicleLabel(r.vehicleClass),
        price: formatMoney(r.fare.totalMinor, r.fare.currency, this.locale),
        demo: r.fare.isDemo ? this.t("demo") : ""
      }),
      footer: this.t("reviewFooter", { brand }),
      buttons: [{ id: "change:when", title: this.t("btnWhen") }, { id: "review:change", title: this.t("btnChange") }, { id: "review:staff", title: this.t("btnStaff") }]
    });
    return true;
  }
  /** Origen / Destino lines for the summary cards, with ✅ when the map confirmed the place. */
  places() {
    const d = this.draft, cfg = this.deps.cfg;
    const zone = cfg.zones.find((z) => z.code === d.zoneCode)?.name ?? "";
    const typed = d.geoLabel ?? d.placeText ?? "";
    const checked = !!d.geoLabel || d.lat != null;
    const place = `${typed}${zone && d.direction !== "city" && !typed.includes(zone) ? ` (${zone})` : ""} ${checked ? "\u2705" : this.t("unverified")}`;
    if (d.direction === "city") {
      const to2 = d.dropGeoLabel ?? d.dropoffText ?? "";
      return { from: place, to: `${to2} ${d.dropGeoLabel ? "\u2705" : this.t("unverified")}` };
    }
    const ap = cfg.airports.find((a) => a.iata === d.airport);
    const airport = `${ap?.name ?? d.airport} (${d.airport}) \u2705`;
    const [from, to] = d.direction === "from_airport" ? [airport, place] : [place, airport];
    return { from, to };
  }
  showReview() {
    const d = this.draft;
    const cfg = this.deps.cfg;
    const { from, to } = this.places();
    const modes = cfg.policy.config.allowed_payment_modes.filter((m) => ["prepaid", "pay_on_pickup_cash", "pay_on_pickup_card"].includes(m)).map((m) => this.t(`payMode_${m}`));
    const pay = modes.length ? this.t("reviewPay", { modes: modes.join(this.t("reviewPayOr")) }) : "";
    const mins = Math.max(1, Math.round((new Date(d.quoteExpiresAt).getTime() - this.deps.now.getTime()) / 6e4));
    const brand = cfg.name || "SoyTuTaxi";
    this.step = "review";
    const amend = d.amendRef ? this.t("amendHeader", { ref: d.amendRef, was: d.amendOld ? this.when(d.amendOld.pickupAt) : "" }) : "";
    this.replies.push({
      type: "buttons",
      ...this.deps.reviewImage && !amend ? { headerImage: this.deps.reviewImage } : {},
      text: amend + this.t("review", {
        brand,
        from,
        to,
        when: this.when(d.pickupAt),
        flight: d.flight ? this.t("reviewFlight", { flight: d.flight, time: d.time }) : d.direction === "from_airport" && d.flightPending ? this.t("reviewFlightPending", { time: d.time }) : "",
        people: this.t("reviewPeople", { pax: d.passengers, bags: d.largeBags, carry: d.carryOn }),
        vehicle: this.vehicleLabel(d.vehicleClass),
        price: formatMoney(d.fare.total, d.fare.currency, this.locale),
        demo: d.fare.demo ? this.t("demo") : "",
        mins,
        pay
      }) + (d.buffer ? this.t("pickupNote", { buffer: d.buffer }) : "") + this.needsLine() + this.t("reviewStaff"),
      footer: this.t("reviewFooter", { brand }),
      // WhatsApp allows 3 buttons: 📅 opens the date & time picker straight away; a person is one word away ("staff").
      buttons: amend ? [{ id: "review:confirm", title: this.t("btnConfirmChange") }, { id: "review:change", title: this.t("btnChange") }, { id: "amend:keep", title: this.t("btnKeepBooking") }] : [{ id: "review:confirm", title: this.t("btnConfirm") }, { id: "change:when", title: this.t("btnWhen") }, { id: "review:change", title: this.t("btnChange") }]
    });
  }
  // ------------------------------------------------------------------------------- changing a booking
  canAmend() {
    return !!(this.deps.changeBooking && this.deps.bookingForChange);
  }
  /** Start changing a booking: which one (named, the last one, or the only one), load it, apply what they said. */
  async startAmend(reference, extracted) {
    const now = this.deps.now.getTime();
    const open = (await this.deps.bookingsForPhone(this.phone).catch(() => [])).filter((b) => ["needs_driver", "held", "confirmed", "requested"].includes(b.state) && new Date(b.pickupAt).getTime() > now);
    const named = reference ?? /\b(STT-[A-Z0-9]{4,10})\b/i.exec(this.text)?.[1]?.toUpperCase() ?? null;
    const ref = named ?? open.find((b) => b.reference === this.draft.lastRef)?.reference ?? (open.length === 1 ? open[0].reference : null);
    if (!open.length && !named) {
      this.textOut(this.t("amendNone"));
      return this.menu(false);
    }
    if (!ref) {
      this.step = "done";
      this.replies.push({
        type: "buttons",
        text: this.t("amendWhich"),
        buttons: open.slice(0, 3).map((b) => ({ id: `bk:change:${b.reference}`, title: `\u270F\uFE0F ${b.reference}` }))
      });
      return;
    }
    const seed2 = await this.deps.bookingForChange(this.phone, ref).catch(() => null);
    if (!seed2) {
      this.textOut(this.t("amendNone"));
      return this.menu(false);
    }
    const place = seed2.direction === "from_airport" ? seed2.dropoff : seed2.pickup;
    const drop = seed2.direction === "city" ? seed2.dropoff : null;
    const keep = { name: this.draft.name ?? seed2.name ?? void 0, lastRef: this.draft.lastRef, lastUrl: this.draft.lastUrl };
    this.draft = {
      ...keep,
      amendRef: seed2.reference,
      amendOld: { pickupAt: seed2.pickupAt, amountMinor: seed2.amountMinor, currency: seed2.currency },
      direction: seed2.direction,
      airport: seed2.airport ?? void 0,
      zoneCode: seed2.zoneCode ?? void 0,
      placeText: place?.label ?? void 0,
      lat: place?.lat ?? void 0,
      lng: place?.lng ?? void 0,
      geoLabel: place?.label ?? void 0,
      ...drop ? { dropoffText: drop.label, dropLat: drop.lat ?? void 0, dropLng: drop.lng ?? void 0, dropGeoLabel: drop.label } : {},
      date: seed2.date,
      time: seed2.time,
      flight: seed2.flight ?? void 0,
      passengers: seed2.passengers,
      largeBags: seed2.largeBags,
      carryOn: seed2.carryOn,
      vehicleClass: seed2.vehicleClass ?? void 0,
      paymentMode: seed2.paymentMode
    };
    this.draft.previewed = this.routeKey();
    if (extracted && this.applyAmendChanges(extracted)) return this.next();
    this.step = "amend";
    this.textOut(this.t("amendWhat", { ref: seed2.reference, when: this.when(seed2.pickupAt) }));
  }
  /** The passenger's words on the booking being changed. Returns true if anything changed. */
  applyAmendChanges(e) {
    const d = this.draft;
    const before = JSON.stringify([d.placeText, d.dropoffText, d.date, d.time, d.pickupTime, d.flight, d.passengers, d.largeBags, d.carryOn]);
    const e2 = { ...e, direction: void 0, airport: void 0, wantsStaff: e.wantsStaff };
    if (!e2.placeText && !e2.dropoffText) {
      const m = /\b(?:direcci[oó]n|domicilio|address|hotel)\b(?:\s+(?:nueva|new))?(?:\s+(?:es|is|ahora es|now is|:|a|to|por))?\s*:?\s+(.{3,120})$/i.exec(this.text.trim());
      const bare = this.step === "amend" && /^[a-záéíóúñü .'-]{3,40}\s+\d{1,5}\b.{0,60}$/i.test(this.text.trim()) ? this.text.trim() : null;
      const typed = (m?.[1] ?? bare)?.replace(/[.!]+$/, "").trim();
      if (typed && !/^\d+$/.test(typed)) e2.placeText = typed;
    }
    if (e2.placeText && strip(e2.placeText) === strip(d.placeText ?? "")) delete e2.placeText;
    if (e2.placeText) {
      delete d.lat;
      delete d.lng;
      delete d.geoLabel;
      delete d.geoAsked;
    }
    if (e2.dropoffText && d.direction !== "city") {
      e2.placeText ??= e2.dropoffText;
      delete e2.dropoffText;
    }
    this.merge(e2);
    const after = JSON.stringify([d.placeText, d.dropoffText, d.date, d.time, d.pickupTime, d.flight, d.passengers, d.largeBags, d.carryOn]);
    if (before === after) return false;
    if (e.passengers !== void 0 || e.largeBags !== void 0 || e.carryOn !== void 0) delete d.vehicleClass;
    this.clearQuote();
    return true;
  }
  async amendWith(e) {
    if (this.applyAmendChanges(e)) return this.next();
    if (!this.draft.amendAsked) {
      this.draft.amendAsked = true;
      this.textOut(this.t("amendWhatAgain"));
      return;
    }
    return this.handoff("staffOn");
  }
  /** Apply the new quote to the same booking (wa_passenger_change, via WhatsApp). */
  async applyAmend() {
    const d = this.draft, ref = d.amendRef;
    try {
      const r = await this.deps.changeBooking(this.phone, ref, d.quoteId, await sessionHash(`wa:${this.conv.waId}`), true);
      const price = r.new.amountMinor != null && r.new.currency ? formatMoney(r.new.amountMinor, r.new.currency, this.locale) : "";
      this.textOut(this.t("amendDone", { ref, when: this.when(r.new.pickupAt), price }) + (r.driverAssigned ? this.t("amendDriverAgain") : ""));
      return this.endAmend(false);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.code === "quote_expired") return this.quote(true);
      if (e.code === "pickup_too_soon") {
        delete d.time;
        this.clearQuote();
        this.textOut(this.t("timePassed"));
        return this.next();
      }
      const WHY = {
        driver_on_the_way: ["el chofer ya est\xE1 en camino", "the driver is already on the way"],
        trip_started: ["el viaje ya empez\xF3", "the trip has started"],
        already_cancelled: ["la reserva est\xE1 cancelada", "the booking is cancelled"],
        already_closed: ["el viaje ya termin\xF3", "the trip has finished"],
        booking_not_found: ["no encuentro esa reserva para tu n\xFAmero", "I can't find that booking for your number"],
        paid_price_change: ["ya est\xE1 pagada online y el precio cambia", "it's paid online and the price changes"],
        manual_quote_required: ["ese viaje lo cotiza una persona", "a person has to price that trip"],
        flight_required: ["falta el n\xFAmero de vuelo", "the flight number is missing"]
      };
      const why = (WHY[e.code] ?? ["no se pudo hacer el cambio", "the change couldn't be made"])[this.locale === "en" ? 1 : 0];
      this.textOut(this.t("amendFailed", { ref, why }));
      if (["paid_price_change", "manual_quote_required", "flight_required"].includes(e.code)) return this.handoff("staffOn");
      return this.endAmend(false);
    }
  }
  endAmend(kept) {
    const ref = this.draft.amendRef;
    if (kept && ref) this.textOut(this.t("amendKept", { ref }));
    this.draft = { name: this.draft.name, lastRef: this.draft.lastRef ?? ref, lastUrl: this.draft.lastUrl };
    this.step = "done";
  }
  /** Special requests in words, for the summary and the booking notes the driver sees. */
  needsText(lang2 = this.locale === "en" ? "en" : "es") {
    return needsText(this.draft.needs, lang2);
  }
  needsLine() {
    const txt = this.needsText();
    return txt ? this.t("reviewNeeds", { needs: txt }) : "";
  }
  // ------------------------------------------------------------------------------- booking
  async confirm() {
    const d = this.draft, cfg = this.deps.cfg;
    if (!d.quoteId && this.step === "done" && d.lastRef) {
      this.textOut(this.t("booked", { ref: d.lastRef, url: d.lastUrl ?? "" }));
      return;
    }
    if (!d.quoteId) return this.next();
    if (this.quoteExpired()) return this.quote(true);
    if (d.amendRef) return this.applyAmend();
    if (!d.name) {
      this.step = "name";
      if (this.conv.profileName) {
        this.replies.push({ type: "buttons", text: this.t("askName"), buttons: [{ id: "name:profile", title: this.t("btnUseName", { name: this.conv.profileName.slice(0, 10) }) }] });
      } else this.textOut(this.t("askName"));
      return;
    }
    const modes = cfg.policy.config.allowed_payment_modes;
    if (!d.paymentMode) {
      if (modes.length === 1) d.paymentMode = modes[0];
      else {
        this.step = "payment";
        this.replies.push({
          type: "buttons",
          text: `${this.t("askPay")}
_${this.t("payNote")}_`,
          buttons: modes.slice(0, 3).map((m) => ({ id: `pay:${m}`, title: this.t(`pay_${m}`) }))
        });
        return;
      }
    }
    return this.book();
  }
  /** Return trip: same airport, address, people, bags, vehicle, name and payment, the other way round. Asks only date, time (and flight). */
  startReturn(ref) {
    const seed2 = this.draft.retSeed;
    if (!seed2 || seed2.ref !== ref) {
      this.textOut(this.t("returnExpired"));
      return this.menu(false);
    }
    this.draft = {
      name: this.draft.name,
      lastRef: this.draft.lastRef,
      lastUrl: this.draft.lastUrl,
      direction: seed2.direction === "from_airport" ? "to_airport" : "from_airport",
      airport: seed2.airport,
      zoneCode: seed2.zoneCode,
      placeText: seed2.placeText,
      lat: seed2.lat,
      lng: seed2.lng,
      passengers: seed2.passengers,
      largeBags: seed2.largeBags,
      carryOn: seed2.carryOn,
      vehicleClass: seed2.vehicleClass,
      paymentMode: seed2.paymentMode,
      returnOf: seed2.ref,
      returnOfKey: seed2.key
    };
    const place = seed2.placeText.split(",")[0];
    this.textOut(this.t(this.draft.direction === "to_airport" ? "returnStartTo" : "returnStartFrom", { place, airport: seed2.airport, ref: seed2.ref }));
    this.step = "direction";
    return this.next();
  }
  async book() {
    const d = this.draft, cfg = this.deps.cfg;
    const idempotencyKey = `wa:${this.msg.id}`;
    const contact = { name: d.name, phone: this.phone, email: null, locale: this.locale };
    const token = await deriveStatusToken(this.deps.statusTokenSecret, cfg.operatorId, idempotencyKey);
    const notes = [d.returnOf ? `Vuelta de ${d.returnOf}` : "", this.needsText("es")].filter(Boolean).join(" \xB7 ") || null;
    try {
      const r = await this.deps.store.createBooking({
        operatorId: cfg.operatorId,
        quoteId: d.quoteId,
        sessionHash: await sessionHash(`wa:${this.conv.waId}`),
        idempotencyKey,
        requestHash: await sha256Hex(canonicalJson({ quoteId: d.quoteId, contact, paymentMode: d.paymentMode, notes, flightExceptionReason: null })),
        contact,
        paymentMode: d.paymentMode,
        notes,
        statusTokenHash: await sha256Hex(token),
        actorId: null,
        flightExceptionReason: null,
        requestId: `wa-${this.msg.id}`
      });
      const url = this.statusUrl(r.reference, token);
      if (d.returnOf && d.returnOfKey && r.bookingId && this.deps.store.linkReturn) {
        const outTok = await deriveStatusToken(this.deps.statusTokenSecret, cfg.operatorId, d.returnOfKey);
        await this.deps.store.linkReturn(r.bookingId, d.returnOf, await sha256Hex(outTok)).catch(() => false);
      }
      const isReturn = !!d.returnOf;
      this.replies.push({
        type: "buttons",
        text: isReturn ? this.t("bookedReturn", { ref: r.reference, out: d.returnOf, url }) : this.t("booked", { ref: r.reference, url }),
        footer: isReturn ? this.t("bookedFooter") : this.t("bookedFooterReturn"),
        buttons: [
          ...isReturn ? [] : [{ id: `ret:add:${r.reference}`, title: this.t("btnAddReturn") }],
          { id: `bk:cancel:${r.reference}`, title: this.t("btnCancelBooking") },
          this.canAmend() ? { id: `bk:change:${r.reference}`, title: this.t("btnChangeBooking") } : { id: "menu:check", title: this.t("menuCheck") }
        ]
      });
      this.bookingId = r.bookingId;
      this.draft = {
        name: d.name,
        lastRef: r.reference,
        lastUrl: url,
        ...isReturn ? {} : { retSeed: {
          ref: r.reference,
          key: idempotencyKey,
          direction: d.direction,
          airport: d.airport,
          zoneCode: d.zoneCode,
          placeText: d.placeText,
          lat: d.lat,
          lng: d.lng,
          passengers: d.passengers,
          largeBags: d.largeBags,
          carryOn: d.carryOn,
          vehicleClass: d.vehicleClass,
          paymentMode: d.paymentMode
        } }
      };
      this.step = "done";
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.code === "quote_expired") return this.quote(true);
      if (e.code === "pickup_too_soon") {
        delete d.time;
        this.clearQuote();
        this.textOut(cfg.policy.config.lead_time_minutes > 0 ? this.t("tooSoon", { hours: Math.round(cfg.policy.config.lead_time_minutes / 60) }) : this.t("timePassed"));
        return this.next();
      }
      if (e.code === "quote_already_used" && d.lastRef) {
        this.textOut(this.t("booked", { ref: d.lastRef, url: d.lastUrl ?? "" }));
        this.step = "done";
        return;
      }
      if (e.code === "quote_already_used" || e.code === "quote_not_found") {
        this.clearQuote();
        return this.next();
      }
      return this.handoff("staffOn");
    }
  }
  // ------------------------------------------------------------------------------- formatting
  vehicleLabel(code) {
    const v = this.deps.cfg.vehicleClasses.find((x) => x.code === code);
    return v ? this.locale === "en" ? v.labelEn : v.labelEs : code;
  }
  when(iso2) {
    const lc = this.locale === "en" ? "en-GB" : "es-AR";
    const tz = this.deps.cfg.timezone;
    const day2 = new Intl.DateTimeFormat(lc, { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(new Date(iso2));
    const time = new Intl.DateTimeFormat(lc, { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso2));
    return `${day2} \xB7 ${time}`;
  }
  longDate(date) {
    const [y, m, dd] = date.split("-").map(Number);
    return new Intl.DateTimeFormat(this.locale === "en" ? "en-GB" : "es-AR", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(Date.UTC(y, m - 1, dd, 12)));
  }
};
var SMALL_TALK = /[¿]?\s*(que tal|qué tal|como estas|cómo estás|como esta|cómo está|como va|cómo va|todo bien|como andas|cómo andás|cómo andas|how are you|how's it going)\s*[?]?/gi;
var AMEND_WORDS = /\b(cambi\w*|modific\w*|corregi\w*|correccion|al final|en vez de|en lugar de|agreg\w*|sum(a|o|ar)\w* (una|un|dos|otra|otro)|me equivoque|change|amend|modify|update my|instead of)\b/;
function looksLikeAmend(text2, e, justBooked) {
  const p = strip(text2);
  if (/\b(otro viaje|otra reserva|nueva reserva|nuevo viaje|another (trip|booking)|new (trip|booking)|tambien (quiero|necesito)|ademas)\b/.test(p)) return false;
  if (wantsCancel(text2)) return false;
  const fields = e.passengers !== void 0 || e.largeBags !== void 0 || e.carryOn !== void 0 || !!e.date || !!e.time || !!e.pickupTime || !!e.flight || !!e.placeText || !!e.dropoffText;
  if (AMEND_WORDS.test(p) && /\b(reserva|viaje|traslado|booking|trip|hora|horario|fecha|dia|direccion|domicilio|hotel|pasajero|persona|somos|valija|equipaje|maleta|bolso|vuelo|address|time|date|passenger|bag|flight|stt-)\w*/.test(p)) return true;
  if (/\b(cambi\w*|modific\w*|al final|ahora somos|en realidad somos)\b/.test(p) && fields) return true;
  return justBooked && !routeKeyOf(e) && !e.direction && !e.airport && (e.passengers !== void 0 || e.largeBags !== void 0 || e.carryOn !== void 0) && !e.date && !e.time && !e.placeText;
}
var EDIT_WORDS = /\b(cambi\w*|modific\w*|en vez de|en lugar de|corregi\w*|change|instead of|modify)\b/;
function routeKeyOf(x) {
  if (x.direction === "city" && x.placeText && x.dropoffText) return `city|${strip(x.placeText)}|${strip(x.dropoffText)}`;
  if ((x.direction === "from_airport" || x.direction === "to_airport") && x.airport && x.placeText)
    return `${x.direction}|${x.airport}|${strip(x.placeText)}`;
  return null;
}
function hasTripDetails(e) {
  return !!(e.direction || e.airport || e.zoneCode || e.placeText || e.date || e.dateOptions || e.time || e.flight) || e.passengers !== void 0 || e.largeBags !== void 0 || e.carryOn !== void 0;
}
function looksLikeQuestion(text2) {
  const t = text2.replace(SMALL_TALK, " ").replace(/^[\s,.!]*(hola|buenas|buen dia|buenos dias|buenas tardes|buenas noches|hi|hello|hey)[\s,.!]*/i, "").trim().toLowerCase();
  if (/[?¿]/.test(t)) return true;
  return /^(como|cómo|cuanto|cuánto|cuanta|cuánta|cuantos|cuántos|donde|dónde|cuando|cuándo|puedo|pueden|aceptan|tienen|hay|incluye|es posible|se puede|how|what|where|when|can i|can you|do you|does|is it|is there|are there|will)\b/.test(t) && t.split(/\s+/).length >= 3;
}

// supabase/functions/_shared/whatsapp/notify.ts
var ARRIVAL_STEPS = ["immigration", "baggage", "outside"];
var arrivalButtonId = (bookingId, step) => `arr:${bookingId}:${step}`;
var WINDOW_MS = 24 * 36e5 - 5 * 6e4;
async function composeNotification(kind, ctx, opts) {
  if (!ctx) return { send: false, reason: "booking_not_found", final: true };
  const app = opts.publicAppUrl.replace(/\/$/, "");
  const when2 = (iso2, lc) => {
    const l = lc === "en" ? "en-GB" : "es-AR";
    const d = new Date(iso2);
    return `${new Intl.DateTimeFormat(l, { timeZone: opts.timezone, weekday: "short", day: "numeric", month: "short" }).format(d)} \xB7 ${new Intl.DateTimeFormat(l, { timeZone: opts.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d)}`;
  };
  const time = (iso2) => new Intl.DateTimeFormat("es-AR", { timeZone: opts.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso2));
  const route = (_lc) => {
    const place = ctx.zone ?? "";
    return ctx.direction === "from_airport" ? `\u{1F6EC} ${ctx.airport}${ctx.flight ? ` (${ctx.flight})` : ""} \u2192 ${place}` : `\u{1F6EB} ${place} \u2192 ${ctx.airport}`;
  };
  const inWindow = (last) => !!last && opts.now.getTime() - new Date(last).getTime() < WINDOW_MS;
  const digits = (p) => (p ?? "").replace(/\D/g, "");
  let to = null, lastInbound = null, locale = "es-AR";
  let message = null, params = [];
  switch (kind) {
    case "notify.passenger.booking_received":
      return { send: false, reason: ctx.source === "whatsapp" ? "sent_in_chat" : "not_whatsapp", final: true };
    case "notify.passenger.confirmed":
    case "notify.passenger.cancelled": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone);
      lastInbound = ctx.passenger.lastInboundAt;
      if (kind.endsWith("confirmed")) {
        if (ctx.state !== "confirmed" || !ctx.driver) return { send: false, reason: "state_changed", final: true };
        const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
        const url = `${app}/reserva/${ctx.reference}?t=${token}`;
        message = { type: "text", text: say(locale, "nConfirmed", {
          ref: ctx.reference,
          route: route(locale),
          when: when2(ctx.pickupAt, locale),
          driver: ctx.driver.name.split(" ")[0],
          vehicle: ctx.driver.vehicle,
          plate: ctx.driver.plate,
          url
        }) };
        params = [ctx.reference, when2(ctx.pickupAt, locale), ctx.driver.name.split(" ")[0], `${ctx.driver.vehicle} ${ctx.driver.plate}`, url];
      } else {
        message = { type: "text", text: say(locale, "nCancelled", { ref: ctx.reference }) };
        params = [ctx.reference];
      }
      break;
    }
    case "notify.passenger.payment_due":
    case "notify.passenger.pickup_changed":
    case "notify.passenger.refund": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone);
      lastInbound = ctx.passenger.lastInboundAt;
      const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
      const url = `${app}/reserva/${ctx.reference}?t=${token}`;
      if (kind.endsWith("payment_due")) {
        if (ctx.state !== "held") return { send: false, reason: "state_changed", final: true };
        const price = ctx.amountMinor !== null && ctx.currency ? formatMoney(ctx.amountMinor, ctx.currency, locale) : "";
        message = {
          type: "cta",
          text: say(locale, "nPayDueCta", { ref: ctx.reference, route: route(locale), when: when2(ctx.pickupAt, locale), price }),
          button: say(locale, "btnPayNow"),
          url: `${url}&pagar=1`
        };
        params = [ctx.reference, when2(ctx.pickupAt, locale), price, url];
      } else if (kind.endsWith("pickup_changed")) {
        if (ctx.state === "cancelled" || ctx.state === "closed") return { send: false, reason: "state_changed", final: true };
        message = { type: "text", text: say(locale, "nPickupChanged", { ref: ctx.reference, when: when2(ctx.pickupAt, locale), url }) };
        params = [ctx.reference, when2(ctx.pickupAt, locale), url];
      } else {
        message = { type: "text", text: say(locale, "nRefund", { ref: ctx.reference }) };
        params = [ctx.reference];
      }
      break;
    }
    case "notify.passenger.on_the_way":
    case "notify.passenger.arrived": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone);
      lastInbound = ctx.passenger.lastInboundAt;
      if (ctx.state !== "confirmed" || !ctx.driver) return { send: false, reason: "state_changed", final: true };
      const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
      const url = `${app}/reserva/${ctx.reference}?t=${token}`;
      const first2 = ctx.driver.name.split(" ")[0];
      const car = `${ctx.driver.vehicle} \xB7 ${ctx.driver.plate}`;
      message = { type: "text", text: say(locale, kind.endsWith("on_the_way") ? "nOnTheWay" : "nArrived", { ref: ctx.reference, driver: first2, car, url }) };
      params = [first2, car, url];
      break;
    }
    case "notify.passenger.landed":
    case "notify.passenger.driver_spot": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone);
      lastInbound = ctx.passenger.lastInboundAt;
      if (ctx.state !== "confirmed" || !ctx.driver) return { send: false, reason: "state_changed", final: true };
      const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
      const url = `${app}/reserva/${ctx.reference}?t=${token}`;
      const first2 = ctx.driver.name.split(" ")[0];
      const car = `${ctx.driver.vehicle} \xB7 ${ctx.driver.plate}`;
      if (kind.endsWith("landed")) {
        if (ctx.arrival?.status && ctx.arrival.status !== "landed") return { send: false, reason: "already_updated", final: true };
        const meet = (locale === "en" ? ctx.arrival?.meetingPointEn : ctx.arrival?.meetingPoint) ?? "";
        message = {
          type: "buttons",
          text: say(locale, "nLanded", { ref: ctx.reference, driver: first2, car, meet, url }),
          buttons: ARRIVAL_STEPS.map((st) => ({ id: arrivalButtonId(ctx.bookingId, st), title: say(locale, `arr_${st}`) }))
        };
        params = [first2, car];
      } else {
        const spot = ctx.arrival?.driverSpot;
        if (!spot) return { send: false, reason: "no_spot", final: true };
        message = { type: "text", text: say(locale, "nDriverSpot", { ref: ctx.reference, driver: first2, car, spot, url }) };
        params = [first2, spot, url];
      }
      break;
    }
    case "notify.driver.arrival": {
      const d = ctx.driver;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      const st = ctx.arrival?.status;
      if (!st) return { send: false, reason: "no_update", final: true };
      to = digits(d.phone);
      lastInbound = d.lastInboundAt;
      const who = ctx.passenger.name.split(" ")[0] || "El pasajero";
      const news = say("es-AR", `nArr_${st}`, { name: who, door: ctx.arrival?.door ?? "" }) + (st === "outside" && ctx.arrival?.door ? say("es-AR", "nArrDoor", { door: ctx.arrival.door }) : "");
      message = { type: "cta", text: say("es-AR", "nDriverArrival", { ref: ctx.reference, news }), button: "Abrir la app", url: `${app}/chofer` };
      params = [ctx.reference, news];
      break;
    }
    case "notify.passenger.reminder":
    case "notify.passenger.rating": {
      locale = ctx.passenger.locale === "en" ? "en" : "es-AR";
      to = digits(ctx.passenger.phone);
      lastInbound = ctx.passenger.lastInboundAt;
      if (kind.endsWith("reminder")) {
        if (ctx.state !== "confirmed") return { send: false, reason: "state_changed", final: true };
        const token = await deriveStatusToken(opts.statusTokenSecret, ctx.operatorId, ctx.idempotencyKey);
        const url = `${app}/reserva/${ctx.reference}?t=${token}`;
        const driver = ctx.driver ? say(locale, "nReminderDriver", { driver: ctx.driver.name.split(" ")[0], vehicle: ctx.driver.vehicle, plate: ctx.driver.plate }) : "";
        message = { type: "text", text: say(locale, "nReminder", { ref: ctx.reference, route: route(locale), when: when2(ctx.pickupAt, locale), driver, url }) };
        params = [ctx.reference, when2(ctx.pickupAt, locale), url];
      } else {
        if (ctx.state !== "closed") return { send: false, reason: "state_changed", final: true };
        message = {
          type: "list",
          text: say(locale, "nRating", { ref: ctx.reference }),
          button: say(locale, "rateButton"),
          rows: [5, 4, 3, 2, 1].map((n) => ({ id: `rate:${ctx.bookingId}:${n}`, title: say(locale, `rate_${n}`) }))
        };
        params = [ctx.reference];
      }
      break;
    }
    case "notify.driver.pickup_changed": {
      const d = ctx.driver;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(d.phone);
      lastInbound = d.lastInboundAt;
      message = { type: "text", text: say(locale, "nDriverPickupChanged", { ref: ctx.reference, when: when2(ctx.pickupAt, locale), flight: ctx.flight ?? "" }) };
      params = [ctx.reference, when2(ctx.pickupAt, locale)];
      break;
    }
    case "notify.driver.offer": {
      const o = ctx.offer;
      if (!o) return { send: false, reason: "offer_not_found", final: true };
      if (o.status !== "open" || new Date(o.expiresAt) <= opts.now) return { send: false, reason: "offer_closed", final: true };
      if (!o.driver.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(o.driver.phone);
      lastInbound = o.driver.lastInboundAt;
      const earn = o.earningsMinor !== null && o.currency ? formatMoney(o.earningsMinor, o.currency, locale) : "\u2014";
      message = {
        type: "buttons",
        text: say(locale, "nOffer", {
          ref: ctx.reference,
          route: route(locale),
          when: when2(ctx.pickupAt, locale),
          pax: ctx.passengers,
          bags: ctx.largeBags,
          earn,
          expires: time(o.expiresAt)
        }),
        buttons: [{ id: `offer:${o.id}:a`, title: say(locale, "btnAccept") }, { id: `offer:${o.id}:d`, title: say(locale, "btnDecline") }]
      };
      params = [ctx.reference, when2(ctx.pickupAt, locale), earn];
      break;
    }
    case "notify.driver.passenger_pin": {
      const d = ctx.driver, pin = ctx.arrival?.pin;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!pin) return { send: false, reason: "no_pin", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(d.phone);
      lastInbound = d.lastInboundAt;
      const who = ctx.passenger.name.split(" ")[0] || "El pasajero";
      const ll = { lat: pin.lat.toFixed(6), lng: pin.lng.toFixed(6) };
      message = { type: "text", text: say("es-AR", "nDriverPin", { ref: ctx.reference, name: who, place: pin.place ? `: ${pin.place}` : "", ...ll }) };
      params = [ctx.reference, `${who}${pin.place ? ` \xB7 ${pin.place}` : ""}`, `https://www.google.com/maps/search/?api=1&query=${ll.lat},${ll.lng}`];
      break;
    }
    case "notify.driver.assigned":
    case "notify.driver.released": {
      const d = ctx.driver;
      if (!d) return { send: false, reason: "no_driver", final: true };
      if (!d.verified) return { send: false, reason: "driver_whatsapp_unverified", final: true };
      to = digits(d.phone);
      lastInbound = d.lastInboundAt;
      message = kind.endsWith("assigned") ? { type: "text", text: say(locale, "nAssigned", { ref: ctx.reference, route: route(locale), when: when2(ctx.pickupAt, locale) }) } : { type: "text", text: say(locale, "nReleased", { ref: ctx.reference }) };
      params = [ctx.reference, when2(ctx.pickupAt, locale)];
      break;
    }
    default:
      return { send: false, reason: "unknown_kind", final: true };
  }
  if (!to || to.length < 6) return { send: false, reason: "no_phone", final: true };
  if (inWindow(lastInbound)) return { send: true, to, message, conversationPhone: `+${to}` };
  const tpl = opts.templates[kind];
  if (!tpl) return { send: false, reason: "no_template", final: true };
  const m = {
    type: "template",
    name: tpl.name,
    language: tpl.language,
    params,
    ...kind === "notify.driver.offer" && ctx.offer ? { buttonPayloads: [`offer:${ctx.offer.id}:a`, `offer:${ctx.offer.id}:d`] } : {},
    ...kind === "notify.passenger.landed" ? { buttonPayloads: ARRIVAL_STEPS.map((st) => arrivalButtonId(ctx.bookingId, st)) } : {}
  };
  return { send: true, to, message: m, conversationPhone: `+${to}` };
}
function composeTextJob(kind, payload, lastInboundAt, opts) {
  const to = String(payload.phone ?? "").replace(/\D/g, "");
  const text2 = String(payload.text ?? "").trim();
  if (to.length < 6) return { send: false, reason: "no_phone", final: true };
  if (!text2) return { send: false, reason: "no_text", final: true };
  const age = lastInboundAt ? opts.now.getTime() - new Date(lastInboundAt).getTime() : Infinity;
  const inWindow = age < WINDOW_MS;
  if (kind === "notify.passenger.nudge") {
    if (!inWindow) return { send: false, reason: "window_closed", final: true };
    if (age < 30 * 6e4) return { send: false, reason: "passenger_active", final: true };
    return { send: true, to, message: { type: "text", text: text2 }, conversationPhone: `+${to}` };
  }
  if (kind !== "notify.staff.alert") return { send: false, reason: "unknown_kind", final: true };
  if (inWindow) return { send: true, to, message: { type: "text", text: text2 }, conversationPhone: `+${to}` };
  const tpl = opts.templates[kind];
  if (!tpl) return { send: false, reason: "no_template", final: true };
  const line = text2.replace(/\s*\n+\s*/g, " \xB7 ").replace(/\s{2,}/g, " ").slice(0, 900);
  return { send: true, to, message: { type: "template", name: tpl.name, language: tpl.language, params: [line] }, conversationPhone: `+${to}` };
}

// supabase/functions/_shared/whatsapp/service.ts
var kindOf = (m) => m.type === "buttons" || m.type === "list" || m.type === "flow" ? "interactive" : m.type;
async function sendAndRecord(deps2, conversationId, to, m, sentBy = null) {
  const id = await deps2.db.recordMessage(conversationId, "out", null, kindOf(m), m, previewOf(m), "queued", sentBy);
  const r = await deps2.sender.send(to, m);
  if (id) await deps2.db.markSent(id, r.id ?? null, r.error ? "failed" : "sent", r.error ?? null);
  return r;
}
async function processWebhook(parsed, deps2) {
  const log2 = deps2.log ?? (() => {
  });
  for (const s of parsed.statuses) await applyStatus(deps2, s);
  const line = deps2.driverLine;
  if (line && parsed.phoneNumberId === line.phoneId) {
    let handled2 = 0, skipped2 = 0;
    const cfg2 = parsed.messages.length ? await deps2.config() : null;
    for (const raw of parsed.messages) {
      if (!await deps2.db.inboxClaim(cfg2.operatorId, `dl:${raw.id}`)) {
        skipped2++;
        continue;
      }
      const msg = await heard(raw, "driver", deps2);
      try {
        if (msg.type === "audio") {
          await line.sender.send(msg.from, { type: "text", text: VOICE_FAILED.es });
          handled2++;
          continue;
        }
        const replies = await handleDriverLine(msg, {
          event: (wa, ev, lat, lng, name) => deps2.db.driverLineEvent(cfg2.operatorId, wa, ev, lat, lng, name),
          respond: (d, o, a) => deps2.db.driverRespond(d, o, a),
          appUrl: deps2.publicAppUrl
        });
        for (const r of replies) {
          const s = await line.sender.send(msg.from, r);
          if (s.error) log2({ level: "warn", where: "driver-line-send", error: s.error });
        }
        handled2++;
      } catch (e) {
        log2({ level: "error", where: "driver-line", msg: msg.id, error: String(e?.message ?? e).slice(0, 300) });
      } finally {
        await deps2.db.inboxDone(`dl:${msg.id}`);
      }
    }
    return { handled: handled2, skipped: skipped2 };
  }
  if (parsed.calls.length) {
    const cfg2 = await deps2.config();
    for (const c of parsed.calls) {
      try {
        if (c.event === "connect" && c.answerSdp) {
          if (deps2.voiceBot?.connect) await deps2.voiceBot.connect(c.id, c.answerSdp);
          log2({ level: "info", where: "wa-call", call: c.id, staffAnswered: true });
          continue;
        }
        if (c.event === "connect" && c.from && c.sdp) {
          const route = await deps2.db.callRoute(cfg2.operatorId);
          if (route.mode === "bot" && await routeToBot(deps2, cfg2.operatorId, c.id, c.from, c.profileName ?? null, c.sdp, log2, route)) continue;
          await deps2.db.callIncoming(cfg2.operatorId, c.id, c.from, c.profileName ?? null, c.sdp);
          if (route.mode === "desk" && route.overflow && deps2.voiceBot && deps2.db.callOverflowClaim) {
            const busy = deps2.db.deskBusy ? await deps2.db.deskBusy(cfg2.operatorId).catch(() => false) : false;
            if (!busy) await (deps2.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))((route.ringSeconds ?? 20) * 1e3);
            await overflowToBot(deps2, c.id, route, busy ? "busy" : "no_answer", log2);
          }
        } else if (c.event === "terminate") {
          const known = deps2.voiceBot ? await deps2.db.callByProvider(c.id) : null;
          if (known?.handledBy === "bot") await deps2.voiceBot.disconnect(c.id).catch(() => {
          });
          await deps2.db.callTerminated(c.id, c.status ?? "COMPLETED", c.duration ?? null, c.error ?? null);
        }
      } catch (e) {
        log2({ level: "error", where: "wa-call", call: c.id, error: String(e?.message ?? e).slice(0, 300) });
      }
    }
  }
  let handled = 0, skipped = 0;
  const cfg = parsed.messages.length ? await deps2.config() : null;
  for (const raw of parsed.messages) {
    if (!await deps2.db.inboxClaim(cfg.operatorId, `msg:${raw.id}`)) {
      skipped++;
      continue;
    }
    const msg = await heard(raw, "main", deps2);
    try {
      await handleOne(msg, cfg, deps2);
      handled++;
    } catch (e) {
      log2({ level: "error", where: "wa-webhook", msg: msg.id, error: String(e?.message ?? e).slice(0, 300) });
    } finally {
      await deps2.db.inboxDone(`msg:${msg.id}`);
    }
  }
  return { handled, skipped };
}
async function applyStatus(deps2, s) {
  await deps2.db.statusUpdate(s.id, s.status, s.error ?? null);
}
async function handleOne(msg, cfg, deps2) {
  const now = deps2.now?.() ?? /* @__PURE__ */ new Date();
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await deps2.db.openConversation(cfg.operatorId, msg.from, msg.profileName ?? null);
    if (attempt === 0) {
      await deps2.db.recordMessage(row.id, "in", msg.id, msg.rawType, sanitize(msg), inboundPreview(msg), "received");
    }
    if (row.handoff_owner) return;
    const kind = deps2.driverLine && row.kind === "driver" && !/^offer:/.test(String(msg.replyId ?? "")) ? "passenger" : row.kind;
    const conv = {
      id: row.id,
      operatorId: row.operator_id,
      waId: row.wa_id,
      profileName: row.profile_name,
      kind,
      driverId: row.driver_id,
      locale: row.locale,
      step: row.step ?? "menu",
      draft: row.draft ?? {}
    };
    const r = await handleMessage(conv, msg, {
      cfg,
      now,
      store: deps2.store,
      ai: deps2.ai ?? null,
      statusTokenSecret: deps2.statusTokenSecret,
      publicAppUrl: deps2.publicAppUrl,
      bookingsForPhone: (phone) => deps2.db.bookingsForPhone(cfg.operatorId, phone),
      driverRespond: (d, o, a) => deps2.db.driverRespond(d, o, a),
      cancelBooking: deps2.db.passengerCancel ? (phone, ref, ok) => deps2.db.passengerCancel(cfg.operatorId, phone, ref, ok, "whatsapp") : void 0,
      bookingForChange: deps2.db.bookingForChange ? (phone, ref) => deps2.db.bookingForChange(cfg.operatorId, phone, ref) : void 0,
      changeBooking: deps2.db.passengerChange ? (phone, ref, q, h, ok) => deps2.db.passengerChange(cfg.operatorId, phone, ref, q, h, ok, "whatsapp") : void 0,
      rate: deps2.db.rate ? (phone, id, n, c) => deps2.db.rate(cfg.operatorId, phone, id, n, c) : void 0,
      arrival: deps2.db.arrival ? (phone, id, st, door) => deps2.db.arrival(cfg.operatorId, phone, id, st, door) : void 0,
      currentTrip: deps2.db.currentTrip ? (phone) => deps2.db.currentTrip(cfg.operatorId, phone) : void 0,
      passengerPin: deps2.db.passengerPin ? (phone, id, lat, lng, place) => deps2.db.passengerPin(cfg.operatorId, phone, id, lat, lng, place) : void 0,
      atPoint: deps2.db.atPoint ? (phone, code) => deps2.db.atPoint(cfg.operatorId, phone, code) : void 0,
      assistant: deps2.assistant ?? null,
      customerContext: deps2.db.customerContext ? (phone) => deps2.db.customerContext(cfg.operatorId, phone) : void 0,
      dateFlowId: deps2.templates?.["flow.datetime"]?.name ?? null,
      geocoder: deps2.geocoder?.() ?? null,
      flights: deps2.flights?.(cfg, conv.waId) ?? null,
      reviewImage: deps2.reviewImage ?? null
    });
    const saved = await deps2.db.saveConversation(row.id, row.version, r.step, r.draft, r.locale, r.bookingId ?? null, r.needsStaff ? true : null);
    if (saved === null) continue;
    for (const m of r.replies) await sendAndRecord(deps2, row.id, row.wa_id, m);
    return;
  }
  throw new Error("conversation_busy");
}
var VOICE_FAILED = {
  es: "\u{1F3A4} No pude entender el audio. \xBFMe lo mand\xE1s de nuevo o lo escrib\xEDs?",
  en: "\u{1F3A4} I couldn't make out the voice note. Could you send it again or type it?"
};
async function heard(m, line, deps2) {
  if (m.type !== "audio" || !m.audio || !deps2.transcribe) return m;
  try {
    const text2 = (await deps2.transcribe(m.audio.id, line))?.replace(/\s+/g, " ").trim();
    if (text2) return { ...m, type: "text", text: text2.slice(0, 2e3), voice: true };
  } catch (e) {
    deps2.log?.({ level: "warn", where: "voice-note", msg: m.id, error: String(e?.message ?? e).slice(0, 200) });
  }
  return m;
}
function inboundPreview(m) {
  if (m.type === "text") return m.voice ? `\u{1F3A4} ${m.text ?? ""}` : m.text ?? "";
  if (m.type === "audio") return "\u{1F3A4} (audio)";
  if (m.type === "reply") return `\u25B8 ${m.replyTitle ?? m.replyId}`;
  if (m.type === "flow") return `\u{1F4C5} ${Object.values(m.flow ?? {}).join(" ")}`.trim();
  if (m.type === "location") return `\u{1F4CD} ${m.location?.name ?? ""} ${m.location?.address ?? ""} (${m.location?.lat.toFixed(5)}, ${m.location?.lng.toFixed(5)})`.trim();
  return `(${m.rawType})`;
}
function sanitize(m) {
  return { type: m.type, text: m.text, replyId: m.replyId, replyTitle: m.replyTitle, location: m.location, flow: m.flow, rawType: m.rawType, voice: m.voice };
}
async function processOutbox(deps2, limit = 20) {
  const cfg = await deps2.config();
  const now = deps2.now?.() ?? /* @__PURE__ */ new Date();
  const jobs = await deps2.db.outboxClaim(limit);
  let sent = 0, skipped = 0, failed = 0;
  for (const job of jobs) {
    try {
      if (job.kind === "notify.staff.alert" || job.kind === "notify.passenger.nudge") {
        const last = deps2.db.lastInbound ? await deps2.db.lastInbound(cfg.operatorId, String(job.payload.phone ?? "")).catch(() => null) : null;
        const c2 = composeTextJob(job.kind, job.payload, last, { now, templates: deps2.templates ?? {} });
        if (!c2.send) {
          await deps2.db.outboxFinish(job.id, true, c2.reason, false);
          skipped++;
          continue;
        }
        const conv = await deps2.db.openConversationForNotify(cfg.operatorId, c2.to);
        const r2 = conv ? await sendAndRecord(deps2, conv, c2.to, c2.message) : await deps2.sender.send(c2.to, c2.message);
        if (r2.error) {
          const permanent = /^4\d\d /.test(r2.error) && !/^429 /.test(r2.error);
          await deps2.db.outboxFinish(job.id, false, r2.error, permanent);
          failed++;
        } else {
          await deps2.db.outboxFinish(job.id, true, null, false);
          sent++;
        }
        continue;
      }
      const ctx = await deps2.db.notificationContext(job.kind, job.payload);
      const drv = ctx?.offer?.driver ?? (job.kind.startsWith("notify.driver.") ? ctx?.driver : null);
      let viaLine = false;
      if (drv?.phone && deps2.driverLine && deps2.db.driverLineSeen) {
        const seen = await deps2.db.driverLineSeen(cfg.operatorId, drv.phone).catch(() => null);
        drv.lastInboundAt = seen && now.getTime() - new Date(seen).getTime() < 23.5 * 36e5 ? seen : null;
        viaLine = true;
      }
      const opts = { now, timezone: cfg.timezone, publicAppUrl: deps2.publicAppUrl, statusTokenSecret: deps2.statusTokenSecret, templates: deps2.templates ?? {} };
      const c = await composeNotification(job.kind, ctx, opts);
      let r;
      if (viaLine) {
        if (!c.send) {
          await deps2.db.outboxFinish(job.id, true, c.reason, false);
          skipped++;
          continue;
        }
        r = await deps2.driverLine.sender.send(c.to, c.message);
        if (r.error) (deps2.log ?? (() => {
        }))({ level: "warn", where: "driver-line-notify", kind: job.kind, error: r.error.slice(0, 200) });
      } else {
        if (!c.send) {
          await deps2.db.outboxFinish(job.id, true, c.reason, false);
          skipped++;
          continue;
        }
        const conv = await deps2.db.openConversationForNotify(cfg.operatorId, c.to);
        r = conv ? await sendAndRecord(deps2, conv, c.to, c.message) : await deps2.sender.send(c.to, c.message);
      }
      if (r.error) {
        const permanent = /^4\d\d /.test(r.error) && !/^429 /.test(r.error);
        await deps2.db.outboxFinish(job.id, false, r.error, permanent);
        failed++;
      } else {
        await deps2.db.outboxFinish(job.id, true, null, false);
        sent++;
      }
    } catch (e) {
      await deps2.db.outboxFinish(job.id, false, String(e?.message ?? e).slice(0, 300), false);
      failed++;
    }
  }
  return { sent, skipped, failed };
}
async function callAction(deps2, userId, isStaffOf, input) {
  const api = deps2.calls;
  if (!api) return { status: 503, body: { error: { code: "whatsapp_not_configured" } } };
  const id = String(input.callId ?? "");
  const action = String(input.action ?? "");
  if (!/^[0-9a-f-]{36}$/.test(id) || !["accept", "reject", "terminate"].includes(action)) return { status: 400, body: { error: { code: "invalid_request" } } };
  const call = await deps2.db.callGet(id);
  if (!call) return { status: 404, body: { error: { code: "call_not_found" } } };
  if (!await isStaffOf(call.operator_id)) return { status: 403, body: { error: { code: "forbidden" } } };
  if (action === "accept") {
    const sdp = String(input.sdp ?? "");
    if (!sdp.startsWith("v=0") || sdp.length > 2e4) return { status: 400, body: { error: { code: "invalid_sdp" } } };
    const claimed = await deps2.db.callClaim(id, userId);
    if (!claimed) return { status: 409, body: { error: { code: call.status === "ringing" ? "call_taken" : `call_${call.status}` } } };
    const pre = await api.action(call.provider_call_id, "pre_accept", sdp);
    const acc = pre.ok ? await api.action(call.provider_call_id, "accept", sdp) : pre;
    if (!acc.ok) {
      await deps2.db.callSet(id, "failed", acc.error ?? "accept_failed");
      return { status: 502, body: { error: { code: "accept_failed", message: acc.error } } };
    }
    await deps2.db.callSet(id, "active");
    return { status: 200, body: { status: "active" } };
  }
  if (action === "reject") {
    if (call.status !== "ringing") return { status: 409, body: { error: { code: `call_${call.status}` } } };
    const r2 = await api.action(call.provider_call_id, "reject");
    await deps2.db.callSet(id, "rejected", r2.ok ? null : r2.error);
    return { status: 200, body: { status: "rejected" } };
  }
  if (!["answering", "active"].includes(call.status)) return { status: 409, body: { error: { code: `call_${call.status}` } } };
  const r = await api.action(call.provider_call_id, "terminate");
  await deps2.db.callSet(id, "ended", r.ok ? null : r.error);
  return { status: 200, body: { status: "ended" } };
}
function fishAttrs(deps2) {
  const f = deps2.templates?.["fish.agent"];
  return f && f.language === "fish" && /^[a-z0-9]{16,64}$/i.test(f.name) ? { stt_engine: "fish", stt_fish_agent: f.name } : {};
}
async function overflowToBot(deps2, callId, route, why, log2) {
  if (!deps2.voiceBot || !deps2.voiceSecret || !deps2.voiceToolUrl || !deps2.db.callOverflowClaim) return false;
  const room = `stt-call-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const claim = await deps2.db.callOverflowClaim(callId, room);
  if (!claim) return false;
  const phone = `+${claim.waId.replace(/\D/g, "")}`;
  try {
    await deps2.voiceBot.accept({ callId, sdp: claim.sdp, room, callerPhone: phone, attributes: {
      bcu_assistant: VOICE_ASSISTANT,
      caller_phone: phone,
      caller_name: claim.name ?? "",
      wa_call_id: callId,
      stt_token: await voiceToken(deps2.voiceSecret, callId),
      stt_api: deps2.voiceToolUrl,
      stt_voice: route.voiceId ?? "",
      ...fishAttrs(deps2)
    } });
    log2({ level: "info", where: "wa-voice-overflow", call: callId, why });
    return true;
  } catch (e) {
    log2({ level: "error", where: "wa-voice-overflow", call: callId, error: String(e?.message ?? e).slice(0, 300) });
    await deps2.db.callOverflowRelease?.(callId).catch(() => {
    });
    return false;
  }
}
async function routeToBot(deps2, operatorId, callId, waId, name, sdp, log2, route) {
  if (!deps2.voiceBot || !deps2.voiceSecret || !deps2.voiceToolUrl) return false;
  if (route.mode !== "bot") return false;
  const room = `stt-call-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const phone = `+${waId.replace(/\D/g, "")}`;
  let saved = false;
  try {
    await deps2.db.callBotStarted(operatorId, callId, waId, name, room);
    saved = true;
    await deps2.voiceBot.accept({ callId, sdp, room, callerPhone: phone, attributes: {
      bcu_assistant: VOICE_ASSISTANT,
      caller_phone: phone,
      caller_name: name ?? "",
      wa_call_id: callId,
      stt_token: await voiceToken(deps2.voiceSecret, callId),
      stt_api: deps2.voiceToolUrl,
      stt_voice: route.voiceId ?? "",
      ...fishAttrs(deps2)
    } });
    return true;
  } catch (e) {
    log2({ level: "error", where: "wa-voice-bot", call: callId, error: String(e?.message ?? e).slice(0, 300) });
    if (saved) await deps2.db.callBotFallback?.(callId, sdp).catch(() => {
    });
    return false;
  }
}

// supabase/functions/whatsapp/index.ts
function serviceKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    const first2 = Object.values(JSON.parse(keys))[0];
    if (first2) return first2;
  }
  throw new Error("missing service role / secret key");
}
var env = (k) => Deno.env.get(k) ?? "";
var SUPABASE_URL = env("SUPABASE_URL");
var KEY = serviceKey();
var db = createClient2(SUPABASE_URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
var store = new SupabaseStore(SUPABASE_URL, KEY);
var SLUG = env("OPERATOR_SLUG") || "soytutaxi";
var PUBLIC_APP_URL = env("PUBLIC_APP_URL") || "https://bcuproject.github.io/soytutaxi";
var STATUS_SECRET = env("STATUS_TOKEN_SECRET") || `status:${KEY}`;
var CORS = {
  "access-control-allow-origin": env("ALLOWED_ORIGINS") || "*",
  "access-control-allow-headers": "authorization, content-type, apikey, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS"
};
var WEB_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-max-age": "86400"
};
var json = (status3, body) => new Response(JSON.stringify(body), { status: status3, headers: { ...CORS, "content-type": "application/json" } });
var log = (o) => console.log(JSON.stringify({ fn: "whatsapp", ...o }));
var envTemplates = {};
try {
  envTemplates = JSON.parse(env("WHATSAPP_TEMPLATES") || "{}");
} catch {
  log({ level: "warn", msg: "WHATSAPP_TEMPLATES is not valid JSON" });
}
var SEC = secretSource(db, env);
var sec = (k) => SEC.get(k);
var RT = {
  phoneId: env("WHATSAPP_PHONE_NUMBER_ID"),
  wabaId: env("WHATSAPP_WABA_ID"),
  templates: envTemplates,
  at: 0
};
async function refreshRuntime(force = false) {
  if (!force && Date.now() - RT.at < 3e4) return;
  RT.at = Date.now();
  try {
    const { data } = await db.rpc("wa_runtime_get");
    RT.phoneId = env("WHATSAPP_PHONE_NUMBER_ID") || data?.phoneNumberId || "";
    RT.wabaId = env("WHATSAPP_WABA_ID") || data?.wabaId || "";
    RT.templates = { ...data?.templates ?? {}, ...envTemplates };
  } catch {
  }
}
async function rpc(fn, args) {
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    if (error.message && /^[a-z_]+$/.test(error.message)) throw new ApiError(Number(error.details) || 400, error.message, error.hint ?? error.message);
    throw new Error(`${fn}: ${error.message}`);
  }
  return data;
}
var waDb = {
  openConversation: (op, wa, name) => rpc("wa_open_conversation", { p_operator: op, p_wa_id: wa, p_profile_name: name }),
  saveConversation: (id, v, step, draft, locale, lastBooking, needsStaff) => rpc("wa_save_conversation", { p_id: id, p_expected_version: v, p_step: step, p_draft: draft, p_locale: locale, p_last_booking: lastBooking, p_needs_staff: needsStaff }),
  recordMessage: (c, dir, pid, kind, body, preview, status3, sentBy = null) => rpc("wa_record_message", { p_conversation: c, p_direction: dir, p_provider_id: pid, p_kind: kind, p_body: body, p_preview: preview, p_status: status3, p_sent_by: sentBy }),
  markSent: (id, pid, status3, error = null) => rpc("wa_mark_sent", { p_message: id, p_provider_id: pid, p_status: status3, p_error: error }),
  statusUpdate: (pid, status3, error = null) => rpc("wa_status_update", { p_provider_id: pid, p_status: status3, p_error: error }),
  inboxClaim: (op, key) => rpc("wa_inbox_claim", { p_operator: op, p_event_key: key }),
  inboxDone: (key) => rpc("wa_inbox_done", { p_event_key: key }),
  bookingsForPhone: (op, phone) => rpc("wa_bookings_for_phone", { p_operator: op, p_phone: phone }),
  driverRespond: (d, o, a) => rpc("wa_driver_respond", { p_driver: d, p_offer: o, p_accept: a }),
  driverLineEvent: (op, wa, ev, lat, lng, name) => rpc("wa_driver_line", { p_operator: op, p_wa: wa, p_event: ev, p_lat: lat ?? null, p_lng: lng ?? null, p_name: name ?? null }),
  driverLineSeen: (op, wa) => rpc("wa_driver_line_seen", { p_operator: op, p_wa: wa }),
  lastInbound: (op, wa) => rpc("wa_last_inbound", { p_operator: op, p_wa: wa }),
  customerContext: (op, phone) => rpc("wa_customer_context", { p_operator: op, p_phone: phone }),
  callTranscript: (id, t) => rpc("wa_call_transcript", { p_call_id: id, p_transcript: t }),
  callTransferRequest: (id, reason) => rpc("wa_call_transfer_request", { p_call_id: id, p_reason: reason }),
  callTransferFailed: (id) => rpc("wa_call_transfer_failed", { p_call_id: id }),
  callTransferAnswered: (id, by) => rpc("wa_call_transfer_answered", { p_call_id: id, p_by: by }),
  async callTransferClaim(id, user) {
    const r = await rpc("wa_call_transfer_claim", { p_call: id, p_user: user });
    return r?.id ? r : null;
  },
  passengerCancel: (op, phone, ref, ok, via) => rpc("wa_passenger_cancel", { p_operator: op, p_phone: phone, p_reference: ref, p_confirm: ok, p_via: via }),
  bookingForChange: (op, phone, ref) => rpc("wa_booking_for_change", { p_operator: op, p_phone: phone, p_reference: ref }),
  passengerChange: (op, phone, ref, q, h, ok, via) => rpc("wa_passenger_change", {
    p_operator: op,
    p_phone: phone,
    p_reference: ref,
    p_quote: q,
    p_session_hash: h,
    p_confirm: ok,
    p_via: via
  }),
  rate: (op, phone, id, n, c) => rpc("wa_rate", { p_operator: op, p_phone: phone, p_booking: id, p_score: n, p_comment: c }),
  arrival: (op, phone, id, st, door) => rpc("wa_arrival", { p_operator: op, p_phone: phone, p_booking: id, p_status: st, p_door: door }),
  currentTrip: (op, phone) => rpc("wa_current_trip", { p_operator: op, p_phone: phone }),
  passengerPin: (op, phone, id, lat, lng, place) => rpc("wa_passenger_pin", { p_operator: op, p_phone: phone, p_booking: id, p_lat: lat, p_lng: lng, p_place: place }),
  atPoint: (op, phone, code) => rpc("wa_at_point", { p_operator: op, p_phone: phone, p_code: code }),
  outboxClaim: (limit) => rpc("wa_outbox_claim", { p_limit: limit }),
  outboxFinish: (job, ok, error, final) => rpc("wa_outbox_finish", { p_job: job, p_ok: ok, p_error: error, p_final: final }),
  notificationContext: (kind, payload) => rpc("wa_notification_context", { p_kind: kind, p_payload: payload }),
  openConversationForNotify: (op, wa) => rpc("wa_open_conversation_for_notify", { p_operator: op, p_wa_id: wa }),
  callIncoming: (op, id, wa, name, sdp) => rpc("wa_call_incoming", { p_operator: op, p_call_id: id, p_wa_id: wa, p_name: name, p_sdp: sdp }),
  callTerminated: (id, status3, duration, error) => rpc("wa_call_terminated", { p_call_id: id, p_status: status3, p_duration: duration, p_error: error }),
  async callGet(id) {
    const { data, error } = await db.from("wa_calls").select("id, operator_id, provider_call_id, status, answered_by").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return data ?? null;
  },
  async callClaim(id, user) {
    const r = await rpc("wa_call_claim", { p_call: id, p_user: user });
    return r?.id ? r : null;
  },
  callSet: async (id, status3, error = null) => {
    await rpc("wa_call_set", { p_call: id, p_status: status3, p_error: error });
  },
  callRoute: (op) => rpc("wa_call_route", { p_operator: op }),
  deskBusy: (op) => rpc("wa_desk_busy", { p_operator: op }),
  callOverflowClaim: (id, room) => rpc("wa_call_overflow_claim", { p_call_id: id, p_room: room }),
  callOverflowRelease: (id) => rpc("wa_call_overflow_release", { p_call_id: id }).then(() => {
  }),
  callBotStarted: (op, id, wa, name, room) => rpc("wa_call_bot_started", { p_operator: op, p_call_id: id, p_wa_id: wa, p_name: name, p_room: room }),
  callBotFallback: (id, sdp) => rpc("wa_call_bot_fallback", { p_call_id: id, p_sdp: sdp }).then(() => {
  }),
  async callByProvider(id) {
    const { data, error } = await db.from("wa_calls").select("*").eq("provider_call_id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? {
      operatorId: data.operator_id,
      providerCallId: data.provider_call_id,
      phone: data.phone_e164,
      waId: data.wa_id,
      name: data.caller_name,
      status: data.status,
      handledBy: data.handled_by,
      endedAt: data.ended_at,
      conversationId: data.conversation_id,
      botRoom: data.bot_room ?? null,
      channel: data.channel === "web" ? "web" : "whatsapp",
      bookingId: data.booking_id ?? null,
      wantsCallback: !!data.wants_callback,
      transferRequested: !!data.transfer_requested_at,
      note: data.bot_note ?? null
    } : null;
  },
  callNote: async (id, note, callback) => {
    await rpc("wa_call_bot_note", { p_call_id: id, p_note: note, p_callback: callback });
  }
};
function transferTranslateOn() {
  return RT.templates["transfer.translate"]?.language === "on";
}
async function ringStaff(call) {
  const to = (RT.templates["transfer.whatsapp"]?.name ?? "").replace(/\D/g, "");
  if (!to || RT.templates["transfer.whatsapp"]?.language === "off") return { ok: false, reason: "not_set" };
  if (!call.botRoom) return { ok: false, reason: "no_room" };
  const bot = configured() && sec("LIVEKIT_URL") && sec("LIVEKIT_API_KEY") && sec("LIVEKIT_API_SECRET") ? liveKitVoiceBot({ url: sec("LIVEKIT_URL"), apiKey: sec("LIVEKIT_API_KEY"), apiSecret: sec("LIVEKIT_API_SECRET"), phoneNumberId: RT.phoneId, waToken: sec("WHATSAPP_ACCESS_TOKEN") }) : null;
  if (!bot?.dial) return { ok: false, reason: "voice_not_configured" };
  try {
    const id = await bot.dial({
      room: call.botRoom,
      to,
      identity: `desk-wa-${to}`,
      name: "Central",
      ringSeconds: 40,
      attributes: { stt_translate: transferTranslateOn() ? "on" : "off" }
    });
    log({ level: "info", where: "transfer", rang: to.slice(-4), staffCall: id });
    return { ok: true };
  } catch (e) {
    const msg = String(e?.message ?? e);
    log({ level: "warn", where: "transfer", rang: to.slice(-4), error: msg.slice(0, 300) });
    if (/permission|138006|138013|not.?allowed/i.test(msg)) {
      await sender.send(to, {
        type: "call_permission",
        text: "Para pasarte las llamadas de los clientes cuando piden hablar con una persona, permit\xED que este n\xFAmero te llame por WhatsApp."
      }).catch((err) => log({ level: "warn", where: "transfer", permissionRequest: String(err?.message ?? err).slice(0, 200) }));
      return { ok: false, reason: "needs_permission" };
    }
    return { ok: false, reason: "dial_failed" };
  }
}
var DESK_ROLES = ["admin", "dispatcher", "agent"];
async function staffOf(userId, operatorId) {
  const { data } = await db.from("memberships").select("role").eq("operator_id", operatorId).eq("user_id", userId).eq("active", true);
  return (data ?? []).some((r) => DESK_ROLES.includes(r.role));
}
async function staffUser(req) {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer) return null;
  const { data: u } = await db.auth.getUser(bearer);
  return u?.user ?? null;
}
var configured = () => !!(sec("WHATSAPP_ACCESS_TOKEN") && RT.phoneId);
var sender = { send: (to, m) => graphSender(RT.phoneId, sec("WHATSAPP_ACCESS_TOKEN")).send(to, m) };
var AI = { key: "", ai: null, assistant: null };
function aiNow() {
  const key = sec("AI_API_KEY");
  if (key !== AI.key) {
    const c = { apiKey: key, baseUrl: sec("AI_BASE_URL") || void 0, model: sec("AI_MODEL") || void 0 };
    Object.assign(AI, { key, ai: key ? makeExtractor(c) : null, assistant: key ? makeAssistant(c) : null });
  }
  return AI;
}
var geoKey = "";
var geoImpl = null;
function geocoderNow() {
  const k = sec("GOOGLE_MAPS_API_KEY");
  if (k !== geoKey) {
    geoKey = k;
    geoImpl = k ? withKnownPlaces(googleGeocoder(k), async (t) => (await rpc("known_place_find", { p_operator: null, p_text: t }).catch(() => []))?.[0] ?? null) : null;
  }
  return geoImpl;
}
var flightKey = "";
var flightImpl = null;
function flightsNow() {
  const av = sec("AVIATIONSTACK_API_KEY"), adb = sec("FLIGHTS_API_KEY");
  const k = av ? `av:${av}` : adb ? `adb:${adb}` : "";
  if (k !== flightKey) {
    flightKey = k;
    flightImpl = av ? aviationStack({ key: av }) : adb ? aeroDataBox({ key: adb, via: sec("FLIGHTS_PROVIDER") === "rapidapi" ? "rapidapi" : "apimarket" }) : null;
  }
  return flightImpl;
}
async function flightStatus(flight, date, tz, ours = ["EZE", "AEP"]) {
  const p = flightsNow();
  if (!p) return null;
  const list = await p.flight(flight, date);
  const f = list.find((x) => ours.includes(x.airport)) ?? list[0];
  if (!f) return null;
  const hhmm2 = (iso2) => iso2 ? new Intl.DateTimeFormat("es-AR", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso2)) : null;
  return {
    flight: f.number,
    airline: f.airline || null,
    from: f.other.city || f.other.iata,
    arrivesAt: f.airport,
    date: f.date,
    status: f.status,
    scheduledLanding: hhmm2(f.scheduled),
    estimatedLanding: hhmm2(f.estimated),
    landedAt: hhmm2(f.actual),
    terminal: f.terminal,
    belt: f.belt
  };
}
var flightCache = /* @__PURE__ */ new Map();
async function cachedFor(key, ms, fn) {
  const hit = flightCache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v;
  const v = await fn();
  if (flightCache.size > 500) flightCache.clear();
  flightCache.set(key, { at: Date.now(), v });
  return v;
}
function waFlights(cfg, waId) {
  const p = flightsNow();
  const ours = offeredAirports(cfg).map((a) => a.iata);
  return {
    route: p?.route ? (dep, arr) => cachedFor(`route:${dep}:${arr}`, 15 * 6e4, () => p.route(dep, arr)) : void 0,
    async status(flight, date) {
      try {
        if (!p) throw new Error("no_flight_provider");
        const list = await cachedFor(`status:${flight}:${date}`, 5 * 6e4, () => p.flight(flight, date));
        const f = list.find((x) => ours.includes(x.airport)) ?? list[0];
        if (!f) return null;
        const tz = tzOf(cityByIata(f.airport) ?? cityByIata("EZE"));
        const hm = (iso2) => iso2 ? localParts(iso2, tz).time : null;
        return {
          flight: f.number,
          airline: f.airline || null,
          from: f.other.iata,
          to: f.airport || null,
          date: f.date,
          status: f.status,
          scheduled: hm(f.scheduled),
          estimated: hm(f.estimated),
          landed: hm(f.actual),
          terminal: f.terminal,
          belt: f.belt
        };
      } catch (e) {
        log({ level: "warn", where: "wa-flight-status", flight, error: String(e?.message ?? e).slice(0, 200) });
        return cfg.demoMode ? simulatedStatus(flight, date, /* @__PURE__ */ new Date()) : null;
      }
    },
    order: async (o) => {
      const order2 = {
        name: o.name,
        passengers: o.passengers,
        from: o.from,
        to: o.to,
        flight: o.offer.number,
        airline: o.offer.airline,
        departs: o.offer.departs,
        arrives: o.offer.arrives,
        totalMinor: o.totalMinor,
        currency: o.currency
      };
      try {
        const r = await rpc("wa_flight_order_demo", { p_operator: cfg.operatorId, p_wa_id: waId, p_order: order2 });
        return { pnr: r.pnr };
      } catch {
        const pnr = demoPnr(`${waId}-${o.offer.id}-${Date.now()}`);
        const { error } = await db.from("audit_log").insert({
          operator_id: cfg.operatorId,
          actor_kind: "passenger",
          action: "flight.order_demo",
          entity: "flight_orders",
          detail: { ...order2, waId, pnr, demo: true }
        });
        if (error) log({ level: "warn", where: "wa-flight-order", error: error.message.slice(0, 200) });
        return { pnr };
      }
    }
  };
}
var deps = {
  db: waDb,
  store,
  sender,
  log,
  statusTokenSecret: STATUS_SECRET,
  publicAppUrl: PUBLIC_APP_URL,
  get templates() {
    return RT.templates;
  },
  get ai() {
    return aiNow().ai;
  },
  get assistant() {
    return aiNow().assistant;
  },
  get calls() {
    return configured() ? graphCalls(RT.phoneId, sec("WHATSAPP_ACCESS_TOKEN")) : void 0;
  },
  get voiceBot() {
    return configured() && sec("LIVEKIT_URL") && sec("LIVEKIT_API_KEY") && sec("LIVEKIT_API_SECRET") ? liveKitVoiceBot({
      url: sec("LIVEKIT_URL"),
      apiKey: sec("LIVEKIT_API_KEY"),
      apiSecret: sec("LIVEKIT_API_SECRET"),
      phoneNumberId: RT.phoneId,
      waToken: sec("WHATSAPP_ACCESS_TOKEN")
    }) : void 0;
  },
  geocoder: () => geocoderNow(),
  flights: (cfg, waId) => waFlights(cfg, waId),
  // The SoyTuTaxi banner on top of the booking summary (WA_REVIEW_IMAGE to use another; "off" for none).
  reviewImage: env("WA_REVIEW_IMAGE") === "off" ? null : env("WA_REVIEW_IMAGE") || "https://raw.githubusercontent.com/bcuproject/soytutaxi/main/public/wa-header-traslados.jpg",
  // Voice notes on either number: same WhatsApp token downloads them; Fish Audio turns them into text,
  // and the AI key (AI_API_KEY) is the backup when Fish fails (e.g. out of API credit) or has no key.
  async transcribe(mediaId) {
    const wa = sec("WHATSAPP_ACCESS_TOKEN"), fish = sec("FISH_AUDIO_API_KEY"), aiKey = sec("AI_API_KEY");
    const ai = aiKey ? { apiKey: aiKey, baseUrl: sec("AI_BASE_URL") || void 0, model: sec("AI_MODEL") || void 0 } : null;
    return wa && (fish || ai) ? voiceNoteTranscriber({ waToken: wa, fishKey: fish || void 0, ai, log })(mediaId) : null;
  },
  get driverLine() {
    const id = RT.templates["line.driver"]?.name;
    return id && sec("WHATSAPP_ACCESS_TOKEN") ? { phoneId: id, sender: graphSender(id, sec("WHATSAPP_ACCESS_TOKEN")) } : null;
  },
  voiceSecret: env("VOICE_TOKEN_SECRET") || `voice:${KEY}`,
  voiceToolUrl: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp/voice-tool`,
  async config() {
    const c = await store.loadConfig(SLUG);
    if (!c) throw new Error("operator_not_configured");
    return c;
  }
};
var background = (p) => globalThis.EdgeRuntime?.waitUntil ? globalThis.EdgeRuntime.waitUntil(p) : p;
Deno.serve(async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const isWebCall = path.endsWith("/web-call");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: isWebCall ? WEB_CORS : CORS });
  await Promise.all([refreshRuntime(), SEC.refresh()]);
  if (isWebCall) {
    const out = (status3, body3) => new Response(JSON.stringify(body3), { status: status3, headers: { ...WEB_CORS, "content-type": "application/json" } });
    if (req.method !== "POST") return out(405, { error: { code: "method_not_allowed" } });
    const lk = { url: sec("LIVEKIT_URL"), apiKey: sec("LIVEKIT_API_KEY"), apiSecret: sec("LIVEKIT_API_SECRET") };
    if (!lk.url || !lk.apiKey || !lk.apiSecret || !deps.voiceSecret) return out(503, { error: { code: "voice_not_configured" } });
    const body2 = await req.json().catch(() => ({}));
    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
    const ipHash = ip ? await sha256Hex(`ip:${KEY}:${ip}`) : null;
    try {
      const cfg = await deps.config();
      const route = await waDb.callRoute(cfg.operatorId).catch(() => null);
      const r = await startWebCall(body2 ?? {}, {
        operatorId: cfg.operatorId,
        livekit: lk,
        voiceSecret: deps.voiceSecret,
        voiceToolUrl: deps.voiceToolUrl,
        voiceAttrs: { stt_voice: route?.voiceId ?? "", ...fishAttrs(deps) },
        start: (callId, phone, room) => rpc("wa_web_call_start", { p_operator: cfg.operatorId, p_call_id: callId, p_phone: phone, p_room: room, p_ip_hash: ipHash })
      });
      if (r.ok) log({ level: "info", where: "web-call", room: r.room, origin: req.headers.get("origin") ?? null });
      return r.ok ? out(200, { url: r.url, token: r.token }) : out(r.status, { error: { code: r.code } });
    } catch (e) {
      log({ level: "error", where: "web-call", error: String(e?.message ?? e).slice(0, 300) });
      return out(500, { error: { code: "server_error" } });
    }
  }
  if (req.method === "GET") {
    const token = sec("WHATSAPP_VERIFY_TOKEN");
    if (url.searchParams.get("hub.mode") === "subscribe" && token && url.searchParams.get("hub.verify_token") === token) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return json(405, { error: { code: "method_not_allowed" } });
  if (path.endsWith("/outbox")) {
    const ok = await rpc("wa_outbox_key_ok", { p_key: req.headers.get("x-outbox-key") ?? "" }).catch(() => false);
    if (!ok) return json(401, { error: { code: "unauthenticated" } });
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const r = await processOutbox(deps);
    if (r.sent || r.failed) log({ level: "info", outbox: r });
    return json(200, r);
  }
  if (path.endsWith("/voice-tool") || path.endsWith("/fish-tool")) {
    const fish = path.endsWith("/fish-tool");
    const raw2 = await req.json().catch(() => ({}));
    const body2 = fish ? { ...raw2, args: fishArgs(String(raw2?.action ?? ""), raw2?.args ?? {}) } : raw2;
    const cfg = await deps.config();
    const r = await voiceTool({
      cfg,
      store,
      now: /* @__PURE__ */ new Date(),
      secret: deps.voiceSecret,
      statusTokenSecret: STATUS_SECRET,
      publicAppUrl: PUBLIC_APP_URL,
      call: (id) => waDb.callByProvider(id),
      bookingsForPhone: (phone) => waDb.bookingsForPhone(cfg.operatorId, phone),
      note: (id, note, cb) => waDb.callNote(id, note, cb),
      cancel: (phone, ref, ok) => waDb.passengerCancel(cfg.operatorId, phone, ref, ok, "voice"),
      change: (phone, ref, quoteId, hash, ok) => rpc("wa_passenger_change", {
        p_operator: cfg.operatorId,
        p_phone: phone,
        p_reference: ref,
        p_quote: quoteId,
        p_session_hash: hash,
        p_confirm: ok,
        p_via: "voice"
      }),
      transfer: (id, reason) => waDb.callTransferRequest(id, reason),
      ringStaff: (call) => ringStaff(call),
      transferFailed: (id) => waDb.callTransferFailed(id),
      transferAnswered: (id, by) => waDb.callTransferAnswered(id, by).then(() => {
      }),
      customerContext: (phone) => waDb.customerContext(cfg.operatorId, phone),
      saveTranscript: (id, t) => waDb.callTranscript(id, t),
      async linkBooking(id, bookingId) {
        const { error } = await db.from("wa_calls").update({ booking_id: bookingId }).eq("provider_call_id", id).is("booking_id", null);
        if (error) console.warn(`wa_calls booking link: ${error.message}`);
      },
      geocoder: geocoderNow(),
      flightStatus: (f, d) => flightStatus(f, d, cfg.timezone, offeredAirports(cfg).map((a) => a.iata)),
      async sendWhatsApp(call, m) {
        if (!configured() || !call.conversationId) return false;
        const sent = await sendAndRecord(deps, call.conversationId, call.waId, m);
        return !sent.error;
      },
      // Hang-up follow-up: a normal message first; Meta refuses it outside the 24 h window (website callers who
      // never wrote to us), then the approved "call follow-up" template if it's set up. Logged either way.
      async followUp(call, text2) {
        if (!configured() || !call.conversationId) return "not_sent";
        const plain = await sendAndRecord(deps, call.conversationId, call.waId, { type: "text", text: text2 });
        let how = plain.error ? "not_sent" : "sent";
        const tpl = RT.templates["notify.passenger.call_followup"];
        if (how === "not_sent" && tpl) {
          const first2 = (call.name ?? "").trim().split(/\s+/)[0] || "\u{1F44B}";
          const t = await sendAndRecord(deps, call.conversationId, call.waId, { type: "template", name: tpl.name, language: tpl.language, params: [first2] });
          if (!t.error) how = "template";
        }
        log({ level: how === "not_sent" ? "warn" : "info", where: "call-followup", channel: call.channel, how });
        return how;
      }
    }, body2 ?? {});
    if (r.status >= 400) log({ level: "warn", voiceTool: r.status, action: body2?.action, via: fish ? "fish" : "livekit" });
    return json(r.status, r.body);
  }
  if (path.endsWith("/call-action")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const body2 = await req.json().catch(() => ({}));
    const r = await callAction(deps, user.id, (op) => staffOf(user.id, op), body2 ?? {});
    return json(r.status, r.body);
  }
  if (path.endsWith("/bootstrap-admin")) {
    const body2 = await req.json().catch(() => ({}));
    const email = String(body2?.email ?? "").trim().toLowerCase();
    const password = String(body2?.password ?? "");
    const code = String(body2?.code ?? "").trim().toUpperCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(422, { error: { code: "invalid_email" } });
    if (password.length < 10) return json(422, { error: { code: "weak_password" } });
    const hash = await sha256Hex(`setup:${code}`);
    if (!await rpc("setup_code_valid", { p_code_hash: hash }).catch(() => false)) return json(403, { error: { code: "invalid_code" } });
    const { error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error && !/already|registered|exists/i.test(error.message)) return json(400, { error: { code: "create_failed", message: error.message } });
    if (!await rpc("setup_code_redeem", { p_code_hash: hash, p_email: email }).catch(() => false)) return json(403, { error: { code: "invalid_code" } });
    await rpc("setup_grant_admin", { p_email: email });
    log({ level: "info", msg: "admin created from /conexion", existing: !!error });
    return json(200, { ok: true, existing: !!error });
  }
  if (path.endsWith("/setup")) {
    const body2 = await req.json().catch(() => ({}));
    const action = String(body2?.action ?? "");
    let userId = null;
    const user = await staffUser(req);
    if (user) {
      const { data } = await db.from("memberships").select("role").eq("user_id", user.id).eq("active", true).eq("role", "admin");
      if (!data?.length) return json(403, { error: { code: "forbidden" } });
      userId = user.id;
    } else {
      const keyOk = await rpc("wa_outbox_key_ok", { p_key: req.headers.get("x-outbox-key") ?? "" }).catch(() => false);
      if (!keyOk) return json(401, { error: { code: "unauthenticated" } });
      if (!["status", "use_number", "webhook", "calling", "templates", "test_send", "flows", "fish_agent", "fish_engine", "driver_line"].includes(action)) return json(403, { error: { code: "admin_required" } });
    }
    await Promise.all([refreshRuntime(true), SEC.refresh(true)]);
    if (action === "driver_line") {
      const phone = String(body2?.args?.phoneNumberId ?? "").replace(/\D/g, ""), waba = String(body2?.args?.wabaId ?? "").replace(/\D/g, "");
      if (!phone || !waba) return json(422, { error: { code: "phone_and_waba_required" } });
      if (phone === RT.phoneId) return json(422, { error: { code: "same_as_passenger_line" } });
      const g = graph(sec("WHATSAPP_ACCESS_TOKEN"));
      const sub = await g("POST", `${waba}/subscribed_apps`);
      if (!sub.ok) return json(400, { error: { code: "meta_error", step: "subscribe_app", meta: sub.data?.error ?? null } });
      if (!sec("WHATSAPP_VERIFY_TOKEN")) {
        await rpc("secrets_ensure_verify_token", {}).catch(() => false);
        await SEC.refresh(true);
      }
      const hook = await g("POST", phone, { webhook_configuration: { override_callback_uri: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp`, verify_token: sec("WHATSAPP_VERIFY_TOKEN") } });
      if (!hook.ok) return json(400, { error: { code: "meta_error", step: "override_callback", meta: hook.data?.error ?? null } });
      const info = await g("GET", `${phone}?fields=display_phone_number,verified_name,status,webhook_configuration`);
      await rpc("wa_runtime_set", { p_phone: null, p_waba: null, p_templates: { "line.driver": { name: phone, language: waba } }, p_user: userId });
      await refreshRuntime(true);
      log({ level: "info", setup: "driver_line", phone, by: userId ? "admin" : "server" });
      return json(200, { ok: true, driverLine: { phoneNumberId: phone, wabaId: waba, number: info.data?.display_phone_number ?? null, webhook: info.data?.webhook_configuration ?? null } });
    }
    if (action === "transfer_translate") {
      const on = body2?.args?.on === true;
      await rpc("wa_runtime_set", { p_phone: null, p_waba: null, p_templates: { "transfer.translate": { name: "whatsapp", language: on ? "on" : "off" } }, p_user: userId });
      await refreshRuntime(true);
      log({ level: "info", setup: action, on, by: userId ? "admin" : "server" });
      return json(200, { ok: true, transferTranslate: on });
    }
    if (action === "fish_agent" || action === "fish_engine") {
      const cur = RT.templates["fish.agent"];
      let agentId = cur?.name ?? null, on = cur ? cur.language !== "fish-off" : false, result = {};
      if (action === "fish_agent") {
        const key = sec("FISH_AUDIO_API_KEY");
        if (!key) return json(503, { error: { code: "fish_key_missing" } });
        try {
          const r2 = await setupFishAgent({ key, toolUrl: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp/fish-tool`, existingAgentId: agentId });
          agentId = r2.agentId;
          on = true;
          if (r2.toolErrors.length) log({ level: "warn", setup: "fish_agent", toolErrors: r2.toolErrors.join(" | ").slice(0, 2e3) });
          result = {
            agentId: r2.agentId,
            tools: r2.toolIds.length,
            version: r2.version,
            created: r2.created,
            revision: r2.revision,
            revisionNote: r2.revisionNote,
            toolsUpdated: r2.toolsUpdated,
            toolsFailed: r2.toolsFailed,
            toolError: r2.toolErrors[0] ?? null,
            updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
            voice: { voice_id: r2.voice?.voice_id ?? null, engine: r2.voice?.engine ?? null, speaking_language: r2.voice?.speaking_language ?? null }
          };
        } catch (e) {
          const err = e;
          log({ level: "warn", setup: "fish_agent", status: err.status, path: err.path, data: JSON.stringify(err.data ?? null).slice(0, 600) });
          return json(502, { error: { code: "fish_error", status: err.status ?? null, step: err.path ?? null, detail: JSON.stringify(err.data ?? err.message).slice(0, 600) } });
        }
      } else {
        if (!agentId) return json(409, { error: { code: "fish_agent_missing" } });
        on = body2?.args?.on !== false;
      }
      const rev = action === "fish_agent" && result && !result.toolsFailed.length ? { "fish.revision": { name: String(result.revision), language: String(result.updatedAt) } } : {};
      await rpc("wa_runtime_set", { p_phone: null, p_waba: null, p_templates: { "fish.agent": { name: agentId, language: on ? "fish" : "fish-off" }, ...rev }, p_user: userId });
      await refreshRuntime(true);
      log({ level: "info", setup: action, on, by: userId ? "admin" : "server" });
      const fr = RT.templates["fish.revision"];
      return json(200, { ok: true, fish: {
        agentId,
        on,
        revision: Number(fr?.name) || null,
        revisionAt: fr?.language ?? null,
        latestRevision: AGENT_REVISION,
        latestNote: AGENT_REVISION_NOTE
      }, ...result });
    }
    if (action === "webhook" && !sec("WHATSAPP_VERIFY_TOKEN")) {
      await rpc("secrets_ensure_verify_token", {}).catch(() => false);
      await SEC.refresh(true);
    }
    const r = await runSetup(action, body2?.args ?? {}, {
      token: sec("WHATSAPP_ACCESS_TOKEN"),
      callbackUrl: `${SUPABASE_URL.replace(/\/$/, "")}/functions/v1/whatsapp`,
      verifyToken: sec("WHATSAPP_VERIFY_TOKEN"),
      wabaId: RT.wabaId,
      phoneNumberId: RT.phoneId,
      appSecret: sec("WHATSAPP_APP_SECRET")
    }, graph(sec("WHATSAPP_ACCESS_TOKEN")));
    if (r.save) {
      await rpc("wa_runtime_set", {
        p_phone: r.save.phoneNumberId ?? null,
        p_waba: r.save.wabaId ?? null,
        p_templates: r.save.templates ?? null,
        p_user: userId
      });
      await refreshRuntime(true);
    }
    log({ level: r.ok ? "info" : "warn", setup: action, ok: r.ok, by: userId ? "admin" : "server" });
    return json(r.status, {
      ...r.body,
      secrets: {
        accessToken: !!sec("WHATSAPP_ACCESS_TOKEN"),
        appSecret: !!sec("WHATSAPP_APP_SECRET"),
        verifyToken: !!sec("WHATSAPP_VERIFY_TOKEN"),
        liveKit: !!(sec("LIVEKIT_URL") && sec("LIVEKIT_API_KEY") && sec("LIVEKIT_API_SECRET")),
        ai: !!sec("AI_API_KEY"),
        fish: !!sec("FISH_AUDIO_API_KEY"),
        google: !!sec("GOOGLE_MAPS_API_KEY"),
        flights: !!(sec("AVIATIONSTACK_API_KEY") || sec("FLIGHTS_API_KEY"))
      },
      fish: RT.templates["fish.agent"] ? {
        agentId: RT.templates["fish.agent"].name,
        on: RT.templates["fish.agent"].language === "fish",
        revision: Number(RT.templates["fish.revision"]?.name) || null,
        revisionAt: RT.templates["fish.revision"]?.language ?? null,
        latestRevision: AGENT_REVISION,
        latestNote: AGENT_REVISION_NOTE
      } : null,
      transferTranslate: transferTranslateOn(),
      onCallWhatsApp: !!(RT.templates["transfer.whatsapp"]?.name && RT.templates["transfer.whatsapp"]?.language !== "off"),
      connected: { phoneNumberId: RT.phoneId || null, wabaId: RT.wabaId || null, templates: Object.keys(RT.templates).length }
    });
  }
  if (path.endsWith("/call-join")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const lk = { url: sec("LIVEKIT_URL"), apiKey: sec("LIVEKIT_API_KEY"), apiSecret: sec("LIVEKIT_API_SECRET") };
    if (!lk.url || !lk.apiKey || !lk.apiSecret) return json(503, { error: { code: "voice_not_configured" } });
    const body2 = await req.json().catch(() => ({}));
    const { data: row } = await db.from("wa_calls").select("operator_id").eq("id", String(body2?.callId ?? "")).maybeSingle();
    if (!row) return json(404, { error: { code: "call_not_found" } });
    if (!await staffOf(user.id, row.operator_id)) return json(403, { error: { code: "forbidden" } });
    const c = await waDb.callTransferClaim(String(body2.callId), user.id);
    if (!c || !c.bot_room) return json(409, { error: { code: "transfer_taken" } });
    const token = await mintLiveKitToken({
      apiKey: lk.apiKey,
      apiSecret: lk.apiSecret,
      identity: `desk-${user.id}`,
      name: `Central (${user.email?.split("@")[0] ?? "staff"})`,
      room: c.bot_room,
      canPublish: true,
      ttlSeconds: 3600,
      metadata: { kind: "desk" },
      attributes: { stt_translate: body2?.translate === true ? "on" : "off" },
      canUpdateOwnMetadata: true
    });
    return json(200, { url: lk.url, token, room: c.bot_room });
  }
  if (path.endsWith("/driver-claim")) {
    const body2 = await req.json().catch(() => ({}));
    const token = String(body2?.token ?? "");
    const email = String(body2?.email ?? "").trim().toLowerCase();
    const password = String(body2?.password ?? "");
    if (!/^[0-9a-f]{64}$/.test(token)) return json(410, { error: { code: "invalid_invite" } });
    const hash = await sha256Hex(`driver-invite:${token}`);
    const inv = await rpc("driver_invite_peek", { p_token_hash: hash }).catch(() => null);
    if (!inv) return json(410, { error: { code: "invalid_invite", message: "El link venci\xF3 o ya se us\xF3. Ped\xED uno nuevo a la central." } });
    if (body2?.peek) return json(200, { name: inv.name });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(422, { error: { code: "invalid_email" } });
    if (password.length < 8) return json(422, { error: { code: "weak_password", message: "La contrase\xF1a tiene que tener 8 caracteres o m\xE1s." } });
    const { data: created, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !created?.user) {
      const taken = /already|exists|registered/i.test(error?.message ?? "");
      return json(taken ? 409 : 500, { error: { code: taken ? "email_in_use" : "signup_failed", message: taken ? "Ya hay una cuenta con ese email." : void 0 } });
    }
    try {
      await rpc("driver_invite_claim", { p_token_hash: hash, p_user: created.user.id, p_email: email });
    } catch {
      return json(410, { error: { code: "invalid_invite" } });
    }
    log({ level: "info", driverClaim: inv.driverId });
    return json(200, { ok: true, name: inv.name });
  }
  if (path.endsWith("/driver-signup")) {
    const body2 = await req.json().catch(() => ({}));
    const name = String(body2?.name ?? "").trim().slice(0, 120);
    const phone = "+" + String(body2?.whatsapp ?? "").replace(/\D/g, "");
    const email = String(body2?.email ?? "").trim().toLowerCase();
    const password = String(body2?.password ?? "");
    const plate = String(body2?.plate ?? "").toUpperCase().replace(/\s/g, "");
    const vehicleClass = String(body2?.vehicleClass ?? "");
    if (name.length < 3) return json(422, { error: { code: "invalid_name" } });
    if (!/^\+[1-9][0-9]{7,14}$/.test(phone)) return json(422, { error: { code: "invalid_phone" } });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(422, { error: { code: "invalid_email" } });
    if (password.length < 8) return json(422, { error: { code: "weak_password", message: "La contrase\xF1a tiene que tener 8 caracteres o m\xE1s." } });
    if (!/^[A-Z0-9-]{5,10}$/.test(plate)) return json(422, { error: { code: "invalid_plate" } });
    const cfg = await deps.config();
    const since = new Date(Date.now() - 36e5).toISOString();
    const { count } = await db.from("drivers").select("id", { count: "exact", head: true }).eq("source", "signup").gte("created_at", since);
    if ((count ?? 0) >= 30) return json(429, { error: { code: "too_many", message: "Prob\xE1 de nuevo en un rato." } });
    const { data: dup } = await db.from("drivers").select("id").eq("operator_id", cfg.operatorId).eq("whatsapp_e164", phone).maybeSingle();
    if (dup) return json(409, { error: { code: "phone_in_use", message: "Ese WhatsApp ya est\xE1 registrado. Escribile a la central." } });
    const { data: created, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !created?.user) {
      const taken = /already|exists|registered/i.test(error?.message ?? "");
      return json(taken ? 409 : 500, { error: { code: taken ? "email_in_use" : "signup_failed", message: taken ? "Ya hay una cuenta con ese email." : void 0 } });
    }
    try {
      await rpc("driver_signup", {
        p_operator: cfg.operatorId,
        p_user: created.user.id,
        p_email: email,
        p_full_name: name,
        p_whatsapp: phone,
        p_vehicle_class: vehicleClass,
        p_plate: plate,
        p_vehicle_desc: String(body2?.vehicleDesc ?? "").slice(0, 120) || null
      });
    } catch (e) {
      const c = String(e?.code ?? "signup_failed");
      await db.auth.admin.updateUserById(created.user.id, { ban_duration: "876000h" }).catch(() => {
      });
      return json(c === "vehicle_in_use" || c === "phone_in_use" ? 409 : 422, { error: { code: c } });
    }
    log({ level: "info", driverSignup: true });
    return json(200, { ok: true });
  }
  if (path.endsWith("/driver-notify")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const body2 = await req.json().catch(() => ({}));
    const kind = body2?.kind === "approved" ? "approved" : body2?.kind === "invite" ? "invite" : null;
    const link = String(body2?.link ?? "");
    if (!kind || !body2?.driverId || !link.startsWith(PUBLIC_APP_URL)) return json(400, { error: { code: "invalid_request" } });
    const { data: d } = await db.from("drivers").select("id, operator_id, full_name, whatsapp_e164").eq("id", body2.driverId).maybeSingle();
    if (!d) return json(404, { error: { code: "driver_not_found" } });
    if (!await staffOf(user.id, d.operator_id)) return json(403, { error: { code: "forbidden" } });
    const wa = String(d.whatsapp_e164 ?? "").replace(/\D/g, "");
    if (wa.length < 8) return json(422, { error: { code: "no_phone" } });
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const first2 = String(d.full_name).split(" ")[0];
    const line = deps.driverLine;
    if (line) {
      const seen = await deps.db.driverLineSeen(d.operator_id, wa).catch(() => null);
      const inWin = !!seen && Date.now() - new Date(seen).getTime() < 24 * 36e5;
      const tpl = RT.templates[kind === "invite" ? "notify.driver.invite" : "notify.driver.approved"];
      const lm = inWin ? { type: "text", text: kind === "invite" ? `Hola ${first2} \u{1F44B} Te sumamos como chofer de *SoyTuTaxi*. Cre\xE1 tu acceso a la app de choferes ac\xE1:
${link}

El link vence en 7 d\xEDas.` : `\xA1Hola ${first2}! \u{1F389} Tu solicitud para manejar con *SoyTuTaxi* fue aprobada. Mand\xE1 tu ubicaci\xF3n \u{1F4CD} a este n\xFAmero para empezar a recibir viajes, o entr\xE1 a la app:
${link}` } : tpl ? { type: "template", name: tpl.name, language: tpl.language, params: [first2, link] } : null;
      if (!lm) return json(409, { error: { code: "template_missing" } });
      const r2 = await line.sender.send(wa, lm);
      if (r2.error) return json(502, { error: { code: /template|132001|132000/i.test(r2.error) && !inWin ? "template_not_approved" : "send_failed", message: r2.error } });
      return json(200, { ok: true, mode: inWin ? "text" : "template", via: "driver_line" });
    }
    const convId = await deps.db.openConversationForNotify(d.operator_id, wa);
    if (!convId) return json(500, { error: { code: "conversation_failed" } });
    const { data: c } = await db.from("wa_conversations").select("wa_id, last_inbound_at").eq("id", convId).maybeSingle();
    const open = !!c?.last_inbound_at && Date.now() - new Date(c.last_inbound_at).getTime() < 24 * 36e5;
    let m;
    if (open) {
      m = { type: "text", text: kind === "invite" ? `Hola ${first2} \u{1F44B} Te sumamos como chofer de *SoyTuTaxi*. Cre\xE1 tu acceso a la app de choferes ac\xE1:
${link}

El link vence en 7 d\xEDas.` : `\xA1Hola ${first2}! \u{1F389} Tu solicitud para manejar con *SoyTuTaxi* fue aprobada. Entr\xE1 a la app de choferes y activ\xE1 tu turno para recibir viajes:
${link}` };
    } else {
      const tpl = RT.templates[kind === "invite" ? "notify.driver.invite" : "notify.driver.approved"];
      if (!tpl) return json(409, { error: { code: "template_missing" } });
      m = { type: "template", name: tpl.name, language: tpl.language, params: [first2, link] };
    }
    const r = await sendAndRecord(deps, convId, c?.wa_id ?? wa, m, user.id);
    if (r.error) return json(502, { error: { code: /template/i.test(r.error) && !open ? "template_not_approved" : "send_failed", message: r.error } });
    return json(200, { ok: true, mode: open ? "text" : "template" });
  }
  if (path.endsWith("/staff-message")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const body2 = await req.json().catch(() => ({}));
    const text2 = String(body2?.text ?? "").trim();
    if (!body2?.bookingId || !text2 || text2.length > 900) return json(400, { error: { code: "invalid_request" } });
    const { data: b } = await db.from("dispatch_booking_rows").select("id, operator_id, reference, passenger_phone").eq("id", body2.bookingId).maybeSingle();
    if (!b) return json(404, { error: { code: "booking_not_found" } });
    if (!await staffOf(user.id, b.operator_id)) return json(403, { error: { code: "forbidden" } });
    const wa = String(b.passenger_phone ?? "").replace(/\D/g, "");
    if (wa.length < 8) return json(422, { error: { code: "no_phone", message: "La reserva no tiene tel\xE9fono." } });
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const convId = await deps.db.openConversationForNotify(b.operator_id, wa);
    if (!convId) return json(500, { error: { code: "conversation_failed" } });
    const { data: c } = await db.from("wa_conversations").select("id, wa_id, last_inbound_at").eq("id", convId).maybeSingle();
    const open = !!c?.last_inbound_at && Date.now() - new Date(c.last_inbound_at).getTime() < 24 * 36e5;
    let m;
    if (open) m = { type: "text", text: text2 };
    else {
      const tpl = RT.templates["notify.staff.message"];
      if (!tpl) return json(409, { error: { code: "template_missing", message: "Falta la plantilla stt_staff_message (Conexi\xF3n \u2192 plantillas)." } });
      m = { type: "template", name: tpl.name, language: tpl.language, params: [b.reference, text2.replace(/\s+/g, " ").slice(0, 900)] };
    }
    const r = await sendAndRecord(deps, convId, c?.wa_id ?? wa, m, user.id);
    if (r.error) {
      const pending = /132001|132000|template/i.test(r.error) && !open;
      return json(502, { error: {
        code: pending ? "template_not_approved" : "send_failed",
        message: pending ? "El pasajero no escribi\xF3 en las \xFAltimas 24 h y la plantilla todav\xEDa no est\xE1 aprobada por Meta." : r.error
      } });
    }
    return json(200, { id: r.id, conversationId: convId, mode: open ? "text" : "template" });
  }
  if (path.endsWith("/staff-send")) {
    const user = await staffUser(req);
    if (!user) return json(401, { error: { code: "unauthenticated" } });
    const u = { user };
    const body2 = await req.json().catch(() => ({}));
    const text2 = String(body2?.text ?? "").trim();
    if (!body2?.conversationId || !text2 || text2.length > 4e3) return json(400, { error: { code: "invalid_request" } });
    const { data: c } = await db.from("wa_conversations").select("id, operator_id, wa_id, last_inbound_at").eq("id", body2.conversationId).maybeSingle();
    if (!c) return json(404, { error: { code: "conversation_not_found" } });
    if (!await staffOf(u.user.id, c.operator_id)) return json(403, { error: { code: "forbidden" } });
    if (!c.last_inbound_at || Date.now() - new Date(c.last_inbound_at).getTime() > 24 * 36e5) {
      return json(409, { error: { code: "window_closed", message: "M\xE1s de 24 h sin mensajes del cliente: WhatsApp s\xF3lo permite plantillas aprobadas." } });
    }
    if (!configured()) return json(503, { error: { code: "whatsapp_not_configured" } });
    const r = await sendAndRecord(deps, c.id, c.wa_id, { type: "text", text: text2 }, u.user.id);
    return r.error ? json(502, { error: { code: "send_failed", message: r.error } }) : json(200, { id: r.id });
  }
  const raw = await req.text();
  const secret = sec("WHATSAPP_APP_SECRET");
  if (!secret) return json(503, { error: { code: "whatsapp_not_configured" } });
  if (!await verifySignature(raw, req.headers.get("x-hub-signature-256"), secret)) {
    log({ level: "warn", msg: "bad signature" });
    return json(401, { error: { code: "bad_signature" } });
  }
  let parsed, body;
  try {
    body = JSON.parse(raw);
    parsed = parseWebhook(body);
  } catch {
    return json(400, { error: { code: "bad_payload" } });
  }
  try {
    const fields = (body?.entry ?? []).flatMap((e) => (e.changes ?? []).map((c) => [c.field, ...(c.value?.messages ?? []).map((m) => m.type)].filter(Boolean).join(":")));
    log({ level: "info", webhookIn: fields, msgs: parsed.messages.length, statuses: parsed.statuses.length, calls: parsed.calls.length });
  } catch {
  }
  const expected = RT.phoneId, driverLineId = RT.templates["line.driver"]?.name;
  if (expected && parsed.phoneNumberId && parsed.phoneNumberId !== expected && parsed.phoneNumberId !== driverLineId) return json(200, { ignored: "other_number" });
  background(processWebhook(parsed, deps).then((r) => r.handled && log({ level: "info", webhook: r })).catch((e) => log({ level: "error", msg: String(e?.message ?? e) })));
  return json(200, { ok: true });
});
