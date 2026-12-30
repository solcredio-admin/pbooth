-- CreateTable
CREATE TABLE "LocationDay" (
    "eventId" UUID NOT NULL,
    "day" TEXT NOT NULL,
    "openSeconds" INTEGER NOT NULL,
    "upSeconds" INTEGER NOT NULL,

    CONSTRAINT "LocationDay_pkey" PRIMARY KEY ("eventId","day")
);

-- AddForeignKey
ALTER TABLE "LocationDay" ADD CONSTRAINT "LocationDay_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

