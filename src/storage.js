'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

/**
 * Unified storage adapter for product images and encrypted backups.
 * Uses Supabase Storage REST API when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are set,
 * and falls back cleanly to local filesystem storage otherwise.
 */
function createStorage(cfg) {
  const fetchFn = cfg.fetch || globalThis.fetch;
  const supabaseUrl = String(cfg.supabaseUrl || '').trim().replace(/\/+$/, '');
  const serviceKey = String(cfg.supabaseServiceKey || '').trim();
  const productBucket = String(cfg.supabaseStorageBucket || 'product-images').trim();
  const backupBucket = String(cfg.supabaseBackupBucket || 'orderflow-backups').trim();
  const enabled = Boolean(supabaseUrl && serviceKey);

  const authHeaders = () => ({
    Authorization: `Bearer ${serviceKey}`,
    apikey: serviceKey
  });

  const encodeObjectPath = (filename) =>
    String(filename || '')
      .split('/')
      .filter(Boolean)
      .map(encodeURIComponent)
      .join('/');

  async function saveProductImage(filename, buffer, ext, uploadsDir) {
    const contentType = MIME_BY_EXT[String(ext || '').toLowerCase()] || 'application/octet-stream';
    if (enabled) {
      const url = `${supabaseUrl}/storage/v1/object/${encodeURIComponent(productBucket)}/${encodeObjectPath(filename)}`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          ...authHeaders(),
          'Content-Type': contentType,
          'x-upsert': 'true',
          'cache-control': '31536000'
        },
        body: buffer,
        signal: AbortSignal.timeout(20_000)
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`فشل رفع الصورة إلى Supabase Storage (${res.status}): ${errText.slice(0, 160)}`);
      }
      return {
        provider: 'supabase',
        bucket: productBucket,
        publicUrl: `${supabaseUrl}/storage/v1/object/public/${encodeURIComponent(productBucket)}/${encodeObjectPath(filename)}`
      };
    }

    fs.mkdirSync(uploadsDir, { recursive: true });
    const full = path.resolve(uploadsDir, filename);
    if (!full.startsWith(path.resolve(uploadsDir) + path.sep)) {
      throw new Error('مسار حفظ الصورة غير صالح');
    }
    fs.writeFileSync(full, buffer);
    return { provider: 'local', file: full };
  }

  async function readProductImage(filename, uploadsDir) {
    const ext = path.extname(filename).toLowerCase();
    const fallbackMime = MIME_BY_EXT[ext] || 'application/octet-stream';

    if (enabled) {
      const url = `${supabaseUrl}/storage/v1/object/authenticated/${encodeURIComponent(productBucket)}/${encodeObjectPath(filename)}`;
      const res = await fetchFn(url, {
        method: 'GET',
        headers: authHeaders(),
        signal: AbortSignal.timeout(15_000)
      });
      if (res.ok) {
        const arrBuf = await res.arrayBuffer();
        return {
          buffer: Buffer.from(arrBuf),
          contentType: res.headers.get('content-type') || fallbackMime
        };
      }
      if (res.status !== 404 && res.status !== 400) {
        throw new Error(`تعذر قراءة الصورة من Supabase Storage (${res.status})`);
      }
      // Fallback to local disk if migrated file still sits locally
    }

    const root = path.resolve(uploadsDir);
    const full = path.resolve(root, filename);
    if (!full.startsWith(root + path.sep) && full !== root) return null;
    if (!fs.existsSync(full)) return null;
    return {
      buffer: fs.readFileSync(full),
      contentType: fallbackMime
    };
  }

  async function deleteProductImage(filename, uploadsDir) {
    if (enabled) {
      const url = `${supabaseUrl}/storage/v1/object/${encodeURIComponent(productBucket)}`;
      try {
        await fetchFn(url, {
          method: 'DELETE',
          headers: {
            ...authHeaders(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ prefixes: [String(filename)] }),
          signal: AbortSignal.timeout(15_000)
        });
      } catch (_) { /* ignore remote cleanup errors */ }
    }

    if (uploadsDir) {
      const root = path.resolve(uploadsDir);
      const full = path.resolve(root, filename);
      if (full.startsWith(root + path.sep)) {
        try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (_) {}
      }
    }
  }

  async function uploadBackup(filePath) {
    if (!enabled) return { uploaded: false, skipped: true, reason: 'not_configured' };
    const filename = path.basename(filePath);
    const body = fs.readFileSync(filePath);
    const objectKey = `backups/${filename}`;
    const url = `${supabaseUrl}/storage/v1/object/${encodeURIComponent(backupBucket)}/${encodeObjectPath(objectKey)}`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        ...authHeaders(),
        'Content-Type': 'application/octet-stream',
        'x-upsert': 'true'
      },
      body,
      signal: AbortSignal.timeout(60_000)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`فشل رفع النسخة الاحتياطية إلى Supabase Storage (${res.status}): ${errText.slice(0, 160)}`);
    }
    return { uploaded: true, provider: 'supabase', bucket: backupBucket, key: objectKey, status: res.status };
  }

  async function testConnection() {
    if (!enabled) {
      return { ok: false, configured: false, error: 'إعدادات Supabase Storage غير مضبوطة (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).' };
    }
    try {
      const res = await fetchFn(`${supabaseUrl}/storage/v1/bucket/${encodeURIComponent(productBucket)}`, {
        method: 'GET',
        headers: authHeaders(),
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        return { ok: true, configured: true, status: res.status, bucket: productBucket, backupBucket, url: supabaseUrl };
      }
      return { ok: false, configured: true, status: res.status, error: `رفض Supabase Storage الاتصال (HTTP ${res.status})` };
    } catch (err) {
      return { ok: false, configured: true, error: `تعذر الوصول إلى Supabase Storage: ${err?.message || 'خطأ شبكة'}` };
    }
  }

  return {
    enabled,
    provider: enabled ? 'supabase' : 'local',
    productBucket,
    backupBucket,
    saveProductImage,
    readProductImage,
    deleteProductImage,
    uploadBackup,
    testConnection
  };
}

module.exports = { createStorage };
