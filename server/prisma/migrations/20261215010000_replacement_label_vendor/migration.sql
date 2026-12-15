-- Where a replacement's label was bought. Etsy labels are already in Etsy's own
-- records, so the tax export leaves their expense rows out.
ALTER TABLE "Replacement" ADD COLUMN "labelBoughtOn" TEXT NOT NULL DEFAULT 'Etsy';

-- Replacement labels logged before this were almost always bought on Etsy.
UPDATE "Expense" SET "vendor" = 'Etsy'
WHERE ("vendor" IS NULL OR "vendor" = '')
  AND "notes" LIKE 'Auto-logged label cost for replacement %';
