ALTER TABLE "Part" ADD COLUMN "stockRule" TEXT NOT NULL DEFAULT 'buffer';
ALTER TABLE "Part" ADD COLUMN "weeklyPrintHours" REAL;
ALTER TABLE "EtsyListing" ADD COLUMN "quantities" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "EtsyListing" ADD COLUMN "quantityPerOption" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "EtsyListing" ADD COLUMN "stockWatchOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "EtsyCredentials" ADD COLUMN "scopes" TEXT;
CREATE TABLE "EtsyStockSettings" (
    "id" INTEGER NOT NULL PRIMARY KEY DEFAULT 1,
    "bufferDays" INTEGER NOT NULL DEFAULT 7,
    "minQty" INTEGER NOT NULL DEFAULT 5,
    "surgeFactor" REAL NOT NULL DEFAULT 1.5,
    "topUpAt" REAL NOT NULL DEFAULT 0.5
);
CREATE TABLE "EtsyStockChange" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "listingId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "option" TEXT NOT NULL,
    "fromQty" INTEGER,
    "toQty" INTEGER NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "error" TEXT
);
