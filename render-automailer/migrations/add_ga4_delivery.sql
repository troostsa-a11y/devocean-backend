-- New direct checkouts only; never replay historical reservations.
ALTER TABLE direct_bookings
  ADD COLUMN IF NOT EXISTS ga_attribution JSONB,
  ADD COLUMN IF NOT EXISTS ga4_confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ga4_state TEXT,
  ADD COLUMN IF NOT EXISTS ga4_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ga4_next_attempt TIMESTAMPTZ;
