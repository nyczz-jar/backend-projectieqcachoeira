ALTER TABLE "Scale" ADD COLUMN "memberId" TEXT;
CREATE INDEX "Scale_memberId_date_idx" ON "Scale"("memberId", "date");

ALTER TABLE "CursoLocal"
  ADD COLUMN "moderationStatus" TEXT NOT NULL DEFAULT 'Pendente',
  ADD COLUMN "createdById" TEXT,
  ADD COLUMN "moderatedById" TEXT,
  ADD COLUMN "moderatedAt" TIMESTAMP(3),
  ADD COLUMN "moderationReason" TEXT;
UPDATE "CursoLocal" SET "moderationStatus" = 'Aprovado';

ALTER TABLE "VagaEmprego"
  ADD COLUMN "moderationStatus" TEXT NOT NULL DEFAULT 'Pendente',
  ADD COLUMN "createdById" TEXT,
  ADD COLUMN "moderatedById" TEXT,
  ADD COLUMN "moderatedAt" TIMESTAMP(3),
  ADD COLUMN "moderationReason" TEXT;
UPDATE "VagaEmprego" SET "moderationStatus" = 'Aprovado';

CREATE TABLE "CourseEnrollment" (
  "id" SERIAL NOT NULL,
  "memberId" TEXT NOT NULL,
  "courseId" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'Pendente',
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CourseEnrollment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CourseEnrollment_memberId_courseId_key" ON "CourseEnrollment"("memberId", "courseId");
CREATE INDEX "CourseEnrollment_courseId_status_idx" ON "CourseEnrollment"("courseId", "status");

CREATE TABLE "VacancyApplication" (
  "id" SERIAL NOT NULL,
  "memberId" TEXT NOT NULL,
  "jobId" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'Pendente',
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VacancyApplication_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "VacancyApplication_memberId_jobId_key" ON "VacancyApplication"("memberId", "jobId");
CREATE INDEX "VacancyApplication_jobId_status_idx" ON "VacancyApplication"("jobId", "status");
