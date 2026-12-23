---
name: Staff admin authentication
description: How staff sign-in and service credentials work across the website admin page, Automailer and Receptionist
---
Staff use individual accounts (password + TOTP) from the STAFF_ACCOUNTS secret and HttpOnly SameSite=Strict session cookies. AUTOMAILER_SERVICE_KEY identifies services only and must never authorize a person. Setup and rollout: docs/staff-access.md.

**Why:** one static key used to be the staff password, the browser token and the service credential at once.

**How to apply:**
- Website staff calls must go through the same-origin /api/admin proxy; a direct browser call to Render is cross-site, so the Strict cookie is never sent.
- Adding a money, bulk-PII or destructive staff route means adding the step-up check on the server and handling its 403 in the UI.
- staff-credentials exists as identical copies in both backends because they deploy from separate package roots; change both.
- Cookies are Strict and Secure, so sign-in can fail inside the workspace preview iframe; open the page in its own tab.
- Async Express 4 routes in the Automailer need explicit try/catch or errors are swallowed.
