'use strict';
const { resolveServerRuntimeOverrides } = require('./src/config');
const { createApp } = require('./src/app');

const app = createApp(resolveServerRuntimeOverrides());
const { port, host, geminiKey } = app.cfg;

process.on('unhandledRejection', (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  app.logger.reportError(err, { source: 'unhandledRejection' });
});

process.on('uncaughtException', (err) => {
  Promise.resolve(app.logger.reportError(err, { source: 'uncaughtException' }))
    .finally(() => {
      app.close().catch(() => {}).finally(() => process.exit(1));
    });
});

app.server.on('error', (err) => {
  console.error('[server] تعذر ربط الخادم بالمنفذ:', err);
  process.exit(1);
});

Promise.resolve(app.ready)
  .then(() => {
    app.server.listen(port, host, () => {
      const dbLabel = app.cfg.databaseUrl ? 'PostgreSQL (Supabase)' : `SQLite (${app.cfg.dbFile})`;
      const storageLabel = app.app?.storage?.enabled ? 'Supabase Storage' : 'Local Disk';
      console.log(`OrderFlow يعمل على http://${host}:${port} | DB: ${dbLabel} | Storage: ${storageLabel}`);
      if (!geminiKey) console.log('تنبيه: GEMINI_API_KEY غير مضبوط — ستعمل ميزات الذكاء الاصطناعي بقوالب جاهزة.');
    });
  })
  .catch((err) => {
    console.error('[server] تعذر تهيئة قاعدة البيانات أو التطبيق:', err);
    process.exit(1);
  });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => app.close().then(() => process.exit(0)));
}
