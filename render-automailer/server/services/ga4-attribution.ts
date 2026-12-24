import type { DirectBooking } from '../../shared/schema';

export interface Attribution {
  analytics: boolean;
  ads: boolean;
  personalization: boolean;
  sessionId?: number;
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
}

// Only accept known fields. A click ID is retained for reconciliation, not
// supplied as an invented campaign or as a substitute for a real GA4 session.
export function checkoutAttribution(input: unknown, now = Date.now()) {
  const data = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const analytics = data.analytics === true;
  const ads = analytics && data.ads === true;
  const attribution: Attribution = { analytics, ads, personalization: ads && data.personalization === true };
  if (ads) {
    for (const key of ['gclid', 'gbraid', 'wbraid'] as const) {
      const id = data[key];
      if (typeof id === 'string' && /^[A-Za-z0-9._~-]{1,256}$/.test(id)) attribution[key] = id;
    }
  }
  const client = data.clientId;
  const gaClientId = analytics && typeof client === 'string' && /^\d{1,20}\.\d{1,20}$/.test(client) ? client : null;
  const session = data.sessionId;
  if (gaClientId && (typeof session === 'string' || typeof session === 'number') && /^\d{10}$/.test(String(session))) {
    const age = now - Number(session) * 1000;
    if (age >= -60_000 && age < 86_400_000) attribution.sessionId = Number(session);
  }
  return { gaClientId, gaAttribution: attribution };
}

export function purchaseQueueFields(record: Pick<DirectBooking, 'gaAttribution' | 'gaClientId'>, now = new Date()) {
  const a = record.gaAttribution;
  const ga4State = !a?.analytics ? 'consent_missing' : !record.gaClientId ? 'client_missing' :
    !a.sessionId ? 'session_missing' : 'queued';
  return { ga4State, ga4ConfirmedAt: now, ga4NextAttempt: ga4State === 'queued' ? now : null };
}

export function purchasePayload(row: DirectBooking, now = Date.now()) {
  const a = row.gaAttribution;
  const confirmed = row.ga4ConfirmedAt?.getTime();
  const value = Number(row.totalAmount);
  if (!a?.analytics || !a.sessionId || !row.gaClientId || !confirmed || !row.sessionRef ||
      row.status !== 'confirmed' || row.paymentStatus !== 'paid' || row.ga4ConversionFiredAt ||
      !Number.isFinite(value) || value < 0 || !/^[A-Z]{3}$/.test(row.currency) ||
      confirmed < a.sessionId * 1000 || now - a.sessionId * 1000 >= 86_400_000) return null;
  const rooms = row.legs?.length ? row.legs : [{ beds24BookingId: row.beds24BookingId, roomName: row.roomName, total: value, discount: 0 }];
  const items = rooms.map((leg, i) => ({
    item_id: String(leg.beds24BookingId || `room_${i+1}`), item_name: leg.roomName || 'Accommodation',
    item_category: 'Accommodation', quantity: 1,
    price: Number((Number(leg.total) - Number(leg.discount || 0)).toFixed(2)),
  }));
  if (items.some(item => !Number.isFinite(item.price) || item.price < 0)) return null;
  return {
    client_id: row.gaClientId,
    timestamp_micros: confirmed * 1000,
    consent: { ad_user_data: a.ads ? 'GRANTED' : 'DENIED', ad_personalization: a.ads && a.personalization ? 'GRANTED' : 'DENIED' },
    events: [{ name: 'purchase', params: {
      transaction_id: `direct_${row.sessionRef}`, session_id: a.sessionId,
      value, currency: row.currency, deposit: Number(row.depositAmount), items,
      beds24_group_ref: row.beds24BookingId, guest_language: row.guestLanguage,
      tracking_method: 'direct_booking_exact',
    } }],
  };
}

export async function submitPurchase(row: DirectBooking, transport = fetch) {
  const payload = purchasePayload(row);
  if (!payload) return 'ineligible';
  const { GA4_MEASUREMENT_ID: measurement, GA4_API_SECRET: secret } = process.env;
  if (!measurement || !secret) return 'not_configured';
  const query = new URLSearchParams({ measurement_id: measurement, api_secret: secret });
  try {
    const response = await transport(`https://www.google-analytics.com/mp/collect?${query}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    // A 2xx indicates transport acceptance only, not attribution or processing.
    if (response.ok) return 'submitted';
    return response.status >= 500 || response.status === 429 || response.status === 408 ? 'temporary_error' : 'rejected';
  } catch { return 'network_error'; } // Never log request URLs, secrets or identifiers.
}

export function deliveryFields(result: Awaited<ReturnType<typeof submitPurchase>>, attempt: number, now = new Date()) {
  const delayMinutes = [1, 5, 30, 120][attempt - 1];
  const retry = ['not_configured', 'temporary_error', 'network_error'].includes(result) && delayMinutes != null;
  return {
    ga4State: result,
    ga4NextAttempt: retry ? new Date(now.getTime() + delayMinutes * 60000) : null,
    ...(result === 'submitted' ? { ga4ConversionFiredAt: now } : {}),
  };
}
