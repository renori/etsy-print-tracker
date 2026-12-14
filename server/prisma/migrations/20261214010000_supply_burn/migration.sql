ALTER TABLE "Box" ADD COLUMN "packSize" INTEGER;
ALTER TABLE "Box" ADD COLUMN "leadDays" INTEGER;

CREATE TABLE "Supply" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "unit" TEXT,
    "onHand" REAL NOT NULL DEFAULT 0,
    "packagesPerUnit" REAL NOT NULL DEFAULT 1,
    "onlyFor" TEXT,
    "packSize" REAL,
    "leadDays" INTEGER,
    "notes" TEXT
);
CREATE UNIQUE INDEX "Supply_name_key" ON "Supply"("name");
