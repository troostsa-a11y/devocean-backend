import { useState, useRef, useCallback } from "react";
import { voiceFailure } from "./voiceFailure";
import { createGuestConversation, GuestApiError } from "./guestConversation";

export type RealtimeStatus = "idle" | "connecting" | "connected" | "error";

export interface UseRealtimeSessionOptions {
  onUserSpeaking?: (speaking: boolean) => void;
  onUserTranscript?: (full: string) => void;
  onMiaTranscriptDelta?: (delta: string, full: string) => void;
  onMiaSpeaking?: (speaking: boolean) => void;
  onConnected?: () => void;
  onDisconnected?: () => void;
  onError?: (message: string) => void;
}

/** Float32 PCM → Int16 PCM16 */
function toPCM16(float32: Float32Array): Int16Array {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(float32[i] * 32767)));
  }
  return out;
}

/** Uint8Array → base64 (avoids spread stack-overflow on large arrays) */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** base64 → Uint8Array */
function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** PCM16 Uint8Array → Float32 samples (for AudioBuffer) */
function pcm16ToFloat32(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) out[i] = int16[i] / 32768;
  return out;
}

export function useRealtimeSession({
  onUserSpeaking,
  onUserTranscript,
  onMiaTranscriptDelta,
  onMiaSpeaking,
  onConnected,
  onDisconnected,
  onError,
}: UseRealtimeSessionOptions = {}) {
  const [status, setStatus] = useState<RealtimeStatus>("idle");
  const [userTranscript, setUserTranscript] = useState("");
  const [miaTranscript, setMiaTranscript] = useState("");
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextPlayTimeRef = useRef(0);
  const playingSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const miaFullRef = useRef("");
  const miaSpeakingRef = useRef(false);
  const guardRef = useRef(false);
  const attemptRef = useRef(0);
  const authAbortRef = useRef<AbortController | null>(null);

  const cbRef = useRef({
    onUserSpeaking,
    onUserTranscript,
    onMiaTranscriptDelta,
    onMiaSpeaking,
    onConnected,
    onDisconnected,
    onError,
  });
  cbRef.current = {
    onUserSpeaking,
    onUserTranscript,
    onMiaTranscriptDelta,
    onMiaSpeaking,
    onConnected,
    onDisconnected,
    onError,
  };

  const setMiaSpeakingState = useCallback((speaking: boolean) => {
    if (miaSpeakingRef.current === speaking) return;
    miaSpeakingRef.current = speaking;
    cbRef.current.onMiaSpeaking?.(speaking);
    // Tell the relay we've actually finished PLAYING Marin's audio locally —
    // response.done on the relay only means generation finished, which can
    // outpace real-time playback on longer responses. The relay waits for
    // this ack before re-enabling VAD, so it doesn't reopen the mic (and risk
    // an echo-triggered cutoff) while audio is still queued/playing here.
    if (!speaking && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "client.mia_playback_done" }));
    }
  }, []);

  const stopPlayback = useCallback(() => {
    playingSourcesRef.current.forEach((s) => { try { s.stop(); } catch { /* already stopped */ } });
    playingSourcesRef.current = [];
    nextPlayTimeRef.current = 0;
  }, []);

  const disconnect = useCallback(() => {
    attemptRef.current++;
    authAbortRef.current?.abort();
    authAbortRef.current = null;
    processorRef.current?.disconnect();
    processorRef.current = null;

    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;

    stopPlayback();

    if (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED) {
      wsRef.current.close();
    }
    wsRef.current = null;

    if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
      audioCtxRef.current.close().catch(() => {});
    }
    audioCtxRef.current = null;

    guardRef.current = false;
    miaSpeakingRef.current = false;
    miaFullRef.current = "";

    setStatus("idle");
    cbRef.current.onMiaSpeaking?.(false);
    cbRef.current.onDisconnected?.();
  }, [stopPlayback]);

  const connect = useCallback(async (lang?: string) => {
    if (guardRef.current || wsRef.current) return;
    guardRef.current = true;
    const attempt = ++attemptRef.current;
    let stage: "microphone" | "audio" | "service" = "microphone";

    setStatus("connecting");
    setError(null);
    setUserTranscript("");
    setMiaTranscript("");
    miaFullRef.current = "";
    nextPlayTimeRef.current = 0;

    try {
      // Acquire mic while we still have a user-gesture on the call stack
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
      if (attempt !== attemptRef.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      streamRef.current = stream;

      stage = "audio";
      // AudioContext at 24 kHz — matches OpenAI Realtime PCM16 sample rate
      const audioCtx = new AudioContext({ sampleRate: 24000 });
      audioCtxRef.current = audioCtx;
      if (audioCtx.state === "suspended") await audioCtx.resume();
      if (attempt !== attemptRef.current) return;

      // ── PCM16 playback helper ──────────────────────────────────────────────
      // MIN_LEAD: minimum look-ahead before the first chunk of each response.
      // On slow-to-start mobile AudioContexts (e.g. Samsung mid-range) currentTime
      // can be near-zero when the first delta arrives, causing `src.start(0)` to
      // be in the browser's past → the first syllable is silently dropped.
      // Scheduling 120 ms into the future ensures the context has time to start
      // delivering audio before the play-head reaches the buffer.
      const MIN_LEAD = 0.12; // seconds
      function playPCM16Chunk(b64: string) {
        const ctx = audioCtxRef.current;
        if (!ctx || ctx.state === "closed") return;
        const samples = pcm16ToFloat32(fromBase64(b64));
        const buf = ctx.createBuffer(1, samples.length, 24000);
        buf.copyToChannel(samples, 0);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        const now = ctx.currentTime;
        // If this is the very first chunk of a new response (nextPlayTimeRef reset
        // to 0 by stopPlayback), ensure it's at least MIN_LEAD seconds ahead.
        const earliest = nextPlayTimeRef.current === 0 ? now + MIN_LEAD : nextPlayTimeRef.current;
        const start = Math.max(now, earliest);
        src.start(start);
        nextPlayTimeRef.current = start + buf.duration;
        playingSourcesRef.current.push(src);
        src.onended = () => {
          playingSourcesRef.current = playingSourcesRef.current.filter((s) => s !== src);
          if (playingSourcesRef.current.length === 0) setMiaSpeakingState(false);
        };
      }

      // ── WebSocket connection to our relay ──────────────────────────────────
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      // Priority: lang passed from widget-loader at button-press time (always
      // current), then URL param (set at iframe load), then navigator.language.
      const urlParams = new URLSearchParams(window.location.search);
      const urlLang = urlParams.get("lang");
      // Preserve regional variants selected on the website all the way to
      // the relay's language-lock instructions.
      const resolvedLang = (lang || urlLang || navigator.language || "en-GB")
        .replace(/_/g, "-");
      // Currency is always read from the URL param (set by widget-loader from site.currency localStorage).
      const urlCurrency = urlParams.get("currency");
      stage = "service";
      const authController = new AbortController();
      authAbortRef.current = authController;
      const conversation = await createGuestConversation(
        `Voice session — ${new Date().toISOString().slice(0, 10)}`, authController.signal,
      );
      if (attempt !== attemptRef.current) return;
      const wsUrl = `${proto}//${window.location.host}/api/openai/realtime/ws?conversationId=${encodeURIComponent(conversation.publicId)}&lang=${encodeURIComponent(resolvedLang)}${urlCurrency ? `&currency=${encodeURIComponent(urlCurrency)}` : ""}`;
      const ws = new WebSocket(wsUrl, ["marin-v1", `conversation.${conversation.conversationToken}`]);
      wsRef.current = ws;

      const fail = (message: string) => {
        if (wsRef.current !== ws) return;
        cbRef.current.onError?.(message);
        disconnect();
        setError(message);
        setStatus("error");
      };
      ws.onerror = (e) => {
        console.error("[realtime] WebSocket error", e);
        fail("[voice_connection_error] The browser could not connect to the voice service. Check your connection or try another network. You can continue here in text.");
      };

      ws.onclose = (event) => {
        if (event.reason === "Voice session idle") {
          fail("[voice_idle] Voice ended because no one was speaking. Start Voice again when you are ready, or continue here in text.");
          return;
        }
        if (wsRef.current === ws) fail(`[voice_connection_closed:${event.code}] The voice connection closed unexpectedly. Please try Voice again, or continue here in text.`);
      };

      ws.onmessage = (evt) => {
        if (wsRef.current !== ws || attempt !== attemptRef.current) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(evt.data as string) as Record<string, unknown>;
        } catch { return; }

        // Debug: log every event type so DevTools Console shows the relay stream
        const evtType = event.type as string;
        if (evtType === "error") {
          console.error("[mia:relay] error event", event.error);
        } else if (!evtType.includes(".delta")) {
          // log non-delta events in full; skip deltas to avoid flooding
          console.log("[mia:relay]", evtType, event);
        } else {
          console.log("[mia:relay]", evtType);
        }

        switch (event.type as string) {
          // ── Session ready: relay has connected to OpenAI ─────────────────
          case "session.ready": {
            try {
            const micSource = audioCtx.createMediaStreamSource(stream);
            const processor = audioCtx.createScriptProcessor(4096, 1, 1);
            processorRef.current = processor;

            // Route mic through a silent gain so ScriptProcessor stays active
            // without sending mic audio to the speaker
            const silentGain = audioCtx.createGain();
            silentGain.gain.value = 0;
            micSource.connect(processor);
            processor.connect(silentGain);
            silentGain.connect(audioCtx.destination);

            processor.onaudioprocess = (e) => {
              if (ws.readyState !== WebSocket.OPEN) return;
              const float32 = e.inputBuffer.getChannelData(0);
              const audio = toBase64(new Uint8Array(toPCM16(float32).buffer));
              ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
            };

            setStatus("connected");
            cbRef.current.onConnected?.();
            } catch (err) {
              fail(voiceFailure(err, "audio"));
            }
            break;
          }

          // ── VAD ───────────────────────────────────────────────────────────
          case "input_audio_buffer.speech_started":
            setUserTranscript("");
            miaFullRef.current = "";
            setMiaTranscript("");
            stopPlayback(); // interrupt any playing Mia audio
            cbRef.current.onUserSpeaking?.(true);
            break;

          case "input_audio_buffer.speech_stopped":
            cbRef.current.onUserSpeaking?.(false);
            break;

          // ── User transcript (server-side Whisper) ─────────────────────────
          case "conversation.item.input_audio_transcription.delta":
            if (event.delta) {
              setUserTranscript((prev) => {
                const next = prev + (event.delta as string);
                cbRef.current.onUserTranscript?.(next);
                return next;
              });
            }
            break;

          // ── Mia transcript (GA: response.output_audio_transcript.delta) ───
          case "response.output_audio_transcript.delta":
            if (event.delta) {
              miaFullRef.current += event.delta as string;
              const full = miaFullRef.current;
              setMiaTranscript(full);
              cbRef.current.onMiaTranscriptDelta?.(event.delta as string, full);
            }
            break;

          // ── Mia audio (GA: response.output_audio.delta) ───────────────────
          case "response.output_audio.delta":
            setMiaSpeakingState(true);
            if (event.delta) playPCM16Chunk(event.delta as string);
            break;

          case "response.output_audio.done":
            // All chunks queued; onended callbacks handle setMiaSpeakingState(false)
            break;

          case "response.done":
            if (playingSourcesRef.current.length === 0) setMiaSpeakingState(false);
            break;

          // ── Errors ────────────────────────────────────────────────────────
          case "error": {
            const errObj = event.error as Record<string, unknown> | undefined;
            const msg = (errObj?.message as string) ?? "Voice session error";
            console.error("[realtime] OpenAI error event:", event.error);
            const code = typeof errObj?.code === "string" && /^[a-z0-9_]{1,60}$/i.test(errObj.code)
              ? errObj.code : "unspecified";
            fail(voiceFailure(new Error(msg), "service").replace("[voice_service_error]", `[voice_service_error:${code}]`));
            break;
          }
        }
      };

    } catch (err) {
      if (attempt !== attemptRef.current) return;
      const msg = err instanceof GuestApiError && err.status === 429
        ? `[voice_rate_limited] ${err.message}` : err instanceof GuestApiError ? `[voice_service_error] ${err.message}` : voiceFailure(err, stage);
      cbRef.current.onError?.(msg);
      disconnect();
      setError(msg);
      setStatus("error");
    }
  }, [disconnect, setMiaSpeakingState, stopPlayback]);

  return { status, userTranscript, miaTranscript, error, connect, disconnect };
}
