CREATE TABLE "CultoMedia" (
    "id" TEXT NOT NULL,
    "titulo" TEXT NOT NULL,
    "descricao" TEXT,
    "imageUrl" TEXT NOT NULL,
    "storageKey" TEXT,
    "mimeType" TEXT NOT NULL,
    "ordem" INTEGER NOT NULL DEFAULT 0,
    "ativo" BOOLEAN NOT NULL DEFAULT true,
    "dataExpiracao" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CultoMedia_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CultoMedia_ordem_createdAt_idx" ON "CultoMedia"("ordem", "createdAt");
CREATE INDEX "CultoMedia_ativo_dataExpiracao_idx" ON "CultoMedia"("ativo", "dataExpiracao");
CREATE INDEX "CultoMedia_createdById_idx" ON "CultoMedia"("createdById");

ALTER TABLE "CultoMedia"
    ADD CONSTRAINT "CultoMedia_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "Usuario"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
