import * as cron from 'node-cron';
import crypto from 'crypto';
import { simpleParser } from 'mailparser';
import { DatabaseService } from './database';
import { EmailParser } from './email-parser';
import { EmailSchedulerService } from './email-scheduler';
import { EmailSenderService } from './email-sender';
import { CancellationHandler } from './cancellation-handler';
import { ModificationHandler } from './modification-handler';
import { AdminReportingService } from './admin-reporting';
import { parseBeds24Notification } from './beds24-notification';
import { checkBeds24Sender, getBeds24SenderPolicy } from './beds24-sender';
import { insertBookingSchema, type Booking } from '../../shared/schema';
import { fireGA4Conversion } from './ga4-attribution';
import { ZodError } from 'zod';

/**
 * Email Automation Service
 * Orchestrates the entire email automation workflow:
 * 1. Check IMAP inbox for new Beds24 booking notifications
 * 2. Parse and store booking data
 * 3. Schedule automated emails
 * 4. Send scheduled emails
 */

interface EmailConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  tls: boolean;
}

interface SMTPConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: {
    user: string;
    pass: string;
  };
}

interface TaxiCompanyConfig {
  email: string;
  whatsapp?: string;
  name: string;
}

export class EmailAutomationService {
  private db: DatabaseService;
  private emailScheduler: EmailSchedulerService;
  private emailSender: EmailSenderService;
  private cancellationHandler: CancellationHandler;
  private modificationHandler: ModificationHandler;
  private adminReporting?: AdminReportingService;
  private imapConfig: EmailConfig;
  private emailCheckInProgress = false;
  private cronJob?: cron.ScheduledTask;
  private emailSenderJob?: cron.ScheduledTask;
  private dailyReportJob?: cron.ScheduledTask;
  private weeklyReportJob?: cron.ScheduledTask;

  constructor(
    databaseUrl: string,
    smtpConfig: SMTPConfig,
    imapConfig: EmailConfig,
    taxiConfig?: TaxiCompanyConfig,
    adminEmail?: string,
    fromEmail?: string,
    fromName?: string,
    bccEmail?: string
  ) {
    this.db = new DatabaseService(databaseUrl);
    this.emailScheduler = new EmailSchedulerService(this.db);
    this.emailSender = new EmailSenderService(smtpConfig, this.db, fromEmail, fromName, bccEmail);
    this.cancellationHandler = new CancellationHandler(this.db, smtpConfig, fromEmail, fromName, bccEmail);
    this.modificationHandler = new ModificationHandler(this.db);
    
    // Initialize admin reporting service
    if (adminEmail) {
      this.adminReporting = new AdminReportingService(
        smtpConfig,
        this.db,
        adminEmail,
        fromEmail,
        fromName
      );
    }
    
    this.imapConfig = imapConfig;
  }

  /**
   * Start the cron job scheduler
   * Checks emails every 30 minutes for new bookings, modifications, and cancellations at :00 and :30
   * Sends scheduled emails every 30 minutes at :15 and :45 (15 minutes after email check)
   * Sends daily report at 14:00 CAT (2 PM)
   * Sends weekly report at 08:00 CAT on Mondays
   */
  start(): void {
    console.log('Starting email automation service...');
    const senderPolicy = getBeds24SenderPolicy(this.imapConfig.host);
    console.log(`✅ Trusted Beds24 senders: ${[...senderPolicy.providerDomains, ...senderPolicy.forwarders].join(', ')}`);

    // Schedule 1: Incoming email check every 30 minutes at :00 and :30
    // Cron format: */30 * * * * (runs at :00 and :30 of every hour)
    const emailCheckSchedule = '*/30 * * * *';

    this.cronJob = cron.schedule(emailCheckSchedule, async () => {
      console.log(`[${new Date().toISOString()}] Running scheduled email check...`);
      await this.runEmailCheck();
    });

    console.log(`Email automation scheduled to check every 30 minutes for new bookings, modifications, and cancellations`);

    // Schedule 2: Send scheduled emails every 30 minutes at :15 and :45 (15 minutes after email check)
    // Cron format: 15,45 * * * * (runs at :15 and :45 of every hour)
    const emailSenderSchedule = '15,45 * * * *';

    this.emailSenderJob = cron.schedule(emailSenderSchedule, async () => {
      console.log(`[${new Date().toISOString()}] Sending scheduled emails...`);
      await this.sendScheduledEmails();
    });

    console.log(`Scheduled email sending runs every 30 minutes at :15 and :45 (15 minutes after email check)`);

    // Schedule daily report at 14:00 CAT (12:00 UTC)
    if (this.adminReporting) {
      this.dailyReportJob = cron.schedule('0 12 * * *', async () => {
        console.log(`[${new Date().toISOString()}] Sending daily report...`);
        await this.adminReporting!.sendDailyReport();
      });
      console.log(`Daily reports scheduled for 14:00 CAT (12:00 UTC)`);

      // Schedule weekly report at 08:00 CAT on Mondays (06:00 UTC, day 1)
      this.weeklyReportJob = cron.schedule('0 6 * * 1', async () => {
        console.log(`[${new Date().toISOString()}] Sending weekly report...`);
        await this.adminReporting!.sendWeeklyReport();
      });
      console.log(`Weekly reports scheduled for 08:00 CAT on Mondays (06:00 UTC)`);
    }

    // Run immediate check on startup to process any backlog
    // This ensures pending emails are sent even after server restarts
    console.log('Running startup email check to process any pending emails...');
    this.runEmailCheck().catch(error => {
      console.error('Error during startup email check:', error);
    });
    
    // Also send any pending scheduled emails on startup
    console.log('Sending any pending scheduled emails from backlog...');
    this.sendScheduledEmails().catch(error => {
      console.error('Error during startup scheduled email send:', error);
    });
  }

  /**
   * Stop the cron jobs
   */
  stop(): void {
    if (this.cronJob) {
      this.cronJob.stop();
      console.log('Email automation service stopped');
    }
    if (this.emailSenderJob) {
      this.emailSenderJob.stop();
      console.log('Scheduled email sender stopped');
    }
    if (this.dailyReportJob) {
      this.dailyReportJob.stop();
      console.log('Daily reporting stopped');
    }
    if (this.weeklyReportJob) {
      this.weeklyReportJob.stop();
      console.log('Weekly reporting stopped');
    }
  }

  /**
   * Run a manual email check (for testing)
   */
  async runManualCheck(): Promise<void> {
    console.log('Running manual email check...');
    await this.runEmailCheck();
  }

  /**
   * Main email check workflow
   */
  private async runEmailCheck(): Promise<void> {
    // Scheduled and manual checks share the same resource budget.
    if (this.emailCheckInProgress) {
      console.log('Email check already in progress; skipping overlapping check');
      return;
    }
    this.emailCheckInProgress = true;
    const startTime = Date.now();
    let emailsFound = 0;
    let emailsProcessed = 0;
    let emailsFailed = 0;

    try {
      // Step 1: Check for new booking emails
      console.log('Checking for new booking emails...');
      const messages = await EmailParser.fetchUnreadEmails(this.imapConfig);
      emailsFound = messages.length;
      console.log(`Found ${emailsFound} unread emails`);

      // Step 2: Process each email
      for (const message of messages) {
        try {
          const emailContent = message.parts[0].body;

          // Validate sender authenticity before any state-changing operations.
          // Fail closed: mail that is not proven to come from Beds24 or its
          // dedicated forwarding mailbox never reaches the booking logic.
          // Authenticate using only the header block, without MIME-decoding
          // untrusted bodies or attachments a second time.
          const headerEnd = emailContent.search(/\r?\n\r?\n/);
          if (headerEnd < 0) throw new Error('Email is missing its header separator');
          const parsedHeaders = await simpleParser(emailContent.slice(0, headerEnd) + '\r\n\r\n', {
            skipHtmlToText: true,
            skipImageLinks: true,
            skipTextToHtml: true,
          });
          const fromAddresses = (parsedHeaders.from?.value ?? []).map(sender => sender.address ?? '');
          const fromAddress = fromAddresses.join(', ');
          const authCheck = this.validateSenderAuthenticity(fromAddresses, parsedHeaders.headers);
          if (!authCheck.trusted) {
            console.warn(
              `[SECURITY] Rejecting email — sender authentication failed. ` +
              `From: "${fromAddress}", reason: ${authCheck.reason}`
            );
            emailsFailed++;
            // Mark as read so the same untrusted message is not re-evaluated every cycle.
            await EmailParser.markEmailAsRead(this.imapConfig, message.attributes.uid);
            continue;
          }

          // Only a complete, consistent Beds24 notification may change bookings.
          const notification = await parseBeds24Notification(emailContent);
          if (!notification) {
            console.log('Email is not a Beds24 booking notification');
            continue;
          }

          // Build rawData from actual parsed headers (used by cancellation handler).
          const rawData = {
            subject: parsedHeaders.subject ?? '',
            from: fromAddress,
            date: parsedHeaders.date ?? new Date(),
          };

          // Check if this is a cancellation email first
          const isCancellation = await this.cancellationHandler.processCancellationEmail(notification, rawData);

          if (isCancellation) {
            console.log('Processed cancellation email');
            emailsProcessed++;
            await EmailParser.markEmailAsRead(this.imapConfig, message.attributes.uid);
            continue;
          }

          // Parse before touching the database, so a modification that cannot be
          // read never deletes the booking it was meant to update.
          const parsedBooking = await EmailParser.parseBookingEmail(notification);

          if (parsedBooking) {
            // A modification deletes the old booking so it is processed as new
            if (await this.modificationHandler.processModificationEmail(notification)) {
              console.log('Detected modification email - processing as new booking');
            }

            // Check if booking already exists
            const existingBooking = await this.db.getBookingByGroupRef(parsedBooking.groupRef);

            if (existingBooking) {
              console.log(`Booking ${parsedBooking.groupRef} already exists, skipping`);
            } else {
              // Validate booking data
              const validatedBooking = insertBookingSchema.parse(parsedBooking);

              // Create booking in database
              const booking = await this.db.createBooking(validatedBooking);
              console.log(`Created booking ${booking.groupRef} (ID: ${booking.id})`);

              // Auto-add guest to CRM
              await this.upsertGuestFromBooking(booking);

              // GA4 Measurement Protocol attribution — fire-and-forget.
              await this.attributeBooking(booking);

              // Check if there's a pending cancellation for this booking
              const pendingCancellation = await this.db.getPendingCancellation(booking.groupRef);
              
              if (pendingCancellation) {
                // Cancellation arrived before booking - cancel immediately
                console.log(`⚠️ Pending cancellation found for booking ${booking.groupRef}`);
                await this.cancellationHandler.cancelBooking(
                  booking.groupRef,
                  pendingCancellation.cancellationReason
                );
                await this.db.markPendingCancellationProcessed(pendingCancellation.id);
                console.log(`✅ Applied pending cancellation to booking ${booking.groupRef}`);
                // Don't schedule emails for cancelled bookings
              } else {
                // Schedule automated emails normally
                await this.emailScheduler.scheduleEmailsForBooking(booking);
                console.log(`Scheduled emails for booking ${booking.groupRef}`);
              }

              
              emailsProcessed++;
            }

            // Mark email as read
            await EmailParser.markEmailAsRead(this.imapConfig, message.attributes.uid);
          } else {
            // Left unread so an operator can see it and it is retried.
            emailsFailed++;
          }
        } catch (error) {
          console.error('Error processing email:', error);
          emailsFailed++;
        }
      }

      // Step 3: Log the check
      const durationMs = Date.now() - startTime;
      await this.db.logEmailCheck({
        emailsFound,
        emailsProcessed,
        emailsFailed,
        status: 'success',
        durationMs,
      });

      console.log(`Email check completed in ${durationMs}ms`);
    } catch (error) {
      console.error('Error during email check:', error);

      // Log the failure
      const durationMs = Date.now() - startTime;
      await this.db.logEmailCheck({
        emailsFound,
        emailsProcessed,
        emailsFailed,
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
        durationMs,
      });
    } finally {
      this.emailCheckInProgress = false;
    }
  }

  /**
   * Send scheduled emails workflow
   * Runs every 30 minutes at :15 and :45 (15 minutes after email check)
   */
  private async sendScheduledEmails(): Promise<void> {
    try {
      console.log('Processing pending scheduled emails...');
      const result = await this.emailSender.processPendingEmails();
      console.log(`Sent ${result.sent} emails, ${result.failed} failed`);
    } catch (error) {
      console.error('Error sending scheduled emails:', error);
    }
  }

  /**
   * Create a manual booking and schedule all emails
   * Used for directly entered Beds24 reservations that don't trigger email notifications
   */
  async createManualBooking(bookingData: {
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
  }): Promise<{ booking: any; scheduledEmails: any[] }> {
    const existing = await this.db.getBookingByGroupRef(bookingData.groupRef);
    if (existing) {
      throw new Error(`Booking with group ref ${bookingData.groupRef} already exists`);
    }

    const validated = insertBookingSchema.parse({
      groupRef: bookingData.groupRef,
      bookingRefs: bookingData.bookingRefs || [bookingData.groupRef],
      guestName: bookingData.guestName,
      firstName: bookingData.firstName,
      guestGender: bookingData.guestGender || null,
      guestEmail: bookingData.guestEmail,
      guestLanguage: bookingData.guestLanguage || 'EN',
      guestCountry: bookingData.guestCountry,
      guestPostalCode: bookingData.guestPostalCode,
      checkInDate: new Date(bookingData.checkInDate),
      checkOutDate: new Date(bookingData.checkOutDate),
      status: 'active',
    });

    const booking = await this.db.createBooking(validated);
    console.log(`[ADMIN] Manual booking created: ${booking.groupRef} for ${booking.guestName}`);

    // Auto-add guest to CRM
    await this.upsertGuestFromBooking(booking);

    await this.emailScheduler.scheduleEmailsForBooking(booking);

    const scheduled = await this.db.getScheduledEmailsForBooking(booking.id);
    console.log(`[ADMIN] ${scheduled.length} emails scheduled for booking ${booking.groupRef}`);

    // GA4 attribution. Native /book-direct bookings are created here (the Beds24
    // REST API sends no notification email, so the IMAP-ingest path never sees
    // them) — this is the single fire point for the native flow.
    await this.attributeBooking(booking);

    return { booking, scheduledEmails: scheduled };
  }

  /**
   * Fire the server-side GA4 `purchase` event for a freshly-created booking,
   * exactly once. Called from BOTH booking-creation paths: the IMAP email-ingest
   * loop (legacy / OTA bookings) and createManualBooking() (the native
   * /book-direct flow, which never produces a Beds24 notification email).
   *
   * Resolution order:
   *   1. Native direct booking with a REAL GA4 client_id captured at checkout →
   *      attribute precisely (real revenue + currency); stamp it fired on a
   *      successful send. On a transient/config MP failure, leave it unstamped
   *      so it stays retryable and isn't lost.
   *   2. Otherwise (no direct row, or only a consent-blocked "fb." fallback id)
   *      → legacy lang+country session heuristic. A delayed real `_ga` capture
   *      via trackBookingSession() can still attribute even when checkout only
   *      had a fallback id. Any matched direct row is then stamped fired so it
   *      leaves the candidate pool and is never double-attributed.
   *
   * Fully fire-and-forget: never throws into the caller.
   */
  private async attributeBooking(booking: Booking): Promise<void> {
    try {
      const direct = await this.db.findDirectBookingForAttribution(booking);

      // 1) Exact attribution with a real GA4 client id.
      if (direct?.gaClientId && !direct.gaClientId.startsWith('fb.')) {
        const fired = await fireGA4Conversion(direct.gaClientId, {
          transactionId:  `direct_${direct.sessionRef}`,
          currency:       direct.currency,
          value:          Number(direct.totalAmount),
          deposit:        Number(direct.depositAmount),
          guestLanguage:  booking.guestLanguage,
          beds24GroupRef: booking.groupRef,
          trackingMethod: 'direct_booking_exact',
        });
        if (fired) {
          await this.db.markDirectBookingGA4Fired(direct.sessionRef);
          console.log(`[ga4-attribution] Direct booking ${direct.sessionRef} attributed for ${booking.groupRef}`);
        } else {
          // Real client id but the MP send failed (config/network) — leave the
          // row unstamped so it can still be attributed later; do not fall back.
          console.warn(`[ga4-attribution] Direct booking ${direct.sessionRef} MP send failed; left unstamped for ${booking.groupRef}`);
        }
        return;
      }

      // 2) Legacy lang+country session heuristic (also covers a direct booking
      // whose checkout only captured a "fb." fallback id but whose real session
      // was recorded out-of-band by trackBookingSession()).
      const session = await this.db.matchBookingSession(
        booking.guestLanguage,
        booking.guestCountry ?? null,
      );
      if (session) {
        await fireGA4Conversion(session.gaClientId, {
          transactionId:  direct ? `direct_${direct.sessionRef}` : booking.groupRef,
          currency:       direct?.currency,
          value:          direct ? Number(direct.totalAmount) : undefined,
          deposit:        direct ? Number(direct.depositAmount) : undefined,
          guestLanguage:  booking.guestLanguage,
          beds24GroupRef: booking.groupRef,
          trackingMethod: direct ? 'direct_booking_session_fallback' : 'automailer_session_match',
        });
      } else {
        console.log(`[ga4-attribution] No session match for booking ${booking.groupRef} — skipping MP event`);
      }

      // Stamp any matched direct row so it leaves the candidate pool and is
      // never double-attributed by a later booking's lookup.
      if (direct) await this.db.markDirectBookingGA4Fired(direct.sessionRef);
    } catch (attrErr) {
      console.error('[ga4-attribution] Attribution step failed (non-fatal):', attrErr);
    }
  }

  /**
   * Cancel a booking manually by group reference
   * Cancels all pending emails and schedules a cancellation goodbye email
   */
  async cancelManualBooking(groupRef: string, reason?: string): Promise<{ booking: any; cancelledEmails: number }> {
    const booking = await this.db.getBookingByGroupRef(groupRef);
    if (!booking) {
      throw new Error(`Booking with group ref ${groupRef} not found`);
    }

    if (booking.status === 'cancelled') {
      throw new Error(`Booking ${groupRef} is already cancelled`);
    }

    const pendingBefore = await this.db.getScheduledEmailsForBooking(booking.id);
    const pendingCount = pendingBefore.filter(e => e.status === 'pending').length;

    await this.cancellationHandler.cancelBooking(groupRef, reason || 'Manual cancellation via admin API');

    const updatedBooking = await this.db.getBookingByGroupRef(groupRef);

    console.log(`[ADMIN] Booking ${groupRef} cancelled. ${pendingCount} pending emails stopped. Cancellation email scheduled.`);

    return { booking: updatedBooking || booking, cancelledEmails: pendingCount };
  }

  /**
   * Modify booking dates, cancel pending emails, reschedule all emails,
   * and resend the post-booking confirmation with the updated dates.
   */
  async modifyBookingDates(groupRef: string, checkInDate: string, checkOutDate: string): Promise<{
    booking: any;
    cancelledEmails: number;
    scheduledEmails: any[];
  }> {
    const booking = await this.db.getBookingByGroupRef(groupRef);
    if (!booking) {
      throw new Error(`Booking with group ref ${groupRef} not found`);
    }
    if (booking.status === 'cancelled') {
      throw new Error(`Booking ${groupRef} is cancelled and cannot be modified`);
    }

    const newCheckIn = new Date(checkInDate);
    const newCheckOut = new Date(checkOutDate);

    if (isNaN(newCheckIn.getTime()) || isNaN(newCheckOut.getTime())) {
      throw new Error('Invalid date format. Use YYYY-MM-DD.');
    }
    if (newCheckOut <= newCheckIn) {
      throw new Error('Check-out date must be after check-in date');
    }

    // Cancel all pending scheduled emails
    const allScheduled = await this.db.getScheduledEmailsForBooking(booking.id);
    const pendingCount = allScheduled.filter(e => e.status === 'pending').length;
    await this.db.cancelScheduledEmailsForBooking(booking.id);

    // Update dates in the database (also resets postBookingEmailSent flag)
    await this.db.updateBookingDates(booking.id, newCheckIn, newCheckOut);

    // Fetch updated booking record
    const updatedBooking = await this.db.getBookingByGroupRef(groupRef);

    // Reschedule all emails based on the new dates
    await this.emailScheduler.scheduleEmailsForBooking(updatedBooking!);

    const newScheduled = await this.db.getScheduledEmailsForBooking(updatedBooking!.id);
    const newPending = newScheduled.filter(e => e.status === 'pending');

    console.log(`[ADMIN] Booking ${groupRef} dates modified: check-in ${checkInDate}, check-out ${checkOutDate}. ${pendingCount} old emails cancelled, ${newPending.length} new emails scheduled.`);

    return { booking: updatedBooking, cancelledEmails: pendingCount, scheduledEmails: newPending };
  }

  async updateGuestEmail(groupRef: string, newEmail: string): Promise<{ booking: any; oldEmail: string; pendingEmailsUpdated: number }> {
    const booking = await this.db.getBookingByGroupRef(groupRef);
    if (!booking) {
      throw new Error(`Booking with group ref ${groupRef} not found`);
    }

    const oldEmail = booking.guestEmail;

    const pendingEmails = await this.db.getScheduledEmailsForBooking(booking.id);
    const pendingCount = pendingEmails.filter(e => e.status === 'pending').length;

    await this.db.updateGuestEmail(booking.id, newEmail);

    const updatedBooking = await this.db.getBookingByGroupRef(groupRef);

    console.log(`[ADMIN] Email updated for booking ${groupRef}: ${oldEmail} → ${newEmail}. ${pendingCount} pending emails redirected.`);

    return { booking: updatedBooking || { ...booking, guestEmail: newEmail }, oldEmail, pendingEmailsUpdated: pendingCount };
  }

  /**
   * Upsert a guest CRM record from a booking.
   * Called automatically whenever a new booking is created (auto or manual).
   * Never overwrites an existing unsubscribe or enriched data.
   */
  private async upsertGuestFromBooking(booking: any): Promise<void> {
    try {
      const email = (booking.guestEmail || '').trim().toLowerCase();
      if (!email || email.includes('guest.booking.com') || email.includes('reply.airbnb') || email.includes('@guest.')) {
        return; // proxy / relay address — skip
      }

      const firstName = booking.firstName || null;
      const lastName = booking.guestName && firstName && booking.guestName.startsWith(firstName)
        ? booking.guestName.slice(firstName.length).trim() || null
        : null;

      await this.db.upsertGuests([{
        email,
        firstName,
        lastName,
        countryCode: booking.guestCountry ? String(booking.guestCountry).toUpperCase().slice(0, 2) : null,
        postalCode: booking.guestPostalCode ? String(booking.guestPostalCode).trim().slice(0, 20) : null,
        subscribed: true,
        source: 'beds24',
        unsubscribeToken: crypto.randomUUID(),
      }]);
    } catch (err) {
      // Non-fatal — log but don't interrupt booking flow
      console.error('[CRM] Failed to upsert guest from booking:', err);
    }
  }

  /** Fail-closed sender check; see beds24-sender.ts for the trust rules. */
  private validateSenderAuthenticity(
    fromAddresses: string[],
    headers: any,
  ): { trusted: boolean; reason: string } {
    return checkBeds24Sender(fromAddresses, headers, getBeds24SenderPolicy(this.imapConfig.host));
  }

  /**
   * Close database connection
   */
  async close(): Promise<void> {
    await this.db.close();
  }
}
