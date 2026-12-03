CREATE TABLE "Event" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "location" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Event_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Activity" (
    "id" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "timeAgo" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Activity_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Member" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'Ativo',
    CONSTRAINT "Member_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Member_email_key" ON "Member"("email");

CREATE TABLE "Scale" (
    "id" TEXT NOT NULL,
    "ministry" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "volunteer" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Scale_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Transacao" (
    "id" SERIAL NOT NULL,
    "tipo" TEXT NOT NULL,
    "descricao" TEXT NOT NULL,
    "categoria" TEXT NOT NULL,
    "valor" DOUBLE PRECISION NOT NULL,
    "data" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Transacao_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Transacao_data_idx" ON "Transacao"("data");

CREATE TABLE "TriagemSocial" (
    "id" SERIAL NOT NULL,
    "membroId" TEXT NOT NULL,
    "dataTriagem" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "demandas" TEXT NOT NULL,
    "notas" TEXT,
    "statusEncaminhamento" TEXT NOT NULL DEFAULT 'Pendente',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TriagemSocial_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TriagemSocial_membroId_idx" ON "TriagemSocial"("membroId");
CREATE INDEX "TriagemSocial_statusEncaminhamento_idx" ON "TriagemSocial"("statusEncaminhamento");
CREATE INDEX "TriagemSocial_createdAt_idx" ON "TriagemSocial"("createdAt");
ALTER TABLE "TriagemSocial"
ADD CONSTRAINT "TriagemSocial_membroId_fkey"
FOREIGN KEY ("membroId") REFERENCES "Member"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "CursoLocal" (
    "id" SERIAL NOT NULL,
    "nome" TEXT NOT NULL,
    "categoria" TEXT,
    "descricao" TEXT NOT NULL,
    "dataInicio" TIMESTAMP(3),
    "dataTermino" TIMESTAMP(3),
    "statusAprovacao" TEXT NOT NULL DEFAULT 'Pendente',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CursoLocal_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CursoLocal_statusAprovacao_createdAt_idx" ON "CursoLocal"("statusAprovacao", "createdAt");

CREATE TABLE "VagaEmprego" (
    "id" SERIAL NOT NULL,
    "titulo" TEXT NOT NULL,
    "empresa" TEXT,
    "descricao" TEXT NOT NULL,
    "requisitos" TEXT NOT NULL,
    "dataPublicacao" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "statusAprovacao" TEXT NOT NULL DEFAULT 'Pendente',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "VagaEmprego_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "VagaEmprego_statusAprovacao_dataPublicacao_idx" ON "VagaEmprego"("statusAprovacao", "dataPublicacao");

CREATE TABLE "Usuario" (
    "id" TEXT NOT NULL,
    "nome" TEXT,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "passwordSalt" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'Membro',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "emailVerificado" BOOLEAN NOT NULL DEFAULT false,
    "verificationExpiresAt" TIMESTAMP(3),
    "verificationTokenHash" TEXT,
    CONSTRAINT "Usuario_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Usuario_email_key" ON "Usuario"("email");
CREATE UNIQUE INDEX "Usuario_verificationTokenHash_key" ON "Usuario"("verificationTokenHash");
