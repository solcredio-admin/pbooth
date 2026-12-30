-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('REQUESTED', 'QUOTED', 'CONFIRMED', 'EXPIRED', 'DECLINED');

-- AlterTable
ALTER TABLE "Setting" ADD COLUMN     "bookingsOpen" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "businessName" TEXT;

-- CreateTable
CREATE TABLE "Booking" (
    "id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'REQUESTED',
    "name" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "eventName" TEXT,
    "venueName" TEXT,
    "venueAddress" TEXT,
    "notes" TEXT,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "timeZone" TEXT NOT NULL,
    "consentAt" TIMESTAMPTZ(3) NOT NULL,
    "boothId" UUID,
    "message" TEXT,
    "totalCentavos" INTEGER,
    "depositCentavos" INTEGER,
    "quotedAt" TIMESTAMPTZ(3),
    "quoteExpiresAt" TIMESTAMPTZ(3),
    "linkIds" TEXT[],
    "linkPaid" INTEGER[],
    "linkUrl" TEXT,
    "paidCentavos" INTEGER NOT NULL DEFAULT 0,
    "depositPaidAt" TIMESTAMPTZ(3),
    "attention" TEXT,
    "eventId" UUID,
    "remindedQuoteAt" TIMESTAMPTZ(3),
    "remindedEventAt" TIMESTAMPTZ(3),
    "eraseAfter" TIMESTAMPTZ(3) NOT NULL,
    "erasedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Booking_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Booking_token_key" ON "Booking"("token");

-- CreateIndex
CREATE UNIQUE INDEX "Booking_eventId_key" ON "Booking"("eventId");

-- CreateIndex
CREATE INDEX "Booking_status_startsAt_idx" ON "Booking"("status", "startsAt");

-- CreateIndex
CREATE INDEX "Booking_boothId_idx" ON "Booking"("boothId");

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Chats that get the system alerts get the new kind too.
UPDATE "AlertChat" SET kinds = array_append(kinds, 'BOOKINGS') WHERE 'SYSTEM' = ANY(kinds) AND NOT 'BOOKINGS' = ANY(kinds);
