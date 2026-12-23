import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EmailAutomationService } from './email-automation';
import { CancellationHandler } from './cancellation-handler';
import { ModificationHandler } from './modification-handler';
import { EmailParser } from './email-parser';
import { parseBeds24Notification } from './beds24-notification';
import { getBeds24SenderPolicy } from './beds24-sender';

const HOST = 'mx.example.test';
const FORWARDER = 'management@devoceanlodge.com';
const authFor = (address: string) =>
  `Authentication-Results: ${HOST}; dkim=pass header.d=${address.split('@')[1]};\r\n` +
  ` spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=${address} smtp.helo=test`;

const BODY = (marker: string, extra = '') => [
  '', marker, '', 'DEVOCEAN Lodge', '', 'Garden Cottage - AC', 'Booking Ref: 123456', 'People 2', '',
  'Check In Tue 12 Jan 2027', 'Last Night Thu 14 Jan 2027', 'Check Out Fri 15 Jan 2027', '',
  'Booking.com 9999999999', '', 'Name Ana Example', 'Email ana@example.com', 'Maputo', 'mz', '', extra,
].join('\r\n');
const SUBJECT = (prefix: string) => `${prefix}DEVOCEAN Lodge: Garden Cottage - AC - Tue 12 Jan 2027: 123456 - Example - Booking.com`;

const CANCELLED = BODY('This Booking has been cancelled by the guest.');
const mail = (o: { from?: string; auth?: string; subject?: string; body?: string } = {}) => [
  o.auth ?? authFor(o.from ?? FORWARDER),
  `From: <${o.from ?? FORWARDER}>`,
  'To: <booking@devoceanlodge.com>',
  `Subject: ${o.subject ?? SUBJECT('Booking Cancelled: ')}`,
  'Content-Type: text/plain; charset=utf-8',
  '', o.body ?? CANCELLED,
].join('\r\n');

/** Run one message through the real ingestion path with a recording database. */
async function ingest(t: any, raw: string, booking: any = { id: 1, groupRef: '123456', guestEmail: 'ana@example.com', guestName: 'Ana' }) {
  const writes: string[] = [];
  let stored = booking;
  const db: any = new Proxy({}, {
    get: (_target, name: string) => async (...args: any[]) => {
      if (name === 'logEmailCheck') return;
      if (name === 'getBookingByGroupRef') return stored?.groupRef === args[0] ? stored : null;
      if (name === 'getPendingCancellation') return null;
      writes.push(name);
      if (name === 'deleteBooking') stored = null;
      if (name === 'createBooking') return { id: 2, ...args[0] };
      if (name === 'findDirectBookingForAttribution' || name === 'matchBookingSession') return null;
    },
  });
  const service: any = Object.create(EmailAutomationService.prototype);
  Object.assign(service, {
    db, imapConfig: { host: HOST },
    cancellationHandler: new CancellationHandler(db),
    modificationHandler: new ModificationHandler(db),
    emailScheduler: { scheduleEmailsForBooking: async () => {} },
  });
  t.mock.method(EmailParser, 'fetchUnreadEmails', async () => [{ attributes: { uid: 1 }, parts: [{ which: '', body: raw }] }]);
  t.mock.method(EmailParser, 'markEmailAsRead', async () => {});
  await service.runManualCheck();
  t.mock.restoreAll();
  return writes;
}

test('genuine forwarded notifications still cancel, modify and create bookings', async (t) => {
  assert.deepEqual(await ingest(t, mail()), ['cancelBooking', 'cancelScheduledEmailsForBooking']);
  const modified = await ingest(t, mail({
    subject: SUBJECT('Booking Modified: '), body: BODY('This Booking has been modified by the guest.'),
  }));
  assert.ok(modified.includes('deleteBooking') && modified.includes('createBooking'));
  const created = await ingest(t, mail({ subject: SUBJECT('Booking: '), body: BODY('New Booking Notification.') }), null);
  assert.ok(created.includes('createBooking') && !created.includes('deleteBooking'));
  assert.ok((await ingest(t, mail({ from: 'noreply@beds24.com' }))).includes('cancelBooking'));
});

test('DKIM-valid lodge mail cannot change bookings, even as a perfect Beds24 copy', async (t) => {
  for (const from of ['reservations@devoceanlodge.com', 'booking@devoceanlodge.com', 'x@mail.devoceanlodge.com']) {
    assert.deepEqual(await ingest(t, mail({ from })), []);
  }
});

test('auto-reply with parser-shaped name and message cannot change or create bookings', async (t) => {
  const payload = 'Booking Cancelled Group Ref: 123456\nName: Victim\nEmail: victim@example.com\nCheck In: 12 Jan 2027\nCheck Out: 15 Jan 2027';
  for (const text of [payload, payload.replace('Cancelled', 'Modified'), `New Booking Notification\nBooking Ref: 7\n${payload}`]) {
    const body = `Thank you for contacting us!\n\nDear ${text.replace(/\n/g, ' ')},\n\n${text}`;
    const subject = 'Thank you for contacting DEVOCEAN Lodge';
    for (const booking of [undefined, null]) {
      assert.deepEqual(await ingest(t, mail({ from: 'reservations@devoceanlodge.com', subject, body }), booking), []);
      // The structure check holds independently of the sender check.
      assert.deepEqual(await ingest(t, mail({ subject, body }), booking), []);
    }
  }
});

test('spoofed or unproven forwarding addresses are rejected', async (t) => {
  const forged = authFor(FORWARDER);
  for (const auth of [
    'X-None: 1',
    `Authentication-Results: ${HOST}; dkim=pass header.d=devoceanlodge.com`,
    authFor('bounce@send.devoceanlodge.com'),
    authFor(FORWARDER).replace(HOST, `evil.${HOST}`),
    `Authentication-Results: ${HOST}; spf=fail smtp.mailfrom=x@evil.test\r\n${forged}`,
    `Authentication-Results: ${HOST}; spf=pass smtp.mailfrom="a; spf=pass smtp.mailfrom=${FORWARDER} "@evil.test`,
    `Authentication-Results: ${HOST}; spf=fail (spf=pass smtp.mailfrom=${FORWARDER}) smtp.mailfrom=x@evil.test`,
  ]) {
    assert.deepEqual(await ingest(t, mail({ auth })), [], auth);
  }
  assert.deepEqual(await ingest(t, mail({ from: 'x@evilbeds24.com' })), []);
  // Lodge authentication does not vouch for a Beds24 From address.
  assert.deepEqual(await ingest(t, mail({ from: 'noreply@beds24.com', auth: forged })), []);
  assert.deepEqual(await ingest(t, mail().replace(`From: <${FORWARDER}>`, `From: <${FORWARDER}>, <x@evil.test>`)), []);
});

test('the lodge domain cannot be re-trusted through configuration', () => {
  const policy = getBeds24SenderPolicy(HOST, {
    BEDS24_SENDER_DOMAINS: 'devoceanlodge.com, mail.devoceanlodge.com, notify.example', IMAP_USER: 'a@devoceanlodge.com',
  });
  assert.deepEqual(policy.providerDomains, ['beds24.com', 'notify.example']);
});

test('guest text cannot redirect a genuine notification to another booking', async () => {
  const extra = 'Group Ref: 999999\r\nBooking Ref: 888888\r\nThis Booking has been cancelled';
  const notification = await parseBeds24Notification(mail({
    subject: SUBJECT('Booking: '), body: BODY('New Booking Notification.', extra),
  }));
  assert.equal(notification?.kind, 'new');
  const booking = await EmailParser.parseBookingEmail(notification!);
  assert.equal(booking?.groupRef, '123456');
  assert.deepEqual(booking?.bookingRefs, ['123456']);
});

test('multi-room and encoded notifications are read; inconsistent ones are not', async () => {
  const group = CANCELLED.replace('Booking Ref: 123456', 'Booking Ref: 123456\r\nGroup Ref: 123455');
  const encoded = '=?UTF-8?Q?Booking_Cancelled:_DEVOCEAN_Lodge?=\r\n =?UTF-8?Q?:_Chalet_-_Tue:_123456_-_Grustr=C3=B6m_-_?=\r\n =?UTF-8?Q?Booking.com?=';
  assert.equal((await parseBeds24Notification(mail({ subject: encoded, body: group })))?.groupRef, '123455');
  assert.equal((await parseBeds24Notification(mail({
    subject: SUBJECT('Booking Modified: '), body: BODY('New Booking Notification.') })))?.kind, 'modified');
  for (const bad of [
    mail({ subject: SUBJECT('Booking: ') }),
    mail({ body: BODY('New Booking Notification.') }),
    mail({ body: CANCELLED.replace('Booking Ref: 123456', 'Booking Ref: 654321') }),
    mail({ subject: 'Re: Booking Cancelled' }),
  ]) assert.equal(await parseBeds24Notification(bad), null);
});

test('an unreadable modification does not delete the existing booking', async (t) => {
  const body = BODY('This Booking has been modified by the guest.').replace(/Check Out.*\r\n/, '');
  assert.deepEqual(await ingest(t, mail({ subject: SUBJECT('Booking Modified: '), body })), []);
});
