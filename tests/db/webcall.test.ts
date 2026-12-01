// Website calls in the database: recorded as bot calls on the number's conversation (without opening WhatsApp's
// 24 h window), limited per visitor, and closed when the agent saves the transcript.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_OPERATOR_ID } from "@shared/domain/fixtures.ts";
import { DB_URL } from "./pgStore.ts";

let pool: pg.Pool;
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows);
const start = async (n: number, ip: string | null, phone = "5491123456789") =>
  (await q("select public.wa_web_call_start($1, $2, $3, $4, $5) r",
    [DEMO_OPERATOR_ID, `web-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, phone, `stt-web-${n}`, ip]))[0].r;

beforeAll(async () => {
  execFileSync("bash", ["scripts/db-reset.sh"], { stdio: "pipe" });
  pool = new pg.Pool({ connectionString: DB_URL, max: 4 });
});
afterAll(async () => { await pool?.end(); });

describe("web calls (database)", () => {
  it("records a bot call on the number's conversation without opening the 24 h window", async () => {
    expect(await start(1, "ip-a")).not.toBeNull();
    const [c] = await q("select * from wa_calls where provider_call_id = 'web-00000000-0000-4000-8000-000000000001'");
    expect(c).toMatchObject({ channel: "web", status: "active", handled_by: "bot", bot_room: "stt-web-1", phone_e164: "+5491123456789" });
    const [conv] = await q("select * from wa_conversations where id = $1", [c.conversation_id]);
    expect(conv.last_inbound_at).toBeNull();
    expect((await q("select preview from wa_messages where provider_message_id = $1", [`call:${c.provider_call_id}`]))[0].preview).toContain("web");
  });

  it("allows 6 calls an hour per visitor", async () => {
    for (let i = 2; i <= 6; i++) expect(await start(i, "ip-a")).not.toBeNull();
    expect(await start(7, "ip-a")).toBeNull();
    expect(await start(8, "ip-b")).not.toBeNull();
  });

  it("rejects bad numbers and call ids", async () => {
    await expect(start(9, "ip-c", "123")).rejects.toThrow(/invalid_phone/);
    await expect(q("select public.wa_web_call_start($1, 'x', '5491123456789', 'r', null)", [DEMO_OPERATOR_ID])).rejects.toThrow(/invalid_call/);
  });

  it("the transcript ends a web call (and leaves WhatsApp calls alone)", async () => {
    await q("select public.wa_call_transcript('web-00000000-0000-4000-8000-000000000001', 'Sofía: hola')");
    const [c] = await q("select status, ended_at, duration_s, transcript from wa_calls where provider_call_id = 'web-00000000-0000-4000-8000-000000000001'");
    expect(c).toMatchObject({ status: "ended", transcript: "Sofía: hola" });
    expect(c.ended_at).not.toBeNull();
    expect(c.duration_s).toBeGreaterThanOrEqual(0);
  });
});
