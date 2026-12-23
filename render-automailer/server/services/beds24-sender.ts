/**
 * Decides whether a message really comes from the Beds24 notification channel.
 *
 * Beds24 notifications reach the ingestion mailbox in one of two ways:
 *   - directly from a Beds24 domain, or
 *   - forwarded by one specific lodge mailbox (management@devoceanlodge.com).
 *
 * The lodge domain as a whole is never trusted: the public website forms send
 * authenticated mail from it containing text chosen by anonymous visitors.
 */
const DEFAULT_FORWARDERS = 'management@devoceanlodge.com';
const LODGE_DOMAIN = 'devoceanlodge.com';

const list = (value: string | undefined): string[] =>
  (value ?? '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);

const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1);

/** Exact domain or a true subdomain; "evilbeds24.com" does not match "beds24.com". */
const isWithin = (domain: string, allowed: string[]): boolean =>
  !!domain && allowed.some(item => domain === item || domain.endsWith(`.${item}`));

export interface Beds24SenderPolicy {
  providerDomains: string[];
  forwarders: string[];
  authservIds: string[];
}

/**
 * BEDS24_SENDER_DOMAINS      extra provider domains (lodge domains are refused)
 * BEDS24_FORWARDER_ADDRESSES exact mailboxes that forward Beds24 mail
 * TRUSTED_AUTHSERV_ID        our receiving mail server; defaults to the IMAP host
 */
export function getBeds24SenderPolicy(imapHost: string, env: NodeJS.ProcessEnv = process.env): Beds24SenderPolicy {
  const lodgeDomains = [LODGE_DOMAIN, ...[env.IMAP_FROM_EMAIL, env.IMAP_USER, env.MAIL_FROM_EMAIL]
    .filter((address): address is string => !!address?.includes('@'))
    .map(address => domainOf(address.trim().toLowerCase()))];
  const extraDomains = list(env.BEDS24_SENDER_DOMAINS).filter(domain => {
    const refused = isWithin(domain, lodgeDomains);
    if (refused) console.warn(`[SECURITY] Ignoring lodge domain "${domain}" in BEDS24_SENDER_DOMAINS`);
    return !refused;
  });
  const authservIds = list(env.TRUSTED_AUTHSERV_ID);
  return {
    providerDomains: [...new Set(['beds24.com', ...extraDomains])],
    forwarders: list(env.BEDS24_FORWARDER_ADDRESSES || DEFAULT_FORWARDERS).filter(item => item.includes('@')),
    authservIds: authservIds.length ? authservIds : [imapHost.toLowerCase()],
  };
}

/**
 * Read SPF/DKIM passes from the Authentication-Results header stamped by our
 * own mail server (RFC 8601). Only the topmost header with our authserv-id is
 * used: receiving servers prepend theirs, so a lower one may have been supplied
 * by the sender. Comments and quoted strings can carry sender-chosen text and
 * are discarded. Received-SPF names no authority, so it is not used.
 */
function readAuthentication(headers: any, authservIds: string[]): { spf: string[]; dkim: string[] } {
  const value = headers?.get?.('authentication-results');
  const lines: string[] = (Array.isArray(value) ? value : value ? [value] : []).map(String);
  const result = { spf: [] as string[], dkim: [] as string[] };
  for (const line of lines) {
    const [id, ...segments] = line.toLowerCase()
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/\([^()]*\)/g, ' ')
      .split(';');
    if (!authservIds.includes(id.trim().split(/\s+/)[0])) continue;
    for (const segment of segments.map(item => item.trim())) {
      if (/^spf=pass\s/.test(segment)) {
        const from = segment.match(/\ssmtp\.mailfrom=<?([^\s<>]+)/);
        if (from) result.spf.push(from[1]);
      } else if (/^dkim=pass\s/.test(segment)) {
        const domain = segment.match(/\sheader\.d=([^\s<>]+)/);
        if (domain) result.dkim.push(domain[1]);
      }
    }
    break;
  }
  return result;
}

export function checkBeds24Sender(
  fromAddresses: string[],
  headers: any,
  policy: Beds24SenderPolicy,
): { trusted: boolean; reason: string } {
  if (fromAddresses.length !== 1 || !fromAddresses[0]) {
    return { trusted: false, reason: 'message must have exactly one From address' };
  }
  const from = fromAddresses[0].trim().toLowerCase();
  const auth = readAuthentication(headers, policy.authservIds);

  if (policy.forwarders.includes(from)) {
    // DKIM only proves the domain, which the public forms share. SPF records
    // the envelope sender, so it identifies the exact forwarding mailbox.
    return auth.spf.includes(from)
      ? { trusted: true, reason: 'ok' }
      : { trusted: false, reason: `SPF did not pass for the exact forwarding address "${from}"` };
  }

  if (!isWithin(domainOf(from), policy.providerDomains)) {
    return { trusted: false, reason: `untrusted From address "${from}"` };
  }
  return [...auth.spf.map(domainOf), ...auth.dkim].some(domain => isWithin(domain, policy.providerDomains))
    ? { trusted: true, reason: 'ok' }
    : { trusted: false, reason: 'SPF/DKIM did not pass for a Beds24 domain' };
}
