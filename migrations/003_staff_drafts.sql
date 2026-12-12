-- Draft products, findable by signed-in shop staff only.
--
-- Drafts are now indexed at a tier of their own ('staff'), which a search only
-- includes for staff, and only while this switch is on. Off by default, so a
-- shopper - or staff on a site that never asked for it - sees exactly what
-- they saw before.
--
-- Idempotent: 001_initial.sql carries the same column for fresh installs.

ALTER TABLE "srch_settings" ADD COLUMN IF NOT EXISTS "drafts_search_staff" BOOLEAN NOT NULL DEFAULT false;

-- Drafts were never indexed, so an incremental run would only find the ones
-- edited since. Clearing the high-water mark makes the next run (the nightly
-- one, or Rebuild in settings) a full one. Guarded so a re-run of this file
-- after that full run has happened forces nothing.
UPDATE "srch_settings" SET "last_index_at" = NULL
WHERE "id" = 'singleton'
  AND EXISTS (SELECT 1 FROM "srch_documents" WHERE "source" = 'shop-product')
  AND NOT EXISTS (SELECT 1 FROM "srch_documents" WHERE "tier" = 'staff');
