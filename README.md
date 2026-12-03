# IEQ Cachoeira API

API HTTP da aplicação IEQ Cachoeira, construída com Express, Prisma e PostgreSQL.

## Configuração local

1. Instale as dependências: `npm install`.
2. Copie `.env.example` para `.env` e informe a `DATABASE_URL` do PostgreSQL.
3. Configure `JWT_SECRET`, `BREVO_API_KEY`, `EMAIL_FROM` (um remetente Gmail validado), `EMAIL_FROM_NAME` e `FRONTEND_URL` para habilitar a confirmação por e-mail via API HTTP da Brevo. Sem `BREVO_API_KEY`, o servidor registra um aviso e o cadastro não falha; testes usam um serviço de e-mail mockado.
4. Gere o Prisma Client e aplique as migrations:

   ```powershell
npm run build
   ```

   Em um banco existente sem histórico Prisma, registre a migration de baseline uma única vez antes do primeiro deploy:
   `npx prisma migrate resolve --applied 20261031190000_baseline_existing_neon`.

5. Inicie o servidor com `npm start` (porta `10000` por padrão; use `PORT` para substituí-la).

Use `npm run dev` durante o desenvolvimento, `npm test` para executar os testes HTTP e `npm run prisma:validate` para validar o schema.

Para inicializar o primeiro administrador, cadastre a conta normalmente e confirme-a por e-mail. Valide o bootstrap sem gravar alterações com `npm run admin:promote -- --dry-run seu-email@dominio.com`; depois execute `npm run admin:promote -- seu-email@dominio.com`. O comando só promove uma conta quando ainda não existe nenhum `ADMIN`; no bootstrap real, uma conta pendente também será marcada como verificada. Após o primeiro administrador, a gestão de perfis deve ser feita pela seção administrativa da aplicação.

No Render, conecte o repositório `backend-projectieqcachoeira`; use `npm install && npm run build` como comando de build e `npm start` como comando de inicialização. O build gera o Prisma Client e aplica as migrations pendentes ao banco de destino usando `DIRECT_URL` quando configurada. Configure `DATABASE_URL`, `DIRECT_URL`, `JWT_SECRET`, `BREVO_API_KEY`, `EMAIL_FROM`, `EMAIL_FROM_NAME` e `FRONTEND_URL` nas variáveis do serviço. Para bancos existentes sem histórico Prisma, registre o baseline uma única vez antes do primeiro deploy.

## Endpoints

- `POST /auth/register` — cria conta pendente de confirmação e solicita o e-mail de ativação.
- `POST /auth/verify-email` — confirma a conta usando `{ "token": "..." }`.
- `POST /auth/resend-verification` — solicita novo link com resposta neutra para evitar enumeração de contas.
- `POST /auth/login` e `GET /auth/me` — autenticação e consulta da sessão; login é bloqueado até a confirmação do e-mail.
- `GET /dashboard/summary` — retorna contagens de membros ativos, eventos do mês UTC, triagens pendentes e voluntários distintos com escala futura, mais os três próximos eventos e quatro atividades recentes.
- `GET /events` — eventos em ordem crescente de data.
- `POST /events` — cria um evento com `title`, `date` e `location`.
- `GET /activities` — até 10 atividades, da mais recente para a mais antiga.
- `POST /activities` — cria uma atividade com `description` e `timeAgo`.
- `GET /finance/summary?month=YYYY-MM` — retorna entradas, saídas, saldo, total de ações sociais e as 100 movimentações mais recentes do mês. Sem `month`, usa o mês atual em UTC.
- `POST /finance/transactions` — registra uma transação com `tipo` (`entrada` ou `saida`), `descricao`, `categoria`, `valor` positivo e `data` ISO opcional (padrão: agora).
- `GET /social-triage` — lista triagens recentes com o nome do membro relacionado; `/social-riage` permanece como alias legado.
- `POST /social-triage` — cria triagem vinculada a `memberId`/`membroId`, com `demand`/`demandas`, notas opcionais e status inicial `Pendente`.
- `PATCH /social-triage/:id` — atualiza notas e/ou o status (`Pendente`, `Em Atendimento`, `Encaminhado`, `Concluído`).
- `GET /courses` e `POST /courses` — lista e cadastra cursos locais pendentes de aprovação.
- `GET /jobs` e `POST /jobs` — lista e cadastra vagas pendentes de aprovação; título, descrição e requisitos são obrigatórios.

Os endpoints de criação validam os campos obrigatórios e respondem com `400` quando os dados são inválidos. Erros de banco são registrados pelo servidor e respondidos com `500`.

Contas existentes recebem `emailVerificado = false` ao adicionar o campo; elas podem solicitar a confirmação pelo endpoint de reenvio antes de voltar a entrar.

Membros novos usam status `Ativo` por padrão; `POST /members` aceita `Ativo` ou `Inativo`. O relacionamento de triagem usa o campo `Member.id` existente (UUID/String), em vez de alterar a chave de membros persistidos para `Int`. Depois de implantar uma nova migration, aplique-a ao banco de destino com `npx prisma migrate deploy` antes de iniciar a versão que usa os novos modelos.
