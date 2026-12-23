---
name: Mia voice architecture — Realtime API
description: The gpt-4o-audio-preview family is fully retired. Mia now uses the OpenAI Realtime API (WebRTC) for voice.
---

## gpt-4o-audio-preview is gone

All dated aliases (including `gpt-4o-audio-preview-2024-12-17`) return `model_not_found`. The chat-completions audio modality (`modalities: ["text", "audio"]`) has no supported model. The entire approach is retired.

## Current architecture — Realtime WebRTC

1. **Server** (`POST /api/openai/realtime/session`): calls `POST /v1/realtime/sessions` with system prompt + Beds24 tool definitions; returns a short-lived `client_secret` to the browser. Model controlled by `OPENAI_REALTIME_MODEL` env var (default `gpt-realtime-1.5` — **verify the exact API model ID at platform.openai.com/docs/models before first deploy**).

2. **Browser** (`useRealtimeSession` hook in `lib/integrations-openai-ai-react`): uses the ephemeral token for WebRTC directly to `https://api.openai.com/v1/realtime?model=<model>`. Audio is browser ↔ OpenAI — the server never relays audio. VAD is built in — no press/release mic.

3. **Tool calls** (`POST /api/openai/realtime/execute-tool`): `response.function_call_arguments.done` on the data channel → browser POSTs here → result sent back via `conversation.item.create` + `response.create`.

## render.yaml note

`OPENAI_REALTIME_MODEL` uses `value:` (not `sync: false`), so it is re-applied on every GitHub-push deploy, overwriting any Render dashboard override. The correct model ID must live in render.yaml's `value:` field.

## What still works unchanged

- Text chat path (`POST /api/openai/conversations/:id/messages`), used by chips.
- DB schema, conversation/message tables, Beds24 tools.
- Old `voice-messages` route — still mounted, unused by the new widget.

**Why:** OpenAI retired the audio-preview model family. The Realtime API (WebRTC) is the correct replacement for continuous bidirectional voice.

## Model choice (December 2026)

Voice moved to `gpt-realtime-2.1` (same session schema as 2; `gpt-realtime-2` shuts down 2027-06-01). Text moved to `gpt-6.1-sol` on the Responses API with low reasoning (`gpt-4o` shuts down 2027-01-14). `GET /v1/models/<id>` returns `shutdown_date`.

- **Why not `gpt-6-luna` (OpenAI's suggested replacement):** with tools in Chat Completions it needs reasoning off, and then it repeated answers and skipped availability lookups. With low reasoning it still sometimes sent "how do I reach you without a 4x4?" to the national park. Sol did not, and costs slightly less per token than gpt-4o.
- GPT-6 models emit working notes labelled `phase: "commentary"`; never show these to guests except a short acknowledgement before a lookup.
- Sol rejects `temperature` and `reasoning_effort: "none"`.
- State each knowledge section's scope explicitly in the prompt, and retest transport, availability and enquiry questions several times each when changing models; single runs hid these faults.
- Model names exist in code defaults, render.yaml and Replit shared env vars; change all three.
