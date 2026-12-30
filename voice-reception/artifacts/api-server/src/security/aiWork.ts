import type { Request, Response } from "express";
import { consumeLimits, aiLimits, acquireWork, AbuseLimitError, AI_DEADLINE_MS, MAX_HISTORY_CHARACTERS } from "./abuse";
import { clientAddress } from "./origins";

// Called only after schema and audio validation. Hold the lease while loading
// history, but cancel the reservation if the response closes before dispatch.
export async function guardAiWork(req: Request, res: Response, kind: "text" | "voice") {
  const ip = clientAddress(req);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireWork(ip, res.locals.conversationId, AI_DEADLINE_MS);
    if (res.destroyed) { await release(); return; }
    const cancel = await consumeLimits(aiLimits(ip, res.locals.conversationId, kind));
    let dispatched = false;
    const cleanup = () => {
      if (!dispatched) void cancel().catch(() => req.log.error("AI quota cancellation failed"));
      void release!().catch(() => {});
    };
    if (res.destroyed) { cleanup(); return; }
    const controller = new AbortController();
    res.locals.aiSignal = controller.signal;
    const timer = setTimeout(() => {
      controller.abort();
      if (!res.headersSent) res.status(504).json({ error: "AI response timed out. Please try again." });
      else {
        res.write(`data: ${JSON.stringify({ error: "AI response timed out. Please try again." })}\n\n`);
        res.end();
      }
    }, AI_DEADLINE_MS);
    timer.unref();
    res.once("close", () => {
      controller.abort();
      clearTimeout(timer);
      cleanup();
    });
    return () => {
      if (controller.signal.aborted || res.destroyed || res.writableEnded) return false;
      dispatched = true;
      return true;
    };
  } catch (err) {
    await release?.().catch(() => {});
    if (err instanceof AbuseLimitError) {
      res.setHeader("Retry-After", err.retryAfter);
      res.status(429).json({ error: err.message });
    } else res.status(503).json({ error: "Abuse protection temporarily unavailable" });
    return;
  }
}

export function boundedHistory<T extends { content: string }>(rows: T[]): T[] {
  let characters = 0;
  const result: T[] = [];
  for (const row of [...rows].reverse()) {
    if (characters + row.content.length > MAX_HISTORY_CHARACTERS) break;
    characters += row.content.length;
    result.unshift(row);
  }
  return result;
}
