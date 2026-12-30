---
name: PostgreSQL window precision
description: Exact timestamp matching for late quota refunds with postgres.js
---
Compare PostgreSQL window identities as text on both sides when using postgres.js with consistent session settings.
**Why:** In a real PostgreSQL test, passing a text expiry back as a timestamptz parameter silently missed the original row because of microsecond precision loss.
**How to apply:** Keep the parameter typed as text, not timestamptz, when matching the database's exact text representation. Test refunds with the deployed driver, not only an emulator.
