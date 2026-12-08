const multer = require('multer');
const {
  ALLOWED_MIME_TYPES,
  MAX_IMAGE_BYTES,
  assertValidImageBuffer,
  parseHttpsImageUrl,
} = require('../services/cultoMediaStorage');

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
  fileFilter(_req, file, callback) {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      callback(new Error('Envie uma imagem JPEG, PNG ou WebP.'));
      return;
    }
    callback(null, true);
  },
});

function uploadImage(req, res, next) {
  imageUpload.single('file')(req, res, (error) => {
    if (!error) return next();
    const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
    const message = tooLarge ? 'A imagem deve ter até 10 MB.' : error.message;
    return res.status(tooLarge ? 413 : 400).json({ error: message, code: 'INVALID_IMAGE' });
  });
}

function mediaResponse(item) {
  return {
    id: item.id,
    titulo: item.titulo,
    descricao: item.descricao,
    imageUrl: item.imageUrl,
    mimeType: item.mimeType,
    ordem: item.ordem,
    ativo: item.ativo,
    dataExpiracao: item.dataExpiracao,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function parseExpiration(value) {
  if (value === undefined) return { valid: true };
  if (value === null || value === '') return { valid: true, value: null };
  if (typeof value !== 'string') return { valid: false };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { valid: false };
  return { valid: true, value: date };
}

function validateTitle(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 160;
}

function safeSlug(value) {
  return value.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'arte';
}

function extensionForMimeType(mimeType) {
  return { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[mimeType];
}

function activeMediaWhere(now) {
  return { ativo: true, OR: [{ dataExpiracao: null }, { dataExpiracao: { gte: now } }] };
}

function registerCultoMediaRoutes(app, prismaClient, mediaStorage, recordAudit, requireAdmin) {
  async function resolveImage(req, body, current = null) {
    if (req.file && body.imageUrl) throw new Error('Envie o arquivo ou a URL da imagem, não ambos.');
    if (req.file) {
      assertValidImageBuffer(req.file.buffer, req.file.mimetype);
      return mediaStorage.uploadImage(req.file.buffer, req.file.mimetype);
    }
    if (body.imageUrl !== undefined) {
      const url = parseHttpsImageUrl(body.imageUrl);
      const fetched = await mediaStorage.fetchImage(url.href);
      assertValidImageBuffer(fetched.buffer, fetched.mimeType);
      return { imageUrl: url.href, storageKey: null, mimeType: fetched.mimeType };
    }
    return current ? {
      imageUrl: current.imageUrl,
      storageKey: current.storageKey,
      mimeType: current.mimeType,
    } : null;
  }

  app.get('/midia', async (req, res) => {
    const now = new Date();
    try {
      const items = await prismaClient.cultoMedia.findMany({
        where: req.user.role === 'ADMIN' ? {} : activeMediaWhere(now),
        orderBy: [{ ordem: 'asc' }, { createdAt: 'asc' }],
      });
      return res.json(items.map(mediaResponse));
    } catch (error) {
      console.error('[MEDIA] Failed to list worship media:', error);
      return res.status(500).json({ error: 'Não foi possível buscar as mídias dos cultos.', code: 'MEDIA_LIST_FAILED' });
    }
  });

  app.get('/midia/pacote-zip', async (_req, res) => {
    const now = new Date();
    let items;
    try {
      items = await prismaClient.cultoMedia.findMany({
        where: activeMediaWhere(now),
        orderBy: [{ ordem: 'asc' }, { createdAt: 'asc' }],
      });
    } catch (error) {
      console.error('[MEDIA] Failed to list media for ZIP:', error);
      return res.status(500).json({ error: 'Não foi possível preparar o pacote de mídias.', code: 'MEDIA_PACKAGE_FAILED' });
    }
    if (!items.length) {
      return res.status(404).json({ error: 'Não há artes ativas para incluir no pacote.', code: 'MEDIA_PACKAGE_EMPTY' });
    }

    let firstImage;
    try {
      firstImage = await mediaStorage.fetchImage(items[0].imageUrl, items[0].mimeType);
      assertValidImageBuffer(firstImage.buffer, firstImage.mimeType);
    } catch (error) {
      console.error('[MEDIA] Failed to fetch image for ZIP:', error);
      return res.status(502).json({ error: 'Não foi possível baixar uma das imagens do pacote.', code: 'MEDIA_IMAGE_FETCH_FAILED' });
    }

    const { ZipArchive } = await import('archiver');
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const filename = `culto-ieq-${now.toISOString().slice(0, 10)}.zip`;
    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    archive.on('warning', (error) => {
      console.error('[MEDIA] ZIP warning:', error);
      res.destroy(error);
    });
    archive.on('error', (error) => {
      console.error('[MEDIA] ZIP generation failed:', error);
      res.destroy(error);
    });
    archive.pipe(res);

    const appendImage = (item, image, index) => {
      const number = String(index + 1).padStart(Math.max(2, String(items.length).length), '0');
      archive.append(image.buffer, {
        name: `${number}-${safeSlug(item.titulo)}.${extensionForMimeType(image.mimeType)}`,
      });
    };
    appendImage(items[0], firstImage, 0);

    try {
      for (let index = 1; index < items.length; index += 1) {
        const image = await mediaStorage.fetchImage(items[index].imageUrl, items[index].mimeType);
        assertValidImageBuffer(image.buffer, image.mimeType);
        appendImage(items[index], image, index);
      }
      await archive.finalize();
    } catch (error) {
      console.error('[MEDIA] Failed while assembling worship media ZIP:', error);
      archive.abort();
      res.destroy(error);
    }
  });

  app.post('/midia', requireAdmin, uploadImage, async (req, res) => {
    const body = req.body || {};
    if (!validateTitle(body.titulo)) {
      return res.status(400).json({ error: 'Informe um título com até 160 caracteres.', code: 'VALIDATION_ERROR' });
    }
    if (body.descricao !== undefined && body.descricao !== null && body.descricao !== '' && (typeof body.descricao !== 'string' || body.descricao.length > 1000)) {
      return res.status(400).json({ error: 'A descrição deve ter até 1000 caracteres.', code: 'VALIDATION_ERROR' });
    }
    const expiration = parseExpiration(body.dataExpiracao);
    if (!expiration.valid) return res.status(400).json({ error: 'Informe uma data de expiração válida.', code: 'VALIDATION_ERROR' });

    const active = body.ativo === undefined ? true : body.ativo === 'true' || body.ativo === true;
    if (body.ativo !== undefined && ![true, false, 'true', 'false'].includes(body.ativo)) {
      return res.status(400).json({ error: 'Informe um estado ativo válido.', code: 'VALIDATION_ERROR' });
    }
    const order = Number(body.ordem ?? 0);
    if (!Number.isInteger(order) || order < 0) {
      return res.status(400).json({ error: 'Informe uma posição de ordem válida.', code: 'VALIDATION_ERROR' });
    }

    let image;
    try {
      image = await resolveImage(req, body);
    } catch (error) {
      const uploadUnavailable = error.message.includes('Upload de arquivo indisponível');
      return res.status(uploadUnavailable ? 503 : 400).json({
        error: error.message,
        code: uploadUnavailable ? 'MEDIA_UPLOAD_UNAVAILABLE' : 'INVALID_IMAGE',
      });
    }
    if (!image) return res.status(400).json({ error: 'Envie uma imagem ou uma URL HTTPS.', code: 'INVALID_IMAGE' });

    const data = {
      titulo: body.titulo.trim(),
      descricao: body.descricao?.trim() || null,
      imageUrl: image.imageUrl,
      storageKey: image.storageKey,
      mimeType: image.mimeType,
      ordem: order,
      ativo: active,
      dataExpiracao: expiration.value ?? null,
      createdById: req.user.id,
    };
    try {
      const created = await prismaClient.$transaction(async (database) => {
        const item = await database.cultoMedia.create({ data });
        await recordAudit(database, req, {
          action: 'CREATE',
          entity: 'CultoMedia',
          entityId: item.id,
          after: { titulo: item.titulo, mimeType: item.mimeType, ordem: item.ordem, ativo: item.ativo },
        });
        return item;
      });
      return res.status(201).json(mediaResponse(created));
    } catch (error) {
      if (image.storageKey) {
        try {
          await mediaStorage.deleteImage(image.storageKey);
        } catch (cleanupError) {
          console.error('[MEDIA] Failed to clean up uploaded image after database error:', cleanupError);
        }
      }
      console.error('[MEDIA] Failed to create worship media:', error);
      return res.status(500).json({ error: 'Não foi possível cadastrar a mídia.', code: 'MEDIA_CREATE_FAILED' });
    }
  });

  app.put('/midia/:id', requireAdmin, uploadImage, async (req, res) => {
    const body = req.body || {};
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    if (has('titulo') && !validateTitle(body.titulo)) {
      return res.status(400).json({ error: 'Informe um título com até 160 caracteres.', code: 'VALIDATION_ERROR' });
    }
    if (has('descricao') && body.descricao !== null && body.descricao !== '' && (typeof body.descricao !== 'string' || body.descricao.length > 1000)) {
      return res.status(400).json({ error: 'A descrição deve ter até 1000 caracteres.', code: 'VALIDATION_ERROR' });
    }
    if (has('ativo') && ![true, false, 'true', 'false'].includes(body.ativo)) {
      return res.status(400).json({ error: 'Informe um estado ativo válido.', code: 'VALIDATION_ERROR' });
    }
    const expiration = parseExpiration(body.dataExpiracao);
    if (!expiration.valid) return res.status(400).json({ error: 'Informe uma data de expiração válida.', code: 'VALIDATION_ERROR' });
    if (!req.file && !has('titulo') && !has('descricao') && !has('ativo') && !has('dataExpiracao') && !has('imageUrl')) {
      return res.status(400).json({ error: 'Informe ao menos um campo para atualizar.', code: 'EMPTY_UPDATE' });
    }

    let current;
    try {
      current = await prismaClient.cultoMedia.findUnique({ where: { id: req.params.id } });
      if (!current) return res.status(404).json({ error: 'A mídia não foi encontrada.', code: 'NOT_FOUND' });
    } catch (error) {
      console.error('[MEDIA] Failed to load media for update:', error);
      return res.status(500).json({ error: 'Não foi possível atualizar a mídia.', code: 'MEDIA_UPDATE_FAILED' });
    }

    let image;
    try {
      image = await resolveImage(req, body, current);
    } catch (error) {
      return res.status(400).json({ error: error.message, code: 'INVALID_IMAGE' });
    }
    const data = {
      ...(has('titulo') ? { titulo: body.titulo.trim() } : {}),
      ...(has('descricao') ? { descricao: body.descricao?.trim() || null } : {}),
      ...(has('ativo') ? { ativo: body.ativo === true || body.ativo === 'true' } : {}),
      ...(has('dataExpiracao') ? { dataExpiracao: expiration.value ?? null } : {}),
      ...(req.file || has('imageUrl') ? {
        imageUrl: image.imageUrl,
        storageKey: image.storageKey,
        mimeType: image.mimeType,
      } : {}),
    };
    try {
      const updated = await prismaClient.$transaction(async (database) => {
        const item = await database.cultoMedia.update({ where: { id: req.params.id }, data });
        await recordAudit(database, req, {
          action: 'UPDATE',
          entity: 'CultoMedia',
          entityId: item.id,
          before: { titulo: current.titulo, ativo: current.ativo, ordem: current.ordem },
          after: { titulo: item.titulo, ativo: item.ativo, ordem: item.ordem },
        });
        return item;
      });
      if ((req.file || has('imageUrl')) && current.storageKey && current.storageKey !== updated.storageKey) {
        try {
          await mediaStorage.deleteImage(current.storageKey);
        } catch (error) {
          console.error('[MEDIA] Updated record but failed to remove previous image:', error);
          return res.status(502).json({ error: 'Mídia atualizada, mas não foi possível remover o arquivo anterior.', code: 'MEDIA_STORAGE_CLEANUP_FAILED' });
        }
      }
      return res.json(mediaResponse(updated));
    } catch (error) {
      if ((req.file || has('imageUrl')) && image.storageKey && image.storageKey !== current.storageKey) {
        try {
          await mediaStorage.deleteImage(image.storageKey);
        } catch (cleanupError) {
          console.error('[MEDIA] Failed to clean up replacement image after database error:', cleanupError);
        }
      }
      console.error('[MEDIA] Failed to update worship media:', error);
      return res.status(500).json({ error: 'Não foi possível atualizar a mídia.', code: 'MEDIA_UPDATE_FAILED' });
    }
  });

  app.patch('/midia/reordenar', requireAdmin, async (req, res) => {
    const orderedIds = req.body?.orderedIds;
    if (!Array.isArray(orderedIds) || !orderedIds.length || orderedIds.some((id) => typeof id !== 'string' || !id.trim()) || new Set(orderedIds).size !== orderedIds.length) {
      return res.status(400).json({ error: 'Informe uma lista válida e sem IDs repetidos.', code: 'INVALID_MEDIA_ORDER' });
    }
    try {
      const updated = await prismaClient.$transaction(async (database) => {
        const existing = await database.cultoMedia.findMany({ select: { id: true } });
        if (existing.length !== orderedIds.length || existing.some(({ id }) => !orderedIds.includes(id))) {
          const error = new Error('A lista deve conter todos os IDs de mídia existentes.');
          error.status = 400;
          throw error;
        }
        const items = [];
        for (const [index, id] of orderedIds.entries()) {
          items.push(await database.cultoMedia.update({ where: { id }, data: { ordem: index + 1 } }));
        }
        await recordAudit(database, req, {
          action: 'REORDER',
          entity: 'CultoMedia',
          entityId: 'collection',
          after: { orderedIds },
        });
        return items;
      });
      return res.json(updated.map(mediaResponse));
    } catch (error) {
      if (error.status === 400) return res.status(400).json({ error: error.message, code: 'INVALID_MEDIA_ORDER' });
      console.error('[MEDIA] Failed to reorder worship media:', error);
      return res.status(500).json({ error: 'Não foi possível reordenar as mídias.', code: 'MEDIA_REORDER_FAILED' });
    }
  });

  app.delete('/midia/:id', requireAdmin, async (req, res) => {
    let deleted;
    try {
      deleted = await prismaClient.$transaction(async (database) => {
        const item = await database.cultoMedia.delete({ where: { id: req.params.id } });
        await recordAudit(database, req, {
          action: 'DELETE',
          entity: 'CultoMedia',
          entityId: item.id,
          before: { titulo: item.titulo, ativo: item.ativo, ordem: item.ordem },
        });
        return item;
      });
    } catch (error) {
      if (error.code === 'P2025') return res.status(404).json({ error: 'A mídia não foi encontrada.', code: 'NOT_FOUND' });
      console.error('[MEDIA] Failed to delete worship media:', error);
      return res.status(500).json({ error: 'Não foi possível excluir a mídia.', code: 'MEDIA_DELETE_FAILED' });
    }
    if (deleted.storageKey) {
      try {
        await mediaStorage.deleteImage(deleted.storageKey);
      } catch (error) {
        console.error('[MEDIA] Deleted catalog record but failed to remove image from storage:', error);
        return res.status(502).json({ error: 'Mídia excluída do catálogo, mas não foi possível remover o arquivo do armazenamento.', code: 'MEDIA_STORAGE_CLEANUP_FAILED' });
      }
    }
    return res.status(204).end();
  });
}

module.exports = { registerCultoMediaRoutes };
