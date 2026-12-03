ALTER TABLE "Member"
  ADD COLUMN "birthDate" TIMESTAMP(3),
  ADD COLUMN "address" TEXT,
  ADD COLUMN "phone" TEXT,
  ADD COLUMN "lgpdAccepted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "lgpdAcceptedAt" TIMESTAMP(3);
