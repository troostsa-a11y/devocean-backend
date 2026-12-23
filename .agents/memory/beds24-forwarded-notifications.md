---
name: Beds24 forwarded notifications
description: How real Beds24 booking mail reaches the automailer mailbox, and why trust is pinned to one address
---
Real Beds24 notifications do not arrive from beds24.com. The management@ lodge mailbox forwards them from Outlook to booking@, so From, SPF and DKIM all show the lodge domain.

**Rule:** trust the exact forwarding address (SPF envelope match), never the whole lodge domain, and never an address the website or automailer sends from.

**Why:** the public forms send DKIM-valid lodge-domain mail containing visitor text. Removing lodge trust completely would silently stop all booking ingestion, because rejected mail is marked read.

**How to apply:** if the forwarding mailbox or its method changes, update the forwarder setting before the change. Validate any parser or trust change read-only against the live mailbox: subjects and first lines vary (missing "Booking:" prefix, "Modified" subject over a new-booking body, missing marker line).
