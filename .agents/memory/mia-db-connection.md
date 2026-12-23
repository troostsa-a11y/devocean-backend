---
name: Mia voice receptionist — database connection
description: Supabase connection setup for mia-voice-receptionist Render service; pooler shard, dedicated DB, migration idempotency.
---

## Two separate Supabase projects

| Variable | Project ref | Region | Used by |
|---|---|---|---|
| `RECEPTION_DATABASE_URL` | `rrtbnknothjiowvqxbjo` | eu-west-3 (Paris) | Receptionist service (Marin) on Render + Replit local dev |
| `LODGE_DATABASE_URL` | `fozgrzqwumnynpedpmth` | eu-west-1 | Automailer service on Render + Google Ads Customer Match |

Resetting Reception's password has **no effect** on the Automailer or Google Ads (they use Lodge). Resetting Lodge's password has **no effect** on Marin (it uses Reception).

Reception tables: `conversations`, `messages`, `bookings`, `integration_tokens`. Session pooler: `aws-0-eu-west-3.pooler.supabase.com:5432`.

**Why:** Lodge DB collision with automailer's `bookings` table was an early workaround (see migration `0001_rename_mia_bookings` which reversed itself once the dedicated project was created). With a dedicated DB the schema uses the plain name `bookings`.

## Session Pooler shard is not guessable

The shard suffix (`aws-0-*`, `aws-1-*`) is assigned per-project by Supabase. Get the exact URI from Supabase dashboard → Connect → Session pooler. Direct Connection (`db.PROJECT.supabase.co:5432`) is IPv6-only on Render free tier → ENETUNREACH. Session Pooler is IPv4, no add-on needed.

## ENOTFOUND = wrong pooler shard, not DNS

When Drizzle logs `(ENOTFOUND) tenant/user postgres.PROJECT_REF not found`, PgBouncer is rejecting the tenant because the shard doesn't own it. The hostname resolves; pg-node maps the FATAL to ENOTFOUND. Fix: copy URL from Supabase Connect UI verbatim.

## TLS verification

Supabase's pooler uses a private CA, so verification needs the Supabase root (bundled in code; `RECEPTION_DB_CA_CERT` overrides it). Never go back to `rejectUnauthorized: false`.
**Why:** `sslmode` in the URL makes pg replace the entire `ssl` option, losing the CA. That caused the old "certificate rejected" failures, not a bad Supabase certificate.
**How to apply:** on `SELF_SIGNED_CERT_IN_CHAIN`, check for a rotated CA and compare its fingerprint with Supabase's published one.

## Drizzle migrations are transactional

Each migration file runs in a transaction. Partial failure rolls back. Make SQL idempotent (`CREATE TABLE IF NOT EXISTS`, `DO $$ EXCEPTION WHEN duplicate_object THEN NULL END $$` for FKs) in case an earlier attempt created tables before the commit.
