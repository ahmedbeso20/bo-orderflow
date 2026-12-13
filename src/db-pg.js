'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool, types } = require('pg');

// Parse PostgreSQL BIGINT (20) and NUMERIC (1700) into JavaScript numbers for parity with SQLite
types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
types.setTypeParser(1700, (val) => (val === null ? null : Number(val)));

// Tables in public schema that do NOT have a surrogate `id` primary key
const TABLES_WITHOUT_ID = new Set([
  'ai_usage',
  'payment_events',
  'courier_webhook_events',
  'platform_settings',
  'rate_limits'
]);

const SCHEMA_FILE = path.join(
  __dirname,
  '..',
  'supabase',
  'migrations',
  '20261213000001_initial_orderflow_schema.sql'
);

/**
 * Replaces `?` positional placeholders with PostgreSQL `$1, $2, ...`
 * while skipping single-quoted literals, double-quoted identifiers, and comments.
 */
function replacePlaceholders(sql) {
  let out = '';
  let idx = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '-' && next === '-') {
        inLineComment = true;
        out += '--';
        i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        out += '/*';
        i++;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      out += ch;
      if (inSingle && next === "'") {
        out += "'";
        i++;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '"' && !inSingle) {
      out += ch;
      if (inDouble && next === '"') {
        out += '"';
        i++;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }
    if (ch === '?' && !inSingle && !inDouble) {
      idx += 1;
      out += `$${idx}`;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Translates minor SQLite idioms to standard PostgreSQL SQL so a single query codebase
 * runs cleanly on both engines.
 */
function translateSqlForPg(rawSql, { forRun = false } = {}) {
  let sql = String(rawSql || '').trim();

  // INSERT OR IGNORE INTO ... -> INSERT INTO ... ON CONFLICT DO NOTHING
  if (/^INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(sql)) {
    sql = sql.replace(/^INSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');
    if (!/\bON\s+CONFLICT\b/i.test(sql)) {
      sql = `${sql.replace(/;\s*$/, '')} ON CONFLICT DO NOTHING`;
    }
  }

  // GROUP_CONCAT(DISTINCT expr) -> STRING_AGG(DISTINCT expr, ',')
  sql = sql.replace(/GROUP_CONCAT\s*\(\s*DISTINCT\s+([^)]+)\)/gi, "STRING_AGG(DISTINCT $1, ',')");
  // GROUP_CONCAT(expr) -> STRING_AGG(expr, ',')
  sql = sql.replace(/GROUP_CONCAT\s*\(\s*([^,)]+)\)/gi, "STRING_AGG($1, ',')");

  // 2-argument scalar MAX(0, expr) -> GREATEST(0, expr)
  sql = sql.replace(/\bMAX\s*\(\s*0\s*,/gi, 'GREATEST(0,');

  // Convert ? placeholders to $1, $2, ...
  sql = replacePlaceholders(sql);

  // For .run() INSERTs into tables with an `id` PK, append RETURNING id so lastInsertRowid matches SQLite
  if (forRun && /^INSERT\s+INTO\b/i.test(sql) && !/\bRETURNING\b/i.test(sql)) {
    const m = /^INSERT\s+INTO\s+(?:public\.)?"?([a-zA-Z0-9_]+)"?/i.exec(sql);
    const tableName = m ? m[1].toLowerCase() : '';
    if (tableName && !TABLES_WITHOUT_ID.has(tableName)) {
      sql = `${sql.replace(/;\s*$/, '')} RETURNING id`;
    }
  }

  return sql;
}

function normalizePgError(err) {
  if (err && err.code === '23505' && !/UNIQUE/.test(String(err.message || ''))) {
    const wrapped = new Error(`UNIQUE constraint failed: ${err.constraint || err.detail || err.message}`);
    wrapped.code = err.code;
    wrapped.constraint = err.constraint;
    wrapped.detail = err.detail;
    wrapped.cause = err;
    return wrapped;
  }
  return err;
}

function resolveSslConfig(databaseUrl, sslOpt) {
  const mode = String(sslOpt ?? process.env.DATABASE_SSL ?? '').trim().toLowerCase();
  if (mode === '0' || mode === 'false' || mode === 'disable' || mode === 'off') return false;
  if (mode === 'strict' || mode === 'verify-full') return { rejectUnauthorized: true };
  if (mode === '1' || mode === 'true' || mode === 'require') return { rejectUnauthorized: false };
  try {
    const u = new URL(databaseUrl);
    const host = (u.hostname || '').toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
    if (u.searchParams.get('sslmode') === 'disable') return false;
  } catch { /* ignore */ }
  // Default to TLS for remote/Supabase connections
  return { rejectUnauthorized: false };
}

function openPgDb(databaseUrl, opts = {}) {
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: resolveSslConfig(databaseUrl, opts.databaseSsl),
    max: Math.max(2, Number(opts.pgPoolMax || process.env.PG_POOL_MAX || 10) || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    allowExitOnIdle: true
  });

  pool.on('error', (err) => {
    console.error('[pg] unexpected idle client error:', err?.message || err);
  });

  const txStorage = new AsyncLocalStorage();
  let savepointSeq = 0;

  const execQuery = async (sql, params) => {
    const ctx = txStorage.getStore();
    const target = ctx ? ctx.client : pool;
    try {
      return await target.query(sql, params);
    } catch (err) {
      throw normalizePgError(err);
    }
  };

  const getCache = new Map();
  const runCache = new Map();

  const q = (rawSql) => {
    let querySql = getCache.get(rawSql);
    if (!querySql) {
      querySql = translateSqlForPg(rawSql, { forRun: false });
      getCache.set(rawSql, querySql);
    }
    let runSql = runCache.get(rawSql);
    if (!runSql) {
      runSql = translateSqlForPg(rawSql, { forRun: true });
      runCache.set(rawSql, runSql);
    }
    return {
      async get(...params) {
        const res = await execQuery(querySql, params);
        return res.rows[0];
      },
      async all(...params) {
        const res = await execQuery(querySql, params);
        return res.rows;
      },
      async run(...params) {
        const res = await execQuery(runSql, params);
        const firstRow = res.rows && res.rows[0];
        const lastId = firstRow && firstRow.id !== undefined ? Number(firstRow.id) : 0;
        return {
          lastInsertRowid: lastId,
          changes: Number(res.rowCount || 0)
        };
      }
    };
  };

  const tx = async (fn) => {
    const existing = txStorage.getStore();
    if (existing) {
      const sp = `sp_${++savepointSeq}`;
      await existing.client.query(`SAVEPOINT ${sp}`);
      try {
        const out = await fn();
        await existing.client.query(`RELEASE SAVEPOINT ${sp}`);
        return out;
      } catch (err) {
        try { await existing.client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch (_) {}
        throw err;
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await txStorage.run({ client }, () => fn());
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  };

  const ensureSchema = async () => {
    const check = await pool.query("SELECT to_regclass('public.users') AS tbl");
    if (check.rows[0] && check.rows[0].tbl) return;
    const schemaSql = fs.readFileSync(SCHEMA_FILE, 'utf8');
    await pool.query(schemaSql);
  };

  const ready = ensureSchema();
  // Prevent unhandled rejection if caller checks ready later via createApp().ready
  ready.catch(() => {});

  return {
    isPg: true,
    dialect: 'pg',
    db: null,
    pool,
    q,
    tx,
    ready,
    async close() {
      await pool.end();
    }
  };
}

module.exports = { openPgDb, translateSqlForPg, replacePlaceholders };
