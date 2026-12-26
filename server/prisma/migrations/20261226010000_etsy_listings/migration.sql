-- CreateTable
CREATE TABLE "EtsyListing" (
    "listingId" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "url" TEXT,
    "listingType" TEXT,
    "options" TEXT NOT NULL DEFAULT '[]',
    "combos" TEXT NOT NULL DEFAULT '[[]]',
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
