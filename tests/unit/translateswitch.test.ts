import { describe, expect, it, vi } from "vitest";
import { ParticipantKind, type Room } from "livekit-client";
import { applyTranslate, isInterpreter } from "../../src/components/TransferCalls";

function fakeRoom(participants: { identity: string; kind?: ParticipantKind }[]) {
  const setTrackSubscriptionPermissions = vi.fn();
  const room = {
    remoteParticipants: new Map(participants.map((p) => [p.identity, { kind: ParticipantKind.STANDARD, ...p }])),
    localParticipant: { setTrackSubscriptionPermissions },
  } as unknown as Room;
  return { room, setTrackSubscriptionPermissions };
}
const el = () => ({ volume: 1 }) as HTMLMediaElement;

describe("Traducir switch", () => {
  it("recognises the interpreter (agent kind, or an agent- identity)", () => {
    expect(isInterpreter({ identity: "x", kind: ParticipantKind.AGENT })).toBe(true);
    expect(isInterpreter({ identity: "agent-AJ_1", kind: ParticipantKind.STANDARD })).toBe(true);
    expect(isInterpreter({ identity: "wa-5491136628574", kind: ParticipantKind.SIP })).toBe(false);
  });

  it("on: the mic goes only to the interpreter; translation loud, the caller's own voice quiet", () => {
    const { room, setTrackSubscriptionPermissions } = fakeRoom([{ identity: "wa-549", kind: ParticipantKind.SIP }, { identity: "agent-AJ_1", kind: ParticipantKind.AGENT }]);
    const players = new Map([["a", { el: el(), agent: true }], ["c", { el: el(), agent: false }]]);
    expect(applyTranslate(room, true, players)).toBe(true);
    expect(setTrackSubscriptionPermissions).toHaveBeenCalledWith(false, [{ participantIdentity: "agent-AJ_1", allowAll: true }]);
    expect(players.get("a")!.el.volume).toBe(1);
    expect(players.get("c")!.el.volume).toBeLessThan(0.5);
  });

  it("off: everyone hears the mic again; caller at full volume, interpreter silent", () => {
    const { room, setTrackSubscriptionPermissions } = fakeRoom([{ identity: "wa-549" }, { identity: "agent-AJ_1", kind: ParticipantKind.AGENT }]);
    const players = new Map([["a", { el: el(), agent: true }], ["c", { el: el(), agent: false }]]);
    applyTranslate(room, false, players);
    expect(setTrackSubscriptionPermissions).toHaveBeenCalledWith(true);
    expect(players.get("a")!.el.volume).toBe(0);
    expect(players.get("c")!.el.volume).toBe(1);
  });

  it("no interpreter in the room: refuses, and never cuts the caller off", () => {
    const { room, setTrackSubscriptionPermissions } = fakeRoom([{ identity: "wa-549" }]);
    expect(applyTranslate(room, true, new Map())).toBe(false);
    expect(setTrackSubscriptionPermissions).not.toHaveBeenCalled();
  });
});
