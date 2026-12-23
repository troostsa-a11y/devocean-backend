---
name: Beds24 token expiry
description: How the website's Beds24 API v2 refresh token expires, and which other tokens on the account are legitimate
---
The website's refresh token ("DEVOCEAN Direct Booking") has a rolling expiry: Beds24 expires it only after 30 days without use, and each use moves the date forward. The expiry date shown in Beds24 is not a renewal deadline; the owner declined a reminder for it.

The two "SM-A235F" app tokens are staff phones, confirmed by the owner. The account had no v1 API keys as of 2026-12-23.

**Why:** if the token lapses, website availability, booking and Marin's availability all stop.

**How to apply:** a lapsed token needs a new invite code exchanged for a refresh token and updated in Render.
