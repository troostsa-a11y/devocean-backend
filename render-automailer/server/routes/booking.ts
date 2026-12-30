/**
 * Native direct-booking API routes.
 *
 * Trust model:
 *  - /availability, /checkout, /result are reached through Cloudflare Pages
 *    Functions that attach the shared x-admin-key (same pattern as track-session),
 *    so they sit behind `requireServiceKey`.
 *  - /webhook is called directly by Stripe and is secured by signature
 *    verification (NOT the admin key).
 *  - All prices/deposits are recomputed server-side from a fresh Beds24 quote;
 *    nothing money-related is trusted from the client.
 *  - A Beds24 booking is created ONLY from a verified checkout.session.completed
 *    event. If the room sold out in the meantime the deposit is auto-refunded.
 */

import { asyncHandler } from '../security/async-handler';
import express, { type Router, type RequestHandler } from 'express';
import crypto from 'crypto';
import { checkoutAttribution, purchaseQueueFields } from '../services/ga4-attribution';
import nodemailer from 'nodemailer';
import type { DatabaseService } from '../services/database';
import { BOOKING_CLIENT_HEADER, publicRateLimit } from '../security/public-limits';
import { applyVoucherSession } from '../services/gift-voucher-lifecycle';
import { Beds24Service, Beds24Error } from '../services/beds24';
import {
  createDepositCheckoutSession,
  constructWebhookEvent,
  refundPaymentIntent,
} from '../services/stripe-booking';
import {
  getBookingConfig,
  isBookingConfigured,
  splitDeposit,
  round2,
} from '../config/booking-config';
import {
  computeCartQuote,
  buildCartLinesFromPersistedLegs,
  getPersistedInfantCount,
  BookingCartError,
  type CartDiscountCode,
  type CartVoucher,
} from '../services/booking-cart';
import type { DirectBookingLeg } from '../../shared/schema';
import { quoteBookingPayment, validateBookingPayment, PaymentQuoteError } from '../services/booking-payment';

// ─── validation helpers ──────────────────────────────────────────────────────
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(s: unknown): s is string {
  if (typeof s !== 'string' || !ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime());
}

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

function nightsBetween(checkIn: string, checkOut: string): number {
  const a = new Date(`${checkIn}T00:00:00Z`).getTime();
  const b = new Date(`${checkOut}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86_400_000);
}

interface StayInput {
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  infants: number;
}

function count(value: unknown): number {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : NaN;
}

function parseStay(body: any): { value?: StayInput; error?: string } {
  const cfg = getBookingConfig();
  const checkIn = body?.checkIn;
  const checkOut = body?.checkOut;
  const adults = count(body?.adults);
  const children = count(body?.children ?? 0);
  const infants = count(body?.infants ?? 0);

  if (!isValidDate(checkIn) || !isValidDate(checkOut)) {
    return { error: 'Invalid check-in/check-out date (expected YYYY-MM-DD)' };
  }
  if (checkIn < todayUTC()) return { error: 'Check-in cannot be in the past' };
  const nights = nightsBetween(checkIn, checkOut);
  if (nights < 1) return { error: 'Check-out must be after check-in' };
  if (nights > cfg.maxNights) return { error: `Maximum stay is ${cfg.maxNights} nights` };
  if (!Number.isFinite(adults) || adults < 1) return { error: 'At least one adult is required' };
  if (!Number.isFinite(children) || children < 0) return { error: 'Invalid children count' };
  if (!Number.isFinite(infants) || infants < 0) return { error: 'Invalid infants count' };
  if (adults + children + infants > cfg.maxGuests) {
    return { error: `Maximum party size is ${cfg.maxGuests} guests` };
  }
  return { value: { checkIn, checkOut, adults, children, infants } };
}

// Minimal structural type for the email automation service so the booking
// router can schedule guest emails without importing the whole service.
interface EmailScheduler {
  createManualBooking(data: {
    groupRef: string;
    bookingRefs?: string[];
    guestName: string;
    firstName: string;
    guestGender?: 'male' | 'female' | null;
    guestEmail: string;
    guestLanguage: string;
    guestCountry?: string;
    guestPostalCode?: string;
    checkInDate: string;
    checkOutDate: string;
  }): Promise<{ booking: any; scheduledEmails: any[] }>;
}

export function createBookingRouter(deps: {
  db: DatabaseService | null;
  requireServiceKey: RequestHandler;
  requireStaff: RequestHandler;
  emailService?: EmailScheduler | null;
  beds24?: Beds24Service;
  constructWebhookEvent?: typeof constructWebhookEvent;
  refundPaymentIntent?: typeof refundPaymentIntent;
  createCheckoutSession?: typeof createDepositCheckoutSession;
  quotePayment?: typeof quoteBookingPayment;
  sendBookingAlert?: (subject: string, lines: string[]) => Promise<void>;
}): Router {
  const router = express.Router();
  const { db, requireServiceKey, requireStaff, emailService } = deps;
  const beds24 = deps.beds24 || new Beds24Service();
  const verifyWebhookEvent = deps.constructWebhookEvent || constructWebhookEvent;
  const refundPayment = deps.refundPaymentIntent || refundPaymentIntent;
  const createCheckout = deps.createCheckoutSession || createDepositCheckoutSession;
  const quotePayment = deps.quotePayment || quoteBookingPayment;

  // ─── Best-effort ops alert (payment captured, no matching booking record) ──
  // This covers the one failure mode that leaves zero visible trace: Stripe
  // shows the charge, but nothing in our DB or Beds24 gets created, and the
  // only signal was a console.warn nobody was watching. Never let this email
  // attempt throw back into the webhook handler — Stripe's retry/ack logic
  // must depend only on the booking work succeeding, not on this notification.
  const alertTransporter =
    !deps.sendBookingAlert && process.env.MAIL_HOST && process.env.IMAP_USER && process.env.IMAP_PASSWORD
      ? nodemailer.createTransport({
          host: process.env.MAIL_HOST,
          port: parseInt(process.env.SMTP_PORT || '465'),
          secure: true,
          auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASSWORD },
        })
      : null;

  async function sendBookingAlert(subject: string, lines: string[]): Promise<void> {
    if (deps.sendBookingAlert) {
      try {
        await deps.sendBookingAlert(subject, lines);
      } catch (e: any) {
        console.error('[BOOKING] failed to send alert email:', e.message);
      }
      return;
    }
    const body = lines.join('\n');
    if (!alertTransporter) {
      console.error('[BOOKING] alert email NOT sent (SMTP not configured):', subject, '|', body);
      return;
    }
    try {
      await alertTransporter.sendMail({
        from: `"${process.env.IMAP_FROM_NAME || 'DEVOCEAN Lodge Bookings'}" <${process.env.IMAP_FROM_EMAIL || 'booking@devoceanlodge.com'}>`,
        to: process.env.BOOKING_ALERT_EMAIL || 'reservations@devoceanlodge.com',
        subject: `⚠️ ${subject}`,
        text: body,
      });
    } catch (e: any) {
      console.error('[BOOKING] failed to send alert email:', e.message);
    }
  }

  // Fairness per network; independent in-flight pools below keep searches
  // from consuming checkout, result or webhook capacity.
  const limiter = (perClient: number) => publicRateLimit(BOOKING_CLIENT_HEADER, { perClient });
  const availabilityLimiter = limiter(30);
  const quoteLimiter = limiter(40);       // debounced live cart
  const checkoutLimiter = limiter(10);
  const calendarLimiter = limiter(20);
  const nearestAvailLimiter = limiter(6);  // each call scans one calendar window

  function guardConfigured(res: any): boolean {
    if (!isBookingConfigured()) {
      res.status(503).json({ error: 'Booking is not available right now.' });
      return false;
    }
    if (!db) {
      res.status(503).json({ error: 'Booking storage is not available.' });
      return false;
    }
    return true;
  }

  // Look up a guest-entered discount code. Never throws — an invalid/inactive
  // code is surfaced as a soft `discountCodeError` string, never a 400, so a
  // typo in the promo box can't block the rest of checkout.
  async function resolveDiscountCode(
    raw: unknown,
  ): Promise<{ discountCode: CartDiscountCode | null; discountCodeError?: string }> {
    const code = typeof raw === 'string' ? raw.trim() : '';
    if (!code) return { discountCode: null };
    if (!db) return { discountCode: null, discountCodeError: 'Could not validate discount code.' };
    try {
      const row = await db.getActiveDiscountCodeByCode(code);
      if (!row) return { discountCode: null, discountCodeError: 'This code is not valid.' };
      return {
        discountCode: { code: row.code, type: row.type as 'percent' | 'fixed', value: Number(row.value) },
      };
    } catch (err: any) {
      console.error('[BOOKING] discount code lookup error:', err.message);
      return { discountCode: null, discountCodeError: 'Could not validate discount code.' };
    }
  }

  // Look up a guest-entered gift voucher code. Never throws — an invalid/expired
  // voucher is surfaced as a soft `voucherError` string.
  async function resolveVoucher(
    raw: unknown,
  ): Promise<{ voucher: CartVoucher | null; voucherError?: string }> {
    const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    if (!code) return { voucher: null };
    if (!db) return { voucher: null, voucherError: 'Could not validate voucher code.' };
    try {
      const row = await db.getActiveGiftVoucherByCode(code);
      if (!row) return { voucher: null, voucherError: 'This voucher code is not valid.' };
      if (new Date(row.expiresAt) < new Date()) {
        return { voucher: null, voucherError: 'This voucher has expired.' };
      }
      return { voucher: { code: row.code!, amountUsd: Number(row.amountUsd) } };
    } catch (err: any) {
      console.error('[BOOKING] voucher lookup error:', err.message);
      return { voucher: null, voucherError: 'Could not validate voucher code.' };
    }
  }

  // ─── Ops alert relay (deploy smoke check & other unattended failures) ─────
  // Lets trusted scripts (e.g. WebsiteProject/deploy.sh post-deploy smoke
  // check) send an ops email through the same alert transport used for the
  // payment-no-booking alert, instead of failing only in a terminal.
  router.post('/ops-alert', requireServiceKey, asyncHandler(async (req, res) => {
    const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
    const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    const lines = rawLines
      .filter((l: unknown): l is string => typeof l === 'string')
      .map((l: string) => l.slice(0, 500))
      .slice(0, 50);
    if (!subject || lines.length === 0) {
      return res.status(400).json({ error: 'subject and lines[] are required' });
    }
    await sendBookingAlert(subject.slice(0, 200), lines);
    res.json({ ok: true, delivered: !!alertTransporter });
  }));

  // ─── Public config (deposit %, cancellation policy) ───────────────────────
  router.get('/config', requireServiceKey, (_req, res) => {
    const cfg = getBookingConfig();
    res.json({
      depositPercent: cfg.depositPercent,
      cancellationPolicyDays: cfg.cancellationPolicyDays,
      currency: beds24.getCurrency() || cfg.currency,
      configured: isBookingConfigured(),
    });
  });

  // ─── Diagnostic: raw Beds24 offer list vs our OFFER_PLANS (admin only) ────
  router.get('/debug-offers', requireServiceKey, requireStaff, asyncHandler(async (req, res) => {
    const checkIn  = String(req.query.checkIn  || '2026-09-15');
    const checkOut = String(req.query.checkOut || '2026-09-18');
    try {
      res.json(await beds24.debugOffers(checkIn, checkOut));
    } catch (err: any) {
      res.status(502).json({ error: err.message });
    }
  }));

  // ─── Diagnostic: raw Beds24 calendar data (admin only) ───────────────────
  router.get('/debug-calendar', requireServiceKey, requireStaff, asyncHandler(async (req, res) => {
    const start = String(req.query.start || '2026-08-20');
    const end   = String(req.query.end   || '2026-08-25');
    try {
      const result = await beds24.debugCalendar(start, end);
      res.json(result);
    } catch (err: any) {
      res.status(502).json({ error: err.message });
    }
  }));

  // ─── Availability + quote ──────────────────────────────────────────────────
  router.post('/availability', requireServiceKey, availabilityLimiter, asyncHandler(async (req, res) => {
    if (!guardConfigured(res)) return;
    const parsed = parseStay(req.body);
    if (parsed.error || !parsed.value) return res.status(400).json({ error: parsed.error });
    const stay = parsed.value;
    const t0 = Date.now();
    const tag = `${stay.checkIn}→${stay.checkOut} adults:${stay.adults}${stay.children ? ` children:${stay.children}` : ''}`;

    try {
      const result = await beds24.getAvailability(stay);
      // Deposit % depends on the arrival date (Beds24 near-arrival / exceptional
      // rules) for most offers, but last-minute rate plans are always 100% —
      // computed per-offer below, not blended across the whole search.
      const depositPercent = beds24.getDepositPercentForArrival(stay.checkIn);

      const rooms = result.rooms.map((r) => ({
        roomId: r.roomId,
        name: r.name,
        maxPeople: r.maxPeople,
        maxAdults: r.maxAdults,
        maxChildren: r.maxChildren,
        available: r.available,
        requiredUnits: r.requiredUnits,
        capacityAvailable: r.capacityAvailable,
        unitsAvailable: r.unitsAvailable,
        nights: r.nights,
        currency: r.currency,
        offers: r.offers.map((o) => {
          const offerDepositPercent = beds24.getDepositPercentForOffer(stay.checkIn, o.type);
          const { deposit, balance } = splitDeposit(o.total, offerDepositPercent);
          return {
            offerId: o.offerId,
            offerName: o.offerName,
            type: o.type,
            refundable: o.refundable,
            total: o.total,
            depositPercent: offerDepositPercent,
            deposit,
            balance,
            unitsAvailable: o.unitsAvailable,
          };
        }),
      }));

      console.log(`[BOOKING] availability ok ${tag} (${Date.now() - t0}ms)`);
      res.json({
        checkIn: result.checkIn,
        checkOut: result.checkOut,
        nights: result.nights,
        adults: result.adults,
        children: result.children,
        currency: result.currency,
        depositPercent,
        cancellationPolicyDays: beds24.getCancellationDays(),
        maxRooms: getBookingConfig().maxRooms,
        rooms,
      });
    } catch (err: any) {
      const status = err instanceof Beds24Error ? err.status : 500;
      console.error(`[BOOKING] availability error ${tag} (${Date.now() - t0}ms):`, err.message);
      res.status(status).json({ error: 'Could not load availability. Please try again.' });
    }
  }, 12));

  // ─── Nearest available date search ─────────────────────────────────────────
  // Used by the book-direct page to show the earliest bookable window for a
  // room that is sold-out for the guest's requested dates.
  router.post('/nearest-available', requireServiceKey, nearestAvailLimiter, asyncHandler(async (req, res) => {
    if (!guardConfigured(res)) return;
    const { roomId, fromDate, nights, adults, children, infants } = req.body || {};

    if (!roomId || typeof roomId !== 'string') {
      return res.status(400).json({ error: 'roomId is required' });
    }
    if (!fromDate || typeof fromDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
      return res.status(400).json({ error: 'fromDate is required (YYYY-MM-DD)' });
    }
    const nightsN = count(nights);
    if (!Number.isInteger(nightsN) || nightsN < 1 || nightsN > 365) {
      return res.status(400).json({ error: 'nights must be between 1 and 365' });
    }
    const adultsN = count(adults ?? 1);
    const childrenN = count(children ?? 0);
    const infantsN = count(infants ?? 0);
    const total = adultsN + childrenN + infantsN;
    if (!Number.isFinite(total) || adultsN < 1 || childrenN < 0 || infantsN < 0 || total > getBookingConfig().maxGuests) {
      return res.status(400).json({ error: 'Invalid guest counts' });
    }

    const t0 = Date.now();
    const tag = `room:${roomId} from:${fromDate} nights:${nightsN} adults:${adultsN}`;
    try {
      const result = await beds24.findNearestAvailable({
        roomId,
        fromDate,
        nights: nightsN,
        adults: adultsN,
        children: childrenN,
        infants: infantsN,
      });
      console.log(`[BOOKING] nearest-available ok ${tag} (${Date.now() - t0}ms)`);
      res.json(result);
    } catch (err: any) {
      const status = err instanceof Beds24Error ? err.status : 500;
      console.error(`[BOOKING] nearest-available error ${tag} (${Date.now() - t0}ms):`, err.message);
      res.status(status).json({ error: 'Could not search for availability. Please try again.' });
    }
  }, 4));

  // ─── Live cart quote (per-type cart → combined price/deposit) ──────────────
  // Drives the debounced cart preview on /book-direct. Recomputes everything
  // server-side from fresh Beds24 offers; never trusts client amounts.
  router.post('/quote', requireServiceKey, quoteLimiter, asyncHandler(async (req, res) => {
    if (!guardConfigured(res)) return;
    const parsed = parseStay(req.body);
    if (parsed.error || !parsed.value) return res.status(400).json({ error: parsed.error });
    const stay = parsed.value;
    const cartLines = Array.isArray(req.body?.rooms) ? req.body.rooms : [];
    const [{ discountCode, discountCodeError }, { voucher, voucherError }] = await Promise.all([
      resolveDiscountCode(req.body?.discountCode),
      resolveVoucher(req.body?.voucher),
    ]);

    try {
      const quote = await computeCartQuote(beds24, stay, cartLines, getBookingConfig(), discountCode, voucher);
      const payment = await quotePayment(quote, req.body?.preferredCurrency);
      res.json({
        checkIn: quote.checkIn,
        checkOut: quote.checkOut,
        nights: quote.nights,
        adults: quote.adults,
        children: quote.children,
        infants: quote.infants,
        currency: quote.currency,
        depositPercent: quote.depositPercent,
        cancellationPolicyDays: quote.cancellationPolicyDays,
        grossTotal: quote.grossTotal,
        discount: quote.discount,
        discountCodeApplied: quote.discountCode,
        discountCodeError,
        voucherApplied: quote.voucherCode,
        voucherAmountApplied: quote.voucherDiscount,
        voucherError,
        total: quote.total,
        deposit: quote.deposit,
        balance: quote.balance,
        payment,
        rooms: quote.rooms,
        lines: quote.lines,
      });
    } catch (err: any) {
      const isCart = err instanceof BookingCartError;
      const status = isCart ? err.status :
        err instanceof Beds24Error || err instanceof PaymentQuoteError ? err.status : 500;
      if (!isCart) console.error('[BOOKING] quote error:', err.message);
      res.status(status).json({
        error: isCart || err instanceof PaymentQuoteError ? err.message : 'Could not price your selection. Please try again.',
        code: isCart || err instanceof PaymentQuoteError ? err.code : undefined,
      });
    }
  }, 12));

  // ─── Per-date price calendar (drives the picker's rate-tier colouring) ─────
  // Only needs Beds24 (no db/Stripe), so it is not behind guardConfigured; an
  // unconfigured Beds24 surfaces as a 503 via Beds24Error.
  router.get('/calendar', requireServiceKey, calendarLimiter, asyncHandler(async (req, res) => {
    const startRaw = req.query.startDate;
    const endRaw = req.query.endDate;
    if (!isValidDate(startRaw) || !isValidDate(endRaw)) {
      return res.status(400).json({ error: 'Invalid startDate/endDate (expected YYYY-MM-DD)' });
    }
    // Floor the start to today and clamp the span to the picker's nav horizon.
    const today = todayUTC();
    const startDate = startRaw < today ? today : startRaw;
    if (endRaw <= startDate) {
      return res.status(400).json({ error: 'endDate must be after startDate' });
    }
    const maxEnd = new Date(new Date(`${startDate}T00:00:00Z`).getTime() + 760 * 86_400_000)
      .toISOString().slice(0, 10);
    const endDate = endRaw > maxEnd ? maxEnd : endRaw;

    const t0 = Date.now();
    try {
      const result = await beds24.getPriceCalendar({ startDate, endDate });
      console.log(`[BOOKING] calendar ok ${startDate}→${endDate} (${Date.now() - t0}ms)`);
      res.json(result);
    } catch (err: any) {
      const status = err instanceof Beds24Error ? err.status : 500;
      console.error(`[BOOKING] calendar error ${startDate}→${endDate} (${Date.now() - t0}ms):`, err.message);
      res.status(status).json({ error: 'Could not load the rate calendar.' });
    }
  }, 6));

  // ─── Create Stripe checkout session ──────────────────────────────────────
  router.post('/checkout', requireServiceKey, checkoutLimiter, asyncHandler(async (req, res) => {
    if (!guardConfigured(res)) return;
    const parsed = parseStay(req.body);
    if (parsed.error || !parsed.value) return res.status(400).json({ error: parsed.error });
    const stay = parsed.value;

    // Cart: prefer the multi-room `rooms:[{roomId,offerId,qty}]` shape; fall back
    // to a single-room `roomId`/`offerId` for backward compatibility.
    let cartLines = req.body?.rooms;
    if (!Array.isArray(cartLines) || cartLines.length === 0) {
      if (typeof req.body?.roomId !== 'string') return res.status(400).json({ error: 'Invalid room' });
      const roomId = String(req.body?.roomId || '').trim();
      cartLines = roomId ? [{ roomId, offerId: req.body?.offerId ?? null, qty: 1 }] : [];
    }

    // Bed-type preferences per roomId ('king' | 'twin') — optional, Safari/Comfort/Chalet only.
    const rawBedPrefs = req.body?.bedPreferences;
    const bedPreferences: Record<string, string> =
      typeof rawBedPrefs === 'object' && rawBedPrefs !== null && !Array.isArray(rawBedPrefs)
        ? rawBedPrefs
        : {};

    const guest = req.body?.guest || {};
    if (typeof guest !== 'object' || Array.isArray(guest) ||
        ['firstName', 'lastName', 'email', 'phone', 'country', 'postalCode', 'language'].some(
          key => guest[key] !== undefined && typeof guest[key] !== 'string') ||
        Object.values(bedPreferences).some(value => typeof value !== 'string')) {
      return res.status(400).json({ error: 'Invalid checkout details' });
    }
    const firstName = String(guest.firstName || '').trim().slice(0, 80);
    const lastName = String(guest.lastName || '').trim().slice(0, 80);
    const email = String(guest.email || '').trim().slice(0, 120);
    const phone = String(guest.phone || '').trim().slice(0, 40);
    const country = String(guest.country || '').trim().slice(0, 2).toUpperCase();
    const postalCode = String(guest.postalCode || '').trim().slice(0, 20);
    const language = String(guest.language || 'EN').trim().slice(0, 5).toUpperCase();

    if (!firstName) return res.status(400).json({ error: 'First name is required' });
    if (!lastName) return res.status(400).json({ error: 'Last name is required' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid email is required' });
    }
    if (!phone) return res.status(400).json({ error: 'Phone is required' });
    if (!postalCode) return res.status(400).json({ error: 'Postal / ZIP code is required' });

    // Re-validate discount code + gift voucher at checkout time — either may have
    // been deactivated / redeemed between the last live quote and clicking "Pay".
    const [{ discountCode }, { voucher, voucherError }] = await Promise.all([
      resolveDiscountCode(req.body?.discountCode),
      resolveVoucher(req.body?.voucher),
    ]);
    if (voucherError) {
      return res.status(409).json({ error: voucherError, code: 'VOUCHER_UNAVAILABLE' });
    }

    const cfg = getBookingConfig();
    const t0 = Date.now();
    try {
      console.log(
        `[BOOKING] checkout: start ${stay.checkIn}->${stay.checkOut} lines=${cartLines.length}`,
      );
      // Recompute everything (occupancy split, per-leg price, combined deposit,
      // discount) server-side from fresh Beds24 offers. Client amounts are never
      // trusted — only roomId/offerId/qty/discountCode/voucher select WHAT to price.
      const quote = await computeCartQuote(beds24, stay, cartLines, cfg, discountCode, voucher);
      // The browser supplies only a currency preference, never an FX rate or
      // charge amount. Lock the fresh server conversion before creating Stripe.
      const paymentQuote = await quotePayment(quote, req.body?.preferredCurrency);

      // Annotate each leg with the guest's bed-type preference (King/Twin).
      for (const leg of quote.legs) {
        const pref = String(bedPreferences[leg.roomId] || '').toLowerCase();
        if (pref === 'king' || pref === 'twin') {
          leg.bedType = pref === 'king' ? 'King' : 'Twin';
        }
      }

      const first = quote.legs[0];
      const summary = quote.lines
        .map((l) => (l.qty > 1 ? `${l.roomName} \u00d7${l.qty}` : l.roomName))
        .join(', ');
      console.log(
        `[BOOKING] checkout: quote ok (${Date.now() - t0}ms) ${summary} ${quote.total} ${quote.currency}`,
      );

      const sessionRef = crypto.randomUUID();

      await db!.createDirectBooking({
        sessionRef,
        roomId: first.roomId,                 // first leg (scalar back-compat)
        roomName: summary,                    // combined human summary
        offerId: first.offerId,
        offerName: first.offerName,
        checkInDate: stay.checkIn,
        checkOutDate: stay.checkOut,
        numAdults: stay.adults,               // whole-party totals
        numChildren: stay.children,
        guestFirstName: firstName,
        guestLastName: lastName || null,
        guestEmail: email,
        guestPhone: phone || null,
        guestCountry: country || null,
        guestPostalCode: postalCode,
        guestLanguage: language,
        ...checkoutAttribution(req.body?.attribution),
        currency: quote.currency,
        totalAmount: quote.total.toFixed(2),
        depositAmount: quote.deposit.toFixed(2),
        balanceDue: quote.balance.toFixed(2),
        depositPercent: quote.depositPercent,
        paymentQuote,
        couponCode: quote.discountCode,
        discountAmount: quote.discount > 0 ? quote.discount.toFixed(2) : null,
        voucherCode: quote.voucherCode,
        voucherDiscount: quote.voucherDiscount > 0 ? quote.voucherDiscount.toFixed(2) : null,
        legs: quote.legs,                     // per-room source of truth
        paymentStatus: 'pending',
        status: 'pending',
      });
      console.log(`[BOOKING] checkout: row created ${sessionRef} (${Date.now() - t0}ms)`);

      const tStripe = Date.now();
      const { url, stripeSessionId } = await createCheckout({
        sessionRef,
        depositAmount: quote.deposit,
        currency: quote.currency,
        roomName: summary,
        checkIn: stay.checkIn,
        checkOut: stay.checkOut,
        balanceDue: quote.balance,
        guestEmail: email,
        locale: language.toLowerCase(),
        paymentQuote,
      }, cfg);
      console.log(
        `[BOOKING] checkout: stripe session ok ${sessionRef} (stripe ${Date.now() - tStripe}ms)`,
      );

      await db!.updateDirectBooking(sessionRef, { stripeSessionId });

      res.json({ url, sessionRef, payment: paymentQuote });
    } catch (err: any) {
      const isCart = err instanceof BookingCartError;
      const status = isCart ? err.status :
        err instanceof Beds24Error || err instanceof PaymentQuoteError ? err.status : 500;
      if (!isCart) console.error('[BOOKING] checkout error:', err.message);
      res.status(status).json({
        error: isCart || err instanceof PaymentQuoteError ? err.message : 'Could not start checkout. Please try again.',
        code: isCart || err instanceof PaymentQuoteError ? err.code : undefined,
      });
    }
  }, 8));

  // ─── Stripe webhook (raw body, signature-verified) ────────────────────────
  router.post('/webhook', asyncHandler(async (req, res) => {
    const cfg = getBookingConfig();
    let event;
    try {
      const raw = (req as any).rawBody || req.body;
      event = verifyWebhookEvent(raw, req.headers['stripe-signature'] as string, cfg);
    } catch (err: any) {
      console.error('[BOOKING] webhook signature error:', err.message);
      return res.status(400).json({ error: `Webhook Error: ${err.message}` });
    }

    // Acknowledge fast; do the work but never throw back to Stripe past a 200
    // once the signature is valid (avoids endless retries on transient errors).
    try {
      if ((event.data.object as any)?.metadata?.type === 'gift_voucher') {
        if (!db) throw new Error('Voucher database unavailable');
        if (['checkout.session.completed', 'checkout.session.async_payment_succeeded',
          'checkout.session.expired', 'checkout.session.async_payment_failed'].includes(event.type)) {
          await applyVoucherSession(db, event.data.object, event.type === 'checkout.session.async_payment_failed');
        }
      } else if (event.type === 'checkout.session.completed' ||
                 event.type === 'checkout.session.async_payment_succeeded') {
        const session = event.data.object as any;
        await handleCheckoutCompleted(session);
      } else if (event.type === 'checkout.session.expired') {
        await handleSessionExpired(event.data.object as any);
      } else if (event.type === 'checkout.session.async_payment_failed') {
        await handlePaymentFailed(event.data.object as any);
      }
      res.json({ received: true });
    } catch (err: any) {
      console.error('[BOOKING] webhook handler error:', err.message);
      // Tell Stripe to retry so a transient Beds24/DB hiccup can self-heal.
      res.status(500).json({ error: 'Webhook processing failed' });
    }

    // Build the per-room legs to confirm. For carts this is the persisted
    // `legs` JSONB; for legacy single-room rows it's synthesized from the scalar
    // columns so old pending sessions still confirm correctly.
    function legsFromRecord(record: any): DirectBookingLeg[] {
      if (Array.isArray(record.legs) && record.legs.length) {
        return record.legs.map((l: DirectBookingLeg) => ({ ...l }));
      }
      return [{
        roomId: record.roomId,
        roomName: record.roomName || 'Room',
        offerId: record.offerId ?? null,
        offerName: record.offerName ?? null,
        adults: record.numAdults,
        children: record.numChildren,
        // Legacy single-room rows have no per-leg breakdown, so the whole-cart
        // discount (if any) is attributed entirely to this one synthesized leg.
        total: round2(Number(record.totalAmount) + Number(record.discountAmount || 0)),
        discount: Number(record.discountAmount || 0),
        deposit: Number(record.depositAmount),
        balance: Number(record.balanceDue),
        beds24BookingId: record.beds24BookingId ?? null,
      }];
    }

    // Schedule the guest transactional emails (post-booking confirmation,
    // pre-arrival, arrival, post-departure) ONCE for the whole booking group.
    // Beds24 does NOT send a notification email for bookings created via its
    // REST API, so the usual IMAP-ingest path never fires for direct bookings.
    // Idempotent: createManualBooking throws "already exists" once the group is
    // present (e.g. on a webhook retry), which we treat as success. The first
    // leg's Beds24 id is the group ref; every leg id is passed as a booking ref.
    async function scheduleGuestEmails(record: any, legs: DirectBookingLeg[]) {
      if (!emailService) return;
      const ids = legs.map((l) => l.beds24BookingId).filter(Boolean).map(String);
      if (ids.length === 0) return;
      try {
        const fullName = `${record.guestFirstName} ${record.guestLastName || ''}`.trim();
        await emailService.createManualBooking({
          groupRef: ids[0],
          bookingRefs: ids,
          guestName: fullName,
          firstName: record.guestFirstName,
          guestEmail: record.guestEmail,
          guestLanguage: record.guestLanguage || 'EN',
          guestCountry: record.guestCountry || undefined,
          guestPostalCode: record.guestPostalCode || undefined,
          checkInDate: record.checkInDate,
          checkOutDate: record.checkOutDate,
        });
        console.log('[BOOKING] scheduled guest emails for direct booking', record.sessionRef);
      } catch (e: any) {
        if (String(e?.message || '').includes('already exists')) return; // already scheduled
        console.error('[BOOKING] email scheduling failed for', record.sessionRef, e.message);
        throw e; // let Stripe retry; the confirmed-retry branch re-attempts
      }
    }

    // Re-quote the whole cart from fresh Beds24 offers at webhook time — the
    // documented "recompute at webhook" guard. computeCartQuote re-validates
    // availability + units (throwing BookingCartError on any sell-out / capacity
    // loss) AND recomputes the authoritative price, so one call both guards the
    // sell-out case and lets us detect rate drift.
    //
    // IMPORTANT: cart lines are rebuilt WITH per-leg adults/children/infants.
    // Without this, computeCartQuote falls back to distributeGuests(), which
    // throws PARTY_TOO_LARGE when Beds24 reports maxChildren=0 (which it does
    // for all room types at this property). At checkout time the browser sends
    // explicit per-unit occupancy so hasExplicitOcc=true and distributeGuests
    // is bypassed — the webhook recheck must mirror that same path or any
    // booking with children triggers a false sell-out and an erroneous refund.
    //
    // Key includes occupancy so legs with different per-unit splits (e.g. a
    // future booking with 2A+0C in one room and 1A+1C in another) are kept
    // separate, matching how checkout computed them. Throws (BookingCartError
    // on real sell-out / capacity loss, Beds24Error on transient upstream
    // failure) — the caller decides.
    async function recheckCartQuote(record: any, legs: DirectBookingLeg[]) {
      return computeCartQuote(
        beds24,
        {
          checkIn: record.checkInDate,
          checkOut: record.checkOutDate,
          adults: record.numAdults,
          children: record.numChildren,
          infants: getPersistedInfantCount(record, legs),
        },
        buildCartLinesFromPersistedLegs(legs),
        cfg,
      );
    }

    async function restoreRefundedVoucher(record: any) {
      if (record.voucherCode && Number(record.voucherDiscount) > 0 &&
          !legsFromRecord(record).some(leg => leg.beds24BookingId)) {
        await db!.releaseGiftVoucherRedemption(record.voucherCode, record.id);
      }
    }

    async function refundUnfulfillableBooking(
      record: any, paymentIntentId: string | undefined, voucherRejected = false,
    ) {
      const cause = voucherRejected ? 'Gift voucher is no longer available' : 'Room sold out';
      const pendingStatus = voucherRejected ? 'failed' : 'sold_out_refund_pending';
      // A paid checkout becomes refunded only after Stripe succeeds. A checkout
      // fully covered by credit has no card payment to refund.
      const noPaymentRequired = Number(record.depositAmount) === 0;
      if (!paymentIntentId && !noPaymentRequired) {
        await db!.updateDirectBooking(record.sessionRef, {
          status: pendingStatus,
          paymentStatus: 'refund_pending',
          errorMessage: `${cause} before confirmation; refund pending (no payment intent on event).`,
        });
        throw new Error(`Refund pending, missing payment intent for ${record.sessionRef}`);
      }
      try {
        if (!noPaymentRequired) await refundPayment(paymentIntentId!, 'requested_by_customer', cfg);
      } catch (e: any) {
        console.error('[BOOKING] auto-refund failed:', e.message);
        await db!.updateDirectBooking(record.sessionRef, {
          status: pendingStatus,
          paymentStatus: 'refund_pending',
          errorMessage: `${cause}; auto-refund failed: ${e.message}`.slice(0, 500),
        });
        throw e; // let Stripe retry the webhook so the refund can self-heal
      }
      await db!.updateDirectBooking(record.sessionRef, {
        status: voucherRejected ? 'failed' : 'sold_out_refunded',
        paymentStatus: 'refunded',
        errorMessage: noPaymentRequired
          ? `${cause} before confirmation; no card payment was required.`
          : voucherRejected
            ? `${cause}; payment refunded.`
            : 'Room sold out before confirmation; deposit refunded.',
      });
      // Do this after persisting the refund. If cleanup fails, the terminal retry
      // branch below can restore the owner's credit without refunding twice.
      await restoreRefundedVoucher(record);
      console.warn('[BOOKING] checkout could not be fulfilled:', record.sessionRef, cause);
    }

    async function handleCheckoutCompleted(session: any) {
      if (!db) return;
      const sessionRef = session?.metadata?.sessionRef;
      const record0 = sessionRef
        ? await db.getDirectBookingByRef(sessionRef)
        : await db.getDirectBookingByStripeSession(session.id);
      if (!record0) {
        console.warn('[BOOKING] webhook: no direct_booking for session', session.id);
        const pi =
          typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
        await sendBookingAlert('Stripe payment captured with no matching booking record', [
          'A guest was charged via Stripe but no direct_bookings row was found for this checkout session.',
          'No Beds24 booking was created automatically — this needs a manual follow-up.',
          '',
          `Stripe checkout session: ${session.id}`,
          `sessionRef (metadata): ${sessionRef || 'MISSING'}`,
          `Payment intent: ${pi || 'unknown'}`,
          `Customer email: ${session.customer_details?.email || session.customer_email || 'unknown'}`,
          `Amount: ${session.amount_total != null ? (session.amount_total / 100).toFixed(2) : '?'} ${(session.currency || '').toUpperCase()}`,
          '',
          'Check the Stripe Dashboard for full payment details, create the Beds24 booking manually, and follow up with the guest.',
        ]);
        return;
      }
      if (record0.status === 'sold_out_refunded' || record0.paymentStatus === 'refunded') {
        await restoreRefundedVoucher(record0);
        return;
      }
      // Delayed methods complete Checkout before money is captured; their
      // async_payment_succeeded event is the booking's payment authority.
      if (session.payment_status === 'unpaid') return;
      const paymentError = validateBookingPayment(session, record0);
      if (paymentError) {
        if (record0.paymentStatus !== 'review_required') {
          await sendBookingAlert('Booking payment requires review', [
            `Booking reference: ${record0.sessionRef}`,
            `Stripe checkout session: ${session.id}`,
            paymentError,
            'No new Beds24 booking or refund was initiated.',
          ]);
        }
        await db.updateDirectBooking(record0.sessionRef, {
          paymentStatus: 'review_required',
          errorMessage: paymentError.slice(0, 500),
        });
        throw new Error(paymentError);
      }

      // Already fully confirmed: a prior delivery created the Beds24 bookings.
      // Skip re-creation (avoids duplicates) and just (re)schedule emails.
      if (record0.status === 'confirmed') {
        await scheduleGuestEmails(record0, legsFromRecord(record0));
        return;
      }

      const paymentIntentId =
        typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;

      // Atomically claim the row for processing. Only the single winner proceeds;
      // concurrent deliveries / fast retries get false and bail, so legs are
      // never double-created. (Stale-processing > 2 min and refund-pending rows
      // are re-claimable so a crashed/half-done attempt self-heals on retry.)
      const claimed = await db.claimDirectBookingForProcessing(record0.sessionRef, paymentIntentId || null);
      if (!claimed) {
        console.warn('[BOOKING] webhook: could not claim (concurrent/terminal state)', record0.sessionRef);
        return;
      }

      // Re-read post-claim for the freshest legs + payment intent.
      const record = await db.getDirectBookingByRef(record0.sessionRef);
      if (!record) return;
      const legs = legsFromRecord(record);

      // Recompute + sell-out guard. Only refund if NOTHING has been created yet —
      // a retry resuming a partial create must NOT refund (rooms already exist in
      // Beds24). A fresh server-side re-quote runs here (never trusting stored or
      // client amounts to confirm availability): BookingCartError means a real
      // sell-out / capacity loss → auto-refund, while a transient Beds24/upstream
      // failure must NOT refund a paying guest — we rethrow so Stripe retries.
      const anyCreated = legs.some((l) => l.beds24BookingId);
      if (!anyCreated) {
        let fresh;
        try {
          fresh = await recheckCartQuote(record, legs);
        } catch (e: any) {
          if (e instanceof BookingCartError) {
            await refundUnfulfillableBooking(record, paymentIntentId);
            return;
          }
          console.error('[BOOKING] webhook re-quote failed (will retry):', e.message);
          throw e; // transient upstream error — let Stripe retry instead of refunding
        }
        // The guest is charged the amount quoted + paid at checkout (stored on the
        // legs). The fresh re-quote above guards the sell-out case; here it only
        // surfaces any Beds24 rate drift during the payment window for the operator
        // — we honor the checkout price the guest actually agreed to and paid on.
        const storedTotal = legs.reduce((s, l) => s + l.total, 0);
        if (Math.abs(fresh.total - storedTotal) > 0.01) {
          console.warn(
            `[BOOKING] price drift at webhook for ${record.sessionRef}: ` +
              `checkout ${storedTotal.toFixed(2)} vs fresh ${fresh.total.toFixed(2)} ${record.currency}; ` +
              `honoring checkout price.`,
          );
        }
      }

      // Consume credit BEFORE creating any room. A conditional database UPDATE
      // gives only one booking ownership, while the same booking may retry.
      if (record.voucherCode && Number(record.voucherDiscount) > 0) {
        let redeemed: boolean;
        try {
          redeemed = await db.redeemGiftVoucher(record.voucherCode, record.id);
        } catch (e: any) {
          await db.updateDirectBooking(record.sessionRef, {
            status: 'failed',
            errorMessage: `Voucher verification failed; retry required: ${e.message}`.slice(0, 500),
          });
          throw e; // Storage failures are not evidence of invalid credit.
        }
        if (!redeemed) {
          if (anyCreated) {
            await db.updateDirectBooking(record.sessionRef, {
              status: 'failed',
              paymentStatus: 'review_required',
              errorMessage: 'Voucher conflict on a partially-created booking; manual review required.',
            });
            await sendBookingAlert('Voucher conflict on a partially-created booking', [
              `Booking reference: ${record.sessionRef}`,
              'No further rooms or automatic refund were created. Review the existing Beds24 rooms.',
            ]);
            throw new Error('Voucher conflict on a partially-created booking');
          }
          await refundUnfulfillableBooking(record, paymentIntentId, true);
          return;
        }
      }

      // Create each not-yet-created leg in Beds24 (PMS = source of truth),
      // persisting its id immediately so a crash/retry resumes from here and
      // never re-creates a confirmed room.
      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        if (leg.beds24BookingId) continue;
        try {
          const { beds24BookingId } = await beds24.createConfirmedBooking({
            roomId: leg.roomId,
            checkIn: record.checkInDate,
            checkOut: record.checkOutDate,
            adults: leg.adults,
            children: leg.children,
            infants: leg.infants ?? 0,
            firstName: record.guestFirstName,
            lastName: record.guestLastName || '',
            email: record.guestEmail,
            phone: record.guestPhone || '',
            country: record.guestCountry || '',
            total: leg.total,
            deposit: leg.deposit,
            balance: leg.balance,
            currency: record.currency,
            offerId: leg.offerId,
            offerName: leg.offerName,
            discount: leg.discount,
            couponCode: record.couponCode,
            bedType: leg.bedType,
          });
          leg.beds24BookingId = beds24BookingId;
          await db.updateDirectBooking(record.sessionRef, {
            legs,
            beds24BookingId: legs[0].beds24BookingId || beds24BookingId, // first-leg id (scalar back-compat)
          });
        } catch (e: any) {
          // Payment captured but a leg failed — persist progress + flag for
          // follow-up, then let Stripe retry (failed rows are re-claimable and
          // already-created legs are skipped above).
          await db.updateDirectBooking(record.sessionRef, {
            legs,
            status: 'failed',
            errorMessage: `Beds24 creation failed on room ${i + 1}/${legs.length}: ${e.message}`.slice(0, 500),
          });
          console.error('[BOOKING] Beds24 creation failed after payment:', record.sessionRef, e.message);
          throw e; // let Stripe retry
        }
      }

      // All legs created → confirm.
      await db.updateDirectBooking(record.sessionRef, {
        status: 'confirmed',
        ...purchaseQueueFields(record),
        legs,
        beds24BookingId: legs[0].beds24BookingId || null,
      });
      console.log(
        '[BOOKING] confirmed direct booking', record.sessionRef,
        '→ Beds24', legs.map((l) => l.beds24BookingId).join(','),
      );

      // Schedule the guest emails once; a failure here throws so Stripe retries
      // and the confirmed-retry branch re-attempts scheduling without re-creating.
      await scheduleGuestEmails(record, legs);
    }

    async function handleSessionExpired(session: any) {
      if (!db) return;
      const sessionRef = session?.metadata?.sessionRef;
      const record = sessionRef
        ? await db.getDirectBookingByRef(sessionRef)
        : await db.getDirectBookingByStripeSession(session.id);
      if (record && record.status === 'pending') {
        await db.updateDirectBooking(record.sessionRef, { paymentStatus: 'expired', status: 'failed' });
      }
    }

    async function handlePaymentFailed(session: any) {
      if (!db) return;
      const sessionRef = session?.metadata?.sessionRef;
      const record = sessionRef
        ? await db.getDirectBookingByRef(sessionRef)
        : await db.getDirectBookingByStripeSession(session.id);
      if (record && record.status === 'pending') {
        await db.updateDirectBooking(record.sessionRef, { paymentStatus: 'failed', status: 'failed' });
      }
    }
  }));

  // ─── Result lookup for the confirmation page ─────────────────────────────
  router.get('/result/:sessionRef', requireServiceKey, limiter(60), asyncHandler(async (req, res) => {
    if (!db) return res.status(503).json({ error: 'Booking storage is not available.' });
    const ref = req.params.sessionRef;
    if (typeof ref !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(ref)) {
      return res.status(400).json({ error: 'Invalid booking reference' });
    }
    const record = await db.getDirectBookingByRef(ref);
    if (!record) return res.status(404).json({ error: 'Booking not found' });
    res.json({
      status: record.status,
      paymentStatus: record.paymentStatus,
      roomName: record.roomName,
      offerName: record.offerName,
      checkIn: record.checkInDate,
      checkOut: record.checkOutDate,
      adults: record.numAdults,
      children: record.numChildren,
      currency: record.currency,
      total: Number(record.totalAmount),
      deposit: Number(record.depositAmount),
      payment: record.paymentQuote || null,
      balanceDue: Number(record.balanceDue),
      discountCode: record.couponCode || null,
      discount: record.discountAmount ? Number(record.discountAmount) : 0,
      voucherCode: record.voucherCode || null,
      voucherDiscount: record.voucherDiscount ? Number(record.voucherDiscount) : 0,
      guestFirstName: record.guestFirstName,
      guestEmail: record.guestEmail,
      beds24BookingId: record.beds24BookingId,
      legs: Array.isArray(record.legs)
        ? record.legs.map((l) => ({
            roomName: l.roomName,
            offerName: l.offerName,
            adults: l.adults,
            children: l.children,
            total: l.total,
            discount: l.discount || 0,
            deposit: l.deposit,
            balance: l.balance,
            beds24BookingId: l.beds24BookingId,
          }))
        : null,
    });
  }, 12));

  return router;
}
