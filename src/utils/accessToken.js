 const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto');

const DEFAULT_TOKEN_LIFETIME_SECONDS = 15 * 60;

function getSecret() {
  const secret = process.env.JWT_SECRET;
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) {
    throw new Error('JWT_SECRET must contain at least 32 bytes.');
  }
  return secret;
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function sign(value, secret) {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function createAccessToken(userId, tokenVersion = 0) {
  const secret = getSecret();
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const payload = encode({
    sub: userId,
    ver: tokenVersion,
    jti: randomUUID(),
    exp: Math.floor(Date.now() / 1000) + Number(process.env.ACCESS_TOKEN_TTL_SECONDS || DEFAULT_TOKEN_LIFETIME_SECONDS),
  });
  const unsignedToken = `${header}.${payload}`;
  return `${unsignedToken}.${sign(unsignedToken, secret)}`;
}

function verifyAccessToken(token) {
  const secret = getSecret();
  if (typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerPart, payloadPart, signature] = parts;
  const unsignedToken = `${headerPart}.${payloadPart}`;
  const expectedSignature = Buffer.from(sign(unsignedToken, secret));
  const actualSignature = Buffer.from(signature);
  if (
    actualSignature.length !== expectedSignature.length
    || !timingSafeEqual(actualSignature, expectedSignature)
  ) {
    return null;
  }

  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
    if (
      header.alg !== 'HS256'
      || header.typ !== 'JWT'
      || typeof payload.sub !== 'string'
      || !payload.sub
      || (payload.ver !== undefined && (!Number.isInteger(payload.ver) || payload.ver < 0))
      || (payload.jti !== undefined && typeof payload.jti !== 'string')
      || !Number.isInteger(payload.exp)
      || payload.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return {
      userId: payload.sub,
      tokenVersion: payload.ver ?? 0,
      jti: payload.jti ?? null,
    };
  } catch (_error) {
    return null;
  }
}

module.exports = { createAccessToken, verifyAccessToken };
