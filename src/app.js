const cors = require('cors');
const { createHash, randomBytes } = require('node:crypto');
const express = require('express');
const prisma = require('./lib/prisma');
const { sendVerificationEmail } = require('./services/emailService');
const { registerCultoMediaRoutes } = require('./routes/cultoMedia');
const { createCultoMediaStorage } = require('./services/cultoMediaStorage');
const { createAccessToken, verifyAccessToken } = require('./utils/accessToken');
const { hashPassword, verifyPassword } = require('./utils/passwordHash');

const TRIAGE_STATUSES = ['Pendente', 'Em Atendimento', 'Aguardando retorno', 'Encaminhado', 'Concluído'];
const INVALID_CREDENTIALS = 'E-mail ou senha inválidos.';
const DUMMY_PASSWORD_HASH = '0'.repeat(64);
const DUMMY_PASSWORD_SALT = '0'.repeat(32);
const VERIFICATION_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RESEND_MESSAGE = 'Se o e-mail estiver pendente de confirmação, um novo link foi enviado.';

function parsePagination(query = {}) {
  const page = Number.parseInt(query.page || '1', 10);
  const limit = Number.parseInt(query.limit || '20', 10);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return { error: 'page deve ser >= 1 e limit deve estar entre 1 e 100.', code: 'INVALID_PAGINATION' };
  }
  return { page, limit, skip: (page - 1) * limit };
}

function paginatedResponse(data, pagination) {
  const totalPages = Math.max(1, Math.ceil(pagination.total / pagination.limit));
  return {
    data,
    pagination: {
      ...pagination,
      totalPages,
      hasNext: pagination.page < totalPages,
      hasPrev: pagination.page > 1,
    },
  };
}

function sendPrismaError(res, error, fallbackMessage, options = {}) {
  if (error?.code === 'P2002') {
    return res.status(409).json({
      error: options.conflictMessage || 'Já existe um registro com esses dados.',
      code: options.conflictCode || 'CONFLICT',
    });

  }
  if (error?.code === 'P2025') {
    return res.status(404).json({
      error: options.notFoundMessage || 'O registro não foi encontrado.',
      code: 'NOT_FOUND',
    });
  }
  if (error?.code === 'P2034') {
    return res.status(409).json({
      error: options.conflictMessage || 'O registro mudou durante a operação. Tente novamente.',
      code: options.conflictCode || 'TRANSACTION_CONFLICT',
    });
  }
  console.error('[DATABASE] Prisma operation failed:', { code: error?.code || 'UNKNOWN' });
  return res.status(500).json({ error: fallbackMessage, code: options.errorCode || 'DATABASE_ERROR' });
}

function maskSensitiveAuditValues(values) {
  if (!values || typeof values !== 'object') return values;
  const sensitive = new Set(['password', 'passwordHash', 'passwordSalt', 'token', 'refreshToken', 'cpf', 'phone', 'address', 'birthDate']);
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [
    key,
    sensitive.has(key) ? '[ALTERADO]' : value,
  ]));
}

async function recordAudit(prismaClient, req, { action, entity, entityId, before, after, actorId, actorRole }) {
  if (!prismaClient.auditLog?.create) throw new Error('Audit logging is unavailable.');
  await prismaClient.auditLog.create({
    data: {
      actorId: actorId || req.user?.id || 'anonymous',
      actorRole: actorRole || req.user?.role || 'unknown',
      action,
      entity,
      entityId: String(entityId),
      beforeJson: before ? maskSensitiveAuditValues(before) : null,
      afterJson: after ? maskSensitiveAuditValues(after) : null,
      ip: req.ip || null,
      userAgent: req.get('user-agent') || null,
    },
  });
}

function validateMemberPayload(body, { partial = false } = {}) {
  const fields = {};
  const invalidFields = [];
  const hasOwn = (field) => Object.prototype.hasOwnProperty.call(body, field);

  if (!partial || hasOwn('name')) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120) {
      invalidFields.push('name');
    } else fields.name = body.name.trim();
  }
  if (!partial || hasOwn('email')) {
    if (typeof body.email !== 'string' || !validEmail(body.email)) {
      invalidFields.push('email');
    } else fields.email = body.email.trim().toLowerCase();
  }
  if (!partial || hasOwn('role')) {
    if (hasOwn('role') && (typeof body.role !== 'string' || !body.role.trim() || body.role.trim().length > 80)) {
      invalidFields.push('role');
    } else if (hasOwn('role')) fields.role = body.role.trim();
  }
  if (!partial || hasOwn('status')) {
    if (hasOwn('status') && !['Ativo', 'Inativo'].includes(body.status)) invalidFields.push('status');
    else if (hasOwn('status')) fields.status = body.status;
  }
  if (hasOwn('phone')) {
    if (body.phone === null || body.phone === '') {
      fields.phone = null;
    } else if (typeof body.phone === 'string') {
      const digits = body.phone.replace(/\D/g, '');
      if (!/^\d{10,11}$/.test(digits)) invalidFields.push('phone');
      else fields.phone = digits;
    } else invalidFields.push('phone');
  }
  if (hasOwn('birthDate')) {
    if (body.birthDate === null || body.birthDate === '') {
      fields.birthDate = null;
    } else if (typeof body.birthDate === 'string') {
      const date = new Date(body.birthDate);
      const oldest = new Date('1900-01-01T00:00:00.000Z');
      if (Number.isNaN(date.getTime()) || date > new Date() || date < oldest) invalidFields.push('birthDate');
      else fields.birthDate = date;
    } else invalidFields.push('birthDate');
  }
  if (hasOwn('address')) {
    if (body.address === null) fields.address = null;
    else if (typeof body.address === 'string' && body.address.trim().length <= 500) fields.address = body.address.trim();
    else invalidFields.push('address');
  }
  if (hasOwn('lgpdAccepted')) {
    if (typeof body.lgpdAccepted !== 'boolean') invalidFields.push('lgpdAccepted');
    else fields.lgpdAccepted = body.lgpdAccepted;
  }
  const personalDataPresent = fields.birthDate != null || fields.address != null || fields.phone != null;
  if (personalDataPresent && fields.lgpdAccepted !== true) invalidFields.push('lgpdAccepted');
  if (fields.lgpdAccepted === true) fields.lgpdAcceptedAt = new Date();

  return { fields, invalidFields };
}

function createVerificationToken() {
  const rawToken = randomBytes(32).toString('hex');
  return {
    rawToken,
    verificationTokenHash: createHash('sha256').update(rawToken).digest('hex'),
    verificationExpiresAt: new Date(Date.now() + VERIFICATION_LIFETIME_MS),
  };
}

function publicUser(user) {
  return {
    id: user.id,
    nome: user.nome,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
  };
}

function validEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function requireAuth(prismaClient) {
  return async (req, res, next) => {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    let tokenPayload;
    try {
      tokenPayload = match ? verifyAccessToken(match[1]) : null;
    } catch (error) {
      console.error('[AUTH] JWT configuration error:', error);
      return res.status(500).json({ error: 'Não foi possível validar a sessão.' });
    }

    if (!tokenPayload) {
      return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
    }

    try {
      const user = await prismaClient.usuario.findUnique({
        where: { id: tokenPayload.userId },
        select: { id: true, email: true, role: true, emailVerificado: true, tokenVersion: true },
      });
      if (!user) return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
      if (!user.emailVerificado) {
        return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
      }
      if ((tokenPayload.tokenVersion ?? 0) !== (user.tokenVersion ?? 0)) {
        return res.status(401).json({ error: 'Sessão inválida ou expirada.', code: 'TOKEN_VERSION_MISMATCH' });
      }
      if (tokenPayload.jti && prismaClient.revokedJti?.findUnique) {
        const revoked = await prismaClient.revokedJti.findUnique({ where: { jti: tokenPayload.jti } });
        if (revoked) return res.status(401).json({ error: 'Sessão encerrada.', code: 'TOKEN_REVOKED' });
      }
      req.user = user;
      req.tokenPayload = tokenPayload;
      return next();
    } catch (error) {
      console.error('[AUTH] Failed to validate request session:', error);
      return res.status(500).json({ error: 'Não foi possível validar a sessão.' });
    }
  };
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'ADMIN') {
    return res.status(403).json({
      error: 'Acesso restrito a administradores.',
      code: 'FORBIDDEN_ADMIN_ONLY',
    });
  }
  return next();
}

function requireVerifiedUser(req, res, next) {
  if (!req.user?.emailVerificado) {
    return res.status(401).json({ error: 'Sessão inválida ou expirada.', code: 'EMAIL_NOT_VERIFIED' });
  }
  return next();
}

const PERMISSIONS = {
  'events:read': ['ADMIN', 'Membro'],
  'activities:read': ['ADMIN', 'Membro'],
  'members:read': ['ADMIN'],
  'scales:read': ['ADMIN', 'Membro'],
  'finance:read': ['ADMIN'],
  'courses:read': ['ADMIN', 'Membro'],
  'jobs:read': ['ADMIN', 'Membro'],
  'dashboard:read': ['ADMIN', 'Membro'],
  'events:create': ['ADMIN'],
  'events:moderate': ['ADMIN'],
  'members:update': ['ADMIN'],
  'members:create': ['ADMIN'],
  'members:inactivate': ['ADMIN'],
  'scales:create': ['ADMIN'],
  'triage:read': ['ADMIN'],
  'triage:create': ['ADMIN'],
  'triage:update': ['ADMIN'],
  'courses:moderate': ['ADMIN'],
  'jobs:moderate': ['ADMIN'],
  'courses:create': ['ADMIN', 'Membro'],
  'jobs:create': ['ADMIN', 'Membro'],
};

const PUBLIC_ROUTES = new Set([
  'GET /',
  'POST /auth/register',
  'POST /auth/login',
  'POST /auth/verify-email',
  'POST /auth/resend-verification',
  'POST /auth/forgot-password',
  'POST /auth/reset-password',
  'POST /auth/refresh',
]);

const DECLARED_PROTECTED_ROUTES = new Set([
  'GET /auth/me',
  'POST /auth/change-password',
  'POST /auth/logout',
  'POST /auth/logout-all',
  'GET /admin/users',
  'PATCH /admin/users/:id/role',
  'GET /audit-logs',
  'GET /dashboard/summary',
  'GET /notifications/summary',
  'GET /me/enrollments',
  'GET /events',
  'POST /events',
  'POST /events/:id/enrollments',
  'GET /events/:id/enrollments',
  'PATCH /events/:id/enrollments/:enrollmentId',
  'DELETE /events/:id/enrollments/:enrollmentId',
  'GET /activities',
  'POST /activities',
  'GET /members',
  'GET /members/:id',
  'POST /members',
  'PUT /members/:id',
  'GET /scales',
  'POST /scales',
  'GET /scales/pending-migrations',
  'GET /finance/summary',
  'POST /finance/transactions',
  'GET /social-triage',
  'GET /social-riage',
  'POST /social-triage',
  'PATCH /social-triage/:id',
  'GET /courses',
  'POST /courses',
  'PUT /courses/:id',
  'DELETE /courses/:id',
  'PATCH /courses/:id/moderation',
  'POST /courses/:id/enrollments',
  'GET /courses/:id/enrollments',
  'PATCH /courses/:id/enrollments/:enrollmentId',
  'DELETE /courses/:id/enrollments/:enrollmentId',
  'GET /jobs',
  'POST /jobs',
  'PUT /jobs/:id',
  'DELETE /jobs/:id',
  'PATCH /jobs/:id/moderation',
  'POST /jobs/:id/applications',
  'GET /jobs/:id/applications',
  'PATCH /jobs/:id/applications/:applicationId',
  'GET /midia',
  'GET /midia/pacote-zip',
  'POST /midia',
  'PUT /midia/:id',
  'PATCH /midia/reordenar',
  'DELETE /midia/:id',
]);

function requirePermission(permission) {
  return (req, res, next) => {
    const allowedRoles = PERMISSIONS[permission];
    if (!allowedRoles || !allowedRoles.includes(req.user?.role)) {
      return res.status(403).json({
        error: 'Você não tem permissão para executar esta operação.',
        code: 'FORBIDDEN',
      });
    }
    return next();
  };
}

function parseOptionalDate(value) {
  if (value === undefined || value === null || value === '') return { value: null };
  if (typeof value !== 'string') return { error: true };
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? { error: true } : { value: date };
}

function toSocialCase(record) {
  return {
    id: record.id,
    memberId: record.membroId,
    name: record.membro?.name || 'Membro',
    demand: record.demandas,
    notes: record.notas,
    status: record.statusEncaminhamento,
    date: record.dataTriagem,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toCourse(record) {
  const dates = [record.dataInicio, record.dataTermino]
    .filter(Boolean)
    .map((date) => new Date(date).toLocaleDateString('pt-BR', { timeZone: 'UTC' }));
  return {
    id: record.id,
    title: record.nome,
    category: record.categoria || 'CURSO LOCAL',
    description: record.descricao,
    dates: dates.length ? dates.join(' — ') : 'Inscrições abertas',
    startDate: record.dataInicio,
    endDate: record.dataTermino,
    status: record.statusAprovacao,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toJob(record) {
  return {
    id: record.id,
    title: record.titulo,
    company: record.empresa || '',
    description: record.descricao,
    requirements: record.requisitos,
    posted: new Date(record.dataPublicacao).toLocaleDateString('pt-BR'),
    status: record.statusAprovacao,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function getAllowedCorsOrigins() {
  const configuredOrigins = ['CORS_ORIGINS', 'CORS_ORIGIN', 'ALLOWED_ORIGINS', 'FRONTEND_URL']
    .flatMap((key) => (process.env[key] || '').split(','))
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      try {
        const url = new URL(origin);
        return ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
      } catch {
        return origin.replace(/\/+$/, '');
      }
    })
    .filter(Boolean);

  if (process.env.NODE_ENV === 'development') configuredOrigins.push('http://localhost:3000');
  return [...new Set(configuredOrigins)];
}

function createApp(prismaClient = prisma, emailService = { sendVerificationEmail }, { mediaStorage = createCultoMediaStorage() } = {}) {
  const app = express();
  if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);

  const allowedOrigins = getAllowedCorsOrigins();
  app.use(cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Accept'],
  }));
  app.use(express.json({ limit: '1mb' }));

  const rateBuckets = new Map();
  function rateLimit(kind, limit, windowMs) {
    if (process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_ENABLED !== 'true') return (_req, _res, next) => next();
    return (req, res, next) => {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      const key = `${kind}:${ip}:${email}`;
      const now = Date.now();
      const bucket = rateBuckets.get(key);
      const active = bucket && bucket.expiresAt > now
        ? bucket
        : { count: 0, expiresAt: now + windowMs };
      active.count += 1;
      rateBuckets.set(key, active);
      if (active.count > limit) {
        const retryAfter = Math.ceil((active.expiresAt - now) / 1000);
        res.setHeader('Retry-After', String(retryAfter));
        return res.status(429).json({
          error: 'Muitas tentativas. Aguarde antes de tentar novamente.',
          code: 'RATE_LIMITED',
        });
      }
      return next();
    };
  }

  app.get('/', (_req, res) => {
    res.json({ status: 'Backend a funcionar perfeitamente!' });
  });

  app.post('/auth/register',
    rateLimit('register', Number(process.env.REGISTRATION_RATE_LIMIT || 5), Number(process.env.REGISTRATION_RATE_WINDOW_MS || 3600000)),
    async (req, res) => {
    const body = req.body || {};
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = body.password;
    const nome = body.nome === undefined ? null : body.nome;

    if (!validEmail(email)) {
      return res.status(400).json({ error: 'Informe um e-mail válido.' });
    }
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'A senha deve ter pelo menos 8 caracteres.' });
    }
    if (nome !== null && typeof nome !== 'string') {
      return res.status(400).json({ error: 'O nome deve ser texto.' });
    }

    try {
      const existingUser = await prismaClient.usuario.findUnique({ where: { email } });
      if (existingUser?.emailVerificado) {
        return res.status(409).json({ error: 'Este e-mail já está cadastrado.', code: 'EMAIL_ALREADY_REGISTERED' });
      }

      const verification = createVerificationToken();
      if (existingUser) {
        const { passwordHash, passwordSalt } = await hashPassword(password);
        await prismaClient.usuario.update({
          where: { id: existingUser.id },
          data: {
            ...(nome !== null && nome.trim() ? { nome: nome.trim() } : {}),
            passwordHash,
            passwordSalt,
            verificationTokenHash: verification.verificationTokenHash,
            verificationExpiresAt: verification.verificationExpiresAt,
          },
        });
      } else {
        const { passwordHash, passwordSalt } = await hashPassword(password);
        await prismaClient.usuario.create({
          data: {
            ...(nome !== null && nome.trim() ? { nome: nome.trim() } : {}),
            email,
            passwordHash,
            passwordSalt,
            role: 'Membro',
            emailVerificado: false,
            verificationTokenHash: verification.verificationTokenHash,
            verificationExpiresAt: verification.verificationExpiresAt,
          },
        });
      }

      let delivery;
      try {
        delivery = await emailService.sendVerificationEmail({ email, rawToken: verification.rawToken });
      } catch (error) {
        console.error('[POST /auth/register] Failed to send verification email:', error);
        return res.status(503).json({
          error: 'A conta foi criada, mas não foi possível enviar o e-mail. Tente reenviar a confirmação.',
        });
      }

      return res.status(201).json({
        message: delivery?.sent === false
          ? 'Cadastro realizado, mas o envio de e-mail não está configurado neste ambiente.'
          : 'Cadastro realizado! Enviamos um link de confirmação para o seu e-mail.',
        requiresEmailVerification: true,
        email,
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível criar a conta.', {
        conflictMessage: 'Este e-mail já está cadastrado.',
        conflictCode: 'EMAIL_ALREADY_REGISTERED',
        errorCode: 'REGISTER_FAILED',
      });
    }
  });

  app.post('/auth/login',
    rateLimit('login', Number(process.env.LOGIN_RATE_LIMIT || 5), Number(process.env.LOGIN_RATE_WINDOW_MS || 900000)),
    async (req, res) => {
    const body = req.body || {};
    const identifier = body.identifier ?? body.usuario ?? body.email;
    const email = typeof identifier === 'string' ? identifier.trim().toLowerCase() : '';
    const password = body.password;

    if (!validEmail(email) || typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Informe um e-mail válido e uma senha com pelo menos 8 caracteres.' });
    }

    try {
      const user = await prismaClient.usuario.findUnique({ where: { email } });
      if (user?.lockedUntil && user.lockedUntil > new Date()) {
        const seconds = Math.ceil((user.lockedUntil - new Date()) / 1000);
        res.setHeader('Retry-After', String(seconds));
        return res.status(429).json({
          error: 'Muitas tentativas de login. Tente novamente mais tarde.',
          code: 'LOGIN_LOCKED',
        });
      }
      const passwordMatches = await verifyPassword(
        password,
        user ? user.passwordHash : DUMMY_PASSWORD_HASH,
        user ? user.passwordSalt : DUMMY_PASSWORD_SALT,
      );
      if (!user || !passwordMatches) {
        if (user && prismaClient.usuario.update) {
          const failedCount = (user.failedLoginCount || 0) + 1;
          let lockMinutes = 0;
          if (failedCount >= 10) lockMinutes = 15;
          else if (failedCount >= 7) lockMinutes = 5;
          else if (failedCount >= 5) lockMinutes = 1;
          await prismaClient.usuario.update({
            where: { id: user.id },
            data: {
              failedLoginCount: failedCount,
              ...(lockMinutes ? { lockedUntil: new Date(Date.now() + lockMinutes * 60 * 1000) } : {}),
            },
          });
        }
        return res.status(401).json({ error: INVALID_CREDENTIALS });
      }
      if (!user.emailVerificado) {
        return res.status(403).json({
          error: 'Confirme seu e-mail antes de acessar o sistema.',
          code: 'EMAIL_NOT_VERIFIED',
          email: user.email,
        });
      }

      if ((user.failedLoginCount || 0) > 0 || user.lockedUntil) {
        await prismaClient.usuario.update({
          where: { id: user.id },
          data: { failedLoginCount: 0, lockedUntil: null },
        });
      }
      const token = createAccessToken(user.id, user.tokenVersion || 0);
      let refreshToken;
      if (prismaClient.refreshToken?.create) {
        refreshToken = randomBytes(48).toString('hex');
        await prismaClient.refreshToken.create({
          data: {
            userId: user.id,
            tokenHash: createHash('sha256').update(refreshToken).digest('hex'),
            expiresAt: new Date(Date.now() + Number(process.env.REFRESH_TOKEN_TTL_SECONDS || 30 * 24 * 60 * 60) * 1000),
          },
        });
      }
      await recordAudit(prismaClient, req, {
        action: 'LOGIN',
        entity: 'Usuario',
        entityId: user.id,
        actorId: user.id,
        actorRole: user.role,
      });
      return res.json({
        token,
        ...(refreshToken ? { refreshToken } : {}),
        user: { id: user.id, nome: user.nome, email: user.email, role: user.role },
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível iniciar a sessão.', { errorCode: 'LOGIN_FAILED' });
    }
  });

  app.get('/auth/me', async (req, res) => {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    let tokenPayload;
    try {
      tokenPayload = match ? verifyAccessToken(match[1]) : null;
    } catch (error) {
      console.error('[GET /auth/me] JWT configuration error:', error);
      return res.status(500).json({ error: 'Não foi possível validar a sessão.' });
    }
    if (!tokenPayload) {
      return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
    }

    try {
      const user = await prismaClient.usuario.findUnique({
        where: { id: tokenPayload.userId },
      });
      if (!user) return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
      if (!user.emailVerificado) {
        return res.status(401).json({
          error: 'Sessão inválida ou expirada.',
          code: 'EMAIL_NOT_VERIFIED',
        });
      }
      if ((tokenPayload.tokenVersion ?? 0) !== (user.tokenVersion ?? 0)) {
        return res.status(401).json({ error: 'Sessão inválida ou expirada.', code: 'TOKEN_VERSION_MISMATCH' });
      }
      return res.json({
        id: user.id,
        nome: user.nome,
        email: user.email,
        role: user.role,
      });
    } catch (error) {
      console.error('[GET /auth/me] Failed to fetch current user:', error);
      return res.status(500).json({ error: 'Não foi possível validar a sessão.' });
    }
  });

  app.post('/auth/verify-email', async (req, res) => {
    const token = req.body?.token;
    if (typeof token !== 'string' || !token.trim()) {
      return res.status(400).json({ error: 'Informe o token de confirmação.' });
    }

    const verificationTokenHash = createHash('sha256').update(token).digest('hex');
    try {
      const user = await prismaClient.usuario.findUnique({ where: { verificationTokenHash } });
      if (!user) {
        return res.status(400).json({ error: 'Link de confirmação inválido ou já utilizado.' });
      }
      if (!user.verificationExpiresAt || user.verificationExpiresAt <= new Date()) {
        return res.status(410).json({
          error: 'Este link de confirmação expirou. Solicite um novo e-mail.',
          code: 'EXPIRED',
        });
      }

      const updated = await prismaClient.usuario.updateMany({
        where: {
          id: user.id,
          emailVerificado: false,
          verificationTokenHash,
          verificationExpiresAt: { gt: new Date() },
        },
        data: {
          emailVerificado: true,
          verificationTokenHash: null,
          verificationExpiresAt: null,
        },
      });
      if (updated.count !== 1) {
        return res.status(400).json({ error: 'Link de confirmação inválido ou já utilizado.' });
      }

      return res.json({
        message: 'E-mail confirmado com sucesso! Agora você já pode entrar na plataforma.',
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível confirmar o e-mail.', { errorCode: 'VERIFY_EMAIL_FAILED' });
    }
  });

  app.post('/auth/resend-verification',
    rateLimit('resend', Number(process.env.RESEND_RATE_LIMIT || 3), Number(process.env.RESEND_RATE_WINDOW_MS || 3600000)),
    async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    try {
      if (validEmail(email)) {
        const user = await prismaClient.usuario.findUnique({ where: { email } });
        if (user && !user.emailVerificado) {
          const verification = createVerificationToken();
          await prismaClient.usuario.update({
            where: { id: user.id },
            data: {
              verificationTokenHash: verification.verificationTokenHash,
              verificationExpiresAt: verification.verificationExpiresAt,
            },
          });
          try {
            await emailService.sendVerificationEmail({ email, rawToken: verification.rawToken });
          } catch (error) {
            console.error('[POST /auth/resend-verification] Failed to send verification email:', error);
          }
        }
      }
    } catch (error) {
      console.error('[POST /auth/resend-verification] Failed to process request:', error);
    }
    return res.json({ message: RESEND_MESSAGE });
  });

  app.post('/auth/forgot-password',
    rateLimit('forgot', Number(process.env.FORGOT_PASSWORD_RATE_LIMIT || 3), Number(process.env.FORGOT_PASSWORD_RATE_WINDOW_MS || 3600000)),
    async (req, res) => {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      try {
        if (validEmail(email)) {
          const user = await prismaClient.usuario.findUnique({ where: { email } });
          if (user && user.emailVerificado) {
            const rawToken = randomBytes(32).toString('hex');
            const tokenHash = createHash('sha256').update(rawToken).digest('hex');
            await prismaClient.usuario.update({
              where: { id: user.id },
              data: {
                passwordResetTokenHash: tokenHash,
                passwordResetExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
              },
            });
            try {
              await emailService.sendVerificationEmail({ email, rawToken, reset: true });
            } catch (error) {
              console.error('[POST /auth/forgot-password] Failed to send reset email:', error);
            }
          }
        }
      } catch (error) {
        console.error('[POST /auth/forgot-password] Failed to process request:', error);
      }
      return res.json({
        message: 'Se o e-mail estiver cadastrado e confirmado, enviaremos instruções para redefinir a senha.',
      });
    });

  app.post('/auth/reset-password', async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'A nova senha deve ter pelo menos 8 caracteres.', code: 'WEAK_PASSWORD' });
    }
    if (!token) {
      return res.status(400).json({ error: 'Informe o token de redefinição.', code: 'RESET_TOKEN_REQUIRED' });
    }
    const tokenHash = createHash('sha256').update(token).digest('hex');
    try {
      const user = await prismaClient.usuario.findUnique({ where: { passwordResetTokenHash: tokenHash } });
      const now = new Date();
      if (!user || !user.passwordResetExpiresAt || user.passwordResetExpiresAt <= now) {
        return res.status(400).json({ error: 'Link de redefinição inválido ou expirado.', code: 'INVALID_RESET_TOKEN' });
      }
      const { passwordHash, passwordSalt } = await hashPassword(password);
      const updated = await prismaClient.usuario.updateMany({
        where: {
          id: user.id,
          passwordResetTokenHash: tokenHash,
          passwordResetExpiresAt: { gt: now },
        },
        data: {
          passwordHash,
          passwordSalt,
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
          tokenVersion: (user.tokenVersion || 0) + 1,
        },
      });
      if (updated.count !== 1) {
        return res.status(400).json({ error: 'Link de redefinição inválido ou expirado.', code: 'INVALID_RESET_TOKEN' });
      }
      if (prismaClient.refreshToken?.updateMany) {
        await prismaClient.refreshToken.updateMany({
          where: { userId: user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      return res.json({ message: 'Senha redefinida com sucesso. Entre novamente.' });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível redefinir a senha.', { errorCode: 'RESET_PASSWORD_FAILED' });
    }
  });

  app.post('/auth/refresh', async (req, res) => {
    const rawToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '';
    if (!rawToken) return res.status(401).json({ error: 'Sessão inválida ou expirada.', code: 'REFRESH_TOKEN_REQUIRED' });
    if (!prismaClient.refreshToken?.findUnique) {
      return res.status(401).json({ error: 'Sessão inválida ou expirada.', code: 'REFRESH_NOT_AVAILABLE' });
    }
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    try {
      const stored = await prismaClient.refreshToken.findUnique({ where: { tokenHash } });
      if (!stored || stored.revokedAt || stored.usedAt || stored.expiresAt <= new Date()) {
        if (stored) {
          await prismaClient.refreshToken.updateMany({
            where: { userId: stored.userId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }
        return res.status(401).json({ error: 'Refresh token inválido ou reutilizado.', code: 'REFRESH_TOKEN_REVOKED' });
      }
      const user = await prismaClient.usuario.findUnique({ where: { id: stored.userId } });
      if (!user || !user.emailVerificado) {
        return res.status(401).json({ error: 'Sessão inválida ou expirada.', code: 'EMAIL_NOT_VERIFIED' });
      }
      const now = new Date();
      const rotation = await prismaClient.$transaction(async (database) => {
        const claimed = await database.refreshToken.updateMany({
          where: {
            id: stored.id,
            usedAt: null,
            revokedAt: null,
            expiresAt: { gt: now },
          },
          data: { usedAt: now },
        });
        if (claimed.count !== 1) return { reused: true };

        const newRawToken = randomBytes(48).toString('hex');
        const newHash = createHash('sha256').update(newRawToken).digest('hex');
        await database.refreshToken.create({
          data: {
            userId: user.id,
            tokenHash: newHash,
            expiresAt: new Date(now.getTime() + Number(process.env.REFRESH_TOKEN_TTL_SECONDS || 30 * 24 * 60 * 60) * 1000),
          },
        });
        return { refreshToken: newRawToken };
      });
      if (rotation.reused) {
        await prismaClient.refreshToken.updateMany({
          where: { userId: stored.userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        return res.status(401).json({ error: 'Refresh token inválido ou reutilizado.', code: 'REFRESH_TOKEN_REVOKED' });
      }
      return res.json({
        token: createAccessToken(user.id, user.tokenVersion || 0),
        refreshToken: rotation.refreshToken,
        user: { id: user.id, nome: user.nome, email: user.email, role: user.role },
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível renovar a sessão.', { errorCode: 'REFRESH_FAILED' });
    }
  });

  app.use(requireAuth(prismaClient));
  app.use('/members', requireAdmin);
  app.use('/finance', requireAdmin);
  registerCultoMediaRoutes(app, prismaClient, mediaStorage, recordAudit, requireAdmin);

  app.post('/auth/change-password', async (req, res) => {
    const currentPassword = req.body?.currentPassword;
    const newPassword = req.body?.password;
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({
        error: 'Informe a senha atual e uma nova senha com pelo menos 8 caracteres.',
        code: 'INVALID_PASSWORD_CHANGE',
      });
    }
    try {
      const user = await prismaClient.usuario.findUnique({ where: { id: req.user.id } });
      if (!user) return res.status(401).json({ error: 'Sessão inválida ou expirada.' });
      const matches = await verifyPassword(currentPassword, user.passwordHash, user.passwordSalt);
      if (!matches) return res.status(400).json({ error: 'A senha atual está incorreta.', code: 'CURRENT_PASSWORD_INVALID' });
      const samePassword = await verifyPassword(newPassword, user.passwordHash, user.passwordSalt);
      if (samePassword) return res.status(400).json({ error: 'A nova senha deve ser diferente da atual.', code: 'PASSWORD_REUSED' });
      const { passwordHash, passwordSalt } = await hashPassword(newPassword);
      const updated = await prismaClient.usuario.update({
        where: { id: user.id },
        data: {
          passwordHash,
          passwordSalt,
          tokenVersion: (user.tokenVersion || 0) + 1,
          failedLoginCount: 0,
          lockedUntil: null,
        },
      });
      if (prismaClient.refreshToken?.updateMany) {
        await prismaClient.refreshToken.updateMany({
          where: { userId: user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      return res.json({
        message: 'Senha alterada com sucesso.',
        token: createAccessToken(user.id, updated.tokenVersion),
        user: { id: updated.id, nome: updated.nome, email: updated.email, role: updated.role },
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível alterar a senha.', { errorCode: 'CHANGE_PASSWORD_FAILED' });
    }
  });

  app.post('/auth/logout', async (req, res) => {
    const rawRefresh = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '';
    try {
      if (rawRefresh && prismaClient.refreshToken?.updateMany) {
        await prismaClient.refreshToken.updateMany({
          where: { tokenHash: createHash('sha256').update(rawRefresh).digest('hex') },
          data: { revokedAt: new Date() },
        });
      }
      if (req.tokenPayload?.jti && prismaClient.revokedJti?.create) {
        const ttl = Number(process.env.ACCESS_TOKEN_TTL_SECONDS || 900);
        await prismaClient.revokedJti.create({
          data: { jti: req.tokenPayload.jti, expiresAt: new Date(Date.now() + ttl * 1000) },
        });
      }
      return res.json({ message: 'Sessão encerrada.' });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível encerrar a sessão.', { errorCode: 'LOGOUT_FAILED' });
    }
  });

  app.post('/auth/logout-all', async (req, res) => {
    try {
      await prismaClient.usuario.update({
        where: { id: req.user.id },
        data: { tokenVersion: (req.user.tokenVersion || 0) + 1 },
      });
      if (prismaClient.refreshToken?.updateMany) {
        await prismaClient.refreshToken.updateMany({
          where: { userId: req.user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      return res.json({ message: 'Todas as sessões foram encerradas.' });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível encerrar todas as sessões.', { errorCode: 'LOGOUT_ALL_FAILED' });
    }
  });

  app.get('/admin/users', requireAdmin, async (_req, res) => {
    try {
      const users = await prismaClient.usuario.findMany({
        select: {
          id: true,
          nome: true,
          email: true,
          role: true,
          emailVerificado: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      return res.json(users);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar os usuários.');
    }
  });

  app.get('/audit-logs', requireAdmin, async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit || '100', 10) || 20));
    const where = {};
    if (req.query.entity) where.entity = req.query.entity;
    if (req.query.actorId) where.actorId = req.query.actorId;
    if (req.query.entityId) where.entityId = req.query.entityId;
    if (req.query.from || req.query.to) {
      where.createdAt = {};
      if (req.query.from) where.createdAt.gte = new Date(req.query.from);
      if (req.query.to) where.createdAt.lte = new Date(req.query.to);
    }
    try {
      const [logs, total] = await Promise.all([
        prismaClient.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
        prismaClient.auditLog.count({ where }),
      ]);
      return res.json({
        data: logs,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit), hasNext: page * limit < total, hasPrev: page > 1 },
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar os registros de auditoria.', { errorCode: 'AUDIT_LOG_ERROR' });
    }
  });

  app.patch('/admin/users/:id/role', requireAdmin, async (req, res) => {
    const { role } = req.body || {};
    if (role !== 'ADMIN' && role !== 'Membro') {
      return res.status(400).json({ error: 'O perfil deve ser ADMIN ou Membro.' });
    }

    const publicFields = {
      id: true,
      nome: true,
      email: true,
      role: true,
      tokenVersion: true,
      emailVerificado: true,
      createdAt: true,
    };
    const updateRole = async (transaction) => {
      const target = await transaction.usuario.findUnique({
        where: { id: req.params.id },
        select: publicFields,
      });
      if (!target) return { error: 'USER_NOT_FOUND' };
      if (role === 'ADMIN' && !target.emailVerificado) {
        return { error: 'EMAIL_NOT_VERIFIED' };
      }
      if (target.role === 'ADMIN' && role === 'Membro') {
        const adminCount = await transaction.usuario.count({ where: { role: 'ADMIN' } });
        if (adminCount <= 1) return { error: 'LAST_ADMIN_PROTECTED' };
      }

      const user = await transaction.usuario.update({
        where: { id: target.id },
        data: { role, tokenVersion: (target.tokenVersion || 0) + 1 },
        select: publicFields,
      });
      await recordAudit(transaction, req, {
        action: 'ROLE_UPDATE',
        entity: 'Usuario',
        entityId: user.id,
        before: { role: target.role },
        after: { role },
      });
      return { user };
    };

    try {
      let result;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          result = await prismaClient.$transaction(updateRole, { isolationLevel: 'Serializable' });
          break;
        } catch (error) {
          if (error.code !== 'P2034' || attempt === 1) throw error;
        }
      }

      if (result.error === 'USER_NOT_FOUND') {
        return res.status(404).json({ error: 'O usuário não foi encontrado.' });
      }
      if (result.error === 'EMAIL_NOT_VERIFIED') {
        return res.status(400).json({
          error: 'O usuário precisa confirmar o e-mail antes de ser promovido a Administrador.',
        });
      }
      if (result.error === 'LAST_ADMIN_PROTECTED') {
        return res.status(400).json({
          error: 'Não é possível remover o último administrador do sistema.',
          code: 'LAST_ADMIN_PROTECTED',
        });
      }
      return res.json({ ...result.user, role });
    } catch (error) {
      console.error('[PATCH /admin/users/:id/role] Failed to update user role:', error);
      return sendPrismaError(res, error, 'Não foi possível atualizar o perfil do usuário.', {
        notFoundMessage: 'O usuário não foi encontrado.',
        conflictMessage: 'O perfil mudou durante a operação. Atualize a lista e tente novamente.',
        conflictCode: 'ROLE_UPDATE_CONFLICT',
      });
    }
  });

  app.get('/notifications/summary', async (_req, res) => {
    try {
      const result = { triagesOpen: 0, coursesPending: 0, jobsPending: 0, scalesNext7Days: 0 };
      if (_req.user.role === 'ADMIN') {
        const [triagesOpen, coursesPending, jobsPending] = await Promise.all([
          prismaClient.triagemSocial.count({ where: { statusEncaminhamento: { in: ['Pendente', 'Em Atendimento', 'Aguardando retorno'] } } }),
          prismaClient.cursoLocal.count({ where: { moderationStatus: 'Pendente' } }),
          prismaClient.vagaEmprego.count({ where: { moderationStatus: 'Pendente' } }),
        ]);
        result.triagesOpen = triagesOpen;
        result.coursesPending = coursesPending;
        result.jobsPending = jobsPending;
      }
      const now = new Date();
      const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const member = prismaClient.member.findFirst
        ? await prismaClient.member.findFirst({ where: { email: _req.user.email } })
        : null;
      if (member) {
        result.scalesNext7Days = await prismaClient.scale.count({
          where: { memberId: member.id, date: { gte: now, lte: nextWeek } },
        });

      }
      return res.json(result);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar notificações.', { errorCode: 'NOTIFICATIONS_ERROR' });
    }
  });

  app.get('/me/enrollments', async (req, res) => {
    try {
      const [courses, events] = await Promise.all([
        prismaClient.courseEnrollment.findMany({
          where: { userId: req.user.id },
          select: { id: true, courseId: true, status: true },
          orderBy: { createdAt: 'desc' },
        }),
        prismaClient.eventEnrollment.findMany({
          where: { userId: req.user.id },
          select: { id: true, eventId: true, status: true },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      return res.json({ courses, events });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar suas inscrições.');
    }
  });

  app.get('/dashboard/summary', requirePermission('dashboard:read'), async (req, res) => {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const isAdmin = req.user?.role === 'ADMIN';

    try {
      const [
        membrosAtivos,
        eventosMes,
        triagensPendentes,
        escalasFuturas,
        proximosEventos,
        atividadesRecentes,
      ] = await Promise.all([
        isAdmin ? prismaClient.member.count({ where: { status: 'Ativo' } }) : Promise.resolve(null),
        prismaClient.event.count({ where: { date: { gte: monthStart, lt: nextMonthStart } } }),
        prismaClient.triagemSocial.count({ where: { statusEncaminhamento: 'Pendente' } }),
        prismaClient.scale.findMany({
          where: { date: { gte: now } },
          select: { volunteer: true },
          distinct: ['volunteer'],
        }),
        prismaClient.event.findMany({
          where: { date: { gte: now } },
          orderBy: { date: 'asc' },
          take: 3,
        }),
        prismaClient.activity.findMany({
          orderBy: { createdAt: 'desc' },
          take: 4,
        }),
      ]);

      return res.json({
        metricas: {
          membrosAtivos,
          eventosMes,
          triagensPendentes,
          voluntariosEscalados: escalasFuturas.length,
        },
        proximosEventos,
        atividadesRecentes,
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar o resumo do dashboard.');
    }
  });

  app.get('/events', requirePermission('events:read'), async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const where = {};
    if (req.query.search) where.title = { contains: req.query.search, mode: 'insensitive' };
    if (req.query.from || req.query.to) {
      where.date = {};
      if (req.query.from) where.date.gte = new Date(req.query.from);
      if (req.query.to) where.date.lte = new Date(req.query.to);
    }
    try {
      const [events, total] = await Promise.all([
        prismaClient.event.findMany({ where, orderBy: [{ date: 'asc' }, { id: 'asc' }], skip: pagination.skip, take: pagination.limit }),
        prismaClient.event.count({ where }),
      ]);
      return res.json(paginatedResponse(events, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar os eventos.');
    }
  });

  app.post('/events', requirePermission('events:create'), async (req, res) => {
    const { title, date, location } = req.body || {};
    const eventDate = typeof date === 'string' ? new Date(date) : null;

    if (
      typeof title !== 'string'
      || !title.trim()
      || !eventDate
      || Number.isNaN(eventDate.getTime())
      || typeof location !== 'string'
      || !location.trim()
    ) {
      return res.status(400).json({
        error: 'Informe título, data válida e local para o evento.',
      });
    }

    try {
      const event = await prismaClient.event.create({
        data: {
          title: title.trim(),
          date: eventDate,
          location: location.trim(),
        },
      });

      return res.status(201).json(event);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível criar o evento.');
    }
  });

  app.post('/events/:id/enrollments', async (req, res) => {
    try {
      const event = await prismaClient.event.findUnique({ where: { id: req.params.id } });
      if (!event) return res.status(404).json({ error: 'Evento não encontrado.', code: 'NOT_FOUND' });
      const enrollment = await prismaClient.eventEnrollment.create({
        data: { eventId: event.id, userId: req.user.id },
      });
      return res.status(201).json(enrollment);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível registrar a inscrição.');
    }
  });

  app.get('/events/:id/enrollments', requireAdmin, async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const eventId = req.params.id;
    try {
      const [data, total] = await Promise.all([
        prismaClient.eventEnrollment.findMany({
          where: { eventId },
          include: { user: { select: { id: true, nome: true, email: true } } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: pagination.skip,
          take: pagination.limit,
        }),
        prismaClient.eventEnrollment.count({ where: { eventId } }),
      ]);
      return res.json(paginatedResponse(data, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar as inscrições do evento.');
    }
  });

  app.patch('/events/:id/enrollments/:enrollmentId', requireAdmin, async (req, res) => {
    const status = req.body?.status;
    const note = req.body?.note;
    if (!['Pendente', 'Confirmada', 'Rejeitada', 'Lista de espera', 'Cancelada'].includes(status)) {
      return res.status(400).json({ error: 'Status de inscrição inválido.', code: 'INVALID_ENROLLMENT_STATUS' });
    }
    if (note !== undefined && typeof note !== 'string') {
      return res.status(400).json({ error: 'A observação deve ser texto.', code: 'INVALID_ENROLLMENT_NOTE' });
    }
    try {
      const updated = await prismaClient.eventEnrollment.updateMany({
        where: { id: Number(req.params.enrollmentId), eventId: req.params.id },
        data: { status, ...(note !== undefined ? { note: note.trim() } : {}) },
      });
      if (updated.count !== 1) return res.status(404).json({ error: 'Inscrição não encontrada.', code: 'NOT_FOUND' });
      const enrollment = await prismaClient.eventEnrollment.findUnique({
        where: { id: Number(req.params.enrollmentId) },
        include: { user: { select: { id: true, nome: true, email: true } } },
      });
      await recordAudit(prismaClient, req, {
        action: 'EVENT_ENROLLMENT_UPDATE',
        entity: 'EventEnrollment',
        entityId: req.params.enrollmentId,
        after: { eventId: req.params.id, status },
      });
      return res.json(enrollment);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível atualizar a inscrição do evento.');
    }
  });

  app.delete('/events/:id/enrollments/:enrollmentId', async (req, res) => {
    try {
      const enrollment = await prismaClient.eventEnrollment.findUnique({
        where: { id: Number(req.params.enrollmentId) },
      });
      if (!enrollment || enrollment.eventId !== req.params.id) {
        return res.status(404).json({ error: 'Inscrição não encontrada.', code: 'NOT_FOUND' });
      }
      if (req.user.role !== 'ADMIN' && enrollment.userId !== req.user.id) {
        return res.status(403).json({ error: 'Você só pode cancelar a própria inscrição.', code: 'FORBIDDEN' });
      }
      await prismaClient.eventEnrollment.update({
        where: { id: enrollment.id },
        data: { status: 'Cancelada' },
      });
      return res.status(204).send();
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível cancelar a inscrição do evento.');
    }
  });

  app.get('/activities', requirePermission('activities:read'), async (_req, res) => {
    try {
      const activities = await prismaClient.activity.findMany({
        orderBy: { createdAt: 'desc' },
        take: 10,
      });

      res.json(activities);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar as atividades.');
    }
  });

  app.post('/activities', requirePermission('events:create'), async (req, res) => {
    const { description, timeAgo } = req.body || {};

    if (
      typeof description !== 'string'
      || !description.trim()
      || typeof timeAgo !== 'string'
      || !timeAgo.trim()
    ) {
      return res.status(400).json({
        error: 'Informe uma descrição e o tempo da atividade.',
      });
    }

    try {
      const activity = await prismaClient.activity.create({
        data: {
          description: description.trim(),
          timeAgo: timeAgo.trim(),
        },
      });

      return res.status(201).json(activity);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível criar a atividade.');
    }
  });

  // --- ROTAS DE MEMBROS --- //
  app.get('/members/:id', requirePermission('members:read'), async (req, res) => {
    try {
      const member = await prismaClient.member.findUnique({ where: { id: req.params.id } });
      if (!member) return res.status(404).json({ error: 'O membro não foi encontrado.', code: 'NOT_FOUND' });
      return res.json(member);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar o membro.');
    }
  });

  app.get('/members', requirePermission('members:read'), async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const where = {};
    if (req.query.status === 'Ativo' || req.query.status === 'Inativo') where.status = req.query.status;
    if (req.query.search) where.name = { contains: req.query.search, mode: 'insensitive' };
    try {
      const [members, total] = await prismaClient.member.findMany
        ? await Promise.all([
          prismaClient.member.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: pagination.skip, take: pagination.limit }),
          prismaClient.member.count({ where }),
        ])
        : [[], 0];
      return res.json(paginatedResponse(members, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar os membros.');
    } 
  });

  app.post('/members', requirePermission('members:create'), async (req, res) => {
    const { fields, invalidFields } = validateMemberPayload(req.body || {});
    if (
      invalidFields.length
      || typeof fields.name !== 'string'
      || typeof fields.email !== 'string'
    ) {
      return res.status(400).json({
        error: 'Informe campos válidos para o membro.',
        code: 'VALIDATION_ERROR',
        fields: [...new Set(invalidFields)],
      });
    }
    if (fields.role === undefined) fields.role = 'Membro';
    if (fields.status === undefined) fields.status = 'Ativo';
    try {
      const member = await prismaClient.member.create({ data: fields });
      await recordAudit(prismaClient, req, { action: 'CREATE', entity: 'Member', entityId: member.id, after: fields });
      return res.status(201).json(member);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível criar o membro.', {
        conflictMessage: 'Este e-mail já está cadastrado.',
        conflictCode: 'DUPLICATE_MEMBER_EMAIL',
      });
    }
  });

  app.put('/members/:id', requirePermission('members:update'), async (req, res) => {
    const { fields, invalidFields } = validateMemberPayload(req.body || {}, { partial: true });
    if (invalidFields.length) {
      return res.status(400).json({
        error: 'Informe campos válidos para o membro.',
        code: 'VALIDATION_ERROR',
        fields: [...new Set(invalidFields)],
      });
    }
    if (!Object.keys(fields).length) {
      return res.status(400).json({
        error: 'Informe pelo menos um campo para atualizar.',
        code: 'EMPTY_UPDATE',
      });
    }
    try {
      if (fields.status === 'Inativo') {
        const confirmed = req.body?.confirm === true;
        if (!confirmed && prismaClient.scale?.findMany) {
          const futureScales = await prismaClient.scale.findMany({
            where: { memberId: req.params.id, date: { gte: new Date() } },
            select: { id: true, ministry: true, date: true },
          });
          if (futureScales.length) {
            return res.status(409).json({
              error: 'O membro possui escalas futuras. Confirme a inativação.',
              code: 'MEMBER_HAS_FUTURE_SCALES',
              scales: futureScales,
            });
          }
        }
      }
      const member = await prismaClient.member.update({
        where: { id: req.params.id },
        data: fields,
      });
      await recordAudit(prismaClient, req, {
        action: fields.status === 'Inativo' ? 'INACTIVATE' : 'UPDATE',
        entity: 'Member',
        entityId: member.id,
        after: fields,
      });
      return res.status(200).json(member);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível atualizar o membro.');
    }
  });

  // --- ROTAS DE ESCALAS --- //
  app.get('/scales', requirePermission('scales:read'), async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const where = {};
    if (req.query.memberId) where.memberId = req.query.memberId;
    if (req.query.search) where.volunteer = { contains: req.query.search, mode: 'insensitive' };
    try {
      const [scales, total] = await Promise.all([
        prismaClient.scale.findMany({
          where,
          orderBy: [{ date: 'asc' }, { id: 'asc' }],
          skip: pagination.skip,
          take: pagination.limit,
          ...(req.user?.role === 'ADMIN' ? {} : {
            select: { id: true, ministry: true, date: true, volunteer: true },
          }),
        }),
        prismaClient.scale.count({ where }),
      ]);
      return res.json(paginatedResponse(scales, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar as escalas.');
    }
  });

  app.get('/scales/pending-migrations', requireAdmin, async (_req, res) => {
    try {
      const scales = await prismaClient.scale.findMany({
        where: { memberId: null },
        orderBy: { date: 'asc' },
      });
      return res.json(scales);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar escalas pendentes.');
    }
  });

  app.post('/scales', requirePermission('scales:create'), async (req, res) => {
    try {
      const { ministry, date, memberId, volunteer } = req.body;
      const scaleDate = typeof date === 'string' ? new Date(date) : null;
      if (typeof ministry !== 'string' || !ministry.trim() || !scaleDate || Number.isNaN(scaleDate.getTime())) {
        return res.status(400).json({ error: 'Informe ministério e data válida.', code: 'VALIDATION_ERROR', fields: ['ministry', 'date'] });
      }
      if (typeof memberId !== 'string' || !memberId.trim()) {
        return res.status(400).json({ error: 'Informe o membro da escala.', code: 'VALIDATION_ERROR', fields: ['memberId'] });
      }
      const member = await prismaClient.member.findUnique({ where: { id: memberId } });
      if (!member || (member.status || 'Ativo') !== 'Ativo') {
        return res.status(400).json({ error: 'Selecione um membro ativo existente.', code: 'INVALID_MEMBER' });
      }
      const duplicate = await prismaClient.scale.findMany({
        where: { memberId, date: scaleDate },
        take: 1,
      });
      if (duplicate.length) {
        return res.status(409).json({ error: 'Este membro já possui uma escala nesse horário.', code: 'SCALE_DUPLICATE' });
      }
      const scale = await prismaClient.scale.create({
        data: { ministry: ministry.trim(), date: scaleDate, memberId, volunteer: member.name || volunteer || 'Voluntário' },
      });
      res.status(201).json(scale);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível criar a escala.');
    }
  });

  // --- ROTAS FINANCEIRAS --- //
  app.get('/finance/summary', requirePermission('finance:read'), async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const month = req.query.month;
    let startDate;
    if (month === undefined) {
      const now = new Date();
      startDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    } else {
      const match = typeof month === 'string' && month.match(/^(\d{4})-(\d{2})$/);
      if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
        return res.status(400).json({ error: 'Informe o mês no formato YYYY-MM.' });
      }
      startDate = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
    }

    const endDate = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, 1));
    const where = { data: { gte: startDate, lt: endDate } };
    if (req.query.type === 'entrada' || req.query.type === 'saida') where.tipo = req.query.type;
    if (req.query.category) where.categoria = req.query.category;
    if (req.query.from || req.query.to) {
      where.data = {};
      if (req.query.from) where.data.gte = new Date(req.query.from);
      if (req.query.to) where.data.lte = new Date(req.query.to);
    }

    try {
      const [totalsByCategory, transactions, total] = await Promise.all([
        prismaClient.transacao.groupBy({
          by: ['tipo', 'categoria'],
          where,
          _sum: { valor: true },
        }),
        prismaClient.transacao.findMany({
          where,
          orderBy: [{ data: 'desc' }, { id: 'desc' }],
          skip: pagination.skip,
          take: pagination.limit,
        }),
        prismaClient.transacao.count({ where }),
      ]);

      const summary = totalsByCategory.reduce((result, item) => {
        const total = item._sum.valor || 0;
        if (item.tipo === 'entrada') result.income += total;
        if (item.tipo === 'saida') {
          result.expenses += total;
          if (/ação social/i.test(item.categoria)) result.socialActions += total;
        }
        return result;
      }, { income: 0, expenses: 0, socialActions: 0 });

      return res.json({
        ...summary,
        balance: summary.income - summary.expenses,
        pagination: paginatedResponse([], { page: pagination.page, limit: pagination.limit, total }).pagination,
        transactions: transactions.map((transaction) => ({
          id: transaction.id,
          title: transaction.descricao,
          category: transaction.categoria,
          date: transaction.data,
          amount: transaction.valor,
          type: transaction.tipo === 'saida' ? 'out' : 'in',
        })),
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar o resumo financeiro.');
    }
  });

  app.post('/finance/transactions', requireAdmin, async (req, res) => {
    const body = req.body || {};
    const tipo = typeof body.tipo === 'string' ? body.tipo.trim().toLowerCase() : '';
    const descricao = typeof body.descricao === 'string' ? body.descricao.trim() : '';
    const categoria = typeof body.categoria === 'string' ? body.categoria.trim() : '';
    const valor = typeof body.valor === 'number'
      ? body.valor
      : typeof body.valor === 'string' && body.valor.trim()
        ? Number(body.valor)
        : Number.NaN;
    const data = body.data === undefined
      ? new Date()
      : typeof body.data === 'string'
        ? new Date(body.data)
        : new Date(Number.NaN);

    if (
      !['entrada', 'saida'].includes(tipo)
      || !descricao
      || !categoria
      || !Number.isFinite(valor)
      || valor <= 0
      || Number.isNaN(data.getTime())
    ) {
      return res.status(400).json({
        error: 'Informe tipo (entrada ou saida), descrição, categoria, valor positivo e data válida.',
      });
    }

    try {
      const transaction = await prismaClient.$transaction(async (database) => {
        const created = await database.transacao.create({
          data: { tipo, descricao, categoria, valor, data },
        });
        await recordAudit(database, req, {
          action: 'CREATE',
          entity: 'Transacao',
          entityId: created.id,
          after: { tipo, descricao, categoria, valor, data },
        });
        return created;
      });

      return res.status(201).json({
        id: transaction.id,
        tipo: transaction.tipo,
        descricao: transaction.descricao,
        categoria: transaction.categoria,
        valor: transaction.valor,
        data: transaction.data,
        createdAt: transaction.createdAt,
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível registrar a movimentação financeira.');
    }
  });
  
  // --- TRIAGEM SOCIAL --- //
  app.get(['/social-triage', '/social-riage'], requirePermission('triage:read'), async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const where = {};
    if (req.query.status && TRIAGE_STATUSES.includes(req.query.status)) where.statusEncaminhamento = req.query.status;
    if (req.query.search) where.demandas = { contains: req.query.search, mode: 'insensitive' };
    try {
      const [cases, total] = await Promise.all([prismaClient.triagemSocial.findMany({
        where,
        include: { membro: { select: { name: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: pagination.skip,
        take: pagination.limit,
      }), prismaClient.triagemSocial.count({ where })]);
      return res.json(paginatedResponse(cases.map(toSocialCase), { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar os casos de triagem.');
    }
  });

  app.post('/social-triage', requirePermission('triage:create'), async (req, res) => {
    const body = req.body || {};
    const membroId = body.membroId ?? body.memberId;
    const demandas = typeof body.demandas === 'string' ? body.demandas.trim()
      : typeof body.demand === 'string' ? body.demand.trim() : '';
    const notas = typeof body.notas === 'string' ? body.notas.trim()
      : typeof body.notes === 'string' ? body.notes.trim() : undefined;
    const statusEncaminhamento = body.statusEncaminhamento || body.status || 'Pendente';
    const dataTriagem = parseOptionalDate(body.dataTriagem);

    if (
      typeof membroId !== 'string'
      || !membroId.trim()
      || !demandas
      || !TRIAGE_STATUSES.includes(statusEncaminhamento)
      || dataTriagem.error
    ) {
      return res.status(400).json({
        error: 'Informe um membro válido, demandas, notas válidas e um status de triagem permitido.',
      });
    }

    try {
      const member = await prismaClient.member.findUnique({ where: { id: membroId.trim() } });
      if (!member) return res.status(404).json({ error: 'O membro informado não foi encontrado.' });

      const socialCase = await prismaClient.triagemSocial.create({
        data: {
          membroId: membroId.trim(),
          demandas,
          ...(notas !== undefined ? { notas } : {}),
          statusEncaminhamento,
          ...(dataTriagem.value ? { dataTriagem: dataTriagem.value } : {}),
        },
        include: { membro: { select: { name: true } } },
      });

      return res.status(201).json(toSocialCase(socialCase));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível criar o caso de triagem.');
    }
  });

  app.patch('/social-triage/:id', requirePermission('triage:update'), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Informe um identificador de triagem válido.' });
    }

    const body = req.body || {};
    const hasStatus = body.status !== undefined || body.statusEncaminhamento !== undefined;
    const hasNotes = body.notes !== undefined || body.notas !== undefined;
    const statusEncaminhamento = body.statusEncaminhamento ?? body.status;
    const notasValue = body.notas ?? body.notes;
    if (!hasStatus && !hasNotes) {
      return res.status(400).json({ error: 'Informe o status e/ou as notas que deseja atualizar.' });
    }
    if (hasStatus && !TRIAGE_STATUSES.includes(statusEncaminhamento)) {
      return res.status(400).json({ error: 'Informe um status de triagem permitido.' });
    }
    if (hasNotes && typeof notasValue !== 'string' && notasValue !== null) {
      return res.status(400).json({ error: 'As notas devem ser texto ou null.' });
    }

    try {
      const socialCase = await prismaClient.triagemSocial.update({
        where: { id },
        data: {
          ...(hasStatus ? { statusEncaminhamento } : {}),
          ...(hasNotes ? { notas: notasValue === null ? null : notasValue.trim() } : {}),
        },
        include: { membro: { select: { name: true } } },
      });
      return res.json(toSocialCase(socialCase));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível atualizar o caso de triagem.', {
        notFoundMessage: 'O caso de triagem não foi encontrado.',
      });
    }
  });

  // --- EMPREGABILIDADE --- //
  app.get('/courses', requirePermission('courses:read'), async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const where = req.user?.role === 'ADMIN'
      ? req.query.status ? { moderationStatus: req.query.status } : { moderationStatus: 'Aprovado' }
      : { OR: [{ moderationStatus: 'Aprovado' }, { moderationStatus: 'Pendente', createdById: req.user.id }] };
    if (req.query.search) where.nome = { contains: req.query.search, mode: 'insensitive' };
    try {
      const [courses, total] = await Promise.all([
        prismaClient.cursoLocal.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: pagination.skip, take: pagination.limit }),
        prismaClient.cursoLocal.count({ where }),
      ]);
      const results = courses.map((course) => ({
        ...toCourse(course),
        canEdit: req.user?.role !== 'ADMIN' && course.createdById === req.user?.id && course.moderationStatus === 'Pendente',
      }));
      return res.json(paginatedResponse(results, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar os cursos.');
    }
  });

  app.post('/courses', requirePermission('courses:create'), async (req, res) => {
    const body = req.body || {};
    const nome = typeof body.nome === 'string' ? body.nome.trim()
      : typeof body.title === 'string' ? body.title.trim() : '';
    const descricao = typeof body.descricao === 'string' ? body.descricao.trim()
      : typeof body.description === 'string' ? body.description.trim() : '';
    const categoria = typeof body.categoria === 'string' ? body.categoria.trim()
      : typeof body.category === 'string' ? body.category.trim() : '';
    const dataInicio = parseOptionalDate(body.dataInicio ?? body.startDate);
    const dataTermino = parseOptionalDate(body.dataTermino ?? body.endDate);
    if (!nome || !descricao || dataInicio.error || dataTermino.error
      || (dataInicio.value && dataTermino.value && dataTermino.value < dataInicio.value)) {
      return res.status(400).json({ error: 'Informe nome e descrição do curso e datas válidas, com término posterior ao início.' });
    }

    try {
      const course = await prismaClient.cursoLocal.create({
        data: {
          nome,
          descricao,
          moderationStatus: req.user?.role === 'ADMIN' ? 'Aprovado' : 'Pendente',
          statusAprovacao: req.user?.role === 'ADMIN' ? 'Aprovado' : 'Pendente',
          createdById: req.user?.id,
          ...(categoria ? { categoria } : {}),
          ...(dataInicio.value ? { dataInicio: dataInicio.value } : {}),
          ...(dataTermino.value ? { dataTermino: dataTermino.value } : {}),
        },
      });
      return res.status(201).json({
        ...toCourse(course),
        canEdit: req.user?.role !== 'ADMIN',
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível cadastrar o curso.');
    }
  });

  app.put('/courses/:id', async (req, res) => {
    try {
      const course = await prismaClient.cursoLocal.findUnique({ where: { id: Number(req.params.id) } });
      if (!course) return res.status(404).json({ error: 'Curso não encontrado.', code: 'NOT_FOUND' });
      if (req.user.role !== 'ADMIN' && (course.createdById !== req.user.id || course.moderationStatus !== 'Pendente')) {
        return res.status(403).json({ error: 'Só o autor pode editar a própria proposta pendente.', code: 'FORBIDDEN' });
      }
      const body = req.body || {};
      const hasStartDate = Object.prototype.hasOwnProperty.call(body, 'dataInicio');
      const hasEndDate = Object.prototype.hasOwnProperty.call(body, 'dataTermino');
      const startDate = hasStartDate ? parseOptionalDate(body.dataInicio) : { value: course.dataInicio };
      const endDate = hasEndDate ? parseOptionalDate(body.dataTermino) : { value: course.dataTermino };
      if (startDate.error || endDate.error || (startDate.value && endDate.value && endDate.value < startDate.value)) {
        return res.status(400).json({ error: 'Informe datas válidas, com término posterior ao início.' });
      }
      const updated = await prismaClient.cursoLocal.update({
        where: { id: course.id },
        data: {
          ...(typeof body.nome === 'string' ? { nome: body.nome.trim() } : {}),
          ...(typeof body.descricao === 'string' ? { descricao: body.descricao.trim() } : {}),
          ...(typeof body.categoria === 'string' ? { categoria: body.categoria.trim() } : {}),
          ...(hasStartDate ? { dataInicio: startDate.value } : {}),
          ...(hasEndDate ? { dataTermino: endDate.value } : {}),
        },
      });
      return res.json({
        ...toCourse(updated),
        canEdit: req.user?.role !== 'ADMIN',
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível editar o curso.');
    }
  });

  app.delete('/courses/:id', async (req, res) => {
    try {
      const course = await prismaClient.cursoLocal.findUnique({ where: { id: Number(req.params.id) } });
      if (!course) return res.status(404).json({ error: 'Curso não encontrado.', code: 'NOT_FOUND' });
      if (req.user.role !== 'ADMIN' && (course.createdById !== req.user.id || course.moderationStatus !== 'Pendente')) {
        return res.status(403).json({ error: 'Só o autor pode cancelar a própria proposta pendente.', code: 'FORBIDDEN' });
      }
      await prismaClient.cursoLocal.update({ where: { id: course.id }, data: { moderationStatus: 'Rejeitado', statusAprovacao: 'Rejeitado', moderationReason: 'Cancelado pelo autor.' } });
      return res.status(204).send();
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível cancelar o curso.');
    }
  });

  app.patch('/courses/:id/moderation', requirePermission('courses:moderate'), async (req, res) => {
    const status = req.body?.status;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!['Aprovado', 'Rejeitado'].includes(status) || (status === 'Rejeitado' && !reason)) {
      return res.status(400).json({ error: 'Informe um status válido e o motivo ao rejeitar.', code: 'INVALID_MODERATION' });
    }
    try {
      const course = await prismaClient.cursoLocal.update({
        where: { id: Number(req.params.id) },
        data: { moderationStatus: status, statusAprovacao: status, moderatedById: req.user.id, moderatedAt: new Date(), moderationReason: status === 'Rejeitado' ? reason : null },
      });
      await recordAudit(prismaClient, req, { action: 'MODERATE', entity: 'CursoLocal', entityId: course.id, after: { moderationStatus: status, moderationReason: reason } });
      return res.json(toCourse(course));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível moderar o curso.');
    }
  });

  app.get('/jobs', requirePermission('jobs:read'), async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const where = req.user?.role === 'ADMIN'
      ? req.query.status ? { moderationStatus: req.query.status } : { moderationStatus: 'Aprovado' }
      : { OR: [{ moderationStatus: 'Aprovado' }, { moderationStatus: 'Pendente', createdById: req.user.id }] };
    if (req.query.search) where.titulo = { contains: req.query.search, mode: 'insensitive' };
    try {
      const [jobs, total] = await Promise.all([
        prismaClient.vagaEmprego.findMany({ where, orderBy: [{ dataPublicacao: 'desc' }, { id: 'desc' }], skip: pagination.skip, take: pagination.limit }),
        prismaClient.vagaEmprego.count({ where }),
      ]);
      const results = jobs.map((job) => ({
        ...toJob(job),
        canEdit: req.user?.role !== 'ADMIN' && job.createdById === req.user?.id && job.moderationStatus === 'Pendente',
      }));
      return res.json(paginatedResponse(results, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar as vagas.');
    }
  });

  app.post('/jobs', requirePermission('jobs:create'), async (req, res) => {
    const body = req.body || {};
    const titulo = typeof body.titulo === 'string' ? body.titulo.trim()
      : typeof body.title === 'string' ? body.title.trim() : '';
    const descricao = typeof body.descricao === 'string' ? body.descricao.trim()
      : typeof body.description === 'string' ? body.description.trim() : '';
    const requisitos = typeof body.requisitos === 'string' ? body.requisitos.trim()
      : typeof body.requirements === 'string' ? body.requirements.trim() : '';
    const empresa = typeof body.empresa === 'string' ? body.empresa.trim()
      : typeof body.company === 'string' ? body.company.trim() : '';
    if (!titulo || !descricao || !requisitos) {
      return res.status(400).json({ error: 'Informe título, descrição e requisitos para cadastrar a vaga.' });
    }

    try {
      const job = await prismaClient.vagaEmprego.create({
        data: {
          titulo,
          descricao,
          requisitos,
          moderationStatus: req.user?.role === 'ADMIN' ? 'Aprovado' : 'Pendente',
          statusAprovacao: req.user?.role === 'ADMIN' ? 'Aprovado' : 'Pendente',
          createdById: req.user?.id,
          ...(empresa ? { empresa } : {}),
        },
      });
      return res.status(201).json({
        ...toJob(job),
        canEdit: req.user?.role !== 'ADMIN',
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível cadastrar a vaga.');
    }
  });

  app.put('/jobs/:id', async (req, res) => {
    try {
      const job = await prismaClient.vagaEmprego.findUnique({ where: { id: Number(req.params.id) } });
      if (!job) return res.status(404).json({ error: 'Vaga não encontrada.', code: 'NOT_FOUND' });
      if (req.user.role !== 'ADMIN' && (job.createdById !== req.user.id || job.moderationStatus !== 'Pendente')) {
        return res.status(403).json({ error: 'Só o autor pode editar a própria proposta pendente.', code: 'FORBIDDEN' });
      }
      const updated = await prismaClient.vagaEmprego.update({
        where: { id: job.id },
        data: {
          ...(typeof req.body?.titulo === 'string' ? { titulo: req.body.titulo.trim() } : {}),
          ...(typeof req.body?.descricao === 'string' ? { descricao: req.body.descricao.trim() } : {}),
          ...(typeof req.body?.requisitos === 'string' ? { requisitos: req.body.requisitos.trim() } : {}),
          ...(typeof req.body?.empresa === 'string' ? { empresa: req.body.empresa.trim() } : {}),
        },
      });
      return res.json({
        ...toJob(updated),
        canEdit: req.user?.role !== 'ADMIN',
      });
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível editar a vaga.');
    }
  });

  app.delete('/jobs/:id', async (req, res) => {
    try {
      const job = await prismaClient.vagaEmprego.findUnique({ where: { id: Number(req.params.id) } });
      if (!job) return res.status(404).json({ error: 'Vaga não encontrada.', code: 'NOT_FOUND' });
      if (req.user.role !== 'ADMIN' && (job.createdById !== req.user.id || job.moderationStatus !== 'Pendente')) {
        return res.status(403).json({ error: 'Só o autor pode cancelar a própria proposta pendente.', code: 'FORBIDDEN' });
      }
      await prismaClient.vagaEmprego.update({ where: { id: job.id }, data: { moderationStatus: 'Rejeitado', statusAprovacao: 'Rejeitado', moderationReason: 'Cancelado pelo autor.' } });
      return res.status(204).send();
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível cancelar a vaga.');
    }
  });

  app.patch('/jobs/:id/moderation', requirePermission('jobs:moderate'), async (req, res) => {
    const status = req.body?.status;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!['Aprovado', 'Rejeitado'].includes(status) || (status === 'Rejeitado' && !reason)) {
      return res.status(400).json({ error: 'Informe um status válido e o motivo ao rejeitar.', code: 'INVALID_MODERATION' });
    }
    try {
      const job = await prismaClient.vagaEmprego.update({
        where: { id: Number(req.params.id) },
        data: { moderationStatus: status, statusAprovacao: status, moderatedById: req.user.id, moderatedAt: new Date(), moderationReason: status === 'Rejeitado' ? reason : null },
      });
      await recordAudit(prismaClient, req, { action: 'MODERATE', entity: 'VagaEmprego', entityId: job.id, after: { moderationStatus: status, moderationReason: reason } });
      return res.json(toJob(job));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível moderar a vaga.');
    }
  });

  app.post('/courses/:id/enrollments', async (req, res) => {
    try {
      const course = await prismaClient.cursoLocal.findUnique({ where: { id: Number(req.params.id) } });
      if (!course || course.moderationStatus !== 'Aprovado') {
        return res.status(400).json({ error: 'Só é possível se inscrever em cursos aprovados.', code: 'COURSE_NOT_APPROVED' });
      }
      const enrollment = await prismaClient.courseEnrollment.create({
        data: { courseId: course.id, userId: req.user.id },
      });
      return res.status(201).json(enrollment);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível registrar a inscrição.', {
        conflictMessage: 'Esta inscrição já existe.',
        conflictCode: 'ENROLLMENT_DUPLICATE',
      });
    }
  });

  app.post('/jobs/:id/applications', async (req, res) => {
    try {
      const job = await prismaClient.vagaEmprego.findUnique({ where: { id: Number(req.params.id) } });
      if (!job || job.moderationStatus !== 'Aprovado') {
        return res.status(400).json({ error: 'Só é possível se candidatar em vagas aprovadas.', code: 'JOB_NOT_APPROVED' });
      }
      const application = await prismaClient.vacancyApplication.create({
        data: { jobId: job.id, userId: req.user.id },
      });
      return res.status(201).json(application);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível registrar a candidatura.', {
        conflictMessage: 'Esta candidatura já existe.',
        conflictCode: 'APPLICATION_DUPLICATE',
      });
    }
  });

  app.get('/courses/:id/enrollments', requireAdmin, async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    try {
      const [data, total] = await Promise.all([
        prismaClient.courseEnrollment.findMany({
          where: { courseId: Number(req.params.id) },
          include: { user: { select: { id: true, nome: true, email: true } } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: pagination.skip,
          take: pagination.limit,
        }),
        prismaClient.courseEnrollment.count({ where: { courseId: Number(req.params.id) } }),
      ]);
      return res.json(paginatedResponse(data, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar inscrições.');
    }
  });

  app.patch('/courses/:id/enrollments/:enrollmentId', requireAdmin, async (req, res) => {
    const allowed = ['Pendente', 'Confirmada', 'Rejeitada', 'Lista de espera', 'Cancelada'];
    if (!allowed.includes(req.body?.status)) return res.status(400).json({ error: 'Status de inscrição inválido.', code: 'INVALID_ENROLLMENT_STATUS' });
    if (req.body?.note !== undefined && typeof req.body.note !== 'string') return res.status(400).json({ error: 'A observação deve ser texto.', code: 'INVALID_ENROLLMENT_NOTE' });
    try {
      const updated = await prismaClient.courseEnrollment.updateMany({
        where: { id: Number(req.params.enrollmentId), courseId: Number(req.params.id) },
        data: { status: req.body.status, ...(typeof req.body.note === 'string' ? { note: req.body.note } : {}) },
      });
      if (updated.count !== 1) return res.status(404).json({ error: 'Inscrição não encontrada.', code: 'NOT_FOUND' });
      const enrollment = await prismaClient.courseEnrollment.findUnique({
        where: { id: Number(req.params.enrollmentId) },
        include: { user: { select: { id: true, nome: true, email: true } } },
      });
      await recordAudit(prismaClient, req, {
        action: 'COURSE_ENROLLMENT_UPDATE',
        entity: 'CourseEnrollment',
        entityId: req.params.enrollmentId,
        after: { courseId: Number(req.params.id), status: req.body.status },
      });
      return res.json(enrollment);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível atualizar a inscrição.');
    }
  });

  app.delete('/courses/:id/enrollments/:enrollmentId', async (req, res) => {
    try {
      const enrollment = await prismaClient.courseEnrollment.findUnique({ where: { id: Number(req.params.enrollmentId) } });
      if (!enrollment || enrollment.courseId !== Number(req.params.id)) return res.status(404).json({ error: 'Inscrição não encontrada.', code: 'NOT_FOUND' });
      if (req.user.role !== 'ADMIN' && enrollment.userId !== req.user.id) {
        return res.status(403).json({ error: 'Você só pode cancelar a própria inscrição.', code: 'FORBIDDEN' });
      }
      await prismaClient.courseEnrollment.update({ where: { id: enrollment.id }, data: { status: 'Cancelada' } });
      return res.status(204).send();
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível cancelar a inscrição.');
    }
  });

  app.get('/jobs/:id/applications', requireAdmin, async (req, res) => {
    const pagination = parsePagination(req.query);
    if (pagination.error) return res.status(400).json({ error: pagination.error, code: pagination.code });
    const jobId = Number(req.params.id);
    try {
      const [data, total] = await Promise.all([
        prismaClient.vacancyApplication.findMany({
          where: { jobId },
          include: { user: { select: { id: true, nome: true, email: true } } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: pagination.skip,
          take: pagination.limit,
        }),
        prismaClient.vacancyApplication.count({ where: { jobId } }),
      ]);
      return res.json(paginatedResponse(data, { page: pagination.page, limit: pagination.limit, total }));
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível buscar as candidaturas.');
    }
  });

  app.patch('/jobs/:id/applications/:applicationId', requireAdmin, async (req, res) => {
    const status = req.body?.status;
    const note = req.body?.note;
    if (!['Pendente', 'Confirmada', 'Rejeitada', 'Lista de espera', 'Cancelada'].includes(status)) {
      return res.status(400).json({ error: 'Status de candidatura inválido.', code: 'INVALID_APPLICATION_STATUS' });
    }
    if (note !== undefined && typeof note !== 'string') {
      return res.status(400).json({ error: 'A observação deve ser texto.', code: 'INVALID_APPLICATION_NOTE' });
    }
    try {
      const updated = await prismaClient.vacancyApplication.updateMany({
        where: { id: Number(req.params.applicationId), jobId: Number(req.params.id) },
        data: { status, ...(note !== undefined ? { note: note.trim() } : {}) },
      });
      if (updated.count !== 1) return res.status(404).json({ error: 'Candidatura não encontrada.', code: 'NOT_FOUND' });
      const application = await prismaClient.vacancyApplication.findUnique({
        where: { id: Number(req.params.applicationId) },
        include: { user: { select: { id: true, nome: true, email: true } } },
      });
      await recordAudit(prismaClient, req, {
        action: 'JOB_APPLICATION_UPDATE',
        entity: 'VacancyApplication',
        entityId: req.params.applicationId,
        after: { jobId: Number(req.params.id), status },
      });
      return res.json(application);
    } catch (error) {
      return sendPrismaError(res, error, 'Não foi possível atualizar a candidatura.');
    }
  });

  app.use((req, res) => {
    res.status(404).json({ error: `Rota não encontrada: ${req.method} ${req.path}` });
  });

  app.use((error, _req, res, _next) => {
    if (error.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'O corpo da requisição não contém JSON válido.' });
    }

    if (error.type === 'entity.too.large') {
      return res.status(413).json({ error: 'O corpo da requisição excede o limite permitido.' });
    }

    console.error('[HTTP] Unhandled request error:', error);
    return res.status(500).json({ error: 'Ocorreu um erro interno no servidor.' });
  });

  return app;
}





module.exports = { createApp, PUBLIC_ROUTES, DECLARED_PROTECTED_ROUTES, PERMISSIONS, TRIAGE_STATUSES };
