ALTER TABLE "Printer" ADD COLUMN "purchasePrice" REAL;
ALTER TABLE "Printer" ADD COLUMN "resaleValue" REAL;
ALTER TABLE "Printer" ADD COLUMN "lifeYears" REAL;
ALTER TABLE "Printer" ADD COLUMN "hoursPerYear" REAL;
ALTER TABLE "Printer" ADD COLUMN "wearPerHour" REAL;
ALTER TABLE "ScheduleSettings" ADD COLUMN "depreciationAuto" BOOLEAN NOT NULL DEFAULT true;
