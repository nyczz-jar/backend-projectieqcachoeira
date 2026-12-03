const prisma = require('../src/lib/prisma');

function normalizeName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

async function migrateScaleMembers(prismaClient = prisma) {
  const [scales, members] = await Promise.all([
    prismaClient.scale.findMany({ where: { memberId: null } }),
    prismaClient.member.findMany({ select: { id: true, name: true } }),
  ]);

  const report = { linked: 0, ambiguous: [], unmatched: [] };
  for (const scale of scales) {
    const normalizedLegacyName = normalizeName(scale.volunteer);
    const matches = members.filter((member) => normalizeName(member.name) === normalizedLegacyName);
    if (matches.length === 1) {
      await prismaClient.scale.update({
        where: { id: scale.id },
        data: { memberId: matches[0].id },
      });
      report.linked += 1;
    } else if (matches.length > 1) {
      report.ambiguous.push({ scaleId: scale.id, volunteer: scale.volunteer });
    } else {
      report.unmatched.push({ scaleId: scale.id, volunteer: scale.volunteer });
    }
  }
  return report;
}

if (require.main === module) {
  migrateScaleMembers()
    .then((report) => {
      console.log(JSON.stringify(report));
      return prisma.$disconnect();
    })
    .catch(async (error) => {
      console.error('Falha ao migrar vínculos das escalas.');
      await prisma.$disconnect();
      process.exitCode = 1;
    });
}

module.exports = { normalizeName, migrateScaleMembers };
