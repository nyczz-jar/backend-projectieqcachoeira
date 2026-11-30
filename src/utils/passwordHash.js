const { pbkdf2, randomBytes, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const deriveKey = promisify(pbkdf2);
const ITERATIONS = 600000;
const KEY_LENGTH = 32;
const DIGEST = 'sha256';

async function hashPassword(plainPassword) {
  if (typeof plainPassword !== 'string' || plainPassword.length < 8) {
    throw new TypeError('A senha deve ter pelo menos 8 caracteres.');
  }

  const passwordSalt = randomBytes(16).toString('hex');
  const passwordHash = (await deriveKey(
    plainPassword,
    passwordSalt,
    ITERATIONS,
    KEY_LENGTH,
    DIGEST,
  )).toString('hex');

  return { passwordHash, passwordSalt };
}

async function verifyPassword(plainPassword, passwordHash, passwordSalt) {
  if (
    typeof plainPassword !== 'string'
    || typeof passwordHash !== 'string'
    || !/^[a-f\d]{64}$/i.test(passwordHash)
    || typeof passwordSalt !== 'string'
    || !/^[a-f\d]{32}$/i.test(passwordSalt)
  ) {
    return false;
  }

  const expectedHash = Buffer.from(passwordHash, 'hex');
  const actualHash = await deriveKey(
    plainPassword,
    passwordSalt,
    ITERATIONS,
    KEY_LENGTH,
    DIGEST,
  );
  return timingSafeEqual(actualHash, expectedHash);
}

module.exports = { hashPassword, verifyPassword };
