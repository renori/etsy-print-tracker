ALTER TABLE "Replacement" ADD COLUMN "canceled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Replacement" ADD COLUMN "canceledAt" DATETIME;
