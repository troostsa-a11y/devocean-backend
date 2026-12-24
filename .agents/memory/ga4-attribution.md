---
name: GA4 attribution
description: Distinguish real session attribution from delivery or Ads credit.
---
Only attribute a direct reservation to its own consented checkout. Never infer a guest identity from language, country, or timing; an OTA email is not evidence of a browser session.

**Why:** GA4 showed most purchase revenue without a session source and the rest as Stripe referrals. Matching anonymous sessions could credit unrelated visitors, while the historical processed flag could be set without sending an event. Both published Google containers excluded Stripe checkout in December 2026; that does not repair missing session IDs.

**How to apply:** Compare transaction IDs with GA4 Transactions, not item counts or HTTP success. Keep the true confirmation time even if a delayed payment falls outside session attribution limits. Do not manufacture timestamps or backfill old bookings. Check conversion ownership in each advertiser before interpreting manager-level Ads diagnostics.
