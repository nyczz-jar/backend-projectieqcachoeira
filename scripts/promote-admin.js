const prisma = require('../src/lib/prisma');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function promoteFirstAdmin(emailInput, prismaClient, { dryRun = false } = {}) {
  const email = typeof emailInput === 'string' ? emailInput.trim().toLowerCase() : '';
  if (!EMAIL_PATTERN.test(email)) {
    return { status: 'invalid-email', email };
  }

  const operation = async (transaction) => {
    const user = await transaction.usuario.findUnique({
      where: { email },
      select: { id: true, email: true, role: true, emailVerificado: true },
    });
    if (!user) return { status: 'not-found', email };
    if (user.role === 'ADMIN') return { status: 'already-admin', email };

    const adminCount = await transaction.usuario.count({ where: { role: 'ADMIN' } });
    if (adminCount > 0) return { status: 'bootstrap-complete', email };
    if (dryRun) {
      return {
        status: 'would-promote',
        email,
        emailWillBeVerified: !user.emailVerificado,
      };
    }

    await transaction.usuario.update({
      where: { id: user.id },
      data: { role: 'ADMIN', emailVerificado: true },
    });
    return {
      status: 'promoted',
      email,
      emailWasVerified: user.emailVerificado,
    };
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await prismaClient.$transaction(operation, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (error.code !== 'P2034' || attempt === 1) throw error;
    }
  }
}

function usage() {
  return 'Uso: npm run admin:promote -- [--dry-run] <email>';
}

async function runCli(args = process.argv.slice(2), prismaClient = prisma, logger = console) {
  const dryRun = args[0] === '--dry-run' || args[1] === '--dry-run';
  const email = args.filter((argument) => argument !== '--dry-run');
  try {
    if (email.length !== 1 || !EMAIL_PATTERN.test(email[0].trim())) {
      logger.error(`${usage()}\nCadastre a conta pela interface antes de promovê-la.`);
      process.exitCode = 1;
      return;
    }

    const result = await promoteFirstAdmin(email[0], prismaClient, { dryRun });
    if (result.status === 'not-found') {
      throw new Error(`Nenhuma conta encontrada para ${result.email}. Cadastre-se primeiro pela interface.`);
    }
    if (result.status === 'bootstrap-complete') {
      throw new Error('O bootstrap já foi concluído. Administradores existentes devem gerenciar perfis pela interface.');
    }
    if (result.status === 'invalid-email') {
      throw new Error(`E-mail inválido. ${usage()}`);
    }
    if (result.status === 'already-admin') {
      logger.log(`${result.email} já possui perfil ADMIN.`);
      return result;
    }
    if (result.status === 'would-promote') {
      logger.log(`Validação concluída: ${result.email} seria promovido a ADMIN.`);
      if (result.emailWillBeVerified) {
        logger.log('No bootstrap real, o e-mail também será marcado como verificado.');
      }
      return result;
    }

    logger.log(`${result.email} foi promovido a ADMIN.`);
    if (!result.emailWasVerified) {
      logger.log('Como parte do bootstrap inicial, o e-mail foi marcado como verificado.');
    }
    return result;
  } catch (error) {
    logger.error(error.message);
    process.exitCode = 1;
  } finally {
    try {
      await prismaClient.$disconnect();
    } catch (error) {
      logger.error(`Não foi possível encerrar a conexão Prisma: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

if (require.main === module) {
  runCli();
}

module.exports = { promoteFirstAdmin, runCli };
