// The Lodge web stream. Never infer consent from the presence of a Google cookie.
const stream = 'G-6VSN8FE1ET';
const clickKey = 'dv.booking.click';
const clickFields = ['gclid', 'gbraid', 'wbraid'];
const clickPattern = /^[A-Za-z0-9._~-]{1,256}$/;

function cookie(name) {
  const entry = document.cookie.split(/;\s*/).find(c => c.startsWith(name + '='));
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : '';
}

function permissions() {
  const choices = Object.fromEntries(cookie('cookieyes-consent').split(',').map(pair => pair.split(':')));
  const updates = {};
  for (const cmd of window.dataLayer || []) {
    if (cmd?.[0] === 'consent' && cmd[1] === 'update') Object.assign(updates, cmd[2]);
  }
  const allowed = (category, key) => choices[category] !== 'no' && updates[key] !== 'denied' &&
    (choices[category] === 'yes' || updates[key] === 'granted');
  const analytics = allowed('analytics', 'analytics_storage');
  const ads = analytics && allowed('advertisement', 'ad_storage') && allowed('advertisement', 'ad_user_data');
  return { analytics, ads, personalization: ads && allowed('advertisement', 'ad_personalization') };
}

// Keep the landing click through internal navigation, never across visitors or
// indefinitely. A new click replaces the entire set rather than mixing campaigns.
let landing;
function clicks(consent) {
  try {
    if (!consent.ads) {
      sessionStorage.removeItem(clickKey);
      return {};
    }
    if (landing) {
      sessionStorage.setItem(clickKey, JSON.stringify(landing));
      landing = undefined;
    }
    const saved = JSON.parse(sessionStorage.getItem(clickKey) || 'null');
    if (saved && saved.time <= Date.now() && Date.now() - saved.time < 30 * 60_000) {
      return Object.fromEntries(clickFields.filter(k => typeof saved[k] === 'string' && clickPattern.test(saved[k])).map(k => [k, saved[k]]));
    }
    sessionStorage.removeItem(clickKey);
  } catch { /* storage can be disabled */ }
  return {};
}

export function startBookingAttribution() {
  function capture() {
    try { clicks(permissions()); } catch { /* no usable consent signal */ }
  }
  const params = new URLSearchParams(window.location.search);
  const ids = clickFields.filter(k => params.has(k) && clickPattern.test(params.get(k)));
  if (ids.length) landing = { time: Date.now(), ...Object.fromEntries(ids.map(k => [k, params.get(k)])) };
  capture();
  document.addEventListener('cookieyes_consent_update', capture);
  document.addEventListener('cookieyes_banner_load', capture);
}

function googleField(field) {
  return new Promise(resolve => {
    if (typeof window.gtag !== 'function') return resolve(null);
    const timer = setTimeout(() => resolve(null), 250);
    window.gtag('get', stream, field, value => { clearTimeout(timer); resolve(value); });
  });
}

export async function bookingAttribution() {
  try {
    const initial = permissions();
    if (!initial.analytics) { clicks(initial); return { analytics: false }; }
    const [client, session] = await Promise.all([googleField('client_id'), googleField('session_id')]);
    const consent = permissions();
    const ids = clicks(consent);
    if (!consent.analytics) return { analytics: false };
    // Only use a cookie pair if the tag callback was unavailable. GS2 labels
    // session start with s; GS1 used the first number after the domain depth.
    const cookieClient = cookie('_ga').match(/^GA\d+\.\d+\.(\d+\.\d+)$/)?.[1];
    const cookieSession = cookie('_ga_' + stream.slice(2)).match(/^(?:GS2\.\d+\.s|GS1\.\d+\.)(\d+)(?:[.$]|$)/)?.[1];
    return { ...consent, ...ids, clientId: client || cookieClient,
      sessionId: session || (!client || client === cookieClient ? cookieSession : undefined) };
  } catch { return { analytics: false }; }
}
