-- A short loop next to the photo in the guest's gallery. BEFORE 'DESIGN': galleries sort by kind, newest kind first.
ALTER TYPE "PhotoKind" ADD VALUE 'BOOMERANG' BEFORE 'DESIGN';
ALTER TABLE "EventConfig" ADD COLUMN "boomerang" BOOLEAN NOT NULL DEFAULT false;
