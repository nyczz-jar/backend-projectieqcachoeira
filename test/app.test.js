const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const { createApp, PUBLIC_ROUTES, DECLARED_PROTECTED_ROUTES } = require('../src/app');
const { sendVerificationEmail } = require('../src/services/emailService');
const { hashPassword, verifyPassword } = require('../src/utils/passwordHash');
const { createAccessToken } = require('../src/utils/accessToken');
const { promoteFirstAdmin, runCli } = require('../scripts/promote-admin');

process.env.JWT_SECRET = 'test-secret-with-at-least-thirty-two-bytes';
const testSessionToken = createAccessToken('authenticated-test-user');
const adminSessionToken = createAccessToken('authenticated-admin-user');
const memberSessionToken = createAccessToken('authenticated-member-user');

function fetchWithToken(token, url, options = {}) {
  return globalThis.fetch(url, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      ...options.headers,
    },
  });
}

function fetch(url, options = {}) {
  return fetchWithToken(testSessionToken, url, options);
}

function fetchAsAdmin(url, options = {}) {
  return fetchWithToken(adminSessionToken, url, options);
}

function fetchAsMember(url, options = {}) {
  return fetchWithToken(memberSessionToken, url, options);
}

const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function createTestMediaStorage() {
  return {
    uploadImage: async (_buffer, mimeType) => ({
      imageUrl: 'https://cdn.example.com/uploaded-image.png',
      storageKey: 'test-media-image',
      mimeType,
    }),
    deleteImage: async () => {},
    fetchImage: async (imageUrl, expectedMimeType) => {
      const mimeType = expectedMimeType || (imageUrl.endsWith('.png') ? 'image/png' : 'image/jpeg');
      return { buffer: mimeType === 'image/png' ? validPng : validJpeg, mimeType };
    },
  };
}

function zipEntryNames(buffer) {
  const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const endOffset = buffer.lastIndexOf(endSignature);
  assert.notEqual(endOffset, -1, 'ZIP end-of-central-directory record exists');
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  let offset = buffer.readUInt32LE(endOffset + 16);
  const names = [];
  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, 'ZIP central directory entry exists');
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    names.push(buffer.toString('utf8', offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

async function closeTestServer(testServer) {
  const closed = new Promise((resolve, reject) => {
    testServer.close((error) => error ? reject(error) : resolve());
  });
  if (typeof testServer.closeAllConnections === 'function') testServer.closeAllConnections();
  await closed;
}

let server;
let baseUrl;
let failDatabaseRequests = false;
let failEmailSend = false;
let usuarioRecord = null;
let adminUsers = [];
const calls = [];
const verificationEmails = [];
const refreshTokenRecords = [];
const auditRecords = [];
const eventEnrollmentRecords = [];
const courseEnrollmentRecords = [];
const vacancyApplicationRecords = [];
const cultoMediaRecords = [];
let nextRefreshTokenId = 1;
let nextCultoMediaId = 1;
const emailService = {
  sendVerificationEmail: async (message) => {
    if (failEmailSend) throw new Error('Brevo API unavailable');
    verificationEmails.push(message);
    return { sent: true };
  },
};
const financialTransaction = {
  id: 1,
  tipo: 'entrada',
  descricao: 'Oferta de domingo',
  categoria: 'Contribuições',
  valor: 2450,
  data: new Date('2026-10-26T18:00:00.000Z'),
  createdAt: new Date('2026-10-26T18:00:00.000Z'),
};
const memberRecord = { id: 'member-uuid-1', name: 'Ana Oliveira', email: 'ana@example.com', role: 'Voluntário' };
const socialCaseRecord = {
  id: 1,
  membroId: memberRecord.id,
  membro: { name: memberRecord.name },
  dataTriagem: new Date('2026-11-12T10:00:00.000Z'),
  demandas: 'Apoio alimentar',
  notas: null,
  statusEncaminhamento: 'Pendente',
  createdAt: new Date('2026-11-12T10:00:00.000Z'),
  updatedAt: new Date('2026-11-12T10:00:00.000Z'),
};
const courseRecord = {
  id: 1,
  nome: 'Informática básica',
  categoria: 'Tecnologia',
  descricao: 'Curso para iniciantes',
  dataInicio: new Date('2026-12-01T00:00:00.000Z'),
  dataTermino: new Date('2026-12-15T00:00:00.000Z'),
  statusAprovacao: 'Pendente',
  createdAt: new Date('2026-11-12T10:00:00.000Z'),
  updatedAt: new Date('2026-11-12T10:00:00.000Z'),
};
const jobRecord = {
  id: 1,
  titulo: 'Auxiliar administrativo',
  empresa: 'Empresa local',
  descricao: 'Atuação presencial.',
  requisitos: 'Ensino médio completo.',
  dataPublicacao: new Date('2026-11-12T10:00:00.000Z'),
  statusAprovacao: 'Pendente',
  createdAt: new Date('2026-11-12T10:00:00.000Z'),
  updatedAt: new Date('2026-11-12T10:00:00.000Z'),
};

const prisma = {
  event: {
    count: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['event.count', args]);
      return 2;
    },
    findMany: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['event.findMany', args]);
      return [{ id: 'event-1', title: 'Culto', date: new Date(Date.now() + 86400000), location: 'Templo' }];
    },
    findUnique: async ({ where }) => (where.id === 'event-1' ? { id: 'event-1', title: 'Culto', date: new Date(Date.now() + 86400000), location: 'Templo' } : null),
    create: async ({ data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['event.create', data]);
      return { id: 'event-2', ...data };
    },
  },
  activity: {
    findMany: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['activity.findMany', args]);
      return [{ id: 'activity-1', description: 'Novo membro', timeAgo: 'agora' }];
    },
    create: async ({ data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['activity.create', data]);
      return { id: 'activity-2', ...data };
    },
  },
  transacao: {
    count: async (args) => 1,
    groupBy: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['transacao.groupBy', args]);
      return [
        { tipo: 'entrada', categoria: 'Contribuições', _sum: { valor: 6570 } },
        { tipo: 'saida', categoria: 'Ação Social', _sum: { valor: 680 } },
        { tipo: 'saida', categoria: 'Manutenção', _sum: { valor: 215 } },
      ];
    },
    findMany: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['transacao.findMany', args]);
      return [financialTransaction];
    },
    create: async ({ data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['transacao.create', data]);
      return { id: 2, ...data, createdAt: new Date('2026-10-27T12:00:00.000Z') };
    },
  },
  cultoMedia: {
    findMany: async ({ where = {}, orderBy, select } = {}) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['cultoMedia.findMany', { where, orderBy, select }]);
      const records = cultoMediaRecords.filter((item) => {
        if (where.ativo !== undefined && item.ativo !== where.ativo) return false;
        if (where.OR && !where.OR.some((condition) => (
          condition.dataExpiracao === null
            ? item.dataExpiracao === null
            : condition.dataExpiracao?.gte && item.dataExpiracao >= condition.dataExpiracao.gte
        ))) return false;
        return true;
      }).sort((first, second) => first.ordem - second.ordem || new Date(first.createdAt) - new Date(second.createdAt));
      return select ? records.map((item) => Object.fromEntries(Object.keys(select).map((key) => [key, item[key]]))) : records.map((item) => ({ ...item }));
    },
    create: async ({ data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      const item = {
        id: `culto-media-${nextCultoMediaId++}`,
        ordem: 0,
        ativo: true,
        descricao: null,
        dataExpiracao: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      };
      cultoMediaRecords.push(item);
      return { ...item };
    },
    findUnique: async ({ where }) => {
      const item = cultoMediaRecords.find((record) => record.id === where.id);
      return item ? { ...item } : null;
    },
    update: async ({ where, data }) => {
      const item = cultoMediaRecords.find((record) => record.id === where.id);
      if (!item) {
        const error = new Error('Record not found');
        error.code = 'P2025';
        throw error;
      }
      Object.assign(item, data, { updatedAt: new Date() });
      return { ...item };
    },
    delete: async ({ where }) => {
      const index = cultoMediaRecords.findIndex((record) => record.id === where.id);
      if (index < 0) {
        const error = new Error('Record not found');
        error.code = 'P2025';
        throw error;
      }
      return cultoMediaRecords.splice(index, 1)[0];
    },
  },
  auditLog: {
    create: async ({ data }) => {
      auditRecords.push(data);
      return { id: `audit-${auditRecords.length}`, ...data };
    },
  },
  refreshToken: {
    create: async ({ data }) => {
      const record = { id: `refresh-${nextRefreshTokenId++}`, ...data, revokedAt: null, usedAt: null };
      refreshTokenRecords.push(record);
      return record;
    },
    findUnique: async ({ where }) => refreshTokenRecords.find((record) => record.tokenHash === where.tokenHash) || null,
    updateMany: async ({ where, data }) => {
      const matches = refreshTokenRecords.filter((record) => Object.entries(where).every(([key, expected]) => {
        if (key === 'expiresAt' && expected?.gt) return record.expiresAt > expected.gt;
        return record[key] === expected;
      }));
      matches.forEach((record) => Object.assign(record, data));
      return { count: matches.length };
    },
  },
  member: {
    count: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['member.count', args]);
      return 8;
    },
    create: async ({ data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['member.create', data]);
      return { id: 'new-member-uuid', ...data };
    },
    findMany: async () => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      return [memberRecord];
    },
    update: async ({ where, data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      if (where.id !== memberRecord.id) {
        const error = new Error('Record not found');
        error.code = 'P2025';
        throw error;
      }
      if (data.email && data.email !== memberRecord.email) {
        const duplicate = adminUsers.find((user) => user.email === data.email);
        if (duplicate) {
          const error = new Error('Unique constraint failed');
          error.code = 'P2002';
          throw error;
        }
      }
      Object.assign(memberRecord, data);
      if (data.name && socialCaseRecord.membro) {
        socialCaseRecord.membro.name = data.name;
      }
      return { ...memberRecord };
    },
    findUnique: async ({ where }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['member.findUnique', where]);
      return where.id === memberRecord.id ? memberRecord : null;
    },
  },
  triagemSocial: {
    count: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['triagemSocial.count', args]);
      return 3;
    },
    findMany: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['triagemSocial.findMany', args]);
      return [socialCaseRecord];
    },
    create: async ({ data, include }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['triagemSocial.create', data, include]);
      return { ...socialCaseRecord, ...data, membro: { name: memberRecord.name } };
    },
    update: async ({ where, data, include }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['triagemSocial.update', where, data, include]);
      if (where.id !== socialCaseRecord.id) {
        const error = new Error('Record not found');
        error.code = 'P2025';
        throw error;
      }
      return { ...socialCaseRecord, ...data, membro: { name: memberRecord.name } };
    },
  },
  scale: {
    count: async (args) => 2,
    findMany: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['scale.findMany', args]);
      if (args?.where?.memberId === memberRecord.id) {
        return [{ id: 'future-scale-1', ministry: 'Louvor', date: new Date(Date.now() + 86400000) }];
      }
      if (args?.where?.memberId) return [];
      return [{ volunteer: 'Ana' }, { volunteer: 'Carlos' }];
    },
  },
  eventEnrollment: {
    create: async ({ data }) => {
      const record = { id: eventEnrollmentRecords.length + 1, status: 'Pendente', ...data };
      eventEnrollmentRecords.push(record);
      return record;
    },
    findMany: async ({ where }) => eventEnrollmentRecords
      .filter((record) => where.userId ? record.userId === where.userId : record.eventId === where.eventId)
      .map((record) => where.userId
        ? { id: record.id, eventId: record.eventId, status: record.status }
        : { ...record, user: { id: record.userId, nome: 'Usuário Teste', email: 'user@example.com' } }),
    count: async ({ where }) => eventEnrollmentRecords.filter((record) => record.eventId === where.eventId).length,
    findUnique: async ({ where, include }) => {
      const record = eventEnrollmentRecords.find((item) => item.id === where.id);
      if (!record) return null;
      return include ? { ...record, user: { id: record.userId, nome: 'Usuário Teste', email: 'user@example.com' } } : record;
    },
    updateMany: async ({ where, data }) => {
      const matches = eventEnrollmentRecords.filter((record) => record.id === where.id && record.eventId === where.eventId);
      matches.forEach((record) => Object.assign(record, data));
      return { count: matches.length };
    },
    update: async ({ where, data }) => {
      const record = eventEnrollmentRecords.find((item) => item.id === where.id);
      Object.assign(record, data);
      return record;
    },
  },
  courseEnrollment: {
    create: async ({ data }) => {
      const record = { id: courseEnrollmentRecords.length + 1, status: 'Pendente', ...data };
      courseEnrollmentRecords.push(record);
      return record;
    },
    findMany: async ({ where }) => courseEnrollmentRecords
      .filter((record) => where.userId ? record.userId === where.userId : record.courseId === where.courseId)
      .map((record) => where.userId
        ? { id: record.id, courseId: record.courseId, status: record.status }
        : { ...record, user: { id: record.userId, nome: 'Usuário Teste', email: 'user@example.com' } }),
    count: async ({ where }) => courseEnrollmentRecords.filter((record) => record.courseId === where.courseId).length,
    findUnique: async ({ where, include }) => {
      const record = courseEnrollmentRecords.find((item) => item.id === where.id);
      if (!record) return null;
      return include ? { ...record, user: { id: record.userId, nome: 'Usuário Teste', email: 'user@example.com' } } : record;
    },
    updateMany: async ({ where, data }) => {
      const matches = courseEnrollmentRecords.filter((record) => record.id === where.id && record.courseId === where.courseId);
      matches.forEach((record) => Object.assign(record, data));
      return { count: matches.length };
    },
    update: async ({ where, data }) => {
      const record = courseEnrollmentRecords.find((item) => item.id === where.id);
      Object.assign(record, data);
      return record;
    },
  },
  vacancyApplication: {
    create: async ({ data }) => {
      const record = { id: vacancyApplicationRecords.length + 1, status: 'Pendente', ...data };
      vacancyApplicationRecords.push(record);
      return record;
    },
    findMany: async ({ where }) => vacancyApplicationRecords
      .filter((record) => record.jobId === where.jobId)
      .map((record) => ({ ...record, user: { id: record.userId, nome: 'Usuário Teste', email: 'user@example.com' } })),
    count: async ({ where }) => vacancyApplicationRecords.filter((record) => record.jobId === where.jobId).length,
    findUnique: async ({ where, include }) => {
      const record = vacancyApplicationRecords.find((item) => item.id === where.id);
      if (!record) return null;
      return include ? { ...record, user: { id: record.userId, nome: 'Usuário Teste', email: 'user@example.com' } } : record;
    },
    updateMany: async ({ where, data }) => {
      const matches = vacancyApplicationRecords.filter((record) => record.id === where.id && record.jobId === where.jobId);
      matches.forEach((record) => Object.assign(record, data));
      return { count: matches.length };
    },
  },
  cursoLocal: {
    count: async (args) => 1,
    findMany: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['cursoLocal.findMany', args]);
      return args.where.OR
        ? [{ ...courseRecord, moderationStatus: 'Pendente', createdById: 'authenticated-member-user' }]
        : [courseRecord];
    },
    create: async ({ data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['cursoLocal.create', data]);
      return { ...courseRecord, ...data, statusAprovacao: data.statusAprovacao || 'Pendente' };
    },
    findUnique: async ({ where }) => {
      if (where.id === 2) return { ...courseRecord, id: 2, moderationStatus: 'Pendente', statusAprovacao: 'Pendente', createdById: 'authenticated-member-user' };
      return where.id === 1 ? { ...courseRecord, id: 1, moderationStatus: 'Aprovado', statusAprovacao: 'Aprovado' } : null;
    },
    update: async ({ where, data }) => {
      calls.push(['cursoLocal.update', { where, data }]);
      return { ...courseRecord, id: where.id, ...data, statusAprovacao: data.statusAprovacao || 'Pendente' };
    },
  },
  vagaEmprego: {
    count: async (args) => 1,
    findMany: async (args) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['vagaEmprego.findMany', args]);
      return args.where.OR
        ? [{ ...jobRecord, moderationStatus: 'Pendente', createdById: 'authenticated-member-user' }]
        : [jobRecord];
    },
    create: async ({ data }) => {
      if (failDatabaseRequests) throw new Error('Database unavailable');
      calls.push(['vagaEmprego.create', data]);
      return { ...jobRecord, ...data };
    },
    findUnique: async ({ where }) => {
      if (where.id === 2) return { ...jobRecord, id: 2, moderationStatus: 'Pendente', statusAprovacao: 'Pendente', createdById: 'authenticated-member-user' };
      return where.id === 1 ? { ...jobRecord, id: 1, moderationStatus: 'Aprovado', statusAprovacao: 'Aprovado' } : null;
    },
    update: async ({ where, data }) => {
      calls.push(['vagaEmprego.update', { where, data }]);
      return { ...jobRecord, id: where.id, ...data, statusAprovacao: data.statusAprovacao || 'Pendente' };
    },
  },
  usuario: {
    findUnique: async ({ where, select }) => {
      if (!select?.role) calls.push(['usuario.findUnique', where]);
      if (where.id === 'admin-two') {
        const demoted = adminUsers.find((candidate) => candidate.id === 'admin-two');
        if (demoted) {
          if (!select) return demoted;
          return Object.fromEntries(Object.keys(select).map((field) => [field, demoted[field]]));
        }
      }
      const user = adminUsers.find((candidate) => (
        (where.id && candidate.id === where.id)
        || (where.email && candidate.email === where.email)
        || (where.verificationTokenHash && candidate.verificationTokenHash === where.verificationTokenHash)
        || (where.passwordResetTokenHash && candidate.passwordResetTokenHash === where.passwordResetTokenHash)
      )) || (where.id === 'authenticated-test-user'
          ? { id: where.id, role: 'ADMIN', emailVerificado: true }
        : where.id === 'authenticated-admin-user'
          ? { id: where.id, role: 'ADMIN', emailVerificado: true }
          : where.id === 'authenticated-member-user'
            ? { id: where.id, role: 'Membro', emailVerificado: true }
            : where.id === 'admin-two'
              ? adminUsers.find((candidate) => candidate.id === 'admin-two') || null
          : usuarioRecord && (
            where.id === usuarioRecord.id
            || where.email === usuarioRecord.email
            || (where.verificationTokenHash && where.verificationTokenHash === usuarioRecord.verificationTokenHash)
            || (where.passwordResetTokenHash && where.passwordResetTokenHash === usuarioRecord.passwordResetTokenHash)
          )
            ? usuarioRecord
            : null);
      if (!user || !select) return user;
      return Object.fromEntries(Object.keys(select).map((field) => [field, user[field]]));
    },
    create: async ({ data }) => {
      calls.push(['usuario.create', data]);
      if (usuarioRecord?.email === data.email) {
        const error = new Error('Unique constraint failed');
        error.code = 'P2002';
        throw error;
      }
      usuarioRecord = {
        id: 'user-uuid-1',
        role: 'ADMIN',
        createdAt: new Date('2026-11-30T12:00:00.000Z'),
        updatedAt: new Date('2026-11-30T12:00:00.000Z'),
        ...data,
      };
      return usuarioRecord;
    },
    findMany: async ({ select, orderBy }) => {
      calls.push(['usuario.findMany', { select, orderBy }]);
      return adminUsers.map((user) => Object.fromEntries(
        Object.keys(select).map((field) => [field, user[field]]),
      ));
    },
    count: async ({ where }) => {
      calls.push(['usuario.count', where]);
      return adminUsers.filter((user) => user.role === where.role).length;
    },
    update: async ({ where, data, select }) => {
      calls.push(['usuario.update', where, data]);
      const adminUser = adminUsers.find((candidate) => candidate.id === where.id);
      if (adminUser) {
        Object.assign(adminUser, data);
        if (!select) return adminUser;
        return Object.fromEntries(Object.keys(select).map((field) => [field, adminUser[field]]));
      }
      if (!usuarioRecord || where.id !== usuarioRecord.id) {
        const error = new Error('Record not found');
        error.code = 'P2025';
        throw error;
      }
      usuarioRecord = { ...usuarioRecord, ...data, updatedAt: new Date() };
      return usuarioRecord;
    },
    updateMany: async ({ where, data }) => {
      calls.push(['usuario.updateMany', where, data]);
      const matches = usuarioRecord && Object.entries(where).every(([key, expected]) => {
        if (key === 'verificationExpiresAt' || key === 'passwordResetExpiresAt') {
          return usuarioRecord[key] > expected.gt;
        }
        return usuarioRecord[key] === expected;
      });
      if (!matches) return { count: 0 };
      usuarioRecord = { ...usuarioRecord, ...data, updatedAt: new Date() };
      return { count: 1 };
    },
  },
  $transaction: async (operation) => operation(prisma),
};

before(async () => {
  server = createApp(prisma, emailService).listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test('password hashes use a unique salt and verify passwords without storing plaintext', async () => {
  const firstHash = await hashPassword('senha-segura-1');
  const secondHash = await hashPassword('senha-segura-1');

  assert.notEqual(firstHash.passwordSalt, secondHash.passwordSalt);
  assert.notEqual(firstHash.passwordHash, secondHash.passwordHash);
  assert.equal(await verifyPassword('senha-segura-1', firstHash.passwordHash, firstHash.passwordSalt), true);
  assert.equal(await verifyPassword('outra-senha', firstHash.passwordHash, firstHash.passwordSalt), false);
  await assert.rejects(hashPassword('curta'), /pelo menos 8 caracteres/);
});

test('email service skips delivery safely in test mode without a Brevo API key', async () => {
  const previousEnvironment = {
    NODE_ENV: process.env.NODE_ENV,
    BREVO_API_KEY: process.env.BREVO_API_KEY,
  };
  const originalFetch = globalThis.fetch;
  process.env.NODE_ENV = 'test';
  delete process.env.BREVO_API_KEY;
  globalThis.fetch = async () => {
    throw new Error('fetch should not be called without a Brevo API key');
  };
  try {
    const result = await sendVerificationEmail({
      email: 'test@example.com',
      rawToken: 'a'.repeat(64),
    });
    assert.deepEqual(result, { sent: false });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('email service warns and skips delivery without a Brevo API key outside tests', async () => {
  const previousEnvironment = {
    NODE_ENV: process.env.NODE_ENV,
    BREVO_API_KEY: process.env.BREVO_API_KEY,
  };
  const originalWarn = console.warn;
  const warnings = [];
  process.env.NODE_ENV = 'development';
  delete process.env.BREVO_API_KEY;
  console.warn = (message) => warnings.push(message);
  try {
    const result = await sendVerificationEmail({
      email: 'test@example.com',
      rawToken: 'a'.repeat(64),
    });
    assert.deepEqual(result, { sent: false });
    assert.match(warnings[0], /BREVO_API_KEY/);
  } finally {
    console.warn = originalWarn;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('email service sends the Brevo API payload to the registering user', async () => {
  const previousEnvironment = {
    NODE_ENV: process.env.NODE_ENV,
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_FROM_NAME: process.env.EMAIL_FROM_NAME,
    FRONTEND_URL: process.env.FRONTEND_URL,
  };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    BREVO_API_KEY: 'test-brevo-key',
    EMAIL_FROM: 'remetente@gmail.com',
    EMAIL_FROM_NAME: 'IEQ Cachoeira',
    FRONTEND_URL: 'https://ieq.example.test/',
  });
  let requestUrl;
  let requestOptions;
  globalThis.fetch = async (url, options) => {
    requestUrl = url;
    requestOptions = options;
    return { ok: true, status: 201 };
  };

  try {
    const result = await sendVerificationEmail({
      email: 'user@example.com',
      rawToken: 'verification-token',
    });
    const payload = JSON.parse(requestOptions.body);
    const verificationUrl = 'https://ieq.example.test/?verifyToken=verification-token';

    assert.deepEqual(result, { sent: true });
    assert.equal(requestUrl, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(requestOptions.method, 'POST');
    assert.equal(requestOptions.headers['api-key'], 'test-brevo-key');
    assert.equal(requestOptions.headers['Content-Type'], 'application/json');
    assert.equal(requestOptions.headers.Accept, 'application/json');
    assert.equal(payload.sender.name, 'IEQ Cachoeira');
    assert.equal(payload.sender.email, 'remetente@gmail.com');
    assert.deepEqual(payload.to, [{ email: 'user@example.com' }]);
    assert.equal(payload.subject, 'Verifique seu e-mail — IEQ Cachoeira');
    assert.ok(payload.htmlContent.includes(`href="${verificationUrl}" style=`));
    assert.ok(payload.htmlContent.includes('>Verificar e-mail</a>'));
    assert.ok(payload.htmlContent.includes(verificationUrl));
    assert.match(payload.htmlContent, /expira em 24 horas/);
    assert.ok(requestOptions.signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('email service reports Brevo HTTP errors and propagates request timeouts', async () => {
  const previousEnvironment = {
    NODE_ENV: process.env.NODE_ENV,
    BREVO_API_KEY: process.env.BREVO_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    FRONTEND_URL: process.env.FRONTEND_URL,
  };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    BREVO_API_KEY: 'test-brevo-key',
    EMAIL_FROM: 'remetente@gmail.com',
    FRONTEND_URL: 'https://ieq.example.test',
  });
  try {
    globalThis.fetch = async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ message: 'Invalid API key' }),
    });
    await assert.rejects(
      sendVerificationEmail({ email: 'user@example.com', rawToken: 'token' }),
      /Brevo email API request failed \(401\): Invalid API key/,
    );

    let timeoutSignal;
    globalThis.fetch = async (_url, options) => {
      timeoutSignal = options.signal;
      const error = new Error('The operation was aborted');
      error.name = 'TimeoutError';
      throw error;
    };
    await assert.rejects(
      sendVerificationEmail({ email: 'user@example.com', rawToken: 'token' }),
      { name: 'TimeoutError' },
    );
    assert.ok(timeoutSignal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('POST /auth/register validates passwords, normalizes email, and excludes password hashes from responses', async () => {
  usuarioRecord = null;
  verificationEmails.length = 0;
  failEmailSend = false;
  const shortPasswordResponse = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'user@example.com', password: 'curta' }),
  });
  assert.equal(shortPasswordResponse.status, 400);

  const response = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      nome: '  Usuário Teste ',
      email: ' User@Example.com ',
      password: 'senha-segura-1',
      role: 'ADMIN',
    }),
  });
  const user = await response.json();

  assert.equal(response.status, 201);
  assert.equal(user.email, 'user@example.com');
  assert.equal(user.requiresEmailVerification, true);
  assert.equal(usuarioRecord.role, 'Membro');
  assert.match(user.message, /Enviamos um link de confirmação/);
  assert.equal(user.token, undefined);
  assert.equal(usuarioRecord.emailVerificado, false);
  assert.equal(user.passwordHash, undefined);
  assert.equal(user.passwordSalt, undefined);
  assert.notEqual(usuarioRecord.passwordHash, 'senha-segura-1');
  assert.equal(await verifyPassword('senha-segura-1', usuarioRecord.passwordHash, usuarioRecord.passwordSalt), true);
  assert.equal(verificationEmails.length, 1);
  assert.equal(verificationEmails[0].email, 'user@example.com');
  assert.match(verificationEmails[0].rawToken, /^[a-f\d]{64}$/);
  assert.equal(
    usuarioRecord.verificationTokenHash,
    createHash('sha256').update(verificationEmails[0].rawToken).digest('hex'),
  );
  const expiresIn = usuarioRecord.verificationExpiresAt.getTime() - Date.now();
  assert.ok(expiresIn > 0 && expiresIn <= 24 * 60 * 60 * 1000);
});

test('POST /auth/register returns conflict for an already registered email', async () => {
  usuarioRecord = {
    id: 'user-uuid-1',
    email: 'user@example.com',
    emailVerificado: true,
    passwordHash: '0'.repeat(64),
    passwordSalt: '0'.repeat(32),
  };
  const response = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'USER@example.com', password: 'senha-segura-1' }),
  });

  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.error, 'Este e-mail já está cadastrado.');
  assert.equal(body.code, 'EMAIL_ALREADY_REGISTERED');
});

test('POST /auth/login and GET /auth/me authenticate users with a signed token', async () => {
  auditRecords.length = 0;
  refreshTokenRecords.length = 0;
  const password = 'senha-segura-1';
  const hashedPassword = await hashPassword(password);
  usuarioRecord = {
    id: 'user-uuid-1',
    nome: 'Usuário Teste',
    email: 'user@example.com',
    role: 'ADMIN',
    emailVerificado: true,
    tokenVersion: 0,
    createdAt: new Date('2026-11-30T12:00:00.000Z'),
    ...hashedPassword,
  };

  const loginResponse = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ usuario: ' USER@example.com ', password }),
  });
  const session = await loginResponse.json();
  assert.equal(loginResponse.status, 200);
  assert.equal(session.user.email, 'user@example.com');
  assert.equal(session.user.passwordHash, undefined);
  assert.ok(session.token);
  assert.ok(session.refreshToken);
  assert.ok(auditRecords.some((entry) => entry.action === 'LOGIN' && entry.actorId === 'user-uuid-1'));

  const meResponse = await fetch(`${baseUrl}/auth/me`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  assert.equal(meResponse.status, 200);
  assert.deepEqual(await meResponse.json(), {
    id: 'user-uuid-1',
    nome: 'Usuário Teste',
    email: 'user@example.com',
    role: 'ADMIN',
  });

  const invalidResponse = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'user@example.com', password: 'senha-invalida' }),
  });
  assert.equal(invalidResponse.status, 401);
  assert.equal((await invalidResponse.json()).error, 'E-mail ou senha inválidos.');

  const noTokenResponse = await globalThis.fetch(`${baseUrl}/auth/me`);
  assert.equal(noTokenResponse.status, 401);
});

test('POST /auth/refresh rotates tokens and revokes the token family on reuse', async () => {
  auditRecords.length = 0;
  refreshTokenRecords.length = 0;
  const password = 'senha-segura-1';
  usuarioRecord = {
    id: 'refresh-user',
    nome: 'Sessão',
    email: 'refresh@example.com',
    role: 'Membro',
    emailVerificado: true,
    tokenVersion: 0,
    ...(await hashPassword(password)),
  };
  const loginResponse = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: usuarioRecord.email, password }),
  });
  const initialSession = await loginResponse.json();
  const originalRefreshToken = initialSession.refreshToken;

  const rotationResponse = await globalThis.fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: originalRefreshToken }),
  });
  const rotatedSession = await rotationResponse.json();
  assert.equal(rotationResponse.status, 200);
  assert.ok(rotatedSession.refreshToken);
  assert.notEqual(rotatedSession.refreshToken, originalRefreshToken);
  assert.ok(refreshTokenRecords.find((record) => record.tokenHash === createHash('sha256').update(originalRefreshToken).digest('hex')).usedAt);

  const reuseResponse = await globalThis.fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: originalRefreshToken }),
  });
  assert.equal(reuseResponse.status, 401);
  assert.equal((await reuseResponse.json()).code, 'REFRESH_TOKEN_REVOKED');
  assert.ok(refreshTokenRecords.every((record) => record.revokedAt));

  const revokedReplacementResponse = await globalThis.fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: rotatedSession.refreshToken }),
  });
  assert.equal(revokedReplacementResponse.status, 401);
});

test('POST /auth/reset-password rejects a reset token after its first successful use', async () => {
  const rawToken = 'single-use-reset-token';
  usuarioRecord = {
    id: 'reset-user',
    email: 'reset@example.com',
    emailVerificado: true,
    tokenVersion: 0,
    passwordResetTokenHash: createHash('sha256').update(rawToken).digest('hex'),
    passwordResetExpiresAt: new Date(Date.now() + 60_000),
    ...(await hashPassword('senha-antiga')),
  };

  const firstResponse = await globalThis.fetch(`${baseUrl}/auth/reset-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: rawToken, password: 'senha-nova-segura' }),
  });
  assert.equal(firstResponse.status, 200);
  assert.equal(usuarioRecord.passwordResetTokenHash, null);
  assert.equal(usuarioRecord.tokenVersion, 1);

  const reusedResponse = await globalThis.fetch(`${baseUrl}/auth/reset-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: rawToken, password: 'outra-senha-segura' }),
  });
  assert.equal(reusedResponse.status, 400);
  assert.equal((await reusedResponse.json()).code, 'INVALID_RESET_TOKEN');
});

test('POST /auth/login blocks unverified accounts with a resendable verification error', async () => {
  const password = 'senha-segura-1';
  const hashedPassword = await hashPassword(password);
  usuarioRecord = {
    id: 'user-unverified',
    email: 'pending@example.com',
    emailVerificado: false,
    ...hashedPassword,
  };

  const response = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'pending@example.com', password }),
  });
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.code, 'EMAIL_NOT_VERIFIED');
  assert.equal(body.email, 'pending@example.com');
  assert.equal(body.token, undefined);
});

test('POST /auth/verify-email activates an account, consumes the token, and permits login', async () => {
  usuarioRecord = null;
  verificationEmails.length = 0;
  const registerResponse = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'verify@example.com', password: 'senha-segura-1' }),
  });
  assert.equal(registerResponse.status, 201);
  const rawToken = verificationEmails[0].rawToken;
  assert.equal(usuarioRecord.role, 'Membro');
  assert.equal(usuarioRecord.emailVerificado, false);

  const blockedLoginResponse = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'verify@example.com', password: 'senha-segura-1' }),
  });
  assert.equal(blockedLoginResponse.status, 403);
  assert.equal((await blockedLoginResponse.json()).code, 'EMAIL_NOT_VERIFIED');

  const verifyResponse = await fetch(`${baseUrl}/auth/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: rawToken }),
  });
  assert.equal(verifyResponse.status, 200);
  assert.match((await verifyResponse.json()).message, /E-mail confirmado com sucesso/);
  assert.equal(usuarioRecord.emailVerificado, true);
  assert.equal(usuarioRecord.verificationTokenHash, null);
  assert.equal(usuarioRecord.verificationExpiresAt, null);

  const reusedResponse = await fetch(`${baseUrl}/auth/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: rawToken }),
  });
  assert.equal(reusedResponse.status, 400);

  const loginResponse = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'verify@example.com', password: 'senha-segura-1' }),
  });
  assert.equal(loginResponse.status, 200);
  assert.ok((await loginResponse.json()).token);
});

test('POST /auth/verify-email rejects missing, invalid, and expired tokens', async () => {
  const missingResponse = await fetch(`${baseUrl}/auth/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingResponse.status, 400);

  const rawToken = 'a'.repeat(64);
  usuarioRecord = {
    id: 'expired-user',
    email: 'expired@example.com',
    emailVerificado: false,
    verificationTokenHash: createHash('sha256').update(rawToken).digest('hex'),
    verificationExpiresAt: new Date(Date.now() - 1000),
  };
  const expiredResponse = await fetch(`${baseUrl}/auth/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: rawToken }),
  });
  assert.equal(expiredResponse.status, 410);
  assert.equal((await expiredResponse.json()).code, 'EXPIRED');

  const invalidResponse = await fetch(`${baseUrl}/auth/verify-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'b'.repeat(64) }),
  });
  assert.equal(invalidResponse.status, 400);
});

test('POST /auth/resend-verification rotates pending tokens with a neutral response', async () => {
  usuarioRecord = {
    id: 'pending-user',
    email: 'pending@example.com',
    emailVerificado: false,
    verificationTokenHash: null,
    verificationExpiresAt: null,
  };
  verificationEmails.length = 0;

  const response = await fetch(`${baseUrl}/auth/resend-verification`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: ' PENDING@example.com ' }),
  });
  const responseBody = await response.json();
  assert.equal(response.status, 200);
  assert.equal(responseBody.message, 'Se o e-mail estiver pendente de confirmação, um novo link foi enviado.');
  assert.equal(verificationEmails.length, 1);
  assert.equal(verificationEmails[0].email, 'pending@example.com');
  assert.match(verificationEmails[0].rawToken, /^[a-f\d]{64}$/);
  assert.equal(
    usuarioRecord.verificationTokenHash,
    createHash('sha256').update(verificationEmails[0].rawToken).digest('hex'),
  );

  const unknownEmailResponse = await fetch(`${baseUrl}/auth/resend-verification`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'unknown@example.com' }),
  });
  assert.equal(unknownEmailResponse.status, 200);
  assert.equal((await unknownEmailResponse.json()).message, responseBody.message);
});

test('business endpoints reject requests without a valid access token', async () => {
  const response = await globalThis.fetch(`${baseUrl}/events`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'Sessão inválida ou expirada.');
});

test('member accounts are forbidden from admin endpoints and financial writes', async () => {
  adminUsers = [];
  const listResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/admin/users`);
  assert.equal(listResponse.status, 403);
  assert.deepEqual(await listResponse.json(), {
    error: 'Acesso restrito a administradores.',
    code: 'FORBIDDEN_ADMIN_ONLY',
  });

  const roleResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/admin/users/user-2/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'ADMIN' }),
  });
  assert.equal(roleResponse.status, 403);
  assert.equal((await roleResponse.json()).code, 'FORBIDDEN_ADMIN_ONLY');

  const financeResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/finance/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      tipo: 'entrada',
      descricao: 'Oferta',
      categoria: 'Contribuições',
      valor: 10,
    }),
  });
  assert.equal(financeResponse.status, 403);
  assert.equal((await financeResponse.json()).code, 'FORBIDDEN_ADMIN_ONLY');
});

test('admin user list returns public fields only', async () => {
  adminUsers = [
    {
      id: 'authenticated-admin-user',
      nome: 'Admin',
      email: 'admin@example.com',
      role: 'ADMIN',
      emailVerificado: true,
      createdAt: new Date('2026-11-30T12:00:00.000Z'),
      passwordHash: 'secret-hash',
      passwordSalt: 'secret-salt',
      verificationTokenHash: 'secret-token-hash',
    },
    {
      id: 'user-2',
      nome: 'Membro',
      email: 'member@example.com',
      role: 'Membro',
      emailVerificado: false,
      createdAt: new Date('2026-11-29T12:00:00.000Z'),
      passwordHash: 'another-hash',
      passwordSalt: 'another-salt',
      verificationTokenHash: 'another-token-hash',
    },
  ];
  calls.length = 0;

  const response = await fetchAsAdmin(`${baseUrl}/admin/users`);
  const users = await response.json();

  assert.equal(response.status, 200);
  assert.equal(users.length, 2);
  assert.deepEqual(Object.keys(users[0]), [
    'id',
    'nome',
    'email',
    'role',
    'emailVerificado',
    'createdAt',
  ]);
  assert.doesNotMatch(JSON.stringify(users), /passwordHash|passwordSalt|verificationTokenHash|secret-hash/);
  assert.deepEqual(calls.find(([name]) => name === 'usuario.findMany')[1], {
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
});

test('admins can promote verified members but cannot promote unverified accounts', async () => {
  auditRecords.length = 0;
  adminUsers = [
    {
      id: 'authenticated-admin-user',
      nome: 'Admin',
      email: 'admin@example.com',
      role: 'ADMIN',
      emailVerificado: true,
      createdAt: new Date(),
    },
    {
      id: 'verified-member',
      nome: 'Verificado',
      email: 'verified@example.com',
      role: 'Membro',
      emailVerificado: true,
      createdAt: new Date(),
    },
    {
      id: 'unverified-member',
      nome: 'Pendente',
      email: 'pending@example.com',
      role: 'Membro',
      emailVerificado: false,
      createdAt: new Date(),
    },
  ];

  const promoteResponse = await fetchAsAdmin(`${baseUrl}/admin/users/verified-member/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'ADMIN' }),
  });
  assert.equal(promoteResponse.status, 200);
  assert.equal((await promoteResponse.json()).role, 'ADMIN');
  assert.equal(adminUsers.find((user) => user.id === 'verified-member').role, 'ADMIN');
  assert.ok(auditRecords.some((entry) => (
    entry.action === 'ROLE_UPDATE'
    && entry.entityId === 'verified-member'
    && entry.beforeJson.role === 'Membro'
    && entry.afterJson.role === 'ADMIN'
  )));

  const unverifiedResponse = await fetchAsAdmin(`${baseUrl}/admin/users/unverified-member/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'ADMIN' }),
  });
  assert.equal(unverifiedResponse.status, 400);
  assert.match((await unverifiedResponse.json()).error, /confirmar o e-mail/);
  assert.equal(adminUsers.find((user) => user.id === 'unverified-member').role, 'Membro');

  const invalidRoleResponse = await fetchAsAdmin(`${baseUrl}/admin/users/verified-member/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'Superuser' }),
  });
  assert.equal(invalidRoleResponse.status, 400);

  const missingUserResponse = await fetchAsAdmin(`${baseUrl}/admin/users/missing-user/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'Membro' }),
  });
  assert.equal(missingUserResponse.status, 404);
});

test('last administrator cannot be demoted', async () => {
  adminUsers = [{
    id: 'authenticated-admin-user',
    nome: 'Único Admin',
    email: 'admin@example.com',
    role: 'ADMIN',
    emailVerificado: true,
    createdAt: new Date(),
  }];

  const response = await fetchAsAdmin(`${baseUrl}/admin/users/authenticated-admin-user/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'Membro' }),
  });
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.code, 'LAST_ADMIN_PROTECTED');
  assert.equal(adminUsers[0].role, 'ADMIN');
});

test('administrator can be demoted when another admin remains', async () => {
  adminUsers = [
    {
      id: 'authenticated-admin-user',
      nome: 'Admin Um',
      email: 'admin@example.com',
      role: 'ADMIN',
      emailVerificado: true,
      createdAt: new Date(),
    },
    {
      id: 'admin-two',
      nome: 'Admin Dois',
      email: 'admin2@example.com',
      role: 'ADMIN',
      emailVerificado: true,
      tokenVersion: 0,
      createdAt: new Date(),
    },
  ];

  const response = await fetchAsAdmin(`${baseUrl}/admin/users/admin-two/role`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'Membro' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).role, 'Membro');
  assert.equal(adminUsers.filter((user) => user.role === 'ADMIN').length, 1);

  const demotedToken = createAccessToken('admin-two');
  const currentUserResponse = await fetchWithToken(demotedToken, `${baseUrl}/auth/me`);
  assert.equal(currentUserResponse.status, 401);
  const adminOnlyResponse = await fetchWithToken(demotedToken, `${baseUrl}/admin/users`);
  assert.equal(adminOnlyResponse.status, 401);
});

test('admin bootstrap dry-run verifies normalized email without writing to the database', async () => {
  let updateCalled = false;
  let disconnectCalled = false;
  const fakePrisma = {
    $disconnect: async () => { disconnectCalled = true; },
    $transaction: async (operation, options) => {
      assert.deepEqual(options, { isolationLevel: 'Serializable' });
      return operation({
        usuario: {
          findUnique: async ({ where }) => {
            assert.deepEqual(where, { email: 'pending@example.com' });
            return {
              id: 'pending-user',
              email: where.email,
              role: 'Membro',
              emailVerificado: false,
            };
          },
          count: async ({ where }) => {
            assert.deepEqual(where, { role: 'ADMIN' });
            return 0;
          },
          update: async () => { updateCalled = true; },
        },
      });
    },
  };

  const result = await promoteFirstAdmin('  PENDING@Example.com ', fakePrisma, { dryRun: true });
  assert.deepEqual(result, {
    status: 'would-promote',
    email: 'pending@example.com',
    emailWillBeVerified: true,
  });
  assert.equal(updateCalled, false);

  const cliOutput = [];
  const cliResult = await runCli(
    ['--dry-run', ' PENDING@Example.com '],
    fakePrisma,
    { log: (message) => cliOutput.push(message), error: (message) => cliOutput.push(message) },
  );
  assert.equal(cliResult.status, 'would-promote');
  assert.match(cliOutput.join('\n'), /seria promovido a ADMIN/);
  assert.equal(updateCalled, false);
  assert.equal(disconnectCalled, true);
});

test('GET /dashboard/summary returns current database metrics and recent records', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/dashboard/summary`);
  const summary = await response.json();
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

  assert.equal(response.status, 200);
  assert.deepEqual(summary.metricas, {
    membrosAtivos: 8,
    eventosMes: 2,
    triagensPendentes: 3,
    voluntariosEscalados: 2,
  });
  assert.equal(summary.proximosEventos[0].title, 'Culto');
  assert.equal(summary.atividadesRecentes[0].description, 'Novo membro');
  assert.deepEqual(calls.find(([name]) => name === 'member.count')[1], { where: { status: 'Ativo' } });
  assert.deepEqual(calls.find(([name]) => name === 'event.count')[1], {
    where: { date: { gte: monthStart, lt: nextMonthStart } },
  });
  assert.deepEqual(calls.find(([name]) => name === 'triagemSocial.count')[1], {
    where: { statusEncaminhamento: 'Pendente' },
  });
  const scaleQuery = calls.find(([name]) => name === 'scale.findMany')[1];
  assert.ok(scaleQuery.where.date.gte instanceof Date);
  assert.deepEqual(scaleQuery.select, { volunteer: true });
  assert.deepEqual(scaleQuery.distinct, ['volunteer']);
  const nextEventsQuery = calls.find(([name]) => name === 'event.findMany')[1];
  assert.ok(nextEventsQuery.where.date.gte instanceof Date);
  assert.deepEqual(nextEventsQuery.orderBy, { date: 'asc' });
  assert.equal(nextEventsQuery.take, 3);
  assert.deepEqual(calls.find(([name]) => name === 'activity.findMany')[1], {
    orderBy: { createdAt: 'desc' },
    take: 4,
  });
});

test('GET /dashboard/summary omits member counts for regular members', async () => {
  calls.length = 0;
  const response = await fetchAsMember(`${baseUrl}/dashboard/summary`);
  const summary = await response.json();

  assert.equal(response.status, 200);
  assert.equal(summary.metricas.membrosAtivos, null);
  assert.equal(calls.some(([name]) => name === 'member.count'), false);
  assert.equal(summary.metricas.eventosMes, 2);
  assert.equal(summary.metricas.voluntariosEscalados, 2);
});

test('member routes are admin-only while admins retain list and detail access', async () => {
  calls.length = 0;
  const memberRequests = [
    ['GET', '/members'],
    ['GET', `/members/${memberRecord.id}`],
    ['GET', '/members?search=Ana'],
    ['POST', '/members'],
    ['PUT', `/members/${memberRecord.id}`],
    ['PATCH', `/members/${memberRecord.id}`],
    ['DELETE', `/members/${memberRecord.id}`],
  ];
  for (const [method, path] of memberRequests) {
    const response = await fetchAsMember(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 403, `${method} ${path} should be forbidden to a member`);
    assert.equal((await response.json()).code, 'FORBIDDEN_ADMIN_ONLY');
  }
  assert.equal(calls.some(([name]) => name.startsWith('member.')), false);

  const listResponse = await fetchAsAdmin(`${baseUrl}/members`);
  const list = await listResponse.json();
  assert.equal(listResponse.status, 200);
  assert.equal(list.data[0].name, memberRecord.name);

  const detailResponse = await fetchAsAdmin(`${baseUrl}/members/${memberRecord.id}`);
  assert.equal(detailResponse.status, 200);
  assert.equal((await detailResponse.json()).name, memberRecord.name);
});

test('members can read scales without receiving private member fields', async () => {
  calls.length = 0;
  const response = await fetchAsMember(`${baseUrl}/scales`);
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.equal(result.data[0].volunteer, 'Ana');
  assert.equal(Object.hasOwn(result.data[0], 'memberId'), false);
  const query = calls.find(([name]) => name === 'scale.findMany')[1];
  assert.deepEqual(query.select, { id: true, ministry: true, date: true, volunteer: true });
});

test('members receive 403 for finance reads and writes', async () => {
  const financeRequests = [
    ['GET', '/finance/summary?month=2026-10'],
    ['GET', '/finance/transactions'],
    ['POST', '/finance/transactions'],
    ['PATCH', '/finance/transactions/1'],
    ['DELETE', '/finance/transactions/1'],
  ];
  for (const [method, path] of financeRequests) {
    const response = await fetchAsMember(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 403, `${method} ${path} should be forbidden to a member`);
    assert.equal((await response.json()).code, 'FORBIDDEN_ADMIN_ONLY');
  }
});

test('POST /members persists an active status by default and rejects unknown statuses', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Novo membro', email: 'novo@example.com', role: 'Membro' }),
  });
  const member = await response.json();

  assert.equal(response.status, 201);
  assert.equal(member.status, 'Ativo');
  assert.deepEqual(calls[0], ['member.create', {
    name: 'Novo membro',
    email: 'novo@example.com',
    role: 'Membro',
    status: 'Ativo',
  }]);

  const invalidResponse = await fetch(`${baseUrl}/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Outro', email: 'outro@example.com', role: 'Membro', status: 'Suspenso' }),
  });
  assert.equal(invalidResponse.status, 400);
});

test('PUT /members/:id updates partial and complete member data', async () => {
  calls.length = 0;
  auditRecords.length = 0;
  const partialResponse = await fetch(`${baseUrl}/members/${memberRecord.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'Inativo', confirm: true }),
  });
  assert.equal(partialResponse.status, 200);
  assert.equal((await partialResponse.json()).status, 'Inativo');
  assert.ok(auditRecords.some((entry) => entry.action === 'INACTIVATE' && entry.entityId === memberRecord.id));

  const completeResponse = await fetch(`${baseUrl}/members/${memberRecord.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Ana Oliveira Atualizada',
      email: 'ana.atualizada@example.com',
      phone: '(41) 99999-9999',
      birthDate: '1990-05-10',
      address: 'Rua das Flores, 10',
      lgpdAccepted: true,
      status: 'Ativo',
    }),
  });
  const complete = await completeResponse.json();
  assert.equal(completeResponse.status, 200);
  assert.equal(complete.phone, '41999999999');
  assert.equal(complete.address, 'Rua das Flores, 10');
  assert.equal(complete.lgpdAccepted, true);
  assert.equal(typeof complete.lgpdAcceptedAt, 'string');
});

test('PUT /members/:id validates members and returns stable not-found and consent errors', async () => {
  const missingResponse = await fetch(`${baseUrl}/members/missing-member`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'Inativo' }),
  });
  assert.equal(missingResponse.status, 404);

  const invalidPhone = await fetch(`${baseUrl}/members/${memberRecord.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '123' }),
  });
  assert.equal(invalidPhone.status, 400);
  assert.deepEqual((await invalidPhone.json()).fields, ['phone']);

  const noConsent = await fetch(`${baseUrl}/members/${memberRecord.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '41999999999', lgpdAccepted: false }),
  });
  assert.equal(noConsent.status, 400);
  assert.deepEqual((await noConsent.json()).fields, ['lgpdAccepted']);

  const invalidDate = await fetch(`${baseUrl}/members/${memberRecord.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ birthDate: '1899-01-01' }),
  });
  assert.equal(invalidDate.status, 400);
  assert.deepEqual((await invalidDate.json()).fields, ['birthDate']);
});

test('GET /dashboard/summary reports database failures as HTTP 500', async () => {
  const originalConsoleError = console.error;
  console.error = () => {};
  failDatabaseRequests = true;

  try {
    const response = await fetch(`${baseUrl}/dashboard/summary`);
    const body = await response.json();
    assert.equal(response.status, 500);
    assert.equal(body.error, 'Não foi possível buscar o resumo do dashboard.');
    assert.doesNotMatch(JSON.stringify(body), /Database unavailable/);
  } finally {
    failDatabaseRequests = false;
    console.error = originalConsoleError;
  }
});

after(async () => {
  await closeTestServer(server);
});

test('GET /events requests events ordered by date ascending', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/events`);

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data[0].title, 'Culto');
  assert.equal(body.pagination.total, 2);
});

test('POST /events validates input and returns the created event', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '  Culto especial ', date: '2026-11-01T18:00:00.000Z', location: ' Templo ' }),
  });
  const event = await response.json();

  assert.equal(response.status, 201);
  assert.equal(event.title, 'Culto especial');
  assert.equal(event.location, 'Templo');
  assert.equal(calls[0][0], 'event.create');
  assert.equal(calls[0][1].date.toISOString(), '2026-11-01T18:00:00.000Z');
});

test('POST /events rejects an invalid date', async () => {
  const response = await fetch(`${baseUrl}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Culto', date: 'não é uma data', location: 'Templo' }),
  });

  assert.equal(response.status, 400);
});

test('event registrations are tied to the authenticated user and can be approved or cancelled', async () => {
  eventEnrollmentRecords.length = 0;
  auditRecords.length = 0;
  const createResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/events/event-1/enrollments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: 'spoofed-user-id' }),
  });
  const created = await createResponse.json();
  assert.equal(createResponse.status, 201);
  assert.equal(created.userId, 'authenticated-member-user');
  assert.equal(created.status, 'Pendente');

  const listResponse = await fetchAsAdmin(`${baseUrl}/events/event-1/enrollments`);
  assert.equal(listResponse.status, 200);
  assert.equal((await listResponse.json()).data[0].user.email, 'user@example.com');

  const approvalResponse = await fetchAsAdmin(`${baseUrl}/events/event-1/enrollments/${created.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'Confirmada' }),
  });
  assert.equal(approvalResponse.status, 200);
  assert.equal((await approvalResponse.json()).status, 'Confirmada');
  assert.ok(auditRecords.some((entry) => entry.action === 'EVENT_ENROLLMENT_UPDATE'));

  const cancelResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/events/event-1/enrollments/${created.id}`, {
    method: 'DELETE',
  });
  assert.equal(cancelResponse.status, 204);
  assert.equal(eventEnrollmentRecords[0].status, 'Cancelada');
});

test('course enrollment ownership comes from the authenticated account and supports review statuses', async () => {
  courseEnrollmentRecords.length = 0;
  auditRecords.length = 0;
  const createResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/courses/1/enrollments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberId: 'spoofed-member-id' }),
  });
  const created = await createResponse.json();
  assert.equal(createResponse.status, 201);
  assert.equal(created.userId, 'authenticated-member-user');

  const updateResponse = await fetchAsAdmin(`${baseUrl}/courses/1/enrollments/${created.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'Rejeitada', note: 'Turma lotada' }),
  });
  assert.equal(updateResponse.status, 200);
  assert.equal((await updateResponse.json()).status, 'Rejeitada');
  assert.ok(auditRecords.some((entry) => entry.action === 'COURSE_ENROLLMENT_UPDATE'));

  const cancelResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/courses/1/enrollments/${created.id}`, {
    method: 'DELETE',
  });
  assert.equal(cancelResponse.status, 204);
  assert.equal(courseEnrollmentRecords[0].status, 'Cancelada');
});

test('GET /activities requests the ten most recent activities', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/activities`);

  assert.equal(response.status, 200);
  assert.equal((await response.json())[0].description, 'Novo membro');
  assert.deepEqual(calls[0], ['activity.findMany', { orderBy: { createdAt: 'desc' }, take: 10 }]);
});

test('POST /activities returns the created activity', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/activities`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ description: '  Novo membro cadastrado ', timeAgo: ' agora ' }),
  });
  const activity = await response.json();

  assert.equal(response.status, 201);
  assert.equal(activity.description, 'Novo membro cadastrado');
  assert.equal(activity.timeAgo, 'agora');
  assert.deepEqual(calls[0], ['activity.create', { description: 'Novo membro cadastrado', timeAgo: 'agora' }]);
});

test('GET /finance/summary consolidates a requested month and returns frontend transactions', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/finance/summary?month=2026-10`);
  const summary = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(
    { income: summary.income, expenses: summary.expenses, balance: summary.balance, socialActions: summary.socialActions },
    { income: 6570, expenses: 895, balance: 5675, socialActions: 680 },
  );
  assert.deepEqual(summary.transactions[0], {
    id: 1,
    title: 'Oferta de domingo',
    category: 'Contribuições',
    date: '2026-10-26T18:00:00.000Z',
    amount: 2450,
    type: 'in',
  });
  assert.deepEqual(calls[0][1].where, {
    data: { gte: new Date('2026-10-01T00:00:00.000Z'), lt: new Date('2026-11-01T00:00:00.000Z') },
  });
  assert.deepEqual(calls[1][1].orderBy, [{ data: 'desc' }, { id: 'desc' }]);
  assert.equal(calls[1][1].take, 20);
});

test('GET /finance/summary rejects malformed month filters', async () => {
  const response = await fetch(`${baseUrl}/finance/summary?month=2026-13`);

  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /YYYY-MM/);
});

test('POST /finance/transactions validates and persists a transaction', async () => {
  auditRecords.length = 0;
  adminUsers = [{
    id: 'authenticated-admin-user',
    role: 'ADMIN',
    emailVerificado: true,
  }];
  calls.length = 0;
  const response = await fetchAsAdmin(`${baseUrl}/finance/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      tipo: ' saida ',
      descricao: '  Cestas básicas ',
      categoria: ' Ação Social ',
      valor: 680,
      data: '2026-10-24T12:00:00.000Z',
    }),
  });
  const transaction = await response.json();

  assert.equal(response.status, 201);
  assert.equal(transaction.id, 2);
  assert.equal(transaction.tipo, 'saida');
  assert.equal(transaction.descricao, 'Cestas básicas');
  assert.equal(transaction.categoria, 'Ação Social');
  assert.equal(transaction.valor, 680);
  assert.equal(calls[0][0], 'transacao.create');
  assert.equal(calls[0][1].data.toISOString(), '2026-10-24T12:00:00.000Z');
  assert.ok(auditRecords.some((entry) => (
    entry.action === 'CREATE'
    && entry.entity === 'Transacao'
    && entry.afterJson.valor === 680
  )));
});

test('POST /finance/transactions rejects invalid fields and amounts', async () => {
  adminUsers = [{
    id: 'authenticated-admin-user',
    role: 'ADMIN',
    emailVerificado: true,
  }];
  const response = await fetchAsAdmin(`${baseUrl}/finance/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tipo: 'transferencia', descricao: 'Teste', categoria: 'Geral', valor: -10, data: 'invalid' }),
  });

  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /valor positivo/);
});

test('financial database errors return a generic HTTP 500 response', async () => {
  const originalConsoleError = console.error;
  console.error = () => {};
  failDatabaseRequests = true;

  try {
    const response = await fetch(`${baseUrl}/finance/summary?month=2026-10`);
    const body = await response.json();

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Não foi possível buscar o resumo financeiro.');
    assert.doesNotMatch(JSON.stringify(body), /Database unavailable/);
  } finally {
    failDatabaseRequests = false;
    console.error = originalConsoleError;
  }
});

test('GET /social-triage includes the member display name without exposing unrelated member data', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/social-triage`);
  const cases = await response.json();

  assert.equal(response.status, 200);
  assert.equal(cases.data[0].name, memberRecord.name);
  assert.equal(cases.data[0].demand, socialCaseRecord.demandas);
  assert.equal(cases.data[0].status, 'Pendente');
  assert.equal(cases.data[0].email, undefined);
});

test('POST /social-triage validates a member and creates a confidential case linked to it', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/social-triage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberId: memberRecord.id, demand: '  Apoio alimentar ', status: 'Pendente', confidential: true }),
  });
  const result = await response.json();

  assert.equal(response.status, 201);
  assert.equal(result.memberId, memberRecord.id);
  assert.equal(result.name, memberRecord.name);
  assert.equal(result.demand, 'Apoio alimentar');
  assert.equal(result.status, 'Pendente');
  assert.deepEqual(calls[0], ['member.findUnique', { id: memberRecord.id }]);
  assert.equal(calls[1][0], 'triagemSocial.create');
  assert.deepEqual(calls[1][1], {
    membroId: memberRecord.id,
    demandas: 'Apoio alimentar',
    statusEncaminhamento: 'Pendente',
  });
});

test('POST /social-triage rejects invalid members, demands, and statuses', async () => {
  const response = await fetch(`${baseUrl}/social-triage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberId: memberRecord.id, demand: ' ', status: 'Unknown' }),
  });

  assert.equal(response.status, 400);
});

test('PATCH /social-triage/:id updates status and private notes', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/social-triage/1`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ statusEncaminhamento: 'Em Atendimento', notas: 'Retornar na próxima semana.' }),
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.equal(result.status, 'Em Atendimento');
  assert.equal(result.notes, 'Retornar na próxima semana.');
  assert.deepEqual(calls[0][2], {
    statusEncaminhamento: 'Em Atendimento',
    notas: 'Retornar na próxima semana.',
  });
});

test('PATCH /social-triage/:id validates status and reports missing records', async () => {
  const invalidResponse = await fetch(`${baseUrl}/social-triage/1`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'Status inválido' }),
  });
  assert.equal(invalidResponse.status, 400);

  const missingResponse = await fetch(`${baseUrl}/social-triage/999`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'Concluído' }),
  });
  assert.equal(missingResponse.status, 404);
});

test('GET /courses returns API fields in the frontend format', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/courses`);
  const courses = await response.json();

  assert.equal(response.status, 200);
  assert.equal(courses.data[0].title, courseRecord.nome);
  assert.equal(courses.data[0].category, courseRecord.categoria);
  assert.equal(courses.data[0].status, 'Pendente');
  assert.match(courses.data[0].dates, /01\/12\/2026/);
  assert.equal(courses.pagination.total, 1);
});

test('authors can read, edit and cancel only their own pending course and job proposals', async () => {
  calls.length = 0;
  const courseListResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/courses`);
  const courses = await courseListResponse.json();
  assert.equal(courseListResponse.status, 200);
  assert.equal(courses.data[0].canEdit, true);
  assert.deepEqual(calls.find(([name]) => name === 'cursoLocal.findMany')[1].where, {
    OR: [
      { moderationStatus: 'Aprovado' },
      { moderationStatus: 'Pendente', createdById: 'authenticated-member-user' },
    ],
  });
  const previousAdminUsers = adminUsers;
  const otherMemberToken = createAccessToken('another-member-user');
  adminUsers = [...adminUsers, { id: 'another-member-user', role: 'Membro', emailVerificado: true }];
  try {
    const deniedCourseEdit = await fetchWithToken(otherMemberToken, `${baseUrl}/courses/2`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nome: 'Tentativa alheia' }),
    });
    assert.equal(deniedCourseEdit.status, 403);
    const deniedJobCancel = await fetchWithToken(otherMemberToken, `${baseUrl}/jobs/2`, { method: 'DELETE' });
    assert.equal(deniedJobCancel.status, 403);
  } finally {
    adminUsers = previousAdminUsers;
  }

  const courseUpdateResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/courses/2`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      nome: 'Curso atualizado',
      categoria: 'Tecnologia',
      descricao: 'Descrição atualizada',
      dataInicio: '2026-12-05',
      dataTermino: '2026-12-15',
    }),
  });
  assert.equal(courseUpdateResponse.status, 200);
  assert.equal((await courseUpdateResponse.json()).title, 'Curso atualizado');
  const courseUpdate = calls.find(([name]) => name === 'cursoLocal.update')[1];
  assert.equal(courseUpdate.data.dataInicio.toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(courseUpdate.data.dataTermino.toISOString(), '2026-12-15T00:00:00.000Z');

  const courseCancelResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/courses/2`, { method: 'DELETE' });
  assert.equal(courseCancelResponse.status, 204);
  assert.equal(calls.filter(([name]) => name === 'cursoLocal.update').at(-1)[1].data.moderationStatus, 'Rejeitado');

  calls.length = 0;
  const jobListResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/jobs`);
  const jobs = await jobListResponse.json();
  assert.equal(jobListResponse.status, 200);
  assert.equal(jobs.data[0].canEdit, true);
  assert.deepEqual(calls.find(([name]) => name === 'vagaEmprego.findMany')[1].where, {
    OR: [
      { moderationStatus: 'Aprovado' },
      { moderationStatus: 'Pendente', createdById: 'authenticated-member-user' },
    ],
  });

  const jobUpdateResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/jobs/2`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ titulo: 'Vaga atualizada', empresa: 'Empresa local', descricao: 'Descrição', requisitos: 'Experiência' }),
  });
  assert.equal(jobUpdateResponse.status, 200);
  assert.equal((await jobUpdateResponse.json()).title, 'Vaga atualizada');

  const jobCancelResponse = await fetchWithToken(memberSessionToken, `${baseUrl}/jobs/2`, { method: 'DELETE' });
  assert.equal(jobCancelResponse.status, 204);
  assert.equal(calls.filter(([name]) => name === 'vagaEmprego.update').at(-1)[1].data.moderationStatus, 'Rejeitado');
});

test('POST /courses creates a pending course with optional dates', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/courses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: '  Curso de informática ',
      category: ' Tecnologia ',
      description: '  Noções básicas. ',
      startDate: '2026-12-01T00:00:00.000Z',
      endDate: '2026-12-15T00:00:00.000Z',
    }),
  });
  const result = await response.json();

  assert.equal(response.status, 201);
  assert.equal(result.title, 'Curso de informática');
  assert.equal(result.status, 'Aprovado');
  assert.deepEqual(calls[0], ['cursoLocal.create', {
    nome: 'Curso de informática',
    descricao: 'Noções básicas.',
    categoria: 'Tecnologia',
    moderationStatus: 'Aprovado',
    statusAprovacao: 'Aprovado',
    createdById: 'authenticated-test-user',
    dataInicio: new Date('2026-12-01T00:00:00.000Z'),
    dataTermino: new Date('2026-12-15T00:00:00.000Z'),
  }]);
});

test('POST /courses rejects invalid date ranges', async () => {
  const response = await fetch(`${baseUrl}/courses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Curso', description: 'Descrição', startDate: '2026-12-20', endDate: '2026-12-01' }),
  });
  assert.equal(response.status, 400);
});

test('GET /jobs returns frontend fields and pending moderation state', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/jobs`);
  const jobs = await response.json();

  assert.equal(response.status, 200);
  assert.equal(jobs.data[0].title, jobRecord.titulo);
  assert.equal(jobs.data[0].company, jobRecord.empresa);
  assert.equal(jobs.data[0].requirements, jobRecord.requisitos);
  assert.equal(jobs.data[0].status, 'Pendente');
  assert.equal(jobs.pagination.total, 1);
});

test('POST /jobs persists required details and defaults moderation to pending', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: '  Auxiliar de estoque ',
      company: ' Mercado local ',
      description: '  Organizar produtos. ',
      requirements: '  Ensino médio. ',
    }),
  });
  const result = await response.json();

  assert.equal(response.status, 201);
  assert.equal(result.status, 'Aprovado');
  assert.deepEqual(calls[0], ['vagaEmprego.create', {
    titulo: 'Auxiliar de estoque',
    descricao: 'Organizar produtos.',
    requisitos: 'Ensino médio.',
    empresa: 'Mercado local',
    moderationStatus: 'Aprovado',
    statusAprovacao: 'Aprovado',
    createdById: 'authenticated-test-user',
  }]);
});

test('POST /jobs rejects missing requirements', async () => {
  const response = await fetch(`${baseUrl}/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Auxiliar', description: 'Descrição' }),
  });
  assert.equal(response.status, 400);
});

test('database failures return HTTP 500 without exposing internal errors', async () => {
  const originalConsoleError = console.error;
  console.error = () => {};
  failDatabaseRequests = true;

  try {
    const response = await fetch(`${baseUrl}/activities`);
    const body = await response.json();

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Não foi possível buscar as atividades.');
    assert.doesNotMatch(JSON.stringify(body), /Database unavailable/);
  } finally {
    failDatabaseRequests = false;
    console.error = originalConsoleError;
  }
});

test('returns a descriptive JSON 404 for unknown routes', async () => {
  const response = await fetch(`${baseUrl}/unknown`);

  assert.equal(response.status, 404);
  assert.match((await response.json()).error, /GET \/unknown/);
});

test('repeated unverified registration updates name and password fields', async () => {
  usuarioRecord = null;
  adminUsers = [];
  const first = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nome: 'Nome antigo', email: 'repeat@example.com', password: 'senha-antiga-1' }),
  });
  assert.equal(first.status, 201);
  const second = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nome: 'Nome novo', email: 'repeat@example.com', password: 'senha-nova-2' }),
  });
  assert.equal(second.status, 201);
  assert.equal(usuarioRecord.nome, 'Nome novo');
  assert.notEqual(usuarioRecord.passwordHash, '0'.repeat(64));
});

test('GET /auth/me rejects an unverified account', async () => {
  const unverifiedToken = createAccessToken('unverified-session-user');
  const originalFind = prisma.usuario.findUnique;
  prisma.usuario.findUnique = async ({ where }) => where.id === 'unverified-session-user'
    ? { id: where.id, nome: 'Pendente', email: 'pending@example.com', role: 'Membro', emailVerificado: false, tokenVersion: 0 }
    : originalFind({ where });
  const response = await fetchWithToken(unverifiedToken, `${baseUrl}/auth/me`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'EMAIL_NOT_VERIFIED');
  prisma.usuario.findUnique = originalFind;
});

test('member inactivation requires confirm when future scales exist', async () => {
  calls.length = 0;
  const response = await fetch(`${baseUrl}/members/${memberRecord.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'Inativo' }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'MEMBER_HAS_FUTURE_SCALES');
});

test('notifications summary returns profile counts', async () => {
  const response = await fetchAsAdmin(`${baseUrl}/notifications/summary`);
  assert.equal(response.status, 200);
  const summary = await response.json();
  assert.equal(typeof summary.triagesOpen, 'number');
  assert.equal(typeof summary.coursesPending, 'number');
  assert.equal(typeof summary.jobsPending, 'number');
  assert.equal(typeof summary.scalesNext7Days, 'number');
});

test('GET /me/enrollments returns only the authenticated user registrations', async () => {
  const previousCourses = courseEnrollmentRecords.slice();
  const previousEvents = eventEnrollmentRecords.slice();
  courseEnrollmentRecords.splice(0, courseEnrollmentRecords.length,
    { id: 41, courseId: 7, userId: 'authenticated-member-user', status: 'Pendente' },
    { id: 42, courseId: 8, userId: 'another-user', status: 'Confirmada' });
  eventEnrollmentRecords.splice(0, eventEnrollmentRecords.length,
    { id: 51, eventId: 'event-1', userId: 'authenticated-member-user', status: 'Confirmada' },
    { id: 52, eventId: 'event-2', userId: 'another-user', status: 'Pendente' });

  try {
    const response = await fetchWithToken(memberSessionToken, `${baseUrl}/me/enrollments`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      courses: [{ id: 41, courseId: 7, status: 'Pendente' }],
      events: [{ id: 51, eventId: 'event-1', status: 'Confirmada' }],
    });
  } finally {
    courseEnrollmentRecords.splice(0, courseEnrollmentRecords.length, ...previousCourses);
    eventEnrollmentRecords.splice(0, eventEnrollmentRecords.length, ...previousEvents);
  }
});

test('route registry declares every public or protected route', () => {
  const app = createApp(prisma);
  const routes = [];
  function walk(stack) {
    for (const layer of stack || []) {
      if (layer.route) {
        const path = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const routePath of path) {
          for (const method of Object.keys(layer.route.methods).filter((item) => item !== '_all')) {
            routes.push(`${method.toUpperCase()} ${routePath}`);
          }
        }
      }
    }
  }
  walk(app._router?.stack);
  for (const route of routes) {
    assert.ok(PUBLIC_ROUTES.has(route) || DECLARED_PROTECTED_ROUTES.has(route), `Rota não declarada: ${route}`);
  }
});

test('CORS supports configured URL variables and normalizes trailing slashes for preflight', async () => {
  const envKeys = ['NODE_ENV', 'CORS_ORIGINS', 'CORS_ORIGIN', 'ALLOWED_ORIGINS', 'FRONTEND_URL'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const listenServers = [];

  try {
    process.env.NODE_ENV = 'production';
    delete process.env.CORS_ORIGINS;
    delete process.env.ALLOWED_ORIGINS;
    process.env.CORS_ORIGIN = 'https://app.ieq.local/';
    process.env.FRONTEND_URL = 'https://project-ieq-cachoeira.vercel.app/';

    const app = createApp(prisma);
    const listenServer = app.listen(0);
    listenServers.push(listenServer);
    await once(listenServer, 'listening');
    const url = `http://127.0.0.1:${listenServer.address().port}/`;

    for (const origin of [
      'https://project-ieq-cachoeira.vercel.app',
      'https://app.ieq.local',
    ]) {
      const preflight = await globalThis.fetch(url, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
      assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/i);
      assert.match(preflight.headers.get('access-control-allow-headers'), /Content-Type/i);
    }

    const blocked = await globalThis.fetch(url, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://malicious.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);

    const blockedLocalhost = await globalThis.fetch(url, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(blockedLocalhost.headers.get('access-control-allow-origin'), null);

    process.env.NODE_ENV = 'development';
    for (const key of ['CORS_ORIGINS', 'CORS_ORIGIN', 'ALLOWED_ORIGINS', 'FRONTEND_URL']) {
      delete process.env[key];
    }
    const developmentServer = createApp(prisma).listen(0);
    listenServers.push(developmentServer);
    await once(developmentServer, 'listening');
    const developmentPreflight = await globalThis.fetch(
      `http://127.0.0.1:${developmentServer.address().port}/`,
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:3000',
          'Access-Control-Request-Method': 'POST',
        },
      },
    );
    assert.equal(developmentPreflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  } finally {
    await Promise.all(listenServers.map(closeTestServer));
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test('login rate limit returns 429 with Retry-After', async () => {
  process.env.RATE_LIMIT_ENABLED = 'true';
  process.env.LOGIN_RATE_LIMIT = '5';
  process.env.LOGIN_RATE_WINDOW_MS = '900000';
  const limitedApp = createApp(prisma);
  const listenServer = limitedApp.listen(0);
  await once(listenServer, 'listening');
  const url = `http://127.0.0.1:${listenServer.address().port}/auth/login`;
  let last;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    last = await globalThis.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'rate-limit@example.com', password: 'senha-invalida' }),
    });
  }
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
  listenServer.close();
  await once(listenServer, 'close');
  delete process.env.RATE_LIMIT_ENABLED;
  delete process.env.LOGIN_RATE_LIMIT;
  delete process.env.LOGIN_RATE_WINDOW_MS;
});

test('scale migration links exactly one normalized member and reports ambiguity', async () => {
  const { migrateScaleMembers } = require('../scripts/migrate-scale-members');
  const members = [
    { id: 'member-1', name: 'João da Silva' },
    { id: 'member-2', name: 'Maria Costa' },
  ];
  const updates = [];
  const report = await migrateScaleMembers({
    scale: {
      findMany: async () => [
        { id: 'scale-1', volunteer: '  JOAO DA SILVA ' },
        { id: 'scale-2', volunteer: 'Maria Costa' },
        { id: 'scale-3', volunteer: 'Desconhecido' },
      ],
      update: async ({ where, data }) => updates.push({ where, data }),
    },
    member: { findMany: async () => members },
  });
  assert.equal(report.linked, 2);
  assert.equal(report.ambiguous.length, 0);
  assert.equal(report.unmatched[0].scaleId, 'scale-3');
  assert.equal(updates.length, 2);
});

test('worship media listing and ZIP include active, unexpired images in order', async () => {
  const now = new Date();
  cultoMediaRecords.splice(0, cultoMediaRecords.length,
    { id: 'media-second', titulo: 'Conferência Família', imageUrl: 'https://cdn.example.com/familia.jpg', mimeType: 'image/jpeg', ordem: 2, ativo: true, dataExpiracao: null, createdAt: new Date('2026-12-02T00:00:00Z') },
    { id: 'media-first', titulo: 'Aviso Jovens', imageUrl: 'https://cdn.example.com/jovens.png', mimeType: 'image/png', ordem: 1, ativo: true, dataExpiracao: new Date(now.getTime() + 86400000), createdAt: new Date('2026-12-01T00:00:00Z') },
    { id: 'media-expired', titulo: 'Arte expirada', imageUrl: 'https://cdn.example.com/expired.png', mimeType: 'image/png', ordem: 0, ativo: true, dataExpiracao: new Date(now.getTime() - 86400000), createdAt: new Date('2026-12-03T00:00:00Z') },
    { id: 'media-paused', titulo: 'Arte pausada', imageUrl: 'https://cdn.example.com/paused.png', mimeType: 'image/png', ordem: 3, ativo: false, dataExpiracao: null, createdAt: new Date('2026-12-04T00:00:00Z') },
  );
  const mediaServer = createApp(prisma, emailService, { mediaStorage: createTestMediaStorage() }).listen(0, '127.0.0.1');
  await once(mediaServer, 'listening');
  const mediaUrl = `http://127.0.0.1:${mediaServer.address().port}/midia`;
  try {
    const listing = await fetchAsMember(mediaUrl);
    assert.equal(listing.status, 200);
    const visible = await listing.json();
    assert.deepEqual(visible.map((item) => item.titulo), ['Aviso Jovens', 'Conferência Família']);
    const download = await fetchAsMember(`${mediaUrl}/pacote-zip`);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-type'), /application\/zip/);
    const entries = zipEntryNames(Buffer.from(await download.arrayBuffer()));
    assert.deepEqual(entries, ['01-aviso-jovens.png', '02-conferencia-familia.jpg']);
    const adminListing = await fetchAsAdmin(mediaUrl);
    assert.equal((await adminListing.json()).length, 4);
  } finally {
    await closeTestServer(mediaServer);
    cultoMediaRecords.splice(0, cultoMediaRecords.length);
  }
});

test('worship media writes are admin-only and audited for create, update, reordering and delete', async () => {
  cultoMediaRecords.splice(0, cultoMediaRecords.length);
  const mediaServer = createApp(prisma, emailService, { mediaStorage: createTestMediaStorage() }).listen(0, '127.0.0.1');
  await once(mediaServer, 'listening');
  const mediaUrl = `http://127.0.0.1:${mediaServer.address().port}/midia`;
  const payload = { titulo: 'Aviso do culto', imageUrl: 'https://cdn.example.com/aviso.png' };
  try {
    const memberCreate = await fetchAsMember(mediaUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const memberUpdate = await fetchAsMember(`${mediaUrl}/missing`, { method: 'PUT' });
    const memberReorder = await fetchAsMember(`${mediaUrl}/reordenar`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderedIds: ['missing'] }),
    });
    const memberDelete = await fetchAsMember(`${mediaUrl}/missing`, { method: 'DELETE' });
    assert.deepEqual([memberCreate.status, memberUpdate.status, memberReorder.status, memberDelete.status], [403, 403, 403, 403]);
    assert.equal(cultoMediaRecords.length, 0);

    const createdResponse = await fetchAsAdmin(mediaUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();
    assert.equal(created.titulo, payload.titulo);
    const updateResponse = await fetchAsAdmin(`${mediaUrl}/${created.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ativo: false }),
    });
    assert.equal(updateResponse.status, 200);
    const reorderResponse = await fetchAsAdmin(`${mediaUrl}/reordenar`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ orderedIds: [created.id] }),
    });
    assert.equal(reorderResponse.status, 200);
    const deleteResponse = await fetchAsAdmin(`${mediaUrl}/${created.id}`, { method: 'DELETE' });
    assert.equal(deleteResponse.status, 204);
    assert.deepEqual(
      auditRecords.filter((record) => record.entity === 'CultoMedia').slice(-4).map((record) => record.action),
      ['CREATE', 'UPDATE', 'REORDER', 'DELETE'],
    );
  } finally {
    await closeTestServer(mediaServer);
    cultoMediaRecords.splice(0, cultoMediaRecords.length);
  }
});

test('worship media ZIP reports an empty package and image validation rejects unsafe sources', async () => {
  const { assertValidImageBuffer, MAX_IMAGE_BYTES, parseHttpsImageUrl } = require('../src/services/cultoMediaStorage');
  assert.doesNotThrow(() => assertValidImageBuffer(validPng, 'image/png'));
  assert.throws(() => assertValidImageBuffer(validPng, 'image/jpeg'), /conteúdo do arquivo/);
  assert.throws(() => assertValidImageBuffer(Buffer.alloc(MAX_IMAGE_BYTES + 1), 'image/png'), /10 MB/);
  assert.throws(() => parseHttpsImageUrl('http://cdn.example.com/image.png'), /HTTPS/);
  assert.throws(() => parseHttpsImageUrl('https://127.0.0.1/image.png'), /pública/);
  cultoMediaRecords.splice(0, cultoMediaRecords.length);
  const mediaServer = createApp(prisma, emailService, { mediaStorage: createTestMediaStorage() }).listen(0, '127.0.0.1');
  await once(mediaServer, 'listening');
  try {
    const response = await fetchAsMember(`http://127.0.0.1:${mediaServer.address().port}/midia/pacote-zip`);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, 'MEDIA_PACKAGE_EMPTY');
  } finally {
    await closeTestServer(mediaServer);
  }
});
