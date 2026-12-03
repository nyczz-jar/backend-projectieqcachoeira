ALTER TABLE "Member"
    ADD COLUMN "birthDate" TIMESTAMP(3),
    ADD COLUMN "address" TEXT,
    ADD COLUMN "phone" TEXT,
    ADD COLUMN "lgpdAccepted" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "lgpdAcceptedAt" TIMESTAMP(3);

ALTER TABLE "Usuario"
    ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "lockedUntil" TIMESTAMP(3),
    ADD COLUMN "passwordResetTokenHash" TEXT,
    ADD COLUMN "passwordResetExpiresAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "Usuario_passwordResetTokenHash_key"
    ON "Usuario"("passwordResetTokenHash");

CREATE TABLE "RefreshToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RefreshToken_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RefreshToken_tokenHash_key" ON "RefreshToken"("tokenHash");
CREATE INDEX "RefreshToken_userId_idx" ON "RefreshToken"("userId");
CREATE INDEX "RefreshToken_expiresAt_idx" ON "RefreshToken"("expiresAt");

CREATE TABLE "RevokedJti" (
    "jti" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RevokedJti_pkey" PRIMARY KEY ("jti")
);
CREATE INDEX "RevokedJti_expiresAt_idx" ON "RevokedJti"("expiresAt");

CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "beforeJson" JSONB,
    "afterJson" JSONB,
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AuditLog_entity_entityId_idx" ON "AuditLog"("entity", "entityId");
CREATE INDEX "AuditLog_actorId_idx" ON "AuditLog"("actorId");
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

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
    "userId" TEXT NOT NULL,
    "courseId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pendente',
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CourseEnrollment_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "CourseEnrollment"
    ADD CONSTRAINT "CourseEnrollment_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "Usuario"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CourseEnrollment"
    ADD CONSTRAINT "CourseEnrollment_courseId_fkey"
    FOREIGN KEY ("courseId") REFERENCES "CursoLocal"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX "CourseEnrollment_userId_courseId_key"
    ON "CourseEnrollment"("userId", "courseId");
CREATE INDEX "CourseEnrollment_courseId_status_idx"
    ON "CourseEnrollment"("courseId", "status");

CREATE TABLE "EventEnrollment" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pendente',
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EventEnrollment_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "EventEnrollment"
    ADD CONSTRAINT "EventEnrollment_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "Usuario"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EventEnrollment"
    ADD CONSTRAINT "EventEnrollment_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "Event"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX "EventEnrollment_userId_eventId_key"
    ON "EventEnrollment"("userId", "eventId");
CREATE INDEX "EventEnrollment_eventId_status_idx"
    ON "EventEnrollment"("eventId", "status");

CREATE TABLE "VacancyApplication" (
    "id" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "jobId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Pendente',
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "VacancyApplication_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "VacancyApplication"
    ADD CONSTRAINT "VacancyApplication_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "Usuario"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VacancyApplication"
    ADD CONSTRAINT "VacancyApplication_jobId_fkey"
    FOREIGN KEY ("jobId") REFERENCES "VagaEmprego"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX "VacancyApplication_userId_jobId_key"
    ON "VacancyApplication"("userId", "jobId");
CREATE INDEX "VacancyApplication_jobId_status_idx"
    ON "VacancyApplication"("jobId", "status");

CREATE INDEX "Member_name_idx" ON "Member"("name");
CREATE INDEX "Member_status_name_idx" ON "Member"("status", "name");
CREATE INDEX "Event_date_idx" ON "Event"("date");
CREATE INDEX "Scale_date_idx" ON "Scale"("date");
CREATE INDEX "Scale_volunteer_idx" ON "Scale"("volunteer");
CREATE INDEX "CursoLocal_moderationStatus_createdAt_idx"
    ON "CursoLocal"("moderationStatus", "createdAt");
CREATE INDEX "CursoLocal_nome_idx" ON "CursoLocal"("nome");
CREATE INDEX "VagaEmprego_moderationStatus_dataPublicacao_idx"
    ON "VagaEmprego"("moderationStatus", "dataPublicacao");
CREATE INDEX "VagaEmprego_titulo_idx" ON "VagaEmprego"("titulo");
