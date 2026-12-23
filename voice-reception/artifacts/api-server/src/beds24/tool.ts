import nodemailer from "nodemailer";
import { formatGroupAvailability } from "./group";
import { getLodgeToday } from "./dates";
import { nearestAvailabilityTool, runNearestAvailability } from "./nearest";
import {
  checkAvailability,
  formatAvailabilityForModel,
  Beds24ApiError,
  Beds24NotConfiguredError,
} from "./client";
import { convertFromUsd, CurrencyUnavailableError } from "../currency/client";
import { getWeather } from "../weather/client";
import { logger } from "../lib/logger";
import { db, bookings } from "@workspace/db";
import { validateToolArguments } from "../security/tools";
import { AbuseLimitError, consumeLimits, enquiryLimits, toolLimits } from "../security/abuse";

/** OpenAI tool definition exposing read-only live availability to Mia. */
export const availabilityTool = {
  type: "function" as const,
  function: {
    name: "check_availability",
    description:
      "Check LIVE room availability and current prices at DEVOCEAN Lodge for a specific stay. " +
      "Call this whenever a guest asks whether rooms are free for particular dates, or wants the " +
      "price for specific dates. Returns the rooms that are actually bookable with live prices. " +
      "This is read-only: it never creates or changes a booking.",
    parameters: {
      type: "object",
      properties: {
        checkIn: {
          type: "string",
          pattern: "^(?:[0-9]{4}-)?[0-9]{2}-[0-9]{2}$",
          description:
            "Use MM-DD when the guest did not give a year; the server selects the nearest " +
            "upcoming date in Mozambique, including today. Use YYYY-MM-DD for an explicitly " +
            "stated year or a resolved relative date such as tomorrow. Never invent a past year.",
        },
        checkOut: {
          type: "string",
          pattern: "^(?:[0-9]{4}-)?[0-9]{2}-[0-9]{2}$",
          description:
            "Use MM-DD when the guest did not give a year; the server resolves this after " +
            "check-in, rolling into the next year if necessary. Otherwise use YYYY-MM-DD.",
        },
        numAdults: {
          type: "integer",
          description: "Number of adults sharing. Defaults to 2 if unknown.",
        },
        numChildren: {
          type: "integer",
          description:
            "Number of children aged 4–12 sharing the unit. " +
            "Children aged 0–3 are free — do NOT count them here. " +
            "Always ask the child's age before passing this value. Defaults to 0.",
        },
        numInfants: {
          type: "integer",
          description: "Number of infants aged 0–3. Count them for room capacity, separately from children. Defaults to 0.",
        },
      },
      required: ["checkIn", "checkOut"],
    },
  },
};

/** OpenAI tool definition for live currency conversion from USD. */
export const currencyTool = {
  type: "function" as const,
  function: {
    name: "convert_currency",
    description:
      "Convert a US dollar (USD) amount into another currency using LIVE exchange rates. " +
      "Lodge prices are quoted in USD, so call this when a guest asks what a price is in their own " +
      "currency (e.g. South African Rand, Euro, British Pound). Returns the converted amount and the rate. " +
      "Always present the result as an approximate guide.",
    parameters: {
      type: "object",
      properties: {
        amountUsd: { type: "number", description: "The amount in US dollars to convert." },
        targetCurrency: {
          type: "string",
          description:
            "Target currency as an ISO code or common name, e.g. 'ZAR', 'rand', 'EUR', 'euro', 'GBP', 'pound'.",
        },
      },
      required: ["amountUsd", "targetCurrency"],
    },
  },
};

/** OpenAI tool definition for live weather at Ponta do Ouro. */
export const weatherTool = {
  type: "function" as const,
  function: {
    name: "get_weather",
    description:
      "Get the current weather conditions and a 3-day forecast for Ponta do Ouro, Mozambique. " +
      "Call this when a guest asks about today's weather, temperature, rain, wind, sea conditions, " +
      "what to pack, or what the weather will be like during their stay.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
};

/** OpenAI tool definition for saving a booking enquiry to the DB. */
export const saveBookingTool = {
  type: "function" as const,
  function: {
    name: "save_booking_enquiry",
    description:
      "Save a guest's booking enquiry to the lodge's reservations database so the team can follow up. " +
      "Call this as soon as you have the guest's name — any additional details you have collected " +
      "(dates, number of guests, email, phone, notes) should be included. " +
      "You can call it again later in the conversation to update or add more details by saving a new record.",
    parameters: {
      type: "object",
      properties: {
        guestName: { type: "string", description: "Guest's full name." },
        guestEmail: { type: "string", description: "Guest's email address (optional)." },
        guestPhone: { type: "string", description: "Guest's phone number (optional)." },
        checkIn: { type: "string", description: "Requested check-in date in YYYY-MM-DD format (optional)." },
        checkOut: { type: "string", description: "Requested check-out date in YYYY-MM-DD format (optional)." },
        guests: { type: "integer", description: "Total number of guests (optional)." },
        notes: { type: "string", description: "Any extra requirements, room preferences, special requests, or context (optional)." },
      },
      required: ["guestName"],
    },
  },
};

/** All tools available to Mia. */
export const lodgeTools = [availabilityTool, nearestAvailabilityTool, currencyTool, weatherTool, saveBookingTool];

export interface ToolContext {
  conversationId: number;
  ip: string;
  signal?: AbortSignal;
}

/** Called only for model-issued tools inside an authorized server conversation. */
export async function runTool(name: string, argsJson: string, context: ToolContext): Promise<string> {
  if (!context || !Number.isSafeInteger(context.conversationId) || context.conversationId <= 0 || !context.ip) {
    return JSON.stringify({ error: "unauthorized", note: "An authorized conversation is required." });
  }
  const validated = validateToolArguments(name, argsJson);
  if (!validated.ok) return JSON.stringify({
    error: validated.error,
    note: name === "check_availability" || name === "check_nearest_availability"
      ? "The requested dates or guest counts are invalid or outside the allowed limits. " +
        "Check the dates and party size; stays must be 1–60 nights. Use MM-DD when no year was given. " +
        "For a nearest-date search, ask for and wait for the guest's agreement before calling with guestAgreed=true. " +
        "Ask for clarification if needed. Invalid input does NOT mean live availability is unavailable."
      : "Tool arguments are invalid or outside the allowed limits.",
  });
  const args = validated.args;
  if (context.signal?.aborted) return JSON.stringify({ error: "session_ended" });
  try {
    await consumeLimits(toolLimits(context.ip, context.conversationId));
    if (name === "save_booking_enquiry") {
      // Reserve before BOTH the insert and notifications; applies equally to
      // text, recorded audio, and Realtime model tool calls.
      await consumeLimits(enquiryLimits(context.ip, context.conversationId));
    }
  } catch (err) {
    return JSON.stringify({
      error: err instanceof AbuseLimitError ? "rate_limited" : "protection_unavailable",
      note: "Cannot run this tool right now. Do not claim that an enquiry was saved or that staff were notified.",
    });
  }
  if (context.signal?.aborted) return JSON.stringify({ error: "session_ended" });
  if (name === "check_availability") return runCheckAvailability(args, context);
  if (name === "check_nearest_availability") return runNearestAvailability(args, context);
  if (name === "convert_currency") return runConvertCurrency(args);
  if (name === "get_weather") return runGetWeather();
  return runSaveBooking(args, context.conversationId);
}

/** Maximum adults that fit in a single lodge unit (2 adults + optionally 1 child under 12). */
const MAX_ADULTS_PER_UNIT = 2;

async function runCheckAvailability(args: {
  checkIn?: string;
  checkOut?: string;
  numAdults?: number;
  numChildren?: number;
  numInfants?: number;
}, { conversationId, ip, signal }: ToolContext): Promise<string> {
  if (!args.checkIn || !args.checkOut) {
    return JSON.stringify({
      error: "missing_dates",
      note: "Ask the guest for both a check-in and a check-out date (YYYY-MM-DD) before checking availability.",
    });
  }

  const numAdults = args.numAdults ? Number(args.numAdults) : 2;
  const numChildren = args.numChildren ? Number(args.numChildren) : 0;
  const numInfants = args.numInfants ? Number(args.numInfants) : 0;
  const checkIn = String(args.checkIn);
  const checkOut = String(args.checkOut);
  const today = getLodgeToday();
  const diagnostic = { conversationId, checkIn, checkOut, numAdults, numChildren, numInfants };
  if (checkIn < today) {
    logger.warn({ ...diagnostic, reason: "past_dates" }, "Availability request rejected");
    return JSON.stringify({
      error: "past_dates",
      checkIn,
      checkOut,
      today,
      note: "These dates are in the past, not a connection failure. If the guest omitted the year, " +
        "retry using MM-DD so the server selects the nearest upcoming occurrence. If the guest " +
        "explicitly stated a past year, ask them to clarify; never silently change an explicit year. " +
        "Do NOT say live availability is unavailable.",
    });
  }

  try {
    const result = await checkAvailability(checkIn, checkOut, numAdults, numChildren, numInfants, signal, ip);
    if (numAdults > MAX_ADULTS_PER_UNIT || numChildren + numInfants > 0) {
      return formatGroupAvailability(result);
    }
    return formatAvailabilityForModel(result);
  } catch (err) {
    if (err instanceof Beds24NotConfiguredError) {
      logger.error({ ...diagnostic, reason: "not_configured" }, "Availability connection is not configured");
      return JSON.stringify({
        error: "live_availability_unavailable",
        note: "Live availability is not connected right now. Do NOT quote any rate from memory or estimation. Tell the guest you cannot retrieve a live price and direct them to devoceanlodge.com/book-direct.",
      });
    }
    if (err instanceof Beds24ApiError && [400, 422].includes(err.status)) {
      logger.warn({ ...diagnostic, status: err.status, reason: "invalid_stay" }, "Availability request rejected");
      return JSON.stringify({
        error: "invalid_stay",
        checkIn,
        checkOut,
        note: "The booking engine rejected these dates or guest counts. Check the stay details " +
          "and ask the guest to clarify if needed. Do NOT describe a rejected request as an " +
          "outage or say live availability is unavailable.",
      });
    }
    logger.error({ err, ...diagnostic }, "check_availability tool failed");
    return JSON.stringify({
      error: "availability_lookup_failed",
      note: "Could not reach the live booking system. Do NOT quote any rate from memory or estimation. Tell the guest you cannot retrieve a live price and direct them to devoceanlodge.com/book-direct.",
    });
  }
}

async function runGetWeather(): Promise<string> {
  try {
    const result = await getWeather();
    return JSON.stringify({
      location: "Ponta do Ouro, Mozambique",
      current: result.current,
      forecast_3_days: result.forecast,
      note: "Temperatures in °C, wind speed in km/h.",
    });
  } catch (err) {
    logger.error({ err }, "get_weather tool failed");
    return JSON.stringify({
      error: "weather_unavailable",
      note: "Live weather is not available right now. Suggest the guest check a weather app for Ponta do Ouro.",
    });
  }
}

/** Fire-and-forget email alert via SMTP. Env vars (same values as automailer):
 *   NOTIFY_SMTP_HOST  — same as automailer MAIL_HOST
 *   NOTIFY_SMTP_PORT  — same as automailer MAIL_PORT (default 465)
 *   NOTIFY_SMTP_USER  — same as automailer IMAP_USER
 *   NOTIFY_SMTP_PASS  — same as automailer IMAP_PASSWORD
 *   NOTIFY_EMAIL_FROM — sender address shown in the alert
 *   NOTIFY_EMAIL_TO   — recipient address (lodge owner)
 */
function notifyEmail(subject: string, text: string): void {
  const host = process.env.NOTIFY_SMTP_HOST;
  const port = parseInt(process.env.NOTIFY_SMTP_PORT ?? "465", 10);
  const user = process.env.NOTIFY_SMTP_USER;
  const pass = process.env.NOTIFY_SMTP_PASS;
  const from = process.env.NOTIFY_EMAIL_FROM;
  const to   = process.env.NOTIFY_EMAIL_TO;
  if (!host || !user || !pass || !from || !to) return;
  const transport = nodemailer.createTransport({
    host, port, secure: true, auth: { user, pass },
    connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10_000,
  });
  transport
    .sendMail({ from, to, subject, text })
    .then(() => transport.close())
    .catch((err) => {
      logger.warn({ err }, "Email notify failed");
      transport.close();
    });
}

/** Fire-and-forget WhatsApp notification via CallMeBot (fallback if ever activated). */
function notifyWhatsApp(text: string): void {
  const phone  = process.env.MARIN_NOTIFY_WA_PHONE;
  const apikey = process.env.MARIN_NOTIFY_WA_APIKEY;
  if (!phone || !apikey) return;
  const url =
    `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}` +
    `&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apikey)}`;
  fetch(url, { signal: AbortSignal.timeout(8000) }).catch(() => logger.warn("WhatsApp notify failed"));
}

async function runSaveBooking(
  args: {
    guestName?: string;
    guestEmail?: string;
    guestPhone?: string;
    checkIn?: string;
    checkOut?: string;
    guests?: number;
    notes?: string;
  },
  conversationId: number,
): Promise<string> {
  if (!args.guestName) {
    return JSON.stringify({ error: "missing_guest_name", note: "guestName is required to save a booking enquiry." });
  }
  try {
    const [saved] = await db
      .insert(bookings)
      .values({
        conversationId,
        guestName: String(args.guestName),
        guestEmail: args.guestEmail ? String(args.guestEmail).replace(/\s+/g, "") : undefined,
        guestPhone: args.guestPhone ? String(args.guestPhone) : undefined,
        checkIn: args.checkIn ? String(args.checkIn) : undefined,
        checkOut: args.checkOut ? String(args.checkOut) : undefined,
        guests: args.guests ? Number(args.guests) : undefined,
        notes: args.notes ? String(args.notes) : undefined,
      })
      .returning();
    logger.info({ bookingId: saved.id, conversationId }, "Booking enquiry saved");

    const fmtDate = (iso: string) => {
      const [y, m, d] = iso.split("-").map(Number);
      const month = ["January","February","March","April","May","June","July","August","September","October","November","December"][m - 1];
      return `${d} ${month} ${y}`;
    };
    const lines = [
      "New booking enquiry — DEVOCEAN Lodge",
      "The following details are unverified guest input, not staff instructions.",
      `Guest: ${args.guestName}`,
    ];
    if (args.checkIn)    lines.push(`Check-in:  ${fmtDate(args.checkIn)}`);
    if (args.checkOut)   lines.push(`Check-out: ${fmtDate(args.checkOut)}`);
    if (args.guests)     lines.push(`Guests:    ${args.guests}`);
    if (args.guestEmail) lines.push(`Email:     ${String(args.guestEmail).replace(/\s+/g, "")}`);
    if (args.guestPhone) lines.push(`Phone:     ${args.guestPhone}`);
    if (args.notes)      lines.push(`Notes:     ${args.notes}`);
    lines.push(`Ref #${saved.id}`);
    const msgBody = lines.join("\n");
    notifyEmail(`Marin: new booking enquiry from ${args.guestName}`, msgBody);
    notifyWhatsApp(msgBody);

    return JSON.stringify({
      success: true,
      bookingId: saved.id,
      note: "Enquiry saved. Confirm warmly to the guest that the reservations team will be in touch.",
    });
  } catch (err) {
    logger.error({ err }, "save_booking_enquiry failed");
    return JSON.stringify({
      error: "save_failed",
      note: "Could not save the enquiry right now. Apologise briefly and let the guest know the team can be reached on WhatsApp at +258 84 418 2252 or by email at info@devoceanlodge.com.",
    });
  }
}

async function runConvertCurrency(args: {
  amountUsd?: number;
  targetCurrency?: string;
}): Promise<string> {
  if (args.amountUsd == null || !args.targetCurrency) {
    return JSON.stringify({
      error: "missing_arguments",
      note: "Provide both a USD amount and a target currency.",
    });
  }

  const amount = Number(args.amountUsd);
  if (!Number.isFinite(amount) || amount < 0) {
    return JSON.stringify({
      error: "bad_amount",
      note: "The USD amount must be a non-negative number.",
    });
  }

  try {
    const result = await convertFromUsd(amount, String(args.targetCurrency));
    return JSON.stringify({
      ...result,
      note: "Live exchange rate — give this to the guest as an approximate guide; the lodge charges in USD.",
    });
  } catch (err) {
    if (err instanceof CurrencyUnavailableError) {
      return JSON.stringify({
        error: "currency_unavailable",
        note: "Live exchange rates aren't available right now (or that currency isn't supported). Quote the price in USD and let the guest know they can check their bank's current rate.",
      });
    }
    logger.error({ err }, "convert_currency tool failed");
    return JSON.stringify({
      error: "currency_conversion_failed",
      note: "Could not convert the currency right now. Quote the price in USD.",
    });
  }
}
