---
name: Beds24 token expiry
description: How the website's Beds24 API v2 refresh token expires, and the owner's January 2027 reminder
---
The website's refresh token ("DEVOCEAN Direct Booking") has a rolling expiry: Beds24 expires it only after 30 days without use, and each use moves the date forward.

**Reminder (owner asked on 2026-12-23):** Beds24 showed expiry 2027-01-22. If working with the owner from 2027-01-15 onward, remind them to check that the date has moved forward. Remove this reminder once confirmed.

**Why:** the owner asked to be reminded. If the token lapses, website availability, booking and Marin's availability all stop.

**How to apply:** an unchanged date means the token is not being used; investigate the live booking server. A lapsed token needs a new invite code exchanged for a refresh token and updated in Render. The account has no v1 API keys.
