-- CreateTable
CREATE TABLE "ProcessingSettings" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "profileId" TEXT,
    "normalMin" INTEGER NOT NULL DEFAULT 1,
    "normalMax" INTEGER NOT NULL DEFAULT 3,
    "busyMin" INTEGER NOT NULL DEFAULT 4,
    "busyMax" INTEGER NOT NULL DEFAULT 6,
    "busyAt" INTEGER NOT NULL DEFAULT 90,
    "normalAt" INTEGER NOT NULL DEFAULT 60,
    "lookahead" INTEGER NOT NULL DEFAULT 2
);

-- CreateTable
CREATE TABLE "ProcessingChange" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "profileId" TEXT NOT NULL,
    "fromLabel" TEXT,
    "toLabel" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "automatic" BOOLEAN NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "error" TEXT
);

