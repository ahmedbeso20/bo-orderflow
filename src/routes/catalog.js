'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { HttpError, bad, text, money, integer, toCsv, nowIso } = require('../util');
const { MARKETS } = require('../domain');

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_UPLOADS_PER_USER = 200;
const MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024; // 50MB

/** التحقق الفعلي من بايتات البداية (Magic Bytes) لضمان أن الملف صورة حقيقية */
function detectImageMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
    && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // GIF: GIF87a أو GIF89a
  const hdr6 = buf.subarray(0, 6).toString('ascii');
  if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') {
    return { ext: 'gif', mime: 'image/gif' };
  }
  // WEBP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

async function saveBase64Image(dataUri, uploadsDir, { q, userId, storage, maxBytes = MAX_UPLOAD_BYTES, disallowGif = false } = {}) {
  const re = disallowGif
    ? /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i
    : /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
  const m = String(dataUri || '').trim().match(re);
  if (!m) throw bad(disallowGif ? 'صيغة الصورة غير مدعومة. يُسمح بـ PNG أو JPEG أو WEBP فقط.' : 'صيغة الصورة غير مدعومة. يُسمح بـ PNG أو JPEG أو WEBP أو GIF فقط.');
  const rawBase64 = m[2].replace(/\s+/g, '');
  if (rawBase64.length > Math.ceil(maxBytes * 1.4)) {
    throw bad(`حجم الصورة كبير جدًا (الحد الأقصى ${Math.round(maxBytes / (1024 * 1024))} ميجابايت)`);
  }
  const buf = Buffer.from(rawBase64, 'base64');
  if (!buf.length || buf.length > maxBytes) {
    throw bad(`حجم الصورة غير صالح (الحد الأقصى ${Math.round(maxBytes / (1024 * 1024))} ميجابايت)`);
  }
  const detected = detectImageMagicBytes(buf);
  if (!detected || (disallowGif && detected.ext === 'gif')) {
    throw bad('محتوى الملف لا يطابق صورة صالحة (فشل التحقق من Magic Bytes)');
  }
  if (q && userId) {
    const usage = await q('SELECT COUNT(*) n, COALESCE(SUM(size_bytes), 0) total FROM user_uploads WHERE user_id = ?').get(userId);
    if (Number(usage?.n || 0) >= MAX_UPLOADS_PER_USER) {
      throw new HttpError(402, `تجاوزت الحد الأقصى لعدد الصور المرفوعة (${MAX_UPLOADS_PER_USER} صورة). احذف بعض الصور القديمة أولًا.`, { code: 'UPLOAD_QUOTA_EXCEEDED' });
    }
    if (Number(usage?.total || 0) + buf.length > MAX_UPLOAD_TOTAL_BYTES) {
      throw new HttpError(402, 'تجاوزت المساحة التخزينية المتاحة للصور (٥٠ ميجابايت). احذف بعض الصور القديمة أولًا.', { code: 'UPLOAD_QUOTA_EXCEEDED' });
    }
  }
  const filename = `prod-${Date.now()}-${crypto.randomBytes(12).toString('hex')}.${detected.ext}`;
  if (storage && typeof storage.saveProductImage === 'function') {
    await storage.saveProductImage(filename, buf, `.${detected.ext}`, uploadsDir);
  } else {
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, filename), buf);
  }
  if (q && userId) {
    try {
      await q('INSERT INTO user_uploads (user_id, filename, size_bytes, created_at) VALUES (?, ?, ?, ?)')
        .run(userId, filename, buf.length, nowIso());
    } catch (_) {}
  }
  return `/api/uploads/products/${filename}`;
}

async function cleanImage(v, uploadsDir, ctx) {
  if (v === undefined || v === null || v === '') return '';
  const s = String(v).trim();
  // منع data:image/svg+xml (ثغرة XSS محتملة) ومنع الروابط النسبية للبروتوكول //
  if (/^https?:\/\/[^\s"'<>]+$/i.test(s)) {
    if (s.length > 2048) throw bad('رابط الصورة طويل جدًا');
    return s;
  }
  if (/^\/(?!\/)[^\s"'<>]+$/.test(s)) {
    if (s.length > 512) throw bad('مسار الصورة طويل جدًا');
    const uploadPrefix = '/api/uploads/products/';
    if (s.startsWith(uploadPrefix)) {
      const fname = s.slice(uploadPrefix.length);
      if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp|gif)$/i.test(fname)) {
        throw bad('مسار الصورة غير صالح');
      }
      if (ctx && ctx.q && ctx.userId) {
        const owned = (await ctx.q('SELECT 1 FROM user_uploads WHERE filename = ? AND user_id = ?').get(fname, ctx.userId))
          || (await ctx.q('SELECT 1 FROM products WHERE user_id = ? AND image = ? LIMIT 1').get(ctx.userId, s))
          || (await ctx.q('SELECT 1 FROM product_images WHERE user_id = ? AND url = ? LIMIT 1').get(ctx.userId, s));
        if (!owned) {
          throw new HttpError(403, 'لا يمكنك استخدام صورة مرفوعة غير مملوكة لحسابك', { code: 'IMAGE_NOT_OWNED' });
        }
      }
    }
    return s;
  }
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(s)) {
    if (ctx && ctx.isDemo) {
      throw new HttpError(403, 'هذه الميزة متاحة للحسابات المسجّلة فقط', { code: 'DEMO_RESTRICTED' });
    }
    return await saveBase64Image(s, uploadsDir, ctx);
  }
  throw bad('رابط أو صيغة الصورة غير صالحة');
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

module.exports = (r, app) => {
  const { q, model, cfg, limiter, sendSecurityAlert, storage } = app;
  const uploadsDir = path.resolve(cfg.uploadsDir);
  const noDemoUpload = (u) => {
    if (u && u.is_demo) {
      throw new HttpError(403, 'هذه الميزة متاحة للحسابات المسجّلة فقط', { code: 'DEMO_RESTRICTED' });
    }
  };

  async function cleanupLocalProductImage(imageUrl, excludeProductId = null, userId = null) {
    const prefix = '/api/uploads/products/';
    if (!imageUrl || !String(imageUrl).startsWith(prefix)) return;
    const filename = String(imageUrl).slice(prefix.length);
    if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp|gif)$/i.test(filename)) return;
    if (userId != null) {
      const owned = await q('SELECT 1 FROM user_uploads WHERE filename = ? AND user_id = ?').get(filename, userId);
      if (!owned) return;
    }
    const refRow = excludeProductId == null
      ? await q('SELECT COUNT(*) n FROM products WHERE image = ?').get(imageUrl)
      : await q('SELECT COUNT(*) n FROM products WHERE image = ? AND id <> ?').get(imageUrl, excludeProductId);
    const refCount = refRow?.n;
    const galleryRefs = Number((await q('SELECT COUNT(*) n FROM product_images WHERE url = ?').get(imageUrl))?.n || 0);
    if (Number(refCount || 0) > 0 || galleryRefs > 0) return;
    if (storage && typeof storage.deleteProductImage === 'function') {
      try { await storage.deleteProductImage(filename, uploadsDir); } catch (_) {}
    } else {
      const full = path.resolve(uploadsDir, filename);
      if (!full.startsWith(uploadsDir + path.sep)) return;
      try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (_) {}
    }
    try {
      if (userId != null) {
        await q('DELETE FROM user_uploads WHERE filename = ? AND user_id = ?').run(filename, userId);
      } else {
        await q('DELETE FROM user_uploads WHERE filename = ?').run(filename);
      }
    } catch (_) {}
  }

  const mapGalleryRow = (row) => {
    let compliance = null;
    try { compliance = row.compliance_json ? JSON.parse(row.compliance_json) : null; } catch (_) {}
    return {
      id: row.id,
      productId: row.product_id,
      url: row.url,
      role: row.role || 'gallery',
      preset: row.preset || '',
      width: Number(row.width || 0),
      height: Number(row.height || 0),
      complianceScore: Number(row.compliance_score || 0),
      compliance,
      source: row.source || 'manual',
      createdAt: row.created_at
    };
  };

  const listProductImages = async (uid, pid) => (await q(
    `SELECT * FROM product_images WHERE user_id = ? AND product_id = ?
     ORDER BY CASE WHEN role = 'main' THEN 0 ELSE 1 END, id DESC`
  ).all(uid, pid)).map(mapGalleryRow);

  const triggerRealtimeSync = async (uid, productId, reason) => {
    if (app.connectors && typeof app.connectors.enqueueStockSyncForProduct === 'function') {
      try { await app.connectors.enqueueStockSyncForProduct(uid, productId, { reason }); } catch (_) {}
    }
  };

  const find = async (uid, id) => {
    const p = await q('SELECT * FROM products WHERE id = ? AND user_id = ?').get(Number(id) || 0, uid);
    if (!p) throw new HttpError(404, 'المنتج غير موجود');
    return p;
  };
  const dupSku = async (fn) => {
    try { return await fn(); } catch (e) { if (/UNIQUE/i.test(e.message)) throw new HttpError(409, 'كود SKU مستخدم بالفعل لمنتج آخر'); throw e; }
  };

  /** يتحقق من الحقول المرسلة فقط (partial) أو من كلها عند الإنشاء */
  async function read(b, partial, userId = null, isDemo = false) {
    const o = {};
    const need = (k) => !partial || b[k] !== undefined;
    if (need('name')) o.name = text(b.name, 'اسم المنتج', { min: 2, max: 140 });
    if (need('sku')) o.sku = text(b.sku, 'كود SKU', { min: 1, max: 40 });
    if (need('cat')) o.cat = text(b.cat, 'الفئة', { max: 40, optional: true }) || 'عام';
    if (need('price')) o.price = money(b.price, 'سعر البيع', { min: 0.01 });
    if (need('cost')) {
      o.cost = money(b.cost ?? 0, 'تكلفة الشراء');
      if (o.cost > 0) o.cost_is_estimated = 0;
    }
    if (need('stock')) o.stock = integer(b.stock ?? 0, 'الكمية');
    if (b.safetyStock !== undefined || b.safety_stock !== undefined) {
      o.safety_stock = integer(b.safetyStock ?? b.safety_stock ?? 0, 'مخزون الأمان', { min: 0, max: 100000 });
    } else if (!partial) {
      o.safety_stock = 0;
    }
    if (b.autoPushStock !== undefined || b.auto_push_stock !== undefined) {
      const raw = b.autoPushStock !== undefined ? b.autoPushStock : b.auto_push_stock;
      o.auto_push_stock = (raw === false || raw === 0 || raw === '0') ? 0 : 1;
    } else if (!partial) {
      o.auto_push_stock = 1;
    }
    if (b.packagingCost !== undefined || b.packaging_cost !== undefined) {
      o.packaging_cost = money(b.packagingCost ?? b.packaging_cost ?? 0, 'تكلفة التغليف', { min: 0, max: 100000 });
    } else if (!partial) {
      o.packaging_cost = 0;
    }
    if (b.image !== undefined || !partial) o.image = await cleanImage(b.image, uploadsDir, { q, userId, isDemo, storage });
    if (need('markets')) {
      const set = new Set(String(b.markets ?? 'a').split(''));
      o.markets = Object.keys(MARKETS).filter((k) => set.has(k)).join('');
      if (!o.markets) throw bad('اختر سوقًا واحدًا على الأقل');
    }
    return o;
  }

  // رفع صورة منتج إلى التخزين مع التحقق من Magic Bytes وإرجاع رابط آمن
  r.post('/api/products/upload-image', async ({ user, body }) => {
    noDemoUpload(user);
    if (limiter && !(await limiter.hit(`upload:${user.id}`, 40, 600_000))) {
      throw new HttpError(429, 'طلبات رفع كثيرة، انتظر قليلًا');
    }
    const raw = body.dataUrl || body.image || '';
    const url = await saveBase64Image(raw, uploadsDir, { q, userId: user.id, storage });
    return { ok: true, url };
  }, { maxBody: 6_500_000 });

  // استعراض صور المنتجات المرفوعة الخاصة بالتاجر لاستعادة المساحة من الصور اليتيمة
  r.get('/api/uploads/products', async ({ user }) => {
    const rows = await q('SELECT filename, size_bytes, created_at FROM user_uploads WHERE user_id = ? ORDER BY id DESC').all(user.id);
    const inUseSet = new Set();
    for (const row of await q("SELECT image FROM products WHERE user_id = ? AND image LIKE '/api/uploads/products/%'").all(user.id)) {
      inUseSet.add(row.image);
    }
    for (const row of await q("SELECT url FROM product_images WHERE user_id = ? AND url LIKE '/api/uploads/products/%'").all(user.id)) {
      inUseSet.add(row.url);
    }
    let totalBytes = 0;
    const uploads = rows.map((row) => {
      const url = `/api/uploads/products/${row.filename}`;
      const sizeBytes = Number(row.size_bytes || 0);
      totalBytes += sizeBytes;
      return {
        filename: row.filename,
        url,
        sizeBytes,
        inUse: inUseSet.has(url),
        createdAt: row.created_at
      };
    });
    return {
      ok: true,
      uploads,
      count: uploads.length,
      totalBytes,
      maxCount: MAX_UPLOADS_PER_USER,
      maxTotalBytes: MAX_UPLOAD_TOTAL_BYTES
    };
  });

  // حذف صورة مرفوعة يتيمة مملوكة للتاجر لاستعادة الحصة التخزينية
  r.delete('/api/uploads/products/:filename', async ({ user, params }) => {
    const name = String(params.filename || '');
    if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp|gif)$/i.test(name)) {
      throw new HttpError(404, 'الصورة غير موجودة');
    }
    const owned = await q('SELECT id, size_bytes FROM user_uploads WHERE filename = ? AND user_id = ?').get(name, user.id);
    if (!owned) throw new HttpError(404, 'الصورة غير موجودة');
    const url = `/api/uploads/products/${name}`;
    const userRefs = Number((await q('SELECT COUNT(*) n FROM products WHERE user_id = ? AND image = ?').get(user.id, url))?.n || 0)
      + Number((await q('SELECT COUNT(*) n FROM product_images WHERE user_id = ? AND url = ?').get(user.id, url))?.n || 0);
    if (userRefs > 0) {
      throw new HttpError(409, 'لا يمكن حذف الصورة لأنها مستخدمة حاليًا في أحد منتجاتك؛ أزلها من المنتج أولًا.', { code: 'IMAGE_IN_USE' });
    }
    await q('DELETE FROM user_uploads WHERE filename = ? AND user_id = ?').run(name, user.id);
    const anyRefs = Number((await q('SELECT COUNT(*) n FROM products WHERE image = ?').get(url))?.n || 0)
      + Number((await q('SELECT COUNT(*) n FROM product_images WHERE url = ?').get(url))?.n || 0);
    if (anyRefs === 0) {
      if (storage && typeof storage.deleteProductImage === 'function') {
        try { await storage.deleteProductImage(name, uploadsDir); } catch (_) {}
      } else {
        const full = path.resolve(uploadsDir, name);
        if (full.startsWith(uploadsDir + path.sep)) {
          try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (_) {}
        }
      }
    }
    return { ok: true, deleted: name, reclaimedBytes: Number(owned.size_bytes || 0) };
  });

  // تقديم صور المنتجات المرفوعة بأمان (من Supabase Storage أو القرص المحلي مع منع تنفيذ السكربتات)
  r.get('/api/uploads/products/:filename', async ({ params, res }) => {
    const name = String(params.filename || '');
    if (!/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp|gif)$/i.test(name)) {
      throw new HttpError(404, 'الصورة غير موجودة');
    }
    const full = path.resolve(uploadsDir, name);
    if (!full.startsWith(uploadsDir + path.sep) && full !== uploadsDir) {
      throw new HttpError(403, 'مسار غير مسموح');
    }
    let img = null;
    if (storage && typeof storage.readProductImage === 'function') {
      img = await storage.readProductImage(name, uploadsDir);
    } else if (fs.existsSync(full)) {
      const ext = path.extname(full).toLowerCase();
      img = { buffer: fs.readFileSync(full), contentType: MIME_BY_EXT[ext] || 'application/octet-stream' };
    }
    if (!img || !img.buffer) throw new HttpError(404, 'الصورة غير موجودة');
    const ext = path.extname(name).toLowerCase();
    const buf = img.buffer;
    res.writeHead(200, {
      'Content-Type': img.contentType || MIME_BY_EXT[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
      'Cache-Control': 'public, max-age=31536000, immutable'
    });
    res.end(buf);
  }, { auth: false });

  r.get('/api/products', async ({ user }) => ({ products: await model.productsOf(user.id) }));

  r.post('/api/products', async ({ user, body }) => {
    const plan = await model.planOf(user);
    const used = (await q('SELECT COUNT(*) n FROM products WHERE user_id = ?').get(user.id)).n;
    if (plan.limit != null && used >= plan.limit) {
      throw new HttpError(402, `وصلت للحد الأقصى (${plan.limit} منتج) في ${plan.name}. رقّ باقتك لإضافة المزيد.`, { code: 'PLAN_LIMIT' });
    }
    const p = await read(body, false, user.id, Boolean(user.is_demo));
    const now = nowIso();
    const approvalStatus = user.role === 'owner' ? 'approved' : 'pending';
    const costEst = p.cost > 0 ? 0 : 1;
    const id = await dupSku(async () => (await q(`INSERT INTO products
      (user_id,name,sku,cat,markets,price,cost,stock,image,approval_status,reject_reason,source,safety_stock,auto_push_stock,packaging_cost,cost_is_estimated,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'manual',?,?,?,?,?,?)`)
      .run(
        user.id, p.name, p.sku, p.cat, p.markets, p.price, p.cost, p.stock, p.image,
        approvalStatus, '', p.safety_stock ?? 0, p.auto_push_stock ?? 1, p.packaging_cost ?? 0, costEst, now, now
      )).lastInsertRowid);
    const created = await find(user.id, id);
    if (app.connectors && typeof app.connectors.enqueueStockPush === 'function') {
      await app.connectors.enqueueStockPush(user.id, created);
    }
    await triggerRealtimeSync(user.id, created.id, 'product_created');
    return { product: model.productOf(created), ...(await model.meta(user)) };
  });

  r.put('/api/products/:id', async ({ user, params, body }) => {
    const cur = await find(user.id, params.id);
    const patch = await read(body, true, user.id, Boolean(user.is_demo));
    if (cur.approval_status === 'rejected' && user.role !== 'owner') {
      patch.approval_status = 'pending';
      patch.reject_reason = '';
    }
    const keys = Object.keys(patch); // أسماء الأعمدة ثابتة من read() فقط
    if (!keys.length) throw bad('لا توجد تغييرات للحفظ');
    await dupSku(() => q(`UPDATE products SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND user_id = ?`)
      .run(...keys.map((k) => patch[k]), nowIso(), cur.id, user.id));
    if (patch.image !== undefined && cur.image && cur.image !== patch.image) {
      await cleanupLocalProductImage(cur.image, cur.id, user.id);
    }
    const updated = await find(user.id, cur.id);
    const stockAffecting = (
      (patch.stock !== undefined && Number(patch.stock) !== Number(cur.stock)) ||
      (patch.safety_stock !== undefined && Number(patch.safety_stock) !== Number(cur.safety_stock || 0)) ||
      (patch.auto_push_stock !== undefined && Number(patch.auto_push_stock) !== Number(cur.auto_push_stock ?? 1)) ||
      (patch.markets !== undefined && String(patch.markets) !== String(cur.markets))
    );
    if (patch.stock !== undefined && Number(patch.stock) !== Number(cur.stock) && app.connectors && typeof app.connectors.enqueueStockPush === 'function') {
      await app.connectors.enqueueStockPush(user.id, updated);
    }
    if (stockAffecting) {
      await triggerRealtimeSync(user.id, updated.id, 'product_updated');
    }
    return { product: model.productOf(updated), ...(await model.meta(user)) };
  });

  r.post('/api/products/:id/restock', async ({ user, params, body }) => {
    const qty = body.qty === undefined ? 10 : integer(body.qty, 'الكمية', { min: 1, max: 100000 });
    const p = await find(user.id, params.id);
    await q('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?').run(qty, nowIso(), p.id);
    const updated = await find(user.id, p.id);
    if (app.connectors && typeof app.connectors.enqueueStockPush === 'function') {
      await app.connectors.enqueueStockPush(user.id, updated);
    }
    await triggerRealtimeSync(user.id, updated.id, 'product_restock');
    return { product: model.productOf(updated), ...(await model.meta(user)) };
  });

  /** تحديث أو تعديل مخزون منتج مباشرةً مع تفعيل المزامنة اللحظية */
  r.post('/api/products/:id/stock', async ({ user, params, body }) => {
    const p = await find(user.id, params.id);
    let nextStock = p.stock;
    if (body.stock !== undefined) {
      nextStock = integer(body.stock, 'الكمية الجديدة', { min: 0, max: 1_000_000 });
    } else if (body.delta !== undefined || body.qty !== undefined) {
      const delta = integer(body.delta ?? body.qty, 'تعديل الكمية', { min: -100000, max: 100000 });
      nextStock = Math.max(0, Number(p.stock || 0) + delta);
    } else {
      throw bad('أرسل القيمة الجديدة للمخزون (stock) أو مقدار التعديل (delta)');
    }
    await q('UPDATE products SET stock = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(nextStock, nowIso(), p.id, user.id);
    const updated = await find(user.id, p.id);
    if (app.connectors && typeof app.connectors.enqueueStockPush === 'function') {
      await app.connectors.enqueueStockPush(user.id, updated);
    }
    await triggerRealtimeSync(user.id, updated.id, 'manual_stock_update');
    return { product: model.productOf(updated), ...(await model.meta(user)) };
  });

  /** ربط أكواد القنوات المخصصة (Channel SKU Mapping) ومخزون الأمان لكل منتج */
  r.get('/api/products/:id/channels', async ({ user, params }) => {
    const p = await find(user.id, params.id);
    const links = app.connectors?.getProductChannelLinks ? await app.connectors.getProductChannelLinks(user.id, p.id) : [];
    return {
      productId: p.id,
      safetyStock: Number(p.safety_stock || 0),
      autoPushStock: p.auto_push_stock === undefined || p.auto_push_stock === null ? true : Boolean(p.auto_push_stock),
      links,
      channels: links
    };
  });

  r.put('/api/products/:id/channels', async ({ user, params, body }) => {
    const p = await find(user.id, params.id);
    const patch = {};
    if (body.safetyStock !== undefined || body.safety_stock !== undefined) {
      patch.safety_stock = integer(body.safetyStock ?? body.safety_stock ?? 0, 'مخزون الأمان', { min: 0, max: 100000 });
    }
    if (body.autoPushStock !== undefined || body.auto_push_stock !== undefined) {
      const raw = body.autoPushStock !== undefined ? body.autoPushStock : body.auto_push_stock;
      patch.auto_push_stock = (raw === false || raw === 0 || raw === '0') ? 0 : 1;
    }
    const keys = Object.keys(patch);
    if (keys.length) {
      await q(`UPDATE products SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND user_id = ?`)
        .run(...keys.map((k) => patch[k]), nowIso(), p.id, user.id);
    }
    const links = app.connectors?.setProductChannelLinks
      ? await app.connectors.setProductChannelLinks(user.id, p.id, body.channels || body.links || {})
      : [];
    await triggerRealtimeSync(user.id, p.id, 'channel_links_updated');
    const updated = await find(user.id, p.id);
    return { ok: true, product: model.productOf(updated), links };
  });

  /** معرض صور المنتج (حتى 7 صور: 1 رئيسية + 6 للمعرض) */
  r.get('/api/products/:id/images', async ({ user, params }) => {
    const p = await find(user.id, params.id);
    return { productId: p.id, mainImage: p.image || '', images: await listProductImages(user.id, p.id) };
  });

  r.post('/api/products/:id/images', async ({ user, params, body }) => {
    noDemoUpload(user);
    if (limiter && !(await limiter.hit(`upload:${user.id}`, 40, 600_000))) {
      throw new HttpError(429, 'طلبات رفع كثيرة، انتظر قليلًا');
    }
    const p = await find(user.id, params.id);
    const role = body.role === 'main' ? 'main' : 'gallery';
    const existing = await listProductImages(user.id, p.id);
    if (existing.length >= 7) {
      throw new HttpError(409, 'الحد الأقصى لمعرض المنتج هو ٧ صور (١ رئيسية + ٦ للمعرض). احذف صورة أولًا لإضافة جديدة.');
    }
    const raw = body.dataUrl || body.image || body.url || '';
    let finalUrl = '';
    if (/^data:image\//i.test(String(raw).trim())) {
      finalUrl = await saveBase64Image(raw, uploadsDir, { q, userId: user.id, storage, maxBytes: 4 * 1024 * 1024, disallowGif: true });
    } else {
      finalUrl = await cleanImage(raw, uploadsDir, { q, userId: user.id, isDemo: Boolean(user.is_demo), storage });
    }
    if (!finalUrl) throw bad('أرسل بيانات الصورة أو رابطها');
    const preset = text(body.preset || '', 'النمط', { max: 60, optional: true });
    const source = ['ai_studio', 'auto_fix', 'manual'].includes(body.source) ? body.source : 'manual';
    const width = Math.max(0, Math.min(8000, Number(body.width) || 0));
    const height = Math.max(0, Math.min(8000, Number(body.height) || 0));
    const complianceScore = Math.max(0, Math.min(100, Number(body.complianceScore ?? body.compliance?.score ?? 0) || 0));
    const complianceJson = body.compliance ? JSON.stringify(body.compliance).slice(0, 4000) : '';
    const now = nowIso();
    if (role === 'main') {
      await q("UPDATE product_images SET role = 'gallery' WHERE user_id = ? AND product_id = ? AND role = 'main'").run(user.id, p.id);
      await q('UPDATE products SET image = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(finalUrl, now, p.id, user.id);
    }
    const imgId = Number((await q(`INSERT INTO product_images
      (user_id, product_id, url, role, preset, width, height, compliance_score, compliance_json, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(user.id, p.id, finalUrl, role, preset, width, height, complianceScore, complianceJson, source, now)).lastInsertRowid);
    const saved = await q('SELECT * FROM product_images WHERE id = ?').get(imgId);
    const updated = await find(user.id, p.id);
    return {
      ok: true,
      image: mapGalleryRow(saved),
      images: await listProductImages(user.id, p.id),
      product: model.productOf(updated)
    };
  }, { maxBody: 6_500_000 });

  r.put('/api/products/:id/images/:imageId/main', async ({ user, params }) => {
    const p = await find(user.id, params.id);
    const img = await q('SELECT * FROM product_images WHERE id = ? AND product_id = ? AND user_id = ?').get(Number(params.imageId) || 0, p.id, user.id);
    if (!img) throw new HttpError(404, 'الصورة غير موجودة');
    await q("UPDATE product_images SET role = 'gallery' WHERE user_id = ? AND product_id = ? AND role = 'main'").run(user.id, p.id);
    await q("UPDATE product_images SET role = 'main' WHERE id = ?").run(img.id);
    await q('UPDATE products SET image = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(img.url, nowIso(), p.id, user.id);
    const updated = await find(user.id, p.id);
    const freshImg = await q('SELECT * FROM product_images WHERE id = ?').get(img.id);
    return { ok: true, image: mapGalleryRow(freshImg), images: await listProductImages(user.id, p.id), product: model.productOf(updated) };
  });

  r.delete('/api/products/:id/images/:imageId', async ({ user, params }) => {
    const p = await find(user.id, params.id);
    const img = await q('SELECT * FROM product_images WHERE id = ? AND product_id = ? AND user_id = ?').get(Number(params.imageId) || 0, p.id, user.id);
    if (!img) throw new HttpError(404, 'الصورة غير موجودة');
    await q('DELETE FROM product_images WHERE id = ?').run(img.id);
    if (p.image === img.url) {
      const nextMain = await q('SELECT * FROM product_images WHERE user_id = ? AND product_id = ? ORDER BY id DESC LIMIT 1').get(user.id, p.id);
      if (nextMain) {
        await q("UPDATE product_images SET role = 'main' WHERE id = ?").run(nextMain.id);
        await q('UPDATE products SET image = ?, updated_at = ? WHERE id = ?').run(nextMain.url, nowIso(), p.id);
      } else {
        await q("UPDATE products SET image = '', updated_at = ? WHERE id = ?").run(nowIso(), p.id);
      }
    }
    await cleanupLocalProductImage(img.url, null, user.id);
    const updated = await find(user.id, p.id);
    return { ok: true, images: await listProductImages(user.id, p.id), product: model.productOf(updated) };
  });

  r.delete('/api/products/:id', async ({ user, params }) => {
    const p = await find(user.id, params.id);
    const imgs = await q('SELECT url FROM product_images WHERE user_id = ? AND product_id = ?').all(user.id, p.id);
    await q('DELETE FROM products WHERE id = ?').run(p.id);
    if (p.image) await cleanupLocalProductImage(p.image, p.id, user.id);
    for (const row of imgs) await cleanupLocalProductImage(row.url, p.id, user.id);
    return { ok: true, ...(await model.meta(user)) };
  });

  r.get('/api/products/export.csv', async ({ user, res, ip }) => {
    if (limiter && !(await limiter.hit(`bulk-exp:${user.id}`, 3, 600_000))) {
      if (sendSecurityAlert) {
        sendSecurityAlert({
          severity: 'high',
          title: 'تصدير بيانات متكرر بشكل غير معتاد',
          details: { userId: user.id, storeName: user.store_name, target: 'products.csv', ip }
        }).catch(() => {});
      }
      throw new HttpError(429, 'تجاوزت الحد المسموح لتصدير الملفات مؤقتًا. انتظر ١٠ دقائق ثم حاول مجددًا.', { code: 'RATE_LIMITED' });
    }
    const rows = [['المنتج', 'SKU', 'الفئة', 'الأسواق', 'التكلفة', 'السعر', 'المخزون', 'حالة الاعتماد', 'المصدر']];
    for (const p of await q('SELECT * FROM products WHERE user_id = ? ORDER BY id').all(user.id)) {
      rows.push([p.name, p.sku, p.cat, p.markets.split('').map((k) => MARKETS[k].name).join(' + '), p.cost, p.price, p.stock, p.approval_status, p.source || 'manual']);
    }
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="omniarab-products.csv"', 'Cache-Control': 'no-store' });
    res.end(toCsv(rows));
  });

  /** محلل CSV قياسي (RFC 4180) يدعم UTF-8 BOM والاقتباسات والفواصل داخل النص */
  function parseCsvRows(csvText) {
    const src = String(csvText || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"' && src[i + 1] === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(field.trim());
        if (row.some((cell) => cell !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    row.push(field.trim());
    if (row.some((cell) => cell !== '')) rows.push(row);
    return rows;
  }

  function normalizeMarketTokens(raw) {
    const s = String(raw || '').trim();
    if (!s) return 'a';
    const set = new Set();
    const lower = s.toLowerCase();
    if (/أمازون|امازون|amazon/.test(lower)) set.add('a');
    if (/نون|noon/.test(lower)) set.add('n');
    if (/جوميا|jumia/.test(lower)) set.add('j');
    if (/ترينديول|trendyol/.test(lower)) set.add('t');
    if (/كنز|kenzz/.test(lower)) set.add('k');
    if (!set.size) {
      for (const ch of lower.replace(/[^anjtk]/g, '')) set.add(ch);
    }
    const out = Object.keys(MARKETS).filter((k) => set.has(k)).join('');
    return out || 'a';
  }

  const HEADER_ALIASES = {
    name: ['name', 'title', 'product', 'المنتج', 'اسم المنتج', 'الاسم', 'اسم'],
    sku: ['sku', 'code', 'كود', 'كود sku', 'رمز المنتج'],
    cat: ['cat', 'category', 'الفئة', 'التصنيف'],
    markets: ['markets', 'market', 'channels', 'الأسواق', 'الاسواق', 'المنصات'],
    cost: ['cost', 'buy_price', 'التكلفة', 'تكلفة الشراء'],
    price: ['price', 'sale_price', 'السعر', 'سعر البيع'],
    stock: ['stock', 'qty', 'quantity', 'المخزون', 'الكمية'],
    image: ['image', 'image_url', 'الصورة']
  };

  function mapHeaderKey(h) {
    const norm = String(h || '').trim().toLowerCase();
    for (const [key, list] of Object.entries(HEADER_ALIASES)) {
      if (list.includes(norm)) return key;
    }
    return null;
  }

  // استيراد وتحديث المنتجات بالجملة عبر CSV مع احترام حد الباقة والتحقق من كل صف
  r.post('/api/products/import', async ({ user, body }) => {
    if (limiter && !(await limiter.hit(`prod-import:${user.id}`, 10, 600_000))) {
      throw new HttpError(429, 'طلبات استيراد كثيرة، انتظر قليلًا قبل المحاولة مجددًا', { code: 'RATE_LIMITED' });
    }
    let rawItems = [];
    if (typeof body.csv === 'string' && body.csv.trim()) {
      const parsed = parseCsvRows(body.csv);
      if (parsed.length < 2) throw bad('ملف CSV يجب أن يحتوي على صف العناوين وصف منتج واحد على الأقل');
      const headers = parsed[0].map(mapHeaderKey);
      if (!headers.includes('name') || !headers.includes('sku') || !headers.includes('price')) {
        throw bad('يجب أن يحتوي ملف CSV على أعمدة: المنتج (name)، SKU (sku)، السعر (price)');
      }
      for (let i = 1; i < parsed.length; i++) {
        const obj = { __row: i + 1 };
        headers.forEach((key, idx) => {
          if (key) obj[key] = parsed[i][idx] ?? '';
        });
        rawItems.push(obj);
      }
    } else if (Array.isArray(body.rows)) {
      rawItems = body.rows.map((rItem, idx) => ({ ...(rItem || {}), __row: idx + 1 }));
    } else {
      throw bad('أرسل محتوى CSV في حقل csv أو مصفوفة منتجات في حقل rows');
    }

    if (!rawItems.length) throw bad('لا توجد صفوف منتجات للاستيراد');
    if (rawItems.length > 500) throw bad('الحد الأقصى للاستيراد في الدفعة الواحدة هو ٥٠٠ منتج');

    const plan = await model.planOf(user);
    let currentCount = (await q('SELECT COUNT(*) n FROM products WHERE user_id = ?').get(user.id)).n;
    const now = nowIso();
    const approvalStatus = user.role === 'owner' ? 'approved' : 'pending';

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const errors = [];

    for (const item of rawItems) {
      const rowNo = item.__row;
      try {
        const rawImage = item.image || '';
        if (/^data:image\//i.test(String(rawImage).trim()) && limiter && !(await limiter.hit(`upload:${user.id}`, 40, 600_000))) {
          throw new HttpError(429, 'طلبات رفع صور كثيرة، انتظر قليلًا');
        }
        const normalized = {
          name: item.name,
          sku: item.sku,
          cat: item.cat || 'عام',
          markets: normalizeMarketTokens(item.markets),
          price: item.price,
          cost: item.cost === '' || item.cost === undefined ? 0 : item.cost,
          stock: item.stock === '' || item.stock === undefined ? 0 : item.stock,
          image: rawImage
        };
        const p = await read(normalized, false, user.id, Boolean(user.is_demo));
        const existing = await q('SELECT id, image, approval_status FROM products WHERE user_id = ? AND sku = ?').get(user.id, p.sku);
        if (existing) {
          const resetRejected = existing.approval_status === 'rejected' && user.role !== 'owner';
          const costKnown = p.cost > 0 ? 1 : 0;
          if (resetRejected) {
            await q("UPDATE products SET name = ?, cat = ?, markets = ?, price = ?, cost = ?, cost_is_estimated = CASE WHEN ? = 1 THEN 0 ELSE cost_is_estimated END, stock = ?, image = COALESCE(NULLIF(?, ''), image), approval_status = 'pending', reject_reason = '', updated_at = ? WHERE id = ? AND user_id = ?")
              .run(p.name, p.cat, p.markets, p.price, p.cost, costKnown, p.stock, p.image, now, existing.id, user.id);
          } else {
            await q("UPDATE products SET name = ?, cat = ?, markets = ?, price = ?, cost = ?, cost_is_estimated = CASE WHEN ? = 1 THEN 0 ELSE cost_is_estimated END, stock = ?, image = COALESCE(NULLIF(?, ''), image), updated_at = ? WHERE id = ? AND user_id = ?")
              .run(p.name, p.cat, p.markets, p.price, p.cost, costKnown, p.stock, p.image, now, existing.id, user.id);
          }
          if (p.image && existing.image && existing.image !== p.image) {
            await cleanupLocalProductImage(existing.image, existing.id, user.id);
          }
          await triggerRealtimeSync(user.id, existing.id, 'csv_import_update');
          updated++;
        } else {
          if (plan.limit != null && currentCount >= plan.limit) {
            skipped++;
            errors.push({
              row: rowNo,
              sku: p.sku,
              error: `وصلت للحد الأقصى (${plan.limit} منتج) في ${plan.name}`
            });
            continue;
          }
          const newId = Number((await q("INSERT INTO products (user_id,name,sku,cat,markets,price,cost,cost_is_estimated,stock,image,approval_status,reject_reason,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'csv',?,?)")
            .run(user.id, p.name, p.sku, p.cat, p.markets, p.price, p.cost, p.cost > 0 ? 0 : 1, p.stock, p.image, approvalStatus, '', now, now)).lastInsertRowid);
          await triggerRealtimeSync(user.id, newId, 'csv_import_create');
          currentCount++;
          imported++;
        }
      } catch (err) {
        skipped++;
        errors.push({
          row: rowNo,
          sku: String(item.sku || '').slice(0, 40),
          error: err instanceof HttpError ? err.message : 'بيانات الصف غير صالحة'
        });
      }
    }

    return {
      ok: true,
      imported,
      updated,
      skipped,
      totalRows: rawItems.length,
      errors,
      products: await model.productsOf(user.id),
      ...(await model.meta(user))
    };
  });
};


