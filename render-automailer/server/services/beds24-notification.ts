import { simpleParser } from 'mailparser';

/**
 * Strict reader for Beds24 booking notifications.
 *
 * Booking state may only be changed by a message with the complete Beds24
 * layout. Markers and references are read from the MIME-decoded subject and
 * from the block Beds24 generates above the guest details. Text a guest can
 * supply (name, address, comments) comes later and is never used to decide the
 * kind of notification or which booking it applies to.
 *
 *   Subject: Booking Cancelled: DEVOCEAN Lodge: <room> - <date>: <ref> - <guest> - <source>
 *
 *   This Booking has been cancelled by the guest.
 *   DEVOCEAN Lodge
 *   <room>
 *   Booking Ref: 12345678
 *   Group Ref: 12345678        (multi-room bookings only)
 *   ...
 *   Name <guest>
 */
export type Beds24NotificationKind = 'new' | 'modified' | 'cancelled';

export interface Beds24Notification {
  kind: Beds24NotificationKind;
  groupRef: string;
  bookingRefs: string[];
  subject: string;
  from?: string;
  date?: Date;
  text: string;
  html: string;
}

const SUBJECT = /^(?:Booking(?: (Modified|Cancelled))?: )?DEVOCEAN Lodge: .+?: (\d+) - /i;
const PROPERTY_HEADING = /^DEVOCEAN Lodge$/i;

function bodyKind(line: string): Beds24NotificationKind | null {
  if (/^New Booking Notification\b/i.test(line)) return 'new';
  const change = line.match(/^This Booking has been (modified|cancelled)\b/i);
  return change ? (change[1].toLowerCase() as Beds24NotificationKind) : null;
}

export async function parseBeds24Notification(rawEmail: string): Promise<Beds24Notification | null> {
  const parsed = await simpleParser(rawEmail);
  const subject = (parsed.subject ?? '').replace(/\s+/g, ' ').trim();
  const subjectMatch = subject.match(SUBJECT);
  if (!subjectMatch) return null;

  const text = parsed.text ?? '';
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const guestStart = lines.findIndex(line => /^Name\b/i.test(line));
  if (guestStart < 0) return null;
  const header = lines.slice(0, guestStart);

  // The property heading follows the marker, or opens the message without one.
  const marker = bodyKind(header[0] ?? '');
  if (!PROPERTY_HEADING.test(header[marker ? 1 : 0] ?? '')) return null;

  const refs = (label: string) => header.flatMap(line => {
    const match = line.match(new RegExp(`^${label} Ref:\\s*(\\d+)$`, 'i'));
    return match ? [match[1]] : [];
  });
  const bookingRefs = refs('Booking');
  const groupRefs = new Set(refs('Group'));
  if (!bookingRefs.includes(subjectMatch[2]) || groupRefs.size > 1) return null;

  const subjectKind = subjectMatch[1]?.toLowerCase() as Beds24NotificationKind | undefined;
  const kind = subjectKind ?? marker;
  if (!kind) return null;
  // Subject and body must agree. Beds24 does send "Booking Modified" subjects
  // over the new-booking body, so that single combination is accepted.
  if (marker && marker !== kind && !(kind === 'modified' && marker === 'new')) return null;
  // A plain "Booking:" subject only announces new bookings.
  if (/^Booking: /i.test(subject) && kind !== 'new') return null;

  return {
    kind,
    groupRef: [...groupRefs][0] ?? bookingRefs[0],
    bookingRefs,
    subject,
    from: parsed.from?.text,
    date: parsed.date,
    text,
    html: parsed.html || '',
  };
}
