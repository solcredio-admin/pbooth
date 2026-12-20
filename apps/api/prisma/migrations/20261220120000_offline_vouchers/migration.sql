-- One-time codes bound to one booth, which can check them without internet
ALTER TABLE "Voucher" ADD COLUMN "boothId" UUID, ADD COLUMN "offlineHash" TEXT;
CREATE INDEX "Voucher_boothId_idx" ON "Voucher"("boothId");
ALTER TABLE "Voucher" ADD CONSTRAINT "Voucher_boothId_fkey" FOREIGN KEY ("boothId") REFERENCES "Booth"("id") ON DELETE SET NULL ON UPDATE CASCADE;
