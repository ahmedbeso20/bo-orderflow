'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { load, resolveServerRuntimeOverrides } = require('../src/config');

const ROOT = path.join(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return { status: res.status, json: await res.json() };
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw lastErr || new Error(`Timed out waiting for port ${port}`);
}

describe('Cloud Run & container startup readiness', () => {
  it('enforces fail-closed startup in Cloud Run production env when ALLOW_EPHEMERAL_SECRETS=0 without explicit secrets', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-cloudrun-strict-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        K_SERVICE: 'bo-orderflow',
        HOST: '0.0.0.0',
        PORT: String(port),
        DATA_DIR: tmpDir,
        ALLOW_EPHEMERAL_SECRETS: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
    });
    assert.notEqual(exitCode, 0);
    assert.match(stderr, /SESSION_SECRET/);
  });

  it('starts server.js cleanly in Cloud Run production env by default without explicit secrets, persists runtime secrets, and answers /api/health', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-cloudrun-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        K_SERVICE: 'bo-orderflow',
        HOST: '0.0.0.0',
        PORT: String(port),
        DATA_DIR: tmpDir
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });

    const health = await waitForHealth(port);
    assert.equal(health.status, 200, stderr);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.db, true);

    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /OrderFlow/);

    const secretsPath = path.join(tmpDir, '.runtime-secrets.json');
    assert.ok(fs.existsSync(secretsPath), 'runtime secrets should be persisted in DATA_DIR');

    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  });

  it('boots AI Studio Shared App (ais-pre) in production mode with iframe headers and Partitioned SameSite=None cookies', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-ais-pre-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        APP_URL: 'https://ais-pre-demo123.europe-west2.run.app',
        K_SERVICE: 'ais-pre-demo123',
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: tmpDir
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });

    const health = await waitForHealth(port);
    assert.equal(health.status, 200, stderr);

    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('x-frame-options'), null);
    assert.match(home.headers.get('content-security-policy') || '', /frame-ancestors 'self' https:\/\/aistudio\.google\.com/);

    const demo = await fetch(`http://127.0.0.1:${port}/api/auth/demo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'omniarab',
        'X-Forwarded-Proto': 'https',
        Origin: 'https://ais-pre-demo123.europe-west2.run.app'
      },
      body: '{}'
    });
    assert.equal(demo.status, 200);
    const setCookie = demo.headers.get('set-cookie') || '';
    assert.match(setCookie, /SameSite=None/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /Partitioned/);

    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  });

  it('enforces fail-closed startup when REQUIRE_EXPLICIT_SECRETS=1 even if ALLOW_EPHEMERAL_SECRETS=1', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-strict-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        K_SERVICE: 'bo-orderflow',
        PORT: String(port),
        DATA_DIR: tmpDir,
        ALLOW_EPHEMERAL_SECRETS: '1',
        REQUIRE_EXPLICIT_SECRETS: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
    });
    assert.notEqual(exitCode, 0);
    assert.match(stderr, /SESSION_SECRET/);
  });

  it('reuses persisted runtime secrets on Cloud Run, honors strict opt-out, enforces fail-closed outside Cloud Run, and handles empty PORT cleanly', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-overrides-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const selfHostedProdEnv = { NODE_ENV: 'production', DATA_DIR: tmpDir };
    const selfHostedOverrides = resolveServerRuntimeOverrides(selfHostedProdEnv);
    assert.equal(selfHostedOverrides.secret, undefined);
    assert.equal(selfHostedOverrides.dataEncryptionKey, undefined);

    const optOutEnv = { NODE_ENV: 'production', K_SERVICE: 'bo-orderflow', DATA_DIR: tmpDir, ALLOW_EPHEMERAL_SECRETS: '0' };
    const optOutOverrides = resolveServerRuntimeOverrides(optOutEnv);
    assert.equal(optOutOverrides.secret, undefined);
    assert.equal(optOutOverrides.dataEncryptionKey, undefined);

    const env = { NODE_ENV: 'production', K_SERVICE: 'bo-orderflow', DATA_DIR: tmpDir };
    const first = resolveServerRuntimeOverrides(env);
    const second = resolveServerRuntimeOverrides(env);
    assert.equal(first.secret.length, 96);
    assert.equal(first.dataEncryptionKey.length, 96);
    assert.notEqual(first.secret, first.dataEncryptionKey);
    assert.equal(first.secret, second.secret);
    assert.equal(first.dataEncryptionKey, second.dataEncryptionKey);

    const cfgEmptyPort = load({ production: false, port: '', dataDir: tmpDir });
    assert.equal(cfgEmptyPort.port, 3000);

    const cfgZeroPort = load({ production: false, port: 0, dataDir: tmpDir });
    assert.equal(cfgZeroPort.port, 0);
  });

  it('auto-provisions dev owner in AI Studio preview and accepts paired ais-dev/ais-pre Origin headers', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-ais-preview-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'development',
        APP_URL: 'https://ais-dev-demo123.europe-west2.run.app',
        K_SERVICE: 'ais-dev-demo123',
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: tmpDir
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });

    const health = await waitForHealth(port);
    assert.equal(health.status, 200);

    const loginRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'omniarab',
        Origin: 'https://ais-pre-demo123.europe-west2.run.app',
        'X-Forwarded-Host': 'ais-pre-demo123.europe-west2.run.app, internal-proxy'
      },
      body: JSON.stringify({ id: 'owner@orderflow.eg', password: 'Owner@2026!' })
    });
    assert.equal(loginRes.status, 200);
    const body = await loginRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.setup2faRequired, true);
    assert.equal(body.me?.role, 'owner');

    const { generateTotpCode } = require('../src/auth');
    const modLogin = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'omniarab',
        Origin: 'https://ais-dev-demo123.europe-west2.run.app'
      },
      body: JSON.stringify({ id: 'moderator@orderflow.eg', password: 'Moderator@2026!' })
    });
    assert.equal(modLogin.status, 200);
    const modBody = await modLogin.json();
    assert.equal(modBody.ok, true);
    assert.equal(modBody.setup2faRequired, true);
    assert.equal(modBody.me?.role, 'moderator');
    const setupCookie = (modLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(setupCookie.startsWith('omni_sid='));

    const setup2fa = await fetch(`http://127.0.0.1:${port}/api/account/2fa/setup`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'omniarab', Cookie: setupCookie }
    });
    assert.equal(setup2fa.status, 200);
    const { secret } = await setup2fa.json();

    const enable2fa = await fetch(`http://127.0.0.1:${port}/api/account/2fa/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'omniarab', Cookie: setupCookie },
      body: JSON.stringify({ code: generateTotpCode(secret) })
    });
    assert.equal(enable2fa.status, 200);
    const fullCookie = (enable2fa.headers.get('set-cookie') || '').split(';')[0];

    const [clientsRes, approvalsRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/moderator/clients`, { headers: { Cookie: fullCookie } }),
      fetch(`http://127.0.0.1:${port}/api/moderator/approvals`, { headers: { Cookie: fullCookie } })
    ]);
    assert.equal(clientsRes.status, 200);
    assert.equal(approvalsRes.status, 200);

    await new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
  });

  it('still boots and serves the SPA with iframe headers in AI Studio even when Docker/Hostinger env flags are set', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-ais-override-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        APP_URL: 'https://ais-pre-demo456.europe-west2.run.app',
        K_SERVICE: 'ais-pre-demo456',
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: tmpDir,
        SERVE_LEGACY_SPA: '0',
        ALLOW_IFRAME: '0',
        FRONTEND_ROUTING: 'path',
        ALLOW_EPHEMERAL_SECRETS: '0',
        REQUIRE_EXPLICIT_SECRETS: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });

    const health = await waitForHealth(port);
    assert.equal(health.status, 200, stderr);

    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type') || '', /text\/html/);
    assert.equal(home.headers.get('x-frame-options'), null);
    assert.match(home.headers.get('content-security-policy') || '', /frame-ancestors 'self' https:\/\/aistudio\.google\.com/);
    const html = await home.text();
    assert.match(html, /OrderFlow/);

    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  });

  it('redirects unwritable DATA_DIR and explicit DB_FILE/DB_PATH to a writable fallback path', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-unwritable-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const blockerFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'lock');

    const badDataDir = path.join(blockerFile, 'data');
    const badDbFile = path.join(badDataDir, 'omniarab.db');
    const overrides = resolveServerRuntimeOverrides({
      DATA_DIR: badDataDir,
      DB_FILE: badDbFile,
      DB_PATH: badDbFile
    });

    assert.ok(overrides.dataDir, 'should provide fallback dataDir');
    assert.notEqual(overrides.dataDir, badDataDir);
    assert.ok(overrides.dbFile, 'should override unwritable explicit DB_FILE');
    assert.equal(overrides.dbFile, path.join(overrides.dataDir, 'omniarab.db'));
  });

  it('boots cleanly when APPLET_ID is set in production even without APP_URL and with unwritable DB_FILE + Hostinger flags', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-applet-host-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const blockerFile = path.join(tmpDir, 'blocked');
    fs.writeFileSync(blockerFile, 'blocked');
    const badDataDir = path.join(blockerFile, 'data');
    const badDbFile = path.join(badDataDir, 'omniarab.db');
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        APPLET_ID: '502a8ae1-a95d-485f-88bd-6014780c7b8b',
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: badDataDir,
        DB_FILE: badDbFile,
        DB_PATH: badDbFile,
        SERVE_LEGACY_SPA: '0',
        ALLOW_IFRAME: '0',
        FRONTEND_ROUTING: 'path',
        ALLOW_EPHEMERAL_SECRETS: '0',
        REQUIRE_EXPLICIT_SECRETS: '1',
        ALLOWED_ORIGINS: 'https://app.yourdomain.com',
        DOMAIN: 'app.yourdomain.com',
        PAYMENT_PROVIDER: 'kashier',
        KASHIER_MODE: 'live'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });

    const health = await waitForHealth(port);
    assert.equal(health.status, 200, stderr);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.db, true);

    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type') || '', /text\/html/);
    assert.equal(home.headers.get('x-frame-options'), null);

    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  });

  it('boots Cloud Run service (bo-orderflow) and serves the SPA when unedited Hostinger template env vars (yourdomain.com) are forwarded without secrets', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-cr-template-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const blockerFile = path.join(tmpDir, 'blocked');
    fs.writeFileSync(blockerFile, 'blocked');
    const badDataDir = path.join(blockerFile, 'data');
    const badDbFile = path.join(badDataDir, 'omniarab.db');
    const port = await getFreePort();

    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        K_SERVICE: 'bo-orderflow',
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: badDataDir,
        DB_FILE: badDbFile,
        DB_PATH: badDbFile,
        SERVE_LEGACY_SPA: '0',
        ALLOW_IFRAME: '0',
        FRONTEND_ROUTING: 'path',
        ALLOW_EPHEMERAL_SECRETS: '0',
        REQUIRE_EXPLICIT_SECRETS: '1',
        DOMAIN: 'app.yourdomain.com',
        ALLOWED_ORIGINS: 'https://app.yourdomain.com',
        NEXT_PUBLIC_APP_URL: 'https://app.yourdomain.com',
        OWNER_EMAIL: 'owner@yourdomain.com',
        TRUST_PROXY: '1',
        PAYMENT_PROVIDER: 'kashier',
        KASHIER_MODE: 'live'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });

    const health = await waitForHealth(port);
    assert.equal(health.status, 200, stderr);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.db, true);

    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type') || '', /text\/html/);
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    const html = await home.text();
    assert.match(html, /OrderFlow/);

    const demo = await fetch(`http://127.0.0.1:${port}/api/auth/demo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'omniarab',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'bo-orderflow-abc.europe-west2.run.app',
        Origin: 'https://bo-orderflow-abc.europe-west2.run.app'
      },
      body: '{}'
    });
    assert.equal(demo.status, 200);
    const setCookie = demo.headers.get('set-cookie') || '';
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /HttpOnly/);

    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  });
});




