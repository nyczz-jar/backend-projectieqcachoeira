CREATE INDEX "Member_name_idx" ON "Member"("name");
CREATE INDEX "Member_status_name_idx" ON "Member"("status", "name");
CREATE INDEX "Event_date_idx" ON "Event"("date");
CREATE INDEX "Scale_date_idx" ON "Scale"("date");
CREATE INDEX "Scale_volunteer_idx" ON "Scale"("volunteer");
CREATE INDEX "CursoLocal_moderationStatus_createdAt_idx" ON "CursoLocal"("moderationStatus", "createdAt");
CREATE INDEX "CursoLocal_nome_idx" ON "CursoLocal"("nome");
CREATE INDEX "VagaEmprego_moderationStatus_dataPublicacao_idx" ON "VagaEmprego"("moderationStatus", "dataPublicacao");
CREATE INDEX "VagaEmprego_titulo_idx" ON "VagaEmprego"("titulo");
