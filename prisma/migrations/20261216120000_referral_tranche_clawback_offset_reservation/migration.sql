-- Migration: 20261216120000_referral_tranche_clawback_offset_reservation
-- Description: Persist clawback offset reservation on referral reward tranches (#885)
-- so payout retries never re-apply offsets and failed dispatches can restore them.

ALTER TABLE "referral_reward_tranches"
  ADD COLUMN IF NOT EXISTS "clawbackOffsetApplied" DECIMAL(36,18),
  ADD COLUMN IF NOT EXISTS "clawbackOffsets" JSONB;
