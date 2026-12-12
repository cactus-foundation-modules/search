-- Product code search: who may find a product by its SKU, and who by its sale
-- SKU, decided per search rather than baked into the index.
--
-- Codes used to sit in a product's body text, so anyone could find a product
-- by its SKU and nobody by its sale SKU, and changing that would have meant a
-- rebuild. They now get vectors of their own, which a search adds to the
-- match only when the settings below allow it for whoever is searching -
-- shoppers, or signed-in shop staff.
--
-- Idempotent: 001_initial.sql carries the same columns for fresh installs.

ALTER TABLE "srch_settings" ADD COLUMN IF NOT EXISTS "sku_search_public" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "srch_settings" ADD COLUMN IF NOT EXISTS "sale_sku_search_public" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "srch_settings" ADD COLUMN IF NOT EXISTS "sku_search_staff" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "srch_settings" ADD COLUMN IF NOT EXISTS "sale_sku_search_staff" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "srch_documents" ADD COLUMN IF NOT EXISTS "code_vector" TSVECTOR;
ALTER TABLE "srch_documents" ADD COLUMN IF NOT EXISTS "sale_code_vector" TSVECTOR;

CREATE INDEX IF NOT EXISTS "srch_documents_code_vector_idx" ON "srch_documents" USING GIN ("code_vector");
CREATE INDEX IF NOT EXISTS "srch_documents_sale_code_vector_idx" ON "srch_documents" USING GIN ("sale_code_vector");

-- Every product indexed before this still has its SKU in its body text and no
-- codes of their own. Clearing the high-water mark makes the next run (the
-- nightly one, or Rebuild in settings) a full one, which moves them across.
-- Guarded so a re-run of this file on an install already moved never forces
-- another full rebuild: only rows with nothing in the new columns yet count.
UPDATE "srch_settings" SET "last_index_at" = NULL
WHERE "id" = 'singleton'
  AND EXISTS (SELECT 1 FROM "srch_documents" WHERE "source" = 'shop-product')
  AND NOT EXISTS (SELECT 1 FROM "srch_documents" WHERE "code_vector" IS NOT NULL OR "sale_code_vector" IS NOT NULL);
