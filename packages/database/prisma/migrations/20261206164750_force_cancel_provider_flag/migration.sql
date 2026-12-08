-- Decisions follow-up (2026-12-06, owner-approved force-cancel):
-- Subscription.providerCancelConfirmed (default true: every
-- pre-existing row reads as confirmed; only a force-cancel the
-- provider did not confirm sets it false) + the composite index
-- for the Jobs-page reconciliation list (status = CANCELED AND
-- providerCancelConfirmed = false).
--
-- NOTE: `prisma migrate dev` also generated DROP INDEX statements
-- for the PRF-019 trigram GIN indexes
-- ("Submission_originDomain_trgm_idx", "Submission_pageUrl_trgm_idx").
-- Those indexes live OUTSIDE this schema by design — Prisma cannot
-- express GIN indexes — so the diff flags them as drift on every new
-- migration. They serve inbox search and must NOT be dropped; the
-- DROP statements were removed from this migration by hand, same as
-- the Phase C pattern (migration 20261126143937_phasec_cron_run),
-- Phase D (20261127072127_phased_coupons) and DOC-003
-- (20261128091504_doc003_registration_approval). Only this migration
-- file was edited, and only before it was applied anywhere but
-- scratch DBs.
--
-- The partial unique index Subscription_single_active_idx
-- (UNIQUE (userId) WHERE status IN ('ACTIVE','TRIALING','PAST_DUE'))
-- is UNAFFECTED: force-cancelled rows are CANCELED, outside the
-- predicate — verified deliberately on scratch (see the live test
-- and the stream-B working paper).

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "providerCancelConfirmed" BOOLEAN NOT NULL DEFAULT true;

-- CreateIndex
CREATE INDEX "Subscription_status_providerCancelConfirmed_idx" ON "Subscription"("status", "providerCancelConfirmed");
