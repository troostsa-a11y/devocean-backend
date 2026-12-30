import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";

const state = vi.hoisted(() => ({ sockets: [] as any[], tool: vi.fn(), saved: vi.fn() }));
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSocket extends EventEmitter {
    static OPEN = 1; static CONNECTING = 0; static CLOSED = 3;
    readyState = 1;
    sent: any[] = [];
    constructor() { super(); state.sockets.push(this); }
    send(value: string) { this.sent.push(JSON.parse(value)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close", 1000, Buffer.from("")); }
    terminate() { this.close(); }
  }
  return { default: FakeSocket };
});
vi.mock("../routes/openai", () => ({ buildSystemPrompt: () => "Trusted lodge instructions." }));
vi.mock("../beds24/tool", () => ({ lodgeTools: [], runTool: state.tool }));
vi.mock("@workspace/db", async () => ({
  ...await import("@workspace/db/schema"),
  withDbRetry: (fn: () => Promise<unknown>) => fn(),
  db: { insert: () => ({ values: (value: unknown) => { state.saved(value); return Promise.resolve(); } }) },
}));
vi.mock("../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { handleRealtimeWs } from "../routes/openaiRealtimeRelay";

class Client extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  pings = 0;
  sent: any[] = [];
  closeCode?: number;
  send(value: string) { this.sent.push(JSON.parse(value)); }
  close(code = 1000) { this.closeCode = code; this.readyState = 3; this.emit("close"); }
  ping() { this.pings++; }
  terminate() { if (this.readyState !== 3) this.close(1006); }
}
let client: Client, upstream: any;
beforeEach(() => {
  vi.useFakeTimers(); vi.stubEnv("AI_INTEGRATIONS_OPENAI_API_KEY", "sk-synthetic-test");
  state.sockets.length = 0; vi.clearAllMocks();
  state.tool.mockResolvedValue('{"success":true}');
  client = new Client();
  handleRealtimeWs(client as unknown as WebSocket, "en", "USD", { conversationId: 101, ip: "198.51.100.1" }, vi.fn());
  upstream = state.sockets[0]; upstream.emit("open");
});
afterEach(() => { if (client.readyState !== 3) client.close(); vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("relay client boundary and bounded lifetime", () => {
  it("keeps the model, prompt, output budget and tools under server control", () => {
    const session = upstream.sent[0].session;
    expect(session.type).toBe("realtime"); expect(session.instructions).toContain("Trusted lodge instructions.");
    expect(session.max_output_tokens).toBe(1024); expect(session.parallel_tool_calls).toBe(false);
    expect(session.audio.input.turn_detection.type).toBe("server_vad");
    expect(client.sent[0].type).toBe("session.ready");
  });
  it("forwards only audio, not attacker-controlled session/tool/response commands", () => {
    const audio = { type: "input_audio_buffer.append", audio: "AAAAAA==" };
    client.emit("message", Buffer.from(JSON.stringify(audio)), false);
    expect(upstream.sent.at(-1)).toEqual(audio);
    const count = upstream.sent.length;
    client.emit("message", Buffer.from('{"type":"session.update","session":{"model":"expensive-model"}}'), false);
    expect(client.closeCode).toBe(1008); expect(upstream.sent).toHaveLength(count);
    expect(upstream.readyState).toBe(3);
  });
  it("requires playback to drain after generation before re-enabling VAD", () => {
    const event = (type: string) => upstream.emit("message", Buffer.from(JSON.stringify({ type })));
    event("response.created");
    expect(upstream.sent.at(-1).session.audio.input.turn_detection).toBeNull();
    event("response.done");
    expect(upstream.sent.at(-1).session.audio.input.turn_detection).toBeNull();
    client.emit("message", Buffer.from('{"type":"client.mia_playback_done"}'), false);
    expect(upstream.sent.at(-1).session.audio.input.turn_detection.type).toBe("server_vad");
  });
  it("answers once per guest turn in the detected language, without waiting forever or storing speech", () => {
    const event = (value: object) => upstream.emit("message", Buffer.from(JSON.stringify(value)));
    const answers = () => upstream.sent.filter((sent: any) => sent.type === "response.create").length;
    const transcribed = (item_id: string, transcript: string, code: string) =>
      event({ type: "conversation.item.input_audio_transcription.completed", item_id, transcript, languages: [{ code }] });
    event({ type: "input_audio_buffer.committed", item_id: "a" });
    expect(answers()).toBe(0);
    transcribed("a", "Hallo, wat kost de chapa?", "nl");
    expect(answers()).toBe(1);
    expect(upstream.sent.at(-2).item).toMatchObject({ role: "system" });
    expect(upstream.sent.at(-2).item.content[0].text).toContain("Dutch");
    expect(upstream.sent.at(-2).item.content[0].text).not.toContain("wat kost");
    vi.advanceTimersByTime(3_000);
    expect(answers()).toBe(1);
    // A short word does not switch language; a late transcript does not answer twice.
    event({ type: "input_audio_buffer.committed", item_id: "b" });
    transcribed("b", "Okay", "en");
    expect(upstream.sent.at(-2).item.content[0].text).toContain("Dutch");
    event({ type: "input_audio_buffer.committed", item_id: "c" });
    vi.advanceTimersByTime(3_000);
    transcribed("c", "How much is it?", "en");
    expect(answers()).toBe(3);
    expect(JSON.stringify(client.sent)).not.toContain("wat kost");
    expect(state.saved).not.toHaveBeenCalled();
  });
  it("uses the gateway-authorized conversation for model tools and saved transcripts", async () => {
    upstream.emit("message", Buffer.from(JSON.stringify({
      type: "response.output_item.added", item: { type: "function_call", call_id: "tool-1", name: "save_booking_enquiry" },
    })));
    upstream.emit("message", Buffer.from(JSON.stringify({
      type: "response.function_call_arguments.done", call_id: "tool-1", arguments: '{"guestName":"Sample Guest"}',
    })));
    await Promise.resolve(); await Promise.resolve();
    expect(state.tool.mock.calls[0][2]).toMatchObject({ conversationId: 101, ip: "198.51.100.1" });
    upstream.emit("message", Buffer.from(JSON.stringify({ type: "response.output_audio_transcript.delta", delta: "Safe transcript." })));
    upstream.emit("message", Buffer.from('{"type":"response.done"}'));
    expect(state.saved.mock.calls[0][0].conversationId).toBe(101);
  });
  const audio = () => client.emit("message", Buffer.from('{"type":"input_audio_buffer.append","audio":"AAAAAA=="}'), false);
  const speech = () => upstream.emit("message", Buffer.from('{"type":"input_audio_buffer.speech_started"}'));
  const expectStopped = (code: number) => {
    expect(client.closeCode).toBe(code); expect(upstream.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  };
  it("terminates billable upstream work at the five-minute cap even while active", () => {
    for (let second = 10; second < 300; second += 10) { vi.advanceTimersByTime(10_000); client.emit("pong"); speech(); }
    expect(client.closeCode).toBeUndefined();
    vi.advanceTimersByTime(10_000);
    expectStopped(1008);
  });
  it("ends an idle session despite silent audio and repeated playback acknowledgements", () => {
    for (let second = 0; second < 120; second += 10) {
      expect(client.closeCode).toBeUndefined();
      audio(); client.emit("message", Buffer.from('{"type":"client.mia_playback_done"}'), false);
      vi.advanceTimersByTime(10_000);
    }
    expectStopped(1008);
  });
  it("stops when a silent peer misses a pong", () => {
    vi.advanceTimersByTime(20_000);
    expect(client.pings).toBe(1); expect(client.closeCode).toBeUndefined();
    vi.advanceTimersByTime(20_000);
    expectStopped(1001);
  });
  it("stops instead of buffering for a browser that does not read", () => {
    client.bufferedAmount = 1024 * 1024;
    const sent = client.sent.length;
    upstream.emit("message", Buffer.from('{"type":"response.output_audio.delta","delta":"AAAA"}'));
    expect(client.sent).toHaveLength(sent);
    expectStopped(1008);
  });
});
