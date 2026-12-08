const dns = require('node:dns').promises;
const https = require('node:https');
const ipaddr = require('ipaddr.js');
const { v2: cloudinary } = require('cloudinary');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function assertValidImageBuffer(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
    throw new Error('A imagem deve ter até 10 MB.');
  }
  const validSignature = mimeType === 'image/jpeg'
    ? buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
    : mimeType === 'image/png'
      ? buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : mimeType === 'image/webp'
        ? buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'
        : false;
  if (!ALLOWED_MIME_TYPES.has(mimeType) || !validSignature) {
    throw new Error('O conteúdo do arquivo não corresponde a uma imagem JPEG, PNG ou WebP válida.');
  }
}

function parseHttpsImageUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Informe uma URL HTTPS válida.');
  let url;
  try {
    url = new URL(value);
  } catch (_error) {
    throw new Error('Informe uma URL HTTPS válida.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('A imagem deve usar uma URL HTTPS pública válida.');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('A imagem deve usar uma URL HTTPS pública válida.');
  }
  if (ipaddr.isValid(hostname) && ipaddr.parse(hostname).range() !== 'unicast') {
    throw new Error('A imagem deve usar uma URL HTTPS pública válida.');
  }
  return url;
}

async function fetchPublicImage(imageUrl, expectedMimeType) {
  const url = parseHttpsImageUrl(imageUrl);
  let addresses;
  try {
    addresses = await dns.lookup(url.hostname, { all: true, verbatim: true });
  } catch (_error) {
    throw new Error('Não foi possível localizar o servidor da imagem.');
  }
  if (!addresses.length || addresses.some(({ address }) => {
    try {
      return ipaddr.parse(address).range() !== 'unicast';
    } catch (_error) {
      return true;
    }
  })) {
    throw new Error('A URL da imagem não aponta para um endereço público.');
  }
  const selectedAddress = addresses[0];
  return new Promise((resolve, reject) => {
    const request = https.get({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      servername: url.hostname,
      agent: new https.Agent({
        lookup: (_hostname, _options, callback) => callback(null, selectedAddress.address, selectedAddress.family),
      }),
      headers: { Accept: [...ALLOWED_MIME_TYPES].join(', ') },
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('O servidor da imagem não retornou o arquivo solicitado.'));
        return;
      }
      const mimeType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_MIME_TYPES.has(mimeType) || (expectedMimeType && mimeType !== expectedMimeType)) {
        response.resume();
        reject(new Error('O servidor retornou um tipo de arquivo de imagem inválido.'));
        return;
      }
      const declaredLength = Number(response.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
        response.destroy();
        reject(new Error('A imagem remota excede o limite de 10 MB.'));
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      response.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_IMAGE_BYTES) {
          response.destroy(new Error('A imagem remota excede o limite de 10 MB.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const buffer = Buffer.concat(chunks);
          assertValidImageBuffer(buffer, mimeType);
          resolve({ buffer, mimeType });
        } catch (error) {
          reject(error);
        }
      });
      response.on('error', reject);
    });
    request.setTimeout(12000, () => request.destroy(new Error('O servidor da imagem demorou para responder.')));
    request.on('error', reject);
  });
}

function cloudinaryConfigured() {
  return Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
}

function configureCloudinary() {
  if (!cloudinaryConfigured()) throw new Error('Upload de arquivo indisponível: configure as credenciais do Cloudinary ou use uma URL HTTPS.');
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

function uploadToCloudinary(buffer, mimeType) {
  configureCloudinary();
  return new Promise((resolve, reject) => {
    const upload = cloudinary.uploader.upload_stream(
      { folder: 'culto-media', resource_type: 'image' },
      (error, result) => {
        if (error) reject(error);
        else resolve({ imageUrl: result.secure_url, storageKey: result.public_id, mimeType });
      },
    );
    upload.end(buffer);
  });
}

function createCultoMediaStorage() {
  return {
    uploadImage(buffer, mimeType) {
      return uploadToCloudinary(buffer, mimeType);
    },
    async deleteImage(storageKey) {
      if (!storageKey) return;
      configureCloudinary();
      const result = await cloudinary.uploader.destroy(storageKey, { resource_type: 'image' });
      if (!['ok', 'not found'].includes(result.result)) throw new Error('O arquivo remoto não foi removido do Cloudinary.');
    },
    fetchImage: fetchPublicImage,
  };
}

module.exports = {
  ALLOWED_MIME_TYPES,
  MAX_IMAGE_BYTES,
  assertValidImageBuffer,
  createCultoMediaStorage,
  parseHttpsImageUrl,
};
